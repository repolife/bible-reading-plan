-- Allow 'disabled' status on matrix_accounts so admins can lock and re-enable
-- provisioned Matrix accounts without losing the profile <-> Matrix ID link.
--
-- Rollback: ensure no rows have status = 'disabled', then:
--   ALTER TABLE public.matrix_accounts DROP CONSTRAINT matrix_accounts_status_check;
--   ALTER TABLE public.matrix_accounts ADD CONSTRAINT matrix_accounts_status_check
--     CHECK (status IN ('provisioning', 'active', 'failed', 'link_pending'));

ALTER TABLE public.matrix_accounts
  DROP CONSTRAINT IF EXISTS matrix_accounts_status_check;

ALTER TABLE public.matrix_accounts
  ADD CONSTRAINT matrix_accounts_status_check
  CHECK (status IN ('provisioning', 'active', 'disabled', 'failed', 'link_pending'));
