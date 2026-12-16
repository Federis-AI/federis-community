-- Migration: 0085_mrmf_phase2_validation.sql
-- Description: Phase 2 - Validation Domain
--   Creates tables for validation cases, scopes, methods, tests, results, findings, reports
-- Created: 2026-09-03
-- Dependencies: Migration 0079-0084

BEGIN;

-- ── Validation Case Templates ───────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_validation_templates (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  template_code       TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  model_type_filter   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  tier_filter         JSONB       NOT NULL DEFAULT '[]'::jsonb,
  use_case_filter     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  mandatory_tests     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  optional_tests      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  min_validation_duration_days INTEGER,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, template_code)
);

ALTER TABLE federis_validation_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_validation_templates FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS validation_templates_rls_tenant ON federis_validation_templates;
CREATE POLICY validation_templates_rls_tenant
  ON federis_validation_templates
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_validation_templates IS
  'Reusable validation templates with test requirements per model type/tier/use-case';

-- ── Validation Cases ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_validation_cases (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  case_ref            TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  template_id         UUID        REFERENCES federis_validation_templates(id),
  validation_purpose  TEXT        NOT NULL,
  scope_description   TEXT        NOT NULL,
  validation_method   TEXT        NOT NULL,
  assigned_validator_id TEXT      NOT NULL,
  independence_attestation_id UUID REFERENCES federis_model_passport_attestations(id),
  start_date         TIMESTAMPTZ  NOT NULL,
  target_completion_date TIMESTAMPTZ NOT NULL,
  actual_completion_date TIMESTAMPTZ,
  status             TEXT         NOT NULL DEFAULT 'PLANNED',
  status_reason      TEXT,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, case_ref),
  CONSTRAINT validation_case_status_valid CHECK (
    status IN ('PLANNED', 'IN_PROGRESS', 'FINDINGS_REVIEW', 'REPORT_DRAFTING',
               'SUBMISSION_READY', 'SUBMITTED', 'ACCEPTED', 'CONDITIONAL_ACCEPTANCE',
               'REJECTED', 'WITHDRAWN')
  ),
  CONSTRAINT validation_method_valid CHECK (
    validation_method IN ('INDEPENDENT', 'IZERD_PARTY', 'INTERNAL_INDEPENDENT',
                          'CHALLENGER_MODEL', 'BACK_TESTING', 'BENCHMARK_TESTING',
                          'PILOT_TESTING', 'DOCUMENTATION_REVIEW', 'HYBRID')
  )
);

CREATE INDEX IF NOT EXISTS idx_validation_cases_tenant_model
  ON federis_validation_cases (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_validation_cases_tenant_validator
  ON federis_validation_cases (tenant_id, assigned_validator_id);
CREATE INDEX IF NOT EXISTS idx_validation_cases_tenant_status
  ON federis_validation_cases (tenant_id, status);

ALTER TABLE federis_validation_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_validation_cases FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS validation_cases_rls_tenant ON federis_validation_cases;
CREATE POLICY validation_cases_rls_tenant
  ON federis_validation_cases
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_validation_cases IS
  'Validation cases tracking independent review, testing, and findings for models';

-- ── Validation Test Definitions ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_validation_tests (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  test_code           TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  test_category       TEXT        NOT NULL,
  test_type           TEXT        NOT NULL,
  acceptance_criteria  TEXT       NOT NULL,
  evidence_requirements JSONB     NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, test_code),
  CONSTRAINT validation_test_category_valid CHECK (
    test_category IN ('PERFORMANCE', 'FAIRNESS', 'ROBUSTNESS', 'SECURITY',
                      'INTERPRETABILITY', 'REPRODUCIBILITY', 'DATA_QUALITY',
                      'COMPLIANCE', 'OPERATIONAL', 'OTHER')
  ),
  CONSTRAINT validation_test_type_valid CHECK (
    test_type IN ('QUANTITATIVE', 'QUALITATIVE', 'AUTOMATED', 'MANUAL',
                  'STATISTICAL', 'SCENARIO_BASED', 'BENCHMARK', 'EXPERT_REVIEW')
  )
);

ALTER TABLE federis_validation_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_validation_tests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS validation_tests_rls_tenant ON federis_validation_tests;
CREATE POLICY validation_tests_rls_tenant
  ON federis_validation_tests
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_validation_tests IS
  'Catalog of validation tests with acceptance criteria and evidence requirements';

-- ── Validation Test Executions ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_validation_test_executions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  case_id             UUID        NOT NULL REFERENCES federis_validation_cases(id),
  test_id             UUID        NOT NULL REFERENCES federis_validation_tests(id),
  executed_by_id      TEXT        NOT NULL,
  execution_date      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  test_environment    TEXT        NOT NULL,
  test_data_ref       TEXT,
  test_configuration  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  raw_results         JSONB       NOT NULL DEFAULT '{}'::jsonb,
  processed_results   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  result_outcome      TEXT        NOT NULL,
  findings            JSONB       NOT NULL DEFAULT '[]'::jsonb,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT test_execution_outcome_valid CHECK (
    result_outcome IN ('PASS', 'FAIL', 'WARNING', 'INCONCLUSIVE', 'NOT_APPLICABLE')
  )
);

CREATE INDEX IF NOT EXISTS idx_test_executions_case
  ON federis_validation_test_executions (case_id);
CREATE INDEX IF NOT EXISTS idx_test_executions_tenant_case
  ON federis_validation_test_executions (tenant_id, case_id);

ALTER TABLE federis_validation_test_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_validation_test_executions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS test_executions_rls_tenant ON federis_validation_test_executions;
CREATE POLICY test_executions_rls_tenant
  ON federis_validation_test_executions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_validation_test_executions IS
  'Immutable test execution results with raw and processed data, findings and evidence';

-- ── Validation Findings ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_validation_findings (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  case_id             UUID        NOT NULL REFERENCES federis_validation_cases(id),
  test_execution_id   UUID        REFERENCES federis_validation_test_executions(id),
  finding_code        TEXT        NOT NULL,
  finding_type        TEXT        NOT NULL,
  severity            TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  impact_assessment   TEXT,
  remediation_required BOOLEAN    NOT NULL DEFAULT FALSE,
  remediation_owner   TEXT,
  remediation_due_date TIMESTAMPTZ,
  remediation_status   TEXT       NOT NULL DEFAULT 'OPEN',
  remediation_evidence JSONB      NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT validation_finding_type_valid CHECK (
    finding_type IN ('DEFICIENCY', 'OBSERVATION', 'RECOMMENDATION', 'LIMITATION', 'ROL')
  ),
  CONSTRAINT validation_finding_severity_valid CHECK (
    severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT validation_finding_remediation_status_valid CHECK (
    remediation_status IN ('OPEN', 'IN_PROGRESS', 'REMEDIATED', 'ACCEPTED_RISK',
                           'CONDITIONALLY_CLOSED', 'REJECTED')
  )
);

CREATE INDEX IF NOT EXISTS idx_validation_findings_case
  ON federis_validation_findings (case_id);
CREATE INDEX IF NOT EXISTS idx_validation_findings_tenant_case
  ON federis_validation_findings (tenant_id, case_id);

ALTER TABLE federis_validation_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_validation_findings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS validation_findings_rls_tenant ON federis_validation_findings;
CREATE POLICY validation_findings_rls_tenant
  ON federis_validation_findings
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_validation_findings IS
  'Validation findings requiring remediation with tracking and evidence';

-- ── Validation Reports ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_validation_reports (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  case_id             UUID        NOT NULL REFERENCES federis_validation_cases(id),
  report_version       INTEGER     NOT NULL,
  report_type         TEXT        NOT NULL,
  report_status       TEXT        NOT NULL DEFAULT 'DRAFT',
  executive_summary   TEXT        NOT NULL,
  methodology         TEXT        NOT NULL,
  scope_and_limitations TEXT      NOT NULL,
  key_findings        JSONB       NOT NULL DEFAULT '[]'::jsonb,
  overall_conclusion  TEXT        NOT NULL,
  recommendation      TEXT        NOT NULL,
  draft_author_id     TEXT        NOT NULL,
  draft_date          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  review_author_id    TEXT,
  review_date         TIMESTAMPTZ,
  approval_decision_id UUID       REFERENCES federis_governance_decisions(id),
  submission_date     TIMESTAMPTZ,
  submission_receipt_ref TEXT,
  retention_until     TIMESTAMPTZ,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, case_id, report_version),
  CONSTRAINT validation_report_type_valid CHECK (
    report_type IN ('VALIDATION_REPORT', 'INDEPENDENT_REVIEW', 'IERD_PARTY_ASSESSMENT',
                    'CHALLENGER_ANALYSIS', 'PERFORMANCE_CERTIFICATION')
  ),
  CONSTRAINT validation_report_status_valid CHECK (
    report_status IN ('DRAFT', 'UNDER_REVIEW', 'REVIEWED', 'APPROVED',
                      'SUBMITTED', 'ACCEPTED', 'REVISION_REQUIRED')
  )
);

CREATE INDEX IF NOT EXISTS idx_validation_reports_case
  ON federis_validation_reports (case_id);
CREATE INDEX IF NOT EXISTS idx_validation_reports_tenant_case
  ON federis_validation_reports (tenant_id, case_id);

ALTER TABLE federis_validation_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_validation_reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS validation_reports_rls_tenant ON federis_validation_reports;
CREATE POLICY validation_reports_rls_tenant
  ON federis_validation_reports
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_validation_reports IS
  'Versioned validation reports with findings, conclusions and submission tracking';

COMMIT;
