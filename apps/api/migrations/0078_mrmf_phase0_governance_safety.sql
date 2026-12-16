-- Migration: 0078_mrmf_phase0_governance_safety.sql
-- Description: Repairs the model-exception contract and makes both exception
--   approvals and consumer grievances tenant-isolated, durable governance data.
--   Grievance timelines are institution-configured controls; the RBI draft
--   guidance does not prescribe a universal 30-day SLA for this workflow.
-- Created: 2026-09-03

BEGIN;

ALTER TABLE federis_consumer_grievances
  ADD COLUMN IF NOT EXISTS sla_days INTEGER,
  ADD COLUMN IF NOT EXISTS sla_policy_ref TEXT;

UPDATE federis_consumer_grievances
SET sla_days = 30
WHERE sla_days IS NULL;

UPDATE federis_consumer_grievances
SET sla_policy_ref = 'institution-default:30-calendar-days:v1'
WHERE sla_policy_ref IS NULL;

ALTER TABLE federis_consumer_grievances
  ALTER COLUMN sla_days SET DEFAULT 30,
  ALTER COLUMN sla_days SET NOT NULL,
  ALTER COLUMN sla_policy_ref SET DEFAULT 'institution-default:30-calendar-days:v1',
  ALTER COLUMN sla_policy_ref SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fcg_sla_days_check'
  ) THEN
    ALTER TABLE federis_consumer_grievances
      ADD CONSTRAINT fcg_sla_days_check CHECK (sla_days BETWEEN 1 AND 3650);
  END IF;
END $$;

COMMENT ON TABLE federis_consumer_grievances IS
  'Consumer-protection grievances related to model-assisted decisions. '
  'The applicable response target is an institution-configured policy value, '
  'not a universal timeline asserted by the RBI draft MRM guidance.';
COMMENT ON COLUMN federis_consumer_grievances.sla_deadline_at IS
  'Immutable submission-time deadline computed from the recorded institutional SLA policy.';
COMMENT ON COLUMN federis_consumer_grievances.sla_days IS
  'Institution-configured calendar-day response target captured when the grievance is submitted.';
COMMENT ON COLUMN federis_consumer_grievances.sla_policy_ref IS
  'Versioned institution policy reference that supplied sla_days for this grievance.';

DROP POLICY IF EXISTS fcg_rls_platform_admin_bypass
  ON federis_consumer_grievances;
ALTER TABLE federis_consumer_grievances FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'federis_model_exception_approvals'
      AND column_name = 'exception_id'
  ) AND NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'federis_model_exception_approvals'
      AND column_name = 'id'
  ) THEN
    ALTER TABLE federis_model_exception_approvals RENAME COLUMN exception_id TO id;
  END IF;
END $$;

ALTER TABLE federis_model_exception_approvals
  ADD COLUMN IF NOT EXISTS tenant_id TEXT,
  ADD COLUMN IF NOT EXISTS override_value DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS compensating_controls JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS restrictions JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS owner_user_id TEXT,
  ADD COLUMN IF NOT EXISTS remediation_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_by_id TEXT,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT;

-- Migration 0049's API contract was unusable, but preserve any manually-created
-- legacy evidence fail-closed. Operators can attribute and reactivate a record
-- only through a separately reviewed data-remediation procedure.
UPDATE federis_model_exception_approvals
SET tenant_id = '__legacy_unassigned__',
    status = 'REVOKED',
    revoked_at = COALESCE(revoked_at, now()),
    revocation_reason = COALESCE(
      revocation_reason,
      'Automatically quarantined during tenant-isolation migration 0078'
    )
WHERE tenant_id IS NULL;

ALTER TABLE federis_model_exception_approvals
  ALTER COLUMN tenant_id SET NOT NULL,
  ALTER COLUMN approved_at SET DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fmea_expiry_after_approval_check'
  ) THEN
    ALTER TABLE federis_model_exception_approvals
      ADD CONSTRAINT fmea_expiry_after_approval_check
      CHECK (expires_at IS NULL OR expires_at > approved_at);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fmea_remediation_before_expiry_check'
  ) THEN
    ALTER TABLE federis_model_exception_approvals
      ADD CONSTRAINT fmea_remediation_before_expiry_check
      CHECK (
        remediation_due_at IS NULL OR expires_at IS NULL OR
        remediation_due_at <= expires_at
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_fmea_tenant_model_status
  ON federis_model_exception_approvals (tenant_id, model_id, status);
CREATE INDEX IF NOT EXISTS idx_fmea_tenant_active_expiry
  ON federis_model_exception_approvals (tenant_id, expires_at)
  WHERE status = 'ACTIVE' AND expires_at IS NOT NULL;

ALTER TABLE federis_model_exception_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_exception_approvals FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS fmea_rls_tenant_isolation
  ON federis_model_exception_approvals;
CREATE POLICY fmea_rls_tenant_isolation
  ON federis_model_exception_approvals
  AS PERMISSIVE
  FOR ALL
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON COLUMN federis_model_exception_approvals.tenant_id IS
  'Owning institution tenant. Access is transaction-scoped and enforced with RLS.';
COMMENT ON COLUMN federis_model_exception_approvals.compensating_controls IS
  'Approved controls that must remain effective while the exception is active.';
COMMENT ON COLUMN federis_model_exception_approvals.restrictions IS
  'Approved limitations on use while the exception is active.';

COMMIT;
