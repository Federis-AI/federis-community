-- Migration: 0092_mrmf_phase5_ai_assurance.sql
-- Description: Phase 5 - AI Assurance Passport and Evaluation
--   Creates tables for AI passport, fairness, explainability, red-team, robustness
-- Created: 2026-09-03
-- Dependencies: Migration 0091

BEGIN;

-- ── AI Passport ──────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_ai_passports (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  passport_version    INTEGER     NOT NULL,
  passport_status     TEXT        NOT NULL DEFAULT 'DRAFT',
  intended_use_description TEXT    NOT NULL,
  limitations         TEXT        NOT NULL,
  prohibited_uses     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  training_data_description JSONB  NOT NULL DEFAULT '{}'::jsonb,
  methodology_summary TEXT        NOT NULL,
  performance_characteristics JSONB NOT NULL DEFAULT '{}'::jsonb,
  bias_mitigation_measures JSONB  NOT NULL DEFAULT '[]'::jsonb,
  explainability_methods JSONB    NOT NULL DEFAULT '[]'::jsonb,
  human_oversight_requirements JSONB NOT NULL DEFAULT '{}'::jsonb,
  consumer_disclosure_required BOOLEAN NOT NULL DEFAULT FALSE,
  consumer_disclosure_text TEXT,
  last_review_date   TIMESTAMPTZ,
  next_review_date   TIMESTAMPTZ NOT NULL,
  approved_by_id     TEXT,
  approved_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, model_id, passport_version),
  CONSTRAINT ai_passport_status_valid CHECK (
    passport_status IN ('DRAFT', 'UNDER_REVIEW', 'APPROVED', 'REVISION_REQUIRED',
                         'PUBLISHED', 'ARCHIVED')
  )
);

CREATE INDEX IF NOT EXISTS idx_ai_passports_tenant_model
  ON federis_ai_passports (tenant_id, model_id);

ALTER TABLE federis_ai_passports ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_ai_passports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_passports_rls_tenant ON federis_ai_passports;
CREATE POLICY ai_passports_rls_tenant
  ON federis_ai_passports
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_ai_passports IS
  'AI passport documents describing intended use, limitations, methodology, '
  'bias mitigation and human oversight requirements';

-- ── Fairness Evaluations ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_fairness_evaluations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  evaluation_type     TEXT        NOT NULL,
  evaluation_date     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  evaluator_id        TEXT        NOT NULL,
  protected_attributes JSONB      NOT NULL DEFAULT '[]'::jsonb,
  fairness_metrics    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  thresholds_applied JSONB        NOT NULL DEFAULT '{}'::jsonb,
  results_by_group    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  overall_assessment  TEXT        NOT NULL,
  disparities_identified JSONB     NOT NULL DEFAULT '[]'::jsonb,
  bias_detected      BOOLEAN     NOT NULL DEFAULT FALSE,
  mitigation_required BOOLEAN     NOT NULL DEFAULT FALSE,
  mitigation_measures JSONB       NOT NULL DEFAULT '[]'::jsonb,
  test_data_ref      TEXT,
  evaluation_environment TEXT,
  evidence_refs      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  CONSTRAINT fairness_evaluation_type_valid CHECK (
    evaluation_type IN ('DISPARATE_IMPACT', 'STATISTICAL_PARITY', 'EQUAL_OPPORTUNITY',
                         'EQUALIZED_ODDS', 'CALIBRATION', 'INDIVIDUAL_FAIRNESS',
                         'COUNTERFACTUAL', 'MIXED', 'CUSTOM')
  ),
  CONSTRAINT fairness_assessment_valid CHECK (
    overall_assessment IN ('SATISFACTORY', 'ACCEPTABLE_WITH_CONDITIONS',
                           'NEEDS_IMPROVEMENT', 'UNACCEPTABLE')
  )
);

CREATE INDEX IF NOT EXISTS idx_fairness_evaluations_tenant_model
  ON federis_fairness_evaluations (tenant_id, model_id);

ALTER TABLE federis_fairness_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_fairness_evaluations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS fairness_evaluations_rls_tenant ON federis_fairness_evaluations;
CREATE POLICY fairness_evaluations_rls_tenant
  ON federis_fairness_evaluations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_fairness_evaluations IS
  'Fairness evaluations across protected attributes with metrics, disparities, '
  'bias detection and mitigation measures';

-- ── Explainability Evaluations ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_explainability_evaluations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  evaluation_date     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  evaluator_id        TEXT        NOT NULL,
  explainability_requirements JSONB NOT NULL DEFAULT '{}'::jsonb,
  methods_applied    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  explainability_results JSONB   NOT NULL DEFAULT '{}'::jsonb,
  interpretability_score NUMERIC,
  clarity_assessment  TEXT,
  user_understanding_tested BOOLEAN NOT NULL DEFAULT FALSE,
  user_study_results  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  recommendations    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  use_case_requirements_met BOOLEAN,
  evidence_refs      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  CONSTRAINT explainability_clarity_valid CHECK (
    clarity_assessment IS NULL OR clarity_assessment IN ('EXCELLENT', 'GOOD',
                                                           'ACCEPTABLE', 'POOR',
                                                           'INADEQUATE')
  )
);

CREATE INDEX IF NOT EXISTS idx_explainability_evaluations_tenant_model
  ON federis_explainability_evaluations (tenant_id, model_id);

ALTER TABLE federis_explainability_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_explainability_evaluations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS explainability_evaluations_rls_tenant ON federis_explainability_evaluations;
CREATE POLICY explainability_evaluations_rls_tenant
  ON federis_explainability_evaluations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_explainability_evaluations IS
  'Explainability evaluations with methods applied, interpretability scores and '
  'user understanding assessment';

-- ── Red Team Evaluations ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_red_team_evaluations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  evaluation_date     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  team_lead_id        TEXT        NOT NULL,
  team_composition    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  evaluation_scope    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  attack_scenarios    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  vulnerabilities_found JSONB      NOT NULL DEFAULT '[]'::jsonb,
  successful_attacks  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  failed_defenses     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  severity_distribution JSONB    NOT NULL DEFAULT '{}'::jsonb,
  overall_risk_level  TEXT        NOT NULL,
  remediation_required BOOLEAN    NOT NULL DEFAULT FALSE,
  remediation_priorities JSONB    NOT NULL DEFAULT '[]'::jsonb,
  retest_required     BOOLEAN     NOT NULL DEFAULT FALSE,
  retest_date         TIMESTAMPTZ,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT red_team_risk_level_valid CHECK (
    overall_risk_level IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
  )
);

CREATE INDEX IF NOT EXISTS idx_red_team_evaluations_tenant_model
  ON federis_red_team_evaluations (tenant_id, model_id);

ALTER TABLE federis_red_team_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_red_team_evaluations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS red_team_evaluations_rls_tenant ON federis_red_team_evaluations;
CREATE POLICY red_team_evaluations_rls_tenant
  ON federis_red_team_evaluations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_red_team_evaluations IS
  'Red team adversarial evaluations with attack scenarios, vulnerabilities, '
  'successful attacks and remediation priorities';

-- ── Hallucination Evaluations ────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_hallucination_evaluations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  evaluation_date     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  evaluator_id        TEXT        NOT NULL,
  test_scenarios      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  sample_size        BIGINT       NOT NULL,
  hallucination_rate  NUMERIC      NOT NULL,
  hallucination_types JSONB       NOT NULL DEFAULT '{}'::jsonb,
  severity_distribution JSONB     NOT NULL DEFAULT '{}'::jsonb,
  ground_truth_accuracy NUMERIC,
  factuality_score   NUMERIC,
  coherence_score    NUMERIC,
  overall_assessment  TEXT        NOT NULL,
  mitigation_measures JSONB       NOT NULL DEFAULT '[]'::jsonb,
  monitoring_required BOOLEAN      NOT NULL DEFAULT FALSE,
  evidence_refs      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  CONSTRAINT hallucination_assessment_valid CHECK (
    overall_assessment IN ('SATISFACTORY', 'ACCEPTABLE_WITH_MONITORING',
                           'NEEDS_MITIGATION', 'UNACCEPTABLE')
  )
);

CREATE INDEX IF NOT EXISTS idx_hallucination_evaluations_tenant_model
  ON federis_hallucination_evaluations (tenant_id, model_id);

ALTER TABLE federis_hallucination_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_hallucination_evaluations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hallucination_evaluations_rls_tenant ON federis_hallucination_evaluations;
CREATE POLICY hallucination_evaluations_rls_tenant
  ON federis_hallucination_evaluations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_hallucination_evaluations IS
  'Hallucination evaluations for generative models with rates, types and mitigation';

-- ── Robustness Evaluations ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_robustness_evaluations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  evaluation_date     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  evaluator_id        TEXT        NOT NULL,
  evaluation_type    TEXT        NOT NULL,
  test_suite         JSONB        NOT NULL DEFAULT '[]'::jsonb,
  perturbation_methods JSONB      NOT NULL DEFAULT '[]'::jsonb,
  attack_methods      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  robustness_scores   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  vulnerability_profile JSONB     NOT NULL DEFAULT '{}'::jsonb,
  out_of_scope_behavior JSONB      NOT NULL DEFAULT '{}'::jsonb,
  overall_robustness_score NUMERIC,
  failure_modes      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  recommendations    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  evidence_refs      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  CONSTRAINT robustness_evaluation_type_valid CHECK (
    evaluation_type IN ('ADVERSARIAL', 'PERTURBATION', 'OUT_OF_DISTRIBUTION',
                         'EDGE_CASE', 'STRESS_TEST', 'MIXED')
  )
);

CREATE INDEX IF NOT EXISTS idx_robustness_evaluations_tenant_model
  ON federis_robustness_evaluations (tenant_id, model_id);

ALTER TABLE federis_robustness_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_robustness_evaluations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS robustness_evaluations_rls_tenant ON federis_robustness_evaluations;
CREATE POLICY robustness_evaluations_rls_tenant
  ON federis_robustness_evaluations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_robustness_evaluations IS
  'Robustness evaluations with adversarial attacks, perturbations, and failure modes';

-- ── Variability Evaluations ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_variability_evaluations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  evaluation_date     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  evaluator_id        TEXT        NOT NULL,
  variability_type    TEXT        NOT NULL,
  test_runs          BIGINT       NOT NULL,
  input_variations    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  output_variability  JSONB        NOT NULL DEFAULT '{}'::jsonb,
  statistical_measures JSONB      NOT NULL DEFAULT '{}'::jsonb,
  spurious_correlations_detected JSONB NOT NULL DEFAULT '[]'::jsonb,
  stability_score     NUMERIC,
  reproducibility_score NUMERIC,
  acceptable_threshold NUMERIC,
  passes_threshold    BOOLEAN     NOT NULL,
  investigation_required BOOLEAN  NOT NULL DEFAULT FALSE,
  findings           JSONB        NOT NULL DEFAULT '[]'::jsonb,
  evidence_refs      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  CONSTRAINT variability_type_valid CHECK (
    variability_type IN ('STOCHASTIC', 'INPUT_SENSITIVITY', 'TEMPORAL',
                         'PARAMETER_VARIATION', 'INITIALIZATION',
                         'SPURIOUS_CORRELATION', 'MIXED')
  )
);

CREATE INDEX IF NOT EXISTS idx_variability_evaluations_tenant_model
  ON federis_variability_evaluations (tenant_id, model_id);

ALTER TABLE federis_variability_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_variability_evaluations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS variability_evaluations_rls_tenant ON federis_variability_evaluations;
CREATE POLICY variability_evaluations_rls_tenant
  ON federis_variability_evaluations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_variability_evaluations IS
  'Variability evaluations checking stochastic behavior, input sensitivity and '
  'spurious correlations';

COMMIT;
