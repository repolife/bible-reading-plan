-- Per-account calendar visibility ('all' vs 'teen_only') and disable legacy
-- FCM push notification trigger on family_calendar.
--
-- Rollback:
--   ALTER TABLE public.family_calendar ENABLE TRIGGER "FMC Alert";
--   Restore original SELECT/INSERT/UPDATE policies on family_calendar and
--   event_attendees, restore restrict_admin_fields() from
--   20261111000000_harden_profile_admin_fields.sql, drop helper functions
--   (can_view_calendar_event, is_event_visible_to_teen_only,
--   current_user_calendar_access), and drop calendar_access /
--   visible_to_teen_only columns.

-- 1. Profile calendar_access column (admin-controlled).
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS calendar_access text NOT NULL DEFAULT 'all'
  CHECK (calendar_access IN ('all', 'teen_only'));

-- 2. Event visibility flags on event_types and family_calendar.
ALTER TABLE public.event_types
  ADD COLUMN IF NOT EXISTS visible_to_teen_only boolean NOT NULL DEFAULT false;

UPDATE public.event_types
   SET visible_to_teen_only = true
 WHERE lower(label) LIKE '%teen%';

ALTER TABLE public.family_calendar
  ADD COLUMN IF NOT EXISTS visible_to_teen_only boolean NOT NULL DEFAULT false;

-- 3. Protect calendar_access in restrict_admin_fields() alongside servant_roles
--    and hidden_from_directory.
CREATE OR REPLACE FUNCTION public.restrict_admin_fields()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.is_client_request() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF COALESCE(NEW.is_admin, false) THEN
      RAISE EXCEPTION 'Only trusted server roles can change admin status';
    END IF;
    IF COALESCE(array_length(NEW.servant_roles, 1), 0) > 0 THEN
      RAISE EXCEPTION 'Only admins can update servant roles';
    END IF;
    IF COALESCE(NEW.hidden_from_directory, false) THEN
      RAISE EXCEPTION 'Only admins can change directory visibility';
    END IF;
    IF COALESCE(NEW.calendar_access, 'all') <> 'all' THEN
      RAISE EXCEPTION 'Only admins can change calendar access';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.is_admin IS DISTINCT FROM OLD.is_admin THEN
    RAISE EXCEPTION 'Only trusted server roles can change admin status';
  END IF;

  IF NOT public.current_user_is_admin() THEN
    IF NEW.servant_roles IS DISTINCT FROM OLD.servant_roles THEN
      RAISE EXCEPTION 'Only admins can update servant roles';
    END IF;
    IF NEW.hidden_from_directory IS DISTINCT FROM OLD.hidden_from_directory THEN
      RAISE EXCEPTION 'Only admins can change directory visibility';
    END IF;
    IF NEW.calendar_access IS DISTINCT FROM OLD.calendar_access THEN
      RAISE EXCEPTION 'Only admins can change calendar access';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 4. Visibility helpers for RLS.
CREATE OR REPLACE FUNCTION public.current_user_calendar_access()
RETURNS text LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT p.calendar_access FROM public.profiles p WHERE p.id = auth.uid()),
    'teen_only'
  )
$$;

CREATE OR REPLACE FUNCTION public.is_event_visible_to_teen_only(
  p_event_type uuid,
  p_visible_to_teen_only boolean
)
RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(p_visible_to_teen_only, false)
    OR EXISTS (
      SELECT 1
        FROM public.event_types et
       WHERE et.id = p_event_type
         AND et.visible_to_teen_only = true
    )
$$;

CREATE OR REPLACE FUNCTION public.can_view_calendar_event(
  p_event_type uuid,
  p_visible_to_teen_only boolean
)
RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE
SET search_path = ''
AS $$
  SELECT public.current_user_is_admin()
    OR public.current_user_calendar_access() = 'all'
    OR public.is_event_visible_to_teen_only(p_event_type, p_visible_to_teen_only)
$$;

-- 5. Enforce visibility on family_calendar.
DROP POLICY IF EXISTS "Enable read access for all users" ON public.family_calendar;
DROP POLICY IF EXISTS "Enable read access based on calendar_access" ON public.family_calendar;
CREATE POLICY "Enable read access based on calendar_access"
  ON public.family_calendar FOR SELECT TO authenticated
  USING (public.can_view_calendar_event(event_type, visible_to_teen_only));

DROP POLICY IF EXISTS "Enable insert for authenticated users only" ON public.family_calendar;
DROP POLICY IF EXISTS "Enable insert based on calendar_access" ON public.family_calendar;
CREATE POLICY "Enable insert based on calendar_access"
  ON public.family_calendar FOR INSERT TO authenticated
  WITH CHECK (public.can_view_calendar_event(event_type, visible_to_teen_only));

DROP POLICY IF EXISTS "Update only own family calendar" ON public.family_calendar;
CREATE POLICY "Update only own family calendar"
  ON public.family_calendar FOR UPDATE TO authenticated
  USING (
    family_id = (SELECT p.family_id FROM public.profiles p WHERE p.id = auth.uid())
    AND public.can_view_calendar_event(event_type, visible_to_teen_only)
  )
  WITH CHECK (
    family_id = (SELECT p.family_id FROM public.profiles p WHERE p.id = auth.uid())
    AND public.can_view_calendar_event(event_type, visible_to_teen_only)
  );

-- 6. Enforce visibility on event_attendees so teen_only users cannot read or
--    RSVP to hidden events.
DROP POLICY IF EXISTS "Enable read access for all users" ON public.event_attendees;
DROP POLICY IF EXISTS "Enable read access based on calendar_access" ON public.event_attendees;
CREATE POLICY "Enable read access based on calendar_access"
  ON public.event_attendees FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
        FROM public.family_calendar fc
       WHERE fc.id = event_attendees.event_id
         AND public.can_view_calendar_event(fc.event_type, fc.visible_to_teen_only)
    )
  );

DROP POLICY IF EXISTS "Enable insert for authenticated users only" ON public.event_attendees;
DROP POLICY IF EXISTS "Enable insert based on calendar_access" ON public.event_attendees;
CREATE POLICY "Enable insert based on calendar_access"
  ON public.event_attendees FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
        FROM public.family_calendar fc
       WHERE fc.id = event_attendees.event_id
         AND public.can_view_calendar_event(fc.event_type, fc.visible_to_teen_only)
    )
  );

DROP POLICY IF EXISTS "Enable delete for users based on user_id" ON public.event_attendees;
DROP POLICY IF EXISTS "Enable delete based on calendar_access" ON public.event_attendees;
CREATE POLICY "Enable delete based on calendar_access"
  ON public.event_attendees FOR DELETE TO authenticated
  USING (
    family_id = (SELECT p.family_id FROM public.profiles p WHERE p.id = auth.uid())
    AND EXISTS (
      SELECT 1
        FROM public.family_calendar fc
       WHERE fc.id = event_attendees.event_id
         AND public.can_view_calendar_event(fc.event_type, fc.visible_to_teen_only)
    )
  );

-- 7. Disable legacy FCM push notification trigger on family_calendar for now.
ALTER TABLE public.family_calendar DISABLE TRIGGER "FMC Alert";
