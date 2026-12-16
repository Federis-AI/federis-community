-- Migration: 0086_mrmf_phase2_approval.sql
-- Description: Phase 2 - Approval Domain
--   Creates tables for release approvals, conditions, authority routing, admission gates
-- Created: 2026-09-03
-- Dependencies: Migration 0085

BEGIN;

-- ── Approval Authority Routing ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_approval_routing_rules (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  authority_matrix_version_id UUID NOT NULL REFERENCES federis_authority_matrix_versions(id),
  decision_type       TEXT        NOT NULL,
  model_type_filter   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  tier_filter         JSONB       NOT NULL DEFAULT '[]'::jsonb,
  use_case_filter     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  risk_filter         JSONB       NOT NULL DEFAULT '[]'::jsonb,
  required_approvals  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  escalation_path     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  sla_days           INTEGER     NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT approval_routing_decision_type_valid CHECK (
    decision_type IN ('INITIAL_APPROVAL', 'REAPPROVAL', 'TIER_CHANGE',
                      'USE_CASE_CHANGE', 'EXCEPTION_APPROVAL', 'CHANGE_APPROVAL',
                      'DECOMMISSIONING', 'REACTIVATION')
  )
);

ALTER TABLE federis_approval_routing_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_approval_routing_rules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS approval_routing_rls_tenant ON federis_approval_routing_rules;
CREATE POLICY approval_routing_rls_tenant
  ON federis_approval_routing_rules
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_approval_routing_rules IS
  'Rules governing approval routing, required approvers, escalation paths and SLAs';

-- ── Approval Requests ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_approval_requests (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  request_ref        TEXT         NOT NULL,
  request_type       TEXT         NOT NULL,
  model_id           UUID         NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id   UUID         REFERENCES federis_model_versions(version_id),
  use_case_id        UUID         REFERENCES federis_model_use_cases(id),
  risk_assessment_id UUID         REFERENCES federis_risk_assessments(id),
  validation_case_id UUID         REFERENCES federis_validation_cases(id),
  change_request_id  UUID,
  requested_by_id    TEXT         NOT NULL,
  request_date       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  request_justification TEXT      NOT NULL,
  current_state      TEXT         NOT NULL DEFAULT 'SUBMITTED',
  authority_snapshot JSONB        NOT NULL DEFAULT '{}'::jsonb,
  approval_sla_date  TIMESTAMPTZ  NOT NULL,
  decision_id        UUID         REFERENCES federis_governance_decisions(id),
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, request_ref),
  CONSTRAINT approval_request_type_valid CHECK (
    request_type IN ('INITIAL_APPROVAL', 'REAPPROVAL', 'TIER_CHANGE',
                     'USE_CASE_CHANGE', 'EXCEPTION_APPROVAL', 'CHANGE_APPROVAL',
                     'DECOMMISSIONING', 'REACTIVATION', 'MATERIAL_CHANGE')
  ),
  CONSTRAINT approval_request_state_valid CHECK (
    current_state IN ('SUBMITTED', 'ROUTING', 'PENDING_APPROVAL', 'UNDER_REVIEW',
                      'CONDITIONALLY_APPROVED', 'APPROVED', 'REJECTED',
                      'WITHDRAWN', 'EXPIRED', 'ESCALATED')
  )
);

CREATE INDEX IF NOT EXISTS idx_approval_requests_tenant_model
  ON federis_approval_requests (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_approval_requests_tenant_status
  ON federis_approval_requests (tenant_id, current_state);

ALTER TABLE federis_approval_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_approval_requests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS approval_requests_rls_tenant ON federis_approval_requests;
CREATE POLICY approval_requests_rls_tenant
  ON federis_approval_requests
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_approval_requests IS
  'Approval requests with routing, SLAs and snapshot of authority/governance state';

-- ── Approval Steps ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_approval_steps (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  request_id          UUID        NOT NULL REFERENCES federis_approval_requests(id),
  step_number         INTEGER     NOT NULL,
  step_type           TEXT        NOT NULL,
  required_role       TEXT        NOT NULL,
  assigned_to_id      TEXT,
  assignment_date     TIMESTAMPTZ,
  due_date            TIMESTAMPTZ NOT NULL,
  review_date         TIMESTAMPTZ,
  review_outcome      TEXT,
  review_comments     TEXT,
  conditions          JSONB       NOT NULL DEFAULT '[]'::jsonb,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(request_id, step_number),
  CONSTRAINT approval_step_type_valid CHECK (
    step_type IN ('REVIEW', 'APPROVAL', 'ENDORSEMENT', 'ESCALATION', 'DELEGATION')
  ),
  CONSTRAINT approval_step_outcome_valid CHECK (
    review_outcome IS NULL OR review_outcome IN ('APPROVED', 'REJECTED',
                                                   'CONDITIONALLY_APPROVED',
                                                   'ESCALATED', 'DELEGATED')
  )
);

CREATE INDEX IF NOT EXISTS idx_approval_steps_request
  ON federis_approval_steps (request_id);
CREATE INDEX IF NOT EXISTS idx_approval_steps_tenant_assigned
  ON federis_approval_steps (tenant_id, assigned_to_id);

ALTER TABLE federis_approval_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_approval_steps FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS approval_steps_rls_tenant ON federis_approval_steps;
CREATE POLICY approval_steps_rls_tenant
  ON federis_approval_steps
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_approval_steps IS
  'Sequential approval steps tracking assignments, outcomes and conditions';

-- ── Approval Conditions ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_approval_conditions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  request_id          UUID        REFERENCES federis_approval_requests(id),
  condition_type      TEXT        NOT NULL,
  condition_text      TEXT        NOT NULL,
  imposed_by_step_id  UUID        REFERENCES federis_approval_steps(id),
  imposed_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  fulfuilment_required BOOLEAN   NOT NULL DEFAULT TRUE,
  fulfilled_at        TIMESTAMPTZ,
  fulfilled_by_id     TEXT,
  fulfilment_evidence  JSONB      NOT NULL DEFAULT '[]'::jsonb,
  verification_status  TEXT       NOT NULL DEFAULT 'PENDING',
  status              TEXT        NOT NULL DEFAULT 'ACTIVE',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT approval_condition_type_valid CHECK (
    condition_type IN ('MONITORING_ENHANCEMENT', 'USAGE_RESTRICTION', 'DOCUMENTATION',
                       'TRAINING', 'COMPENSATING_CONTROL', 'RMITIGATION_ACTION',
                       'PERIODIC_REVIEW', 'EXCEPTION_LIMITATION', 'OTHER')
  ),
  CONSTRAINT approval_condition_verification_valid CHECK (
    verification_status IN ('PENDING', 'VERIFIED', 'FAILED', 'WAIVED')
  ),
  CONSTRAINT approval_condition_status_valid CHECK (
    status IN ('ACTIVE', 'FULFILLED', 'WAIVED', 'EXPIRED', 'VIOLATED')
  )
);

CREATE INDEX IF NOT EXISTS idx_approval_conditions_request
  ON federis_approval_conditions (request_id);
CREATE INDEX IF NOT EXISTS idx_approval_conditions_tenant_status
  ON federis_approval_conditions (tenant_id, status);

ALTER TABLE federis_approval_conditions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_approval_conditions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS approval_conditions_rls_tenant ON federis_approval_conditions;
CREATE POLICY approval_conditions_rls_tenant
  ON federis_approval_conditions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_approval_conditions IS
  'Approval conditions with fulfilment tracking and verification';

-- ── Admission Snapshots ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_admission_snapshots (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        NOT NULL REFERENCES federis_model_versions(version_id),
  use_case_id         UUID        REFERENCES federis_model_use_cases(id),
  deployment_id       UUID        REFERENCES federis_governed_deployments(id),
  snapshot_date       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  framework_version_id UUID       NOT NULL REFERENCES federis_mrmf_framework_versions(id),
  control_profile_id  UUID        REFERENCES federis_control_profiles(id),
  risk_assessment_id  UUID        REFERENCES federis_risk_assessments(id),
  validation_report_id UUID       REFERENCES federis_validation_reports(id),
  exception_approval_id UUID      REFERENCES federis_model_exception_approvals(id),
  policy_version_id   UUID        REFERENCES federis_mrmf_framework_versions(id),
  decision_id         UUID        REFERENCES federis_governance_decisions(id),
  admission_result    TEXT        NOT NULL,
  admission_rationale TEXT        NOT NULL,
  conditions_applied  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  restrictions        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  evidence_snapshot    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  valid_from          TIMESTAMPTZ  NOT NULL,
  valid_until         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT admission_result_valid CHECK (
    admission_result IN ('ALLOW', 'ALLOW_WITH_CONDITIONS', 'REQUIRE_HUMAN_REVIEW',
                         'DENY', 'CONTAIN')
  )
);

CREATE INDEX IF NOT EXISTS idx_admission_snapshots_tenant_model
  ON federis_admission_snapshots (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_admission_snapshots_tenant_version
  ON federis_admission_snapshots (tenant_id, model_version_id);

ALTER TABLE federis_admission_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_admission_snapshots FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admission_snapshots_rls_tenant ON federis_admission_snapshots;
CREATE POLICY admission_snapshots_rls_tenant
  ON federis_admission_snapshots
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_admission_snapshots IS
  'Immutable admission decision snapshots with complete governance state '
  'for runtime enforcement and audit replay';

COMMIT;
