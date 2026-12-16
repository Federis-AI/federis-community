-- Migration: 0132_mrmf_oversight_effectiveness.sql
-- Description: Enterprise model risk, consumer outcomes and oversight
--   effectiveness (RBI MRMF §§11-12, 25, 59-63, finding F12).
--   * federis_enterprise_risk_breaches: an exposure (models per tier, per
--     provider, per shared dependency) above the published risk appetite,
--     opened once while it lasts and resolved when it ends.
--   * federis_oversight_near_misses: errors a human caught before they
--     reached a customer.
--   * review case type OUTPUT_SAMPLE: answers sampled for after-the-fact
--     human review (HIGH/CRITICAL, the tier's outputReviewSamplingRate).
--   * the robustness assurance control can be waived by an exception.
--   * grievances move OPEN -> UNDER_REVIEW -> INVESTIGATING ->
--     REMEDY_APPLIED -> RESOLVED -> CLOSED (or ESCALATED), record the remedy,
--     and are flagged when they are part of a systemic trend.
-- Created: 2026-10-19
-- Dependencies: Migrations 0049, 0080, 0093, 0094

BEGIN;

CREATE TABLE IF NOT EXISTS federis_enterprise_risk_breaches (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT        NOT NULL,
  metric          TEXT        NOT NULL,
  subject_key     TEXT        NOT NULL,
  limit_value     NUMERIC     NOT NULL,
  observed_value  NUMERIC     NOT NULL,
  detected_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status          TEXT        NOT NULL DEFAULT 'OPEN',
  resolved_at     TIMESTAMPTZ,
  CONSTRAINT enterprise_risk_breach_metric_valid CHECK (metric IN ('MODELS_BY_TIER', 'MODELS_PER_PROVIDER', 'MODELS_PER_DEPENDENCY')),
  CONSTRAINT enterprise_risk_breach_status_valid CHECK (status IN ('OPEN', 'RESOLVED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_enterprise_risk_breaches_open
  ON federis_enterprise_risk_breaches (tenant_id, metric, subject_key) WHERE status = 'OPEN';
ALTER TABLE federis_enterprise_risk_breaches ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_enterprise_risk_breaches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS enterprise_risk_breaches_rls_tenant ON federis_enterprise_risk_breaches;
CREATE POLICY enterprise_risk_breaches_rls_tenant ON federis_enterprise_risk_breaches AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

CREATE TABLE IF NOT EXISTS federis_oversight_near_misses (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       TEXT        NOT NULL,
  model_id        UUID        REFERENCES federis_mrmf_models(id),
  request_id      TEXT,
  category        TEXT        NOT NULL,
  severity        TEXT        NOT NULL,
  description     TEXT        NOT NULL,
  caught_by_id    TEXT        NOT NULL,
  detected_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT near_miss_category_valid CHECK (category IN ('INCORRECT_OUTPUT', 'BIASED_OUTPUT', 'POLICY_VIOLATION', 'DATA_LEAK', 'UNSAFE_ACTION', 'OTHER')),
  CONSTRAINT near_miss_severity_valid CHECK (severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW'))
);
CREATE INDEX IF NOT EXISTS idx_near_misses_tenant_detected ON federis_oversight_near_misses (tenant_id, detected_at);
ALTER TABLE federis_oversight_near_misses ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_oversight_near_misses FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS near_misses_rls_tenant ON federis_oversight_near_misses;
CREATE POLICY near_misses_rls_tenant ON federis_oversight_near_misses AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

ALTER TABLE federis_review_cases DROP CONSTRAINT IF EXISTS review_case_type_valid;
ALTER TABLE federis_review_cases ADD CONSTRAINT review_case_type_valid CHECK (
  case_type IN ('ADMISSION_DECISION', 'TIER_CONFIRMATION', 'EXCEPTION_APPROVAL',
                'INCIDENT_RESPONSE', 'CHANGE_APPROVAL', 'VALIDATION_OUTCOME',
                'MONITORING_BREACH', 'CONSUMER_IMPACT', 'RESPONSE_RELEASE', 'OUTPUT_SAMPLE')
);

ALTER TABLE federis_consumer_grievances DROP CONSTRAINT IF EXISTS fcg_status_check;
ALTER TABLE federis_consumer_grievances ADD CONSTRAINT fcg_status_check CHECK (
  status IN ('OPEN', 'UNDER_REVIEW', 'INVESTIGATING', 'REMEDY_APPLIED', 'RESOLVED', 'ESCALATED', 'CLOSED')
);
ALTER TABLE federis_consumer_grievances ADD COLUMN IF NOT EXISTS remedy TEXT;
ALTER TABLE federis_consumer_grievances ADD COLUMN IF NOT EXISTS remedy_applied_at TIMESTAMPTZ;
ALTER TABLE federis_consumer_grievances ADD COLUMN IF NOT EXISTS systemic_trend BOOLEAN NOT NULL DEFAULT FALSE;

-- The robustness assurance control (repeatability and irrelevant-context
-- stability) may be waived like the others.
ALTER TABLE federis_model_exception_approvals
  DROP CONSTRAINT IF EXISTS fmea_assurance_controls_check;
ALTER TABLE federis_model_exception_approvals
  ADD CONSTRAINT fmea_assurance_controls_check CHECK (
    exception_type <> 'ASSURANCE_RESULT' OR (
      expires_at IS NOT NULL
      AND cardinality(controls) > 0
      AND controls <@ ARRAY[
        'fairness', 'hallucination', 'outOfSample', 'redTeam', 'explainability', 'drift', 'stability', 'robustness'
      ]::TEXT[]
    )
  );

COMMIT;
