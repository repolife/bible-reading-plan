BEGIN;
SELECT plan(14);

-- Fixtures: admin, full member, teen_only member, two families, two event types.
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000002a1', 'cal-admin@test.local'),
  ('00000000-0000-0000-0000-0000000002b1', 'cal-full@test.local'),
  ('00000000-0000-0000-0000-0000000002c1', 'cal-teen@test.local')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.family_groups (id, family_last_name, address) VALUES
  ('00000000-0000-0000-0000-0000000002f1', 'Full Family', '1 Full St'),
  ('00000000-0000-0000-0000-0000000002f2', 'Teen Family', '2 Teen St')
ON CONFLICT (id) DO NOTHING;

DELETE FROM public.profiles WHERE id IN (
  '00000000-0000-0000-0000-0000000002a1',
  '00000000-0000-0000-0000-0000000002b1',
  '00000000-0000-0000-0000-0000000002c1'
);

INSERT INTO public.profiles (id, name, family_id, is_admin, calendar_access) VALUES
  ('00000000-0000-0000-0000-0000000002a1', 'Admin', '00000000-0000-0000-0000-0000000002f1', true, 'all'),
  ('00000000-0000-0000-0000-0000000002b1', 'Full Member', '00000000-0000-0000-0000-0000000002f1', false, 'all'),
  ('00000000-0000-0000-0000-0000000002c1', 'Teen Only Member', '00000000-0000-0000-0000-0000000002f2', false, 'teen_only');

INSERT INTO public.event_types (id, label, visible_to_teen_only) VALUES
  ('00000000-0000-0000-0000-0000000002d1', 'Test Weekly Shabbat', false),
  ('00000000-0000-0000-0000-0000000002d2', 'Test Teen Night', true)
ON CONFLICT (id) DO UPDATE SET visible_to_teen_only = EXCLUDED.visible_to_teen_only;

-- Three events: weekly (hidden from teen_only), teen type (visible), explicit flag (visible).
INSERT INTO public.family_calendar (id, event_title, event_description, event_start, all_day, family_id, event_type, visible_to_teen_only) VALUES
  ('00000000-0000-0000-0000-0000000002e1', 'Weekly Gathering', '', '2027-01-09T18:00:00Z', false, '00000000-0000-0000-0000-0000000002f1', '00000000-0000-0000-0000-0000000002d1', false),
  ('00000000-0000-0000-0000-0000000002e2', 'Teen Night', '', '2027-01-15T18:00:00Z', false, '00000000-0000-0000-0000-0000000002f1', '00000000-0000-0000-0000-0000000002d2', false),
  ('00000000-0000-0000-0000-0000000002e3', 'Special Youth Bonfire', '', '2027-01-22T18:00:00Z', false, '00000000-0000-0000-0000-0000000002f1', '00000000-0000-0000-0000-0000000002d1', true);

INSERT INTO public.event_attendees (event_id, family_id, rsvp_status) VALUES
  ('00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002f1', 'yes'),
  ('00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002f2', 'yes'),
  ('00000000-0000-0000-0000-0000000002e2', '00000000-0000-0000-0000-0000000002f1', 'yes');

CREATE FUNCTION pg_temp.act_as(uid uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims',
    json_build_object('sub', uid, 'role', 'authenticated')::text, true);
$$;

-- Verify FMC Alert trigger is disabled.
SELECT is(
  (SELECT tgenabled::text FROM pg_trigger WHERE tgname = 'FMC Alert' AND tgrelid = 'public.family_calendar'::regclass),
  'D',
  'FMC Alert trigger is disabled on family_calendar'
);

SET LOCAL ROLE authenticated;

-- Full member sees all 3 events and both RSVPs.
SELECT pg_temp.act_as('00000000-0000-0000-0000-0000000002b1');
SELECT is(
  (SELECT count(*)::int FROM public.family_calendar WHERE id IN (
    '00000000-0000-0000-0000-0000000002e1',
    '00000000-0000-0000-0000-0000000002e2',
    '00000000-0000-0000-0000-0000000002e3'
  )),
  3,
  'full member sees all calendar events'
);
SELECT is(
  (SELECT count(*)::int FROM public.event_attendees WHERE event_id IN (
    '00000000-0000-0000-0000-0000000002e1',
    '00000000-0000-0000-0000-0000000002e2'
  )),
  3,
  'full member sees attendees for all events'
);

-- Teen-only member sees only teen-type and teen-flagged events.
SELECT pg_temp.act_as('00000000-0000-0000-0000-0000000002c1');
SELECT is(
  (SELECT array_agg(id ORDER BY id) FROM public.family_calendar WHERE id IN (
    '00000000-0000-0000-0000-0000000002e1',
    '00000000-0000-0000-0000-0000000002e2',
    '00000000-0000-0000-0000-0000000002e3'
  )),
  ARRAY[
    '00000000-0000-0000-0000-0000000002e2'::uuid,
    '00000000-0000-0000-0000-0000000002e3'::uuid
  ],
  'teen_only member sees only teen-type and teen-flagged events'
);
SELECT is(
  (SELECT count(*)::int FROM public.event_attendees WHERE event_id = '00000000-0000-0000-0000-0000000002e1'),
  0,
  'teen_only member cannot see attendees for hidden weekly event'
);
SELECT is(
  (SELECT count(*)::int FROM public.event_attendees WHERE event_id = '00000000-0000-0000-0000-0000000002e2'),
  1,
  'teen_only member sees attendees for teen event'
);

-- Teen-only member can RSVP to teen event, cannot RSVP to hidden weekly event.
SELECT lives_ok(
  $$ INSERT INTO public.event_attendees (event_id, family_id, rsvp_status)
     VALUES ('00000000-0000-0000-0000-0000000002e2', '00000000-0000-0000-0000-0000000002f2', 'yes') $$,
  'teen_only member can RSVP to teen event'
);
SELECT throws_ok(
  $$ INSERT INTO public.event_attendees (event_id, family_id, rsvp_status)
     VALUES ('00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002f2', 'yes') $$,
  '42501',
  NULL,
  'teen_only member cannot RSVP to hidden weekly event'
);

-- Teen-only member cannot delete hidden-event RSVPs even with an unfiltered DELETE.
DELETE FROM public.event_attendees;
SELECT pg_temp.act_as('00000000-0000-0000-0000-0000000002b1');
SELECT is(
  (SELECT count(*)::int FROM public.event_attendees WHERE event_id = '00000000-0000-0000-0000-0000000002e1' AND family_id = '00000000-0000-0000-0000-0000000002f2'),
  1,
  'unfiltered DELETE by teen_only member preserves hidden-event RSVP'
);
SELECT pg_temp.act_as('00000000-0000-0000-0000-0000000002c1');

-- Teen-only member cannot create a non-teen event, can create a teen event.
SELECT throws_ok(
  $$ INSERT INTO public.family_calendar (event_title, event_description, event_start, all_day, family_id, event_type, visible_to_teen_only)
     VALUES ('Sneaky Weekly', '', '2027-02-01T18:00:00Z', false, '00000000-0000-0000-0000-0000000002f2', '00000000-0000-0000-0000-0000000002d1', false) $$,
  '42501',
  NULL,
  'teen_only member cannot create a non-teen event'
);
SELECT lives_ok(
  $$ INSERT INTO public.family_calendar (event_title, event_description, event_start, all_day, family_id, event_type, visible_to_teen_only)
     VALUES ('Teen Pizza Night', '', '2027-02-05T18:00:00Z', false, '00000000-0000-0000-0000-0000000002f2', '00000000-0000-0000-0000-0000000002d2', true) $$,
  'teen_only member can create a teen event'
);

-- Non-admin cannot change their own calendar_access.
SELECT throws_ok(
  $$ UPDATE public.profiles SET calendar_access = 'all' WHERE id = '00000000-0000-0000-0000-0000000002c1' $$,
  'Only admins can change calendar access',
  'teen_only member cannot self-upgrade calendar_access'
);

-- Admin can change a member's calendar_access and sees all events.
SELECT pg_temp.act_as('00000000-0000-0000-0000-0000000002a1');
SELECT lives_ok(
  $$ UPDATE public.profiles SET calendar_access = 'all' WHERE id = '00000000-0000-0000-0000-0000000002c1' $$,
  'admin can update calendar_access'
);
SELECT is(
  (SELECT calendar_access FROM public.profiles WHERE id = '00000000-0000-0000-0000-0000000002c1'),
  'all',
  'admin calendar_access update persisted'
);

SELECT * FROM finish();
ROLLBACK;
