-- Migration: federis_consumer_grievances + federis_model_exception_approvals
-- RBI Model Risk Management Guidance 2026, §25 (Consumer Grievance Redressal) and §34-35 (Exception Approvals)
-- Replaces in-memory Map in apps/api/src/routes/consumer-grievance.ts

BEGIN;

-- ── Shared trigger function: auto-update updated_at ────────────────────────

CREATE OR REPLACE FUNCTION federis_set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- ── Table: federis_consumer_grievances ─────────────────────────────────────
-- Consumer grievances relating to model-assisted decisions. The response
-- timeline is supplied by institution policy; RBI MRMF §25 does not impose a
-- universal 30-day SLA in this workflow.

CREATE TABLE IF NOT EXISTS federis_consumer_grievances (
  id                      UUID        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id               TEXT        NOT NULL,
  submitted_by_user_id    TEXT        NOT NULL,
  category                TEXT        NOT NULL
    CONSTRAINT fcg_category_check CHECK (category IN (
      'AI_DECISION_ADVERSE',
      'AI_EXPLANATION_INADEQUATE',
      'AI_OUTPUT_INCORRECT',
      'AI_BIAS_DISCRIMINATION',
      'AI_HALLUCINATION',
      'AI_DATA_PRIVACY',
      'OTHER'
    )),
  subject                 TEXT        NOT NULL,
  description             TEXT        NOT NULL,
  related_conversation_id TEXT,
  related_message_id      TEXT,
  related_request_id      TEXT,
  status                  TEXT        NOT NULL DEFAULT 'OPEN'
    CONSTRAINT fcg_status_check CHECK (status IN (
      'OPEN',
      'UNDER_REVIEW',
      'RESOLVED',
      'ESCALATED',
      'CLOSED'
    )),
  assigned_to             TEXT,
  resolution              TEXT,
  submitted_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at             TIMESTAMPTZ,
  sla_deadline_at         TIMESTAMPTZ NOT NULL,
  sla_breached            BOOLEAN     NOT NULL DEFAULT false
);

COMMENT ON TABLE federis_consumer_grievances IS
  'Consumer protection grievances for model-assisted decisions. '
  'Replaces the in-memory grievanceStore Map in apps/api/src/routes/consumer-grievance.ts. '
  'The institution-configured SLA is captured when the grievance is submitted.';

COMMENT ON COLUMN federis_consumer_grievances.sla_deadline_at IS
  'Computed at submission time from the institution-configured grievance policy.';
COMMENT ON COLUMN federis_consumer_grievances.sla_breached IS
  'Set to true by a scheduled job when now() > sla_deadline_at and status is OPEN or UNDER_REVIEW.';
COMMENT ON COLUMN federis_consumer_grievances.tenant_id IS
  'Bank/institution tenant identifier; used for row-level security isolation.';

-- Indexes for common query patterns
CREATE INDEX IF NOT EXISTS idx_fcg_tenant_id
  ON federis_consumer_grievances (tenant_id);

CREATE INDEX IF NOT EXISTS idx_fcg_status
  ON federis_consumer_grievances (status);

CREATE INDEX IF NOT EXISTS idx_fcg_submitted_at
  ON federis_consumer_grievances (submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_fcg_tenant_status
  ON federis_consumer_grievances (tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_fcg_submitted_by_user
  ON federis_consumer_grievances (submitted_by_user_id);

-- Partial index for SLA monitoring: only open grievances approaching deadline
CREATE INDEX IF NOT EXISTS idx_fcg_sla_open
  ON federis_consumer_grievances (sla_deadline_at ASC)
  WHERE status IN ('OPEN', 'UNDER_REVIEW');

-- updated_at trigger
CREATE TRIGGER trg_fcg_updated_at
  BEFORE UPDATE ON federis_consumer_grievances
  FOR EACH ROW EXECUTE FUNCTION federis_set_updated_at();

-- ── Row Level Security: tenant isolation on federis_consumer_grievances ─────

ALTER TABLE federis_consumer_grievances ENABLE ROW LEVEL SECURITY;

-- Default-deny: no access unless a policy grants it
-- (PostgreSQL superusers bypass RLS automatically; this covers app roles.)

-- Tenant isolation: app sets app.current_tenant_id on the session/transaction.
-- Applies to all DML operations by non-superuser roles.
CREATE POLICY fcg_rls_tenant_isolation
  ON federis_consumer_grievances
  AS PERMISSIVE
  FOR ALL
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- ── Table: federis_model_exception_approvals ───────────────────────────────
-- RBI §34-35: Exceptions to model risk thresholds must be formally approved,
-- documented with rationale and evidence, time-bounded, and tracked.

CREATE TABLE IF NOT EXISTS federis_model_exception_approvals (
  exception_id   UUID        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  model_id       TEXT        NOT NULL,
  exception_type TEXT        NOT NULL
    CONSTRAINT fmea_exception_type_check CHECK (exception_type IN (
      'EXPLAINABILITY_THRESHOLD',
      'RISK_TIER_OVERRIDE',
      'OVERSIGHT_APPROVAL',
      'MATERIAL_CHANGE_BYPASS',
      'OTHER'
    )),
  rationale      TEXT        NOT NULL,
  approved_by    TEXT        NOT NULL,
  approved_by_id TEXT,
  approved_at    TIMESTAMPTZ NOT NULL,
  expires_at     TIMESTAMPTZ,
  evidence_ref   TEXT,
  status         TEXT        NOT NULL DEFAULT 'ACTIVE'
    CONSTRAINT fmea_status_check CHECK (status IN (
      'ACTIVE',
      'SUPERSEDED',
      'EXPIRED',
      'REVOKED'
    )),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE federis_model_exception_approvals IS
  'RBI MRMF §34-35 — Formal exception approval records for model governance. '
  'Tracks approved deviations from explainability thresholds, risk tier classifications, '
  'oversight requirements, and material change controls.';

COMMENT ON COLUMN federis_model_exception_approvals.exception_type IS
  'EXPLAINABILITY_THRESHOLD: model falls below required XAI score; '
  'RISK_TIER_OVERRIDE: model classified at lower risk than assessment warrants; '
  'OVERSIGHT_APPROVAL: human-in-the-loop requirement waived for a period; '
  'MATERIAL_CHANGE_BYPASS: full re-validation waived for a model change; '
  'OTHER: any other formal exception.';

COMMENT ON COLUMN federis_model_exception_approvals.evidence_ref IS
  'Reference to supporting documentation: storage path, document ID, or URL.';

COMMENT ON COLUMN federis_model_exception_approvals.expires_at IS
  'NULL means the exception has no fixed expiry (must be revoked explicitly). '
  'A scheduled job should set status=EXPIRED when now() > expires_at.';

-- Indexes for common query patterns
CREATE INDEX IF NOT EXISTS idx_fmea_model_id
  ON federis_model_exception_approvals (model_id);

CREATE INDEX IF NOT EXISTS idx_fmea_status
  ON federis_model_exception_approvals (status);

CREATE INDEX IF NOT EXISTS idx_fmea_approved_at
  ON federis_model_exception_approvals (approved_at DESC);

CREATE INDEX IF NOT EXISTS idx_fmea_model_status
  ON federis_model_exception_approvals (model_id, status);

-- Partial index for expiry enforcement job: only active exceptions with an expiry date
CREATE INDEX IF NOT EXISTS idx_fmea_active_expiry
  ON federis_model_exception_approvals (expires_at ASC)
  WHERE status = 'ACTIVE' AND expires_at IS NOT NULL;

-- updated_at trigger
CREATE TRIGGER trg_fmea_updated_at
  BEFORE UPDATE ON federis_model_exception_approvals
  FOR EACH ROW EXECUTE FUNCTION federis_set_updated_at();

COMMIT;
