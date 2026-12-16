-- Migration: 0082_mrmf_phase1_governance.sql
-- Description: Phase 1 - Governance, Accountability and Segregation of Duties
--   Creates the authoritative governance ledger for:
--   - Role assignments with authority matrix
--   - Governance decisions with signatures
--   - Committee cases and attestations
-- Created: 2026-09-03
-- Dependencies: Migration 0079, 0080, 0081

BEGIN;

-- ── Role Assignments ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_role_assignments (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  user_id             TEXT        NOT NULL,
  role_code           TEXT        NOT NULL,
  model_id            UUID        REFERENCES federis_mrmf_models(id),
  assigned_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  assigned_by_id      TEXT        NOT NULL,
  effective_from      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  effective_until     TIMESTAMPTZ,
  predecessor_id      UUID        REFERENCES federis_role_assignments(id),
  succession_note     TEXT,
  handover_evidence_ref TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, user_id, role_code, model_id)
);

CREATE INDEX IF NOT EXISTS idx_role_assignments_tenant_user
  ON federis_role_assignments (tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_role_assignments_tenant_model
  ON federis_role_assignments (tenant_id, model_id);

ALTER TABLE federis_role_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_role_assignments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS role_assignments_rls_tenant ON federis_role_assignments;
CREATE POLICY role_assignments_rls_tenant
  ON federis_role_assignments
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_role_assignments IS
  'Lifecycle role assignments (owner, developer, validator, approver). '
  'Supports succession tracking and handover evidence for transitions.';

-- ── Authority Matrix Versions ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_authority_matrix_versions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  version_number      INTEGER     NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  matrix              JSONB       NOT NULL DEFAULT '{}'::jsonb,
  approved_at         TIMESTAMPTZ NOT NULL,
  approved_by_body   TEXT        NOT NULL,
  approval_evidence_ref TEXT,
  effective_from      TIMESTAMPTZ NOT NULL,
  effective_until     TIMESTAMPTZ,
  predecessor_id      UUID        REFERENCES federis_authority_matrix_versions(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT authority_version_positive CHECK (version_number > 0)
);

ALTER TABLE federis_authority_matrix_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_authority_matrix_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS authority_matrix_rls_tenant ON federis_authority_matrix_versions;
CREATE POLICY authority_matrix_rls_tenant
  ON federis_authority_matrix_versions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_authority_matrix_versions IS
  'Authority matrix defining approval routing by tier, model type and risk. '
  'matrix maps decision types to required authority levels and bodies.';

-- ── Segregation of Duties Checks ───────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_sod_checks (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  user_id             TEXT        NOT NULL,
  role_a              TEXT        NOT NULL,
  role_b              TEXT        NOT NULL,
  conflict_detected   BOOLEAN     NOT NULL,
  conflict_type       TEXT,
  resolution_path     TEXT,
  exception_approved   UUID        REFERENCES federis_model_exception_approvals(id),
  checked_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checked_by          TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT conflict_type_valid CHECK (
    conflict_type IN ('SELF_VALIDATION', 'SELF_APPROVAL', 'ROLE_ACCUMULATION', 
                       'REPORTING_LINE_VIOLATION', 'OTHER')
  )
);

CREATE INDEX IF NOT EXISTS idx_sod_checks_tenant_model
  ON federis_sod_checks (tenant_id, model_id);

ALTER TABLE federis_sod_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_sod_checks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sod_checks_rls_tenant ON federis_sod_checks;
CREATE POLICY sod_checks_rls_tenant
  ON federis_sod_checks
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_sod_checks IS
  'Segregation of duties enforcement. Records conflicts between roles '
  '(e.g. owner + validator) and any approved exceptions.';

-- ── Governance Decisions ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_governance_decisions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  decision_type       TEXT        NOT NULL,
  outcome             TEXT        NOT NULL,
  rationale           TEXT        NOT NULL,
  conditions          JSONB       NOT NULL DEFAULT '[]'::jsonb,
  authority_level     TEXT        NOT NULL,
  authority_matrix_version_id UUID REFERENCES federis_authority_matrix_versions(id),
  policy_version_id  UUID        REFERENCES federis_mrmf_framework_versions(id),
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  signed_by_id       TEXT        NOT NULL,
  signed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  signature_digest   TEXT        NOT NULL,
  predecessor_id      UUID        REFERENCES federis_governance_decisions(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version        INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT decision_type_valid CHECK (
    decision_type IN ('APPROVAL', 'REJECTION', 'EXCEPTION', 'SUSPENSION', 
                       'REACTIVATION', 'DECOMMISSIONING', 'ROLE_ASSIGNMENT',
                       'POLICY_CHANGE', 'TIER_CONFIRMATION')
  ),
  CONSTRAINT decision_outcome_valid CHECK (
    outcome IN ('GRANTED', 'DENIED', 'CONDITIONAL', 'PENDING', 'SUPERSEDED')
  )
);

CREATE INDEX IF NOT EXISTS idx_decisions_tenant_model
  ON federis_governance_decisions (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_decisions_tenant_type
  ON federis_governance_decisions (tenant_id, decision_type);

ALTER TABLE federis_governance_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governance_decisions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS decisions_rls_tenant ON federis_governance_decisions;
CREATE POLICY decisions_rls_tenant
  ON federis_governance_decisions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_governance_decisions IS
  'Immutable governance decisions with cryptographic signatures. '
  'Each decision references exact policy version and required evidence.';

-- ── Committee Cases (RMCB) ─────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_committee_cases (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  meeting_ref         TEXT        NOT NULL,
  meeting_date        TIMESTAMPTZ NOT NULL,
  agenda_item         TEXT        NOT NULL,
  model_id            UUID        REFERENCES federis_mrmf_models(id),
  case_type           TEXT        NOT NULL,
  discussion_summary  TEXT,
  decision_id         UUID        REFERENCES federis_governance_decisions(id),
  actions_required    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  follow_up_due_at    TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT committee_case_type_valid CHECK (
    case_type IN ('TIER_REVIEW', 'HIGH_RISK_APPROVAL', 'EXCEPTION_APPROVAL',
                  'BREACH_REVIEW', 'POLICY_CHANGE', 'ANNUAL_REVIEW', 
                  'VENDOR_OVERSIGHT', 'OTHER')
  )
);

CREATE INDEX IF NOT EXISTS idx_committee_cases_tenant_meeting
  ON federis_committee_cases (tenant_id, meeting_date);

ALTER TABLE federis_committee_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_committee_cases FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS committee_cases_rls_tenant ON federis_committee_cases;
CREATE POLICY committee_cases_rls_tenant
  ON federis_committee_cases
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_committee_cases IS
  'RMCB committee case minutes with decisions and required follow-ups. '
  'Links to governance_decisions for decision evidence.';

-- ── Management Attestations ────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_management_attestations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  attestation_type    TEXT        NOT NULL,
  attested_by_user_id TEXT        NOT NULL,
  attested_by_name   TEXT        NOT NULL,
  attestation_period_start TIMESTAMPTZ NOT NULL,
  attestation_period_end TIMESTAMPTZ NOT NULL,
  statement           TEXT        NOT NULL,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  signed_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  signature_digest   TEXT        NOT NULL,
  expires_at         TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version        INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT attestation_type_valid CHECK (
    attestation_type IN ('INVENTORY_COMPLETENESS', 'TIERING_OPERATION', 
                          'POLICY_REVIEW', 'RESOURCE_ADEQUACY', 'OTHER')
  )
);

CREATE INDEX IF NOT EXISTS idx_attestations_tenant_period
  ON federis_management_attestations (tenant_id, attestation_period_start, 
                                      attestation_period_end);

ALTER TABLE federis_management_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_management_attestations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS attestations_rls_tenant ON federis_management_attestations;
CREATE POLICY attestations_rls_tenant
  ON federis_management_attestations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_management_attestations IS
  'Annual senior management attestations covering inventory maintenance, '
  'tiering operation, policy review and resource adequacy.';

COMMIT;
