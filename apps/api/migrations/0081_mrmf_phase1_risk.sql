-- Migration: 0081_mrmf_phase1_risk.sql
-- Description: Phase 1 - Risk Appetite, Assessment and Tiering
--   Creates the authoritative governance ledger for:
--   - Risk appetite versions and tolerances
--   - Risk assessments with factor results
--   - Risk tier profiles and anti-dilution enforcement
-- Created: 2026-09-03
-- Dependencies: Migration 0079, 0080

BEGIN;

-- ── Risk Appetite Versions ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_risk_appetite_versions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  version_number      INTEGER     NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  thresholds          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  approved_by_body    TEXT,
  approved_at         TIMESTAMPTZ,
  approval_evidence_ref TEXT,
  effective_from      TIMESTAMPTZ NOT NULL,
  effective_until     TIMESTAMPTZ,
  review_due_at       TIMESTAMPTZ NOT NULL,
  predecessor_id      UUID        REFERENCES federis_risk_appetite_versions(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,
  publication_status  TEXT        NOT NULL DEFAULT 'DRAFT',

  CONSTRAINT risk_appetite_version_positive CHECK (version_number > 0),
  CONSTRAINT risk_appetite_effective_until CHECK (
    effective_until IS NULL OR effective_until > effective_from
  ),
  CONSTRAINT risk_appetite_publication_status CHECK (
    publication_status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED')
  ),
  CONSTRAINT risk_appetite_published_has_approval CHECK (
    publication_status <> 'PUBLISHED'
    OR (approved_by_body IS NOT NULL AND approved_at IS NOT NULL AND approval_evidence_ref IS NOT NULL)
  ),
  CONSTRAINT risk_appetite_maker_checker CHECK (
    approved_by_body IS NULL OR approved_by_body <> created_by
  )
);

ALTER TABLE federis_risk_appetite_versions
  ALTER COLUMN approved_by_body DROP NOT NULL,
  ALTER COLUMN approved_at DROP NOT NULL;
ALTER TABLE federis_risk_appetite_versions
  ADD COLUMN IF NOT EXISTS publication_status TEXT NOT NULL DEFAULT 'DRAFT';
UPDATE federis_risk_appetite_versions
SET publication_status = 'PUBLISHED'
WHERE approved_by_body IS NOT NULL
  AND approved_at IS NOT NULL
  AND approval_evidence_ref IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'risk_appetite_publication_status') THEN
    ALTER TABLE federis_risk_appetite_versions
      ADD CONSTRAINT risk_appetite_publication_status
      CHECK (publication_status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'risk_appetite_published_has_approval') THEN
    ALTER TABLE federis_risk_appetite_versions
      ADD CONSTRAINT risk_appetite_published_has_approval
      CHECK (publication_status <> 'PUBLISHED' OR (
        approved_by_body IS NOT NULL AND approved_at IS NOT NULL AND approval_evidence_ref IS NOT NULL
      ));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'risk_appetite_maker_checker') THEN
    ALTER TABLE federis_risk_appetite_versions
      ADD CONSTRAINT risk_appetite_maker_checker
      CHECK (approved_by_body IS NULL OR approved_by_body <> created_by);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_risk_appetite_tenant_effective
  ON federis_risk_appetite_versions (tenant_id, effective_from, effective_until);

ALTER TABLE federis_risk_appetite_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_risk_appetite_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS risk_appetite_rls_tenant ON federis_risk_appetite_versions;
CREATE POLICY risk_appetite_rls_tenant
  ON federis_risk_appetite_versions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_risk_appetite_versions IS
  'Board-approved model risk appetite and tolerances. thresholds contains '
  'quantitative/qualitative limits per risk category (materiality, complexity, etc.).';

CREATE OR REPLACE FUNCTION federis_reject_published_risk_appetite_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.publication_status = 'PUBLISHED' THEN
    RAISE EXCEPTION 'published risk appetite versions are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS risk_appetite_published_immutable
  ON federis_risk_appetite_versions;
CREATE TRIGGER risk_appetite_published_immutable
  BEFORE UPDATE OR DELETE ON federis_risk_appetite_versions
  FOR EACH ROW EXECUTE FUNCTION federis_reject_published_risk_appetite_mutation();

-- ── Risk Tolerance Rules ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_risk_tolerance_rules (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  appetite_version_id UUID        NOT NULL REFERENCES federis_risk_appetite_versions(id),
  rule_code           TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  factor              TEXT        NOT NULL,
  threshold_type      TEXT        NOT NULL,
  threshold_value     NUMERIC     NOT NULL,
  breach_action       TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, appetite_version_id, rule_code),
  CONSTRAINT tolerance_factor_valid CHECK (
    factor IN ('MATERIALITY', 'COMPLEXITY', 'CONSUMER_IMPACT', 
               'REGULATORY_SIGNIFICANCE', 'AUTONOMY', 'RELIANCE')
  ),
  CONSTRAINT tolerance_threshold_type_valid CHECK (
    threshold_type IN ('MAXIMUM', 'MINIMUM', 'RANGE')
  ),
  CONSTRAINT tolerance_breach_action_valid CHECK (
    breach_action IN ('ALERT', 'REVIEW', 'RESTRICT', 'SUSPEND', 'DECOMMISSION')
  )
);

ALTER TABLE federis_risk_tolerance_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_risk_tolerance_rules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tolerance_rules_rls_tenant ON federis_risk_tolerance_rules;
CREATE POLICY tolerance_rules_rls_tenant
  ON federis_risk_tolerance_rules
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_risk_tolerance_rules IS
  'Factor-specific tolerance rules within each appetite version. '
  'breach_action defines the governed response when threshold is exceeded.';

-- ── Risk Assessments ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_risk_assessments (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  assessment_number   INTEGER     NOT NULL,
  policy_version_id  UUID        NOT NULL REFERENCES federis_mrmf_framework_versions(id),
  appetite_version_id UUID        REFERENCES federis_risk_appetite_versions(id),
  calculated_tier     TEXT        NOT NULL,
  confirmed_tier       TEXT,
  confirmed_by_id    TEXT,
  confirmed_at       TIMESTAMPTZ,
  anti_dilution_applied BOOLEAN  NOT NULL DEFAULT FALSE,
  anti_dilution_reason TEXT,
  next_review_due    TIMESTAMPTZ NOT NULL,
  review_trigger      TEXT,
  assessed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  assessed_by_id     TEXT        NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version        INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, model_id, assessment_number),
  CONSTRAINT tier_valid CHECK (
    calculated_tier IN ('TIER_1_CRITICAL', 'TIER_2_HIGH', 'TIER_3_MEDIUM', 'TIER_4_LOW') AND
    (confirmed_tier IS NULL OR confirmed_tier IN ('TIER_1_CRITICAL', 'TIER_2_HIGH', 
                                                   'TIER_3_MEDIUM', 'TIER_4_LOW'))
  )
);

CREATE INDEX IF NOT EXISTS idx_assessments_tenant_model
  ON federis_risk_assessments (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_assessments_tenant_tier
  ON federis_risk_assessments (tenant_id, calculated_tier);

ALTER TABLE federis_risk_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_risk_assessments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS assessments_rls_tenant ON federis_risk_assessments;
CREATE POLICY assessments_rls_tenant
  ON federis_risk_assessments
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_risk_assessments IS
  'Immutable risk assessments with tier calculation and anti-dilution enforcement. '
  'assessments are versioned and auditable; confirmed_tier requires reviewer sign-off.';

-- ── Risk Factor Results ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_risk_factor_results (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  assessment_id       UUID        NOT NULL REFERENCES federis_risk_assessments(id),
  factor              TEXT        NOT NULL,
  score               NUMERIC     NOT NULL,
  maximum_score       NUMERIC     NOT NULL,
  weight              NUMERIC     NOT NULL DEFAULT 1.0,
  rationale           TEXT        NOT NULL,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  assessed_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  assessed_by_id      TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT factor_result_score_valid CHECK (
    score >= 0 AND score <= maximum_score
  ),
  CONSTRAINT factor_weight_positive CHECK (weight > 0)
);

CREATE INDEX IF NOT EXISTS idx_factor_results_assessment
  ON federis_risk_factor_results (assessment_id);

ALTER TABLE federis_risk_factor_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_risk_factor_results FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS factor_results_rls_tenant ON federis_risk_factor_results;
CREATE POLICY factor_results_rls_tenant
  ON federis_risk_factor_results
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_risk_factor_results IS
  'Factor-level risk scores with weights, rationale and evidence. '
  'Supports explainability of composite tier calculation.';

-- ── Risk Scenarios (Forward-Looking) ────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_risk_scenarios (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  scenario_type       TEXT        NOT NULL,
  parameters          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  affected_models    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  exposure_result     JSONB,
  compared_to_appetite TEXT,
  ran_at             TIMESTAMPTZ,
  ran_by_id          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version        INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT scenario_type_valid CHECK (
    scenario_type IN ('STRESS', 'CONCENTRATION', 'DEPENDENCY_FAILURE', 
                       'PROVIDER_FAILURE', 'CASCADE', 'CUSTOM')
  )
);

ALTER TABLE federis_risk_scenarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_risk_scenarios FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS scenarios_rls_tenant ON federis_risk_scenarios;
CREATE POLICY scenarios_rls_tenant
  ON federis_risk_scenarios
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_risk_scenarios IS
  'Forward-looking risk scenarios for stress testing and concentration analysis. '
  'exposure_result captures model-level and aggregate impact measurements.';

-- ── Risk Treatments ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_risk_treatments (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  assessment_id       UUID        NOT NULL REFERENCES federis_risk_assessments(id),
  treatment_type       TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  owner_id            TEXT        NOT NULL,
  due_date            TIMESTAMPTZ NOT NULL,
  completed_at        TIMESTAMPTZ,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  status              TEXT        NOT NULL DEFAULT 'PENDING',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT treatment_type_valid CHECK (
    treatment_type IN ('ACCEPT', 'MITIGATE', 'AVOID', 'TRANSFER', 'ENHANCE_CONTROL')
  ),
  CONSTRAINT treatment_status_valid CHECK (
    status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_treatments_tenant_assessment
  ON federis_risk_treatments (tenant_id, assessment_id);
CREATE INDEX IF NOT EXISTS idx_treatments_tenant_status
  ON federis_risk_treatments (tenant_id, status);

ALTER TABLE federis_risk_treatments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_risk_treatments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS treatments_rls_tenant ON federis_risk_treatments;
CREATE POLICY treatments_rls_tenant
  ON federis_risk_treatments
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_risk_treatments IS
  'Risk treatment decisions following assesent. Links to approvals when '
  'mitigation requires change control or exceptions.';

COMMIT;
