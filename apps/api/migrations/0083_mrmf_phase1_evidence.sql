-- Migration: 0083_mrmf_phase1_evidence.sql
-- Description: Phase 1 - Evidence Objects, Links and Control Executions
--   Creates the authoritative governance ledger for:
--   - Evidence objects with content-addressable storage
--   - Evidence links to policies, models, controls
--   - Control execution records with outcomes
-- Created: 2026-09-03
-- Dependencies: Migration 0079, 0080, 0081, 0082

BEGIN;

-- ── Evidence Objects ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_evidence_objects (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  content_hash        TEXT        NOT NULL,
  content_type        TEXT        NOT NULL,
  size_bytes          BIGINT      NOT NULL,
  storage_uri         TEXT        NOT NULL,
  encryption_ref      TEXT,
  integrity_verified  BOOLEAN     NOT NULL DEFAULT FALSE,
  verified_at         TIMESTAMPTZ,
  retention_class     TEXT        NOT NULL DEFAULT 'GOVERNANCE',
  retention_until     TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, content_hash),
  CONSTRAINT retention_class_valid CHECK (
    retention_class IN ('GOVERNANCE', 'AUDIT', 'REGULATORY', 'LEGAL_HOLD', 'TEMPORARY')
  )
);

CREATE INDEX IF NOT EXISTS idx_evidence_objects_tenant_created
  ON federis_evidence_objects (tenant_id, created_at DESC);

ALTER TABLE federis_evidence_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_evidence_objects FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS evidence_objects_rls_tenant ON federis_evidence_objects;
CREATE POLICY evidence_objects_rls_tenant
  ON federis_evidence_objects
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_evidence_objects IS
  'Content-addressable evidence objects. content_hash enables deduplication '
  'and integrity verification. storage_uri points to object store.';

-- ── Evidence Links ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_evidence_links (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  evidence_id         UUID        NOT NULL REFERENCES federis_evidence_objects(id),
  link_type           TEXT        NOT NULL,
  target_type         TEXT        NOT NULL,
  target_id           UUID        NOT NULL,
  relevance_note      TEXT,
  linked_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  linked_by           TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT link_type_valid CHECK (
    link_type IN ('POLICY_APPROVAL', 'TIERING', 'VALIDATION', 'GOVERNANCE_DECISION',
                  'CONTROL_EXECUTION', 'ASSESSMENT', 'INCIDENT', 'EXCEPTION',
                  'DEPLOYMENT', 'MONITORING', 'AUDIT', 'OTHER')
  ),
  CONSTRAINT target_type_valid CHECK (
    target_type IN ('POLICY', 'MODEL', 'MODEL_VERSION', 'CONTROL', 'ASSESSMENT',
                    'DECISION', 'DEPLOYMENT', 'INCIDENT', 'EXCEPTION', 'OTHER')
  )
);

CREATE INDEX IF NOT EXISTS idx_evidence_links_tenant_evidence
  ON federis_evidence_links (tenant_id, evidence_id);
CREATE INDEX IF NOT EXISTS idx_evidence_links_tenant_target
  ON federis_evidence_links (tenant_id, target_type, target_id);

ALTER TABLE federis_evidence_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_evidence_links FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS evidence_links_rls_tenant ON federis_evidence_links;
CREATE POLICY evidence_links_rls_tenant
  ON federis_evidence_links
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_evidence_links IS
  'Links between evidence objects and governed entities. Supports tracing '
  'from any decision back to supporting evidence.';

-- ── Control Executions ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_control_executions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  control_id          UUID        NOT NULL REFERENCES federis_control_definitions(id),
  model_id            UUID        REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  execution_mode      TEXT        NOT NULL,
  scheduled_at        TIMESTAMPTZ,
  started_at         TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  outcome             TEXT        NOT NULL,
  outcome_details     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  operator_user_id    TEXT        NOT NULL,
  review_user_id      TEXT,
  review_outcome      TEXT,
  review_signature    TEXT,
  review_comments     TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT execution_mode_valid CHECK (
    execution_mode IN ('MANUAL', 'AUTOMATED', 'CONTINUOUS', 'SAMPLE')
  ),
  CONSTRAINT execution_outcome_valid CHECK (
    outcome IN ('PASS', 'FAIL', 'WARNING', 'ERROR', 'NOT_APPLICABLE', 'SKIPPED')
  ),
  CONSTRAINT review_outcome_valid CHECK (
    review_outcome IS NULL OR review_outcome IN ('APPROVED', 'REJECTED', 'ADDITIONAL_EVIDENCE')
  )
);

CREATE INDEX IF NOT EXISTS idx_control_executions_tenant_control
  ON federis_control_executions (tenant_id, control_id);
CREATE INDEX IF NOT EXISTS idx_control_executions_tenant_model
  ON federis_control_executions (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_control_executions_tenant_outcome
  ON federis_control_executions (tenant_id, outcome);

ALTER TABLE federis_control_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_control_executions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS control_executions_rls_tenant ON federis_control_executions;
CREATE POLICY control_executions_rls_tenant
  ON federis_control_executions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_control_executions IS
  'Control execution records with outcomes, evidence and optional review. '
  'Supports both automated and manual control operation.';

-- ── Control Execution Findings ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_control_execution_findings (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  execution_id        UUID        NOT NULL REFERENCES federis_control_executions(id),
  finding_type        TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  severity            TEXT        NOT NULL DEFAULT 'MEDIUM',
  remediation_required BOOLEAN    NOT NULL DEFAULT FALSE,
  remediation_owner   TEXT,
  remediation_due_at  TIMESTAMPTZ,
  remediation_action  TEXT,
  remediation_evidence_ref TEXT,
  remediation_verified  BOOLEAN DEFAULT FALSE,
  remediation_verified_at TIMESTAMPTZ,
  remediation_verified_by TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT finding_type_valid CHECK (
    finding_type IN ('DEFICIENCY', 'GAP', 'VARIANCE', 'OBSERVATION', 'RECOMMENDATION')
  ),
  CONSTRAINT finding_severity_valid CHECK (
    severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  )
);

CREATE INDEX IF NOT EXISTS idx_findings_tenant_execution
  ON federis_control_execution_findings (tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS idx_findings_tenant_remediation
  ON federis_control_execution_findings (tenant_id, remediation_required, 
                                         remediation_due_at)
  WHERE remediation_required = TRUE;

ALTER TABLE federis_control_execution_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_control_execution_findings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS findings_rls_tenant ON federis_control_execution_findings;
CREATE POLICY findings_rls_tenant
  ON federis_control_execution_findings
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_control_execution_findings IS
  'Findings from control executions requiring remediation. '
  'Tracks remediation status and verification.';

-- ── Deviation Register ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_deviation_register (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        REFERENCES federis_mrmf_models(id),
  control_id          UUID        REFERENCES federis_control_definitions(id),
  deviation_type      TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  severity            TEXT        NOT NULL,
  detected_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  detection_source    TEXT        NOT NULL,
  root_cause          TEXT,
  containment_actions JSONB       NOT NULL DEFAULT '[]'::jsonb,
  corrective_actions  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  owner_id            TEXT        NOT NULL,
  resolution_target_date TIMESTAMPTZ NOT NULL,
  resolved_at        TIMESTAMPTZ,
  resolution_evidence JSONB,
  status              TEXT        NOT NULL DEFAULT 'OPEN',
  exception_approval_id UUID      REFERENCES federis_model_exception_approvals(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT deviation_type_valid CHECK (
    deviation_type IN ('CONTROL_GAPS', 'OPERATIONAL_FAILURE', 'PERFORMANCE_DEGRADATION',
                       'DRIFT_DETECTED', 'MISSING_EVIDENCE', 'POLICY_VIOLATION', 'OTHER')
  ),
  CONSTRAINT deviation_severity_valid CHECK (
    severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT deviation_status_valid CHECK (
    status IN ('OPEN', 'IN_PROGRESS', 'CONTAINED', 'RESOLVED', 'CLOSED', 'EXCEPTION_APPROVED')
  )
);

CREATE INDEX IF NOT EXISTS idx_deviations_tenant_model
  ON federis_deviation_register (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_deviations_tenant_status
  ON federis_deviation_register (tenant_id, status);

ALTER TABLE federis_deviation_register ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_deviation_register FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS deviations_rls_tenant ON federis_deviation_register;
CREATE POLICY deviations_rls_tenant
  ON federis_deviation_register
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_deviation_register IS
  'Register of deviations from policy, control gaps, operational failures '
  'and drift. Links to exception approvals where deviations are authorized.';

COMMIT;
