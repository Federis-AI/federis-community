-- Migration: 0145_mrmf_framework_review_reminders.sql
-- Description: RBI MRMF §§9-11 (MRM-002/004): the RMCB-approved framework is
--   reviewed periodically. The review scheduler reminds the approvers before
--   the approved version's review date (DUE_SOON, within the control
--   profile's lead days) and again once the date has passed (OVERDUE). Each
--   reminder is a row, written once per tenant, version, review date and
--   status, so repeated sweeps never repeat it; writing the row puts the
--   reminder in the governance outbox, which delivers it to the roles the
--   notification routing names.
--   Re-runnable.
-- Created: 2026-10-21

BEGIN;

CREATE TABLE IF NOT EXISTS federis_mrmf_framework_review_reminders (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            TEXT        NOT NULL,
  framework_version_id UUID        NOT NULL REFERENCES federis_mrmf_framework_versions(id),
  review_due_at        TIMESTAMPTZ NOT NULL,
  status               TEXT        NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by           TEXT        NOT NULL,
  row_version          INTEGER     NOT NULL DEFAULT 1,
  CONSTRAINT framework_review_reminder_status_valid CHECK (status IN ('DUE_SOON', 'OVERDUE')),
  CONSTRAINT framework_review_reminder_once UNIQUE (tenant_id, framework_version_id, review_due_at, status)
);
CREATE INDEX IF NOT EXISTS idx_framework_review_reminders_tenant
  ON federis_mrmf_framework_review_reminders (tenant_id, created_at);

ALTER TABLE federis_mrmf_framework_review_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_mrmf_framework_review_reminders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS framework_review_reminders_rls_tenant ON federis_mrmf_framework_review_reminders;
CREATE POLICY framework_review_reminders_rls_tenant ON federis_mrmf_framework_review_reminders AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMIT;
