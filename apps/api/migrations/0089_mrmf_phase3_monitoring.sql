-- Migration: 0089_mrmf_phase3_monitoring.sql
-- Description: Phase 3 - Monitoring, Drift Detection and Breach Management
--   Creates tables for monitoring profiles, observations, evaluations, breaches
-- Created: 2026-09-03
-- Dependencies: Migration 0088

BEGIN;

-- ── Monitoring Profiles ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_monitoring_profiles (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  profile_version      INTEGER     NOT NULL,
  profile_name        TEXT        NOT NULL,
  description         TEXT,
  evaluation_schedule JSONB       NOT NULL DEFAULT '{}'::jsonb,
  performance_metrics JSONB       NOT NULL DEFAULT '{}'::jsonb,
  fairness_metrics    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  drift_thresholds    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  data_quality_checks JSONB       NOT NULL DEFAULT '{}'::jsonb,
  operational_metrics JSONB       NOT NULL DEFAULT '{}'::jsonb,
  alert_configuration JSONB       NOT NULL DEFAULT '{}'::jsonb,
  escalation_rules    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  effective_from      TIMESTAMPTZ NOT NULL,
  effective_until     TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, model_id, profile_version)
);

CREATE INDEX IF NOT EXISTS idx_monitoring_profiles_tenant_model
  ON federis_monitoring_profiles (tenant_id, model_id);

ALTER TABLE federis_monitoring_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_monitoring_profiles FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS monitoring_profiles_rls_tenant ON federis_monitoring_profiles;
CREATE POLICY monitoring_profiles_rls_tenant
  ON federis_monitoring_profiles
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_monitoring_profiles IS
  'Versioned monitoring profiles defining evaluation schedule, metrics, thresholds '
  'and alert configuration for models';

-- ── Evaluation Runs ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_evaluation_runs (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        REFERENCES federis_model_versions(version_id),
  deployment_id       UUID        REFERENCES federis_governed_deployments(id),
  monitoring_profile_id UUID      REFERENCES federis_monitoring_profiles(id),
  run_type           TEXT        NOT NULL,
  scheduled_at       TIMESTAMPTZ,
  started_at        TIMESTAMPTZ  NOT NULL,
  completed_at      TIMESTAMPTZ,
  evaluation_window_start TIMESTAMPTZ NOT NULL,
  evaluation_window_end TIMESTAMPTZ NOT NULL,
  sample_size        BIGINT      NOT NULL,
  run_status        TEXT        NOT NULL DEFAULT 'RUNNING',
  performance_results JSONB      NOT NULL DEFAULT '{}'::jsonb,
  fairness_results   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  drift_results      JSONB       NOT NULL DEFAULT '{}'::jsonb,
  data_quality_results JSONB     NOT NULL DEFAULT '{}'::jsonb,
  operational_results JSONB      NOT NULL DEFAULT '{}'::jsonb,
  alerts_triggered   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  breaches_detected  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  evidence_refs      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version        INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT evaluation_run_type_valid CHECK (
    run_type IN ('SCHEDULED', 'ON_DEMAND', 'TRIGGERED', 'INCIDENT_RESPONSE',
                 'ADMISSION_CHECK', 'PERIODIC_REVIEW')
  ),
  CONSTRAINT evaluation_run_status_valid CHECK (
    run_status IN ('PENDING', 'RUNNING', 'COMPLETED', 'PARTIALLY_COMPLETED',
                   'FAILED', 'TIMEOUT', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_evaluation_runs_tenant_model
  ON federis_evaluation_runs (tenant_id, model_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_evaluation_runs_tenant_status
  ON federis_evaluation_runs (tenant_id, run_status);

ALTER TABLE federis_evaluation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_evaluation_runs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS evaluation_runs_rls_tenant ON federis_evaluation_runs;
CREATE POLICY evaluation_runs_rls_tenant
  ON federis_evaluation_runs
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_evaluation_runs IS
  'Evaluation runs capturing performance, fairness, drift and data quality results '
  'with breach detection and alert triggering';

-- ── Monitoring Breaches ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_monitoring_breaches (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  breach_ref          TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  deployment_id       UUID        REFERENCES federis_governed_deployments(id),
  evaluation_run_id   UUID        REFERENCES federis_evaluation_runs(id),
  breach_type        TEXT        NOT NULL,
  breach_category    TEXT        NOT NULL,
  severity           TEXT        NOT NULL,
  detected_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  breach_details     JSONB        NOT NULL DEFAULT '{}'::jsonb,
  threshold_violated  TEXT        NOT NULL,
  observed_value     NUMERIC,
  threshold_value    NUMERIC,
  detection_method   TEXT        NOT NULL,
  immediate_impact   TEXT,
  affected_inference_count BIGINT DEFAULT 0,
  affected_consumers INTEGER    DEFAULT 0,
  containment_status TEXT        NOT NULL DEFAULT 'OPEN',
  containment_actions JSONB       NOT NULL DEFAULT '[]'::jsonb,
  root_cause_analysis TEXT,
  root_cause_category TEXT,
  treatment_decision_id UUID,
  treatment_status    TEXT        NOT NULL DEFAULT 'PENDING',
  treatment_actions   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  resolved_at        TIMESTAMPTZ,
  closure_evidence    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, breach_ref),
  CONSTRAINT monitoring_breach_type_valid CHECK (
    breach_type IN ('PERFORMANCE_DEGRADATION', 'FAIRNESS_VIOLATION', 'ACCEPTABLE_DRIFT',
                    'SEVERE_DRIFT', 'DATA_QUALITY_ISSUE', 'OPERATIONAL_ANOMALY',
                    'SECURITY_INCIDENT', 'AVAILABILITY_ISSUE', 'OTHER')
  ),
  CONSTRAINT monitoring_breach_severity_valid CHECK (
    severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT monitoring_containment_status_valid CHECK (
    containment_status IN ('OPEN', 'INVESTIGATING', 'CONTAINED', 'MITIGATING',
                           'MONITORING', 'RESOLVED', 'CLOSED', 'ESCALATED')
  ),
  CONSTRAINT monitoring_treatment_status_valid CHECK (
    treatment_status IN ('PENDING', 'REVIEWING', 'TREATMENT_SELECTED',
                         'IMPLEMENTING', 'VERIFIED', 'ACCEPTED', 'CLOSED')
  )
);

CREATE INDEX IF NOT EXISTS idx_monitoring_breaches_tenant_model
  ON federis_monitoring_breaches (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_monitoring_breaches_tenant_status
  ON federis_monitoring_breaches (tenant_id, containment_status);

ALTER TABLE federis_monitoring_breaches ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_monitoring_breaches FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS monitoring_breaches_rls_tenant ON federis_monitoring_breaches;
CREATE POLICY monitoring_breaches_rls_tenant
  ON federis_monitoring_breaches
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_monitoring_breaches IS
  'Monitoring breaches with containment, root cause analysis, treatment decisions '
  'and resolution tracking';

-- ── Concentration Risk Projections ────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_concentration_risk_projections (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  projection_date     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  projection_type     TEXT        NOT NULL,
  concentration_dimensions JSONB  NOT NULL DEFAULT '{}'::jsonb,
  concentration_metrics JSONB     NOT NULL DEFAULT '{}'::jsonb,
  threshold_breaches  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  affected_models    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  risk_summary       JSONB        NOT NULL DEFAULT '{}'::jsonb,
  mitigation_recommendations JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  CONSTRAINT concentration_projection_type_valid CHECK (
    projection_type IN ('MODEL_TYPE', 'PROVIDER', 'DATA_SOURCE', 'USE_CASE',
                         'BUSINESS_LINE', 'GEOGRAPHY', 'DEPENDENCY', 'CUSTOM')
  )
);

CREATE INDEX IF NOT EXISTS idx_concentration_projections_tenant_date
  ON federis_concentration_risk_projections (tenant_id, projection_date DESC);

ALTER TABLE federis_concentration_risk_projections ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_concentration_risk_projections FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS concentration_projections_rls_tenant ON federis_concentration_risk_projections;
CREATE POLICY concentration_projections_rls_tenant
  ON federis_concentration_risk_projections
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_concentration_risk_projections IS
  'Concentration risk projections across dimensions like model type, provider, '
  'data source and business line';

-- ── Dependency Risk Projections ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_dependency_risk_projections (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  projection_date     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  scenario_type       TEXT        NOT NULL,
  scenario_parameters JSONB      NOT NULL DEFAULT '{}'::jsonb,
  dependency_graph_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  impact_analysis     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  cascade_effects     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  affected_models     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  affected_deployments JSONB      NOT NULL DEFAULT '[]'::jsonb,
  blast_radius        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  recovery_time_estimates JSONB   NOT NULL DEFAULT '{}'::jsonb,
  mitigation_strategies JSONB     NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT dependency_projection_scenario_valid CHECK (
    scenario_type IN ('PROVIDER_FAILURE', 'DATA_SOURCE_FAILURE', 'MODEL_FAILURE',
                       'SYSTEM_FAILURE', 'CASCADE_FAILURE', 'CUSTOM')
  )
);

CREATE INDEX IF NOT EXISTS idx_dependency_projections_tenant_date
  ON federis_dependency_risk_projections (tenant_id, projection_date DESC);

ALTER TABLE federis_dependency_risk_projections ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_dependency_risk_projections FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dependency_projections_rls_tenant ON federis_dependency_risk_projections;
CREATE POLICY dependency_projections_rls_tenant
  ON federis_dependency_risk_projections
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_dependency_risk_projections IS
  'Dependency risk projections analyzing single-point failures and cascade effects '
  'across model dependencies';

COMMIT;
