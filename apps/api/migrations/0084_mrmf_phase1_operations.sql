-- Migration: 0084_mrmf_phase1_operations.sql
-- Description: Phase 1 - Model Operations and Performance
--   Creates the authoritative governance ledger for:
--   - Periodic reviews
--   - Performance metrics and thresholds
--   - Incident register and change events
-- Created: 2026-09-03
-- Dependencies: Migration 0079, 0080, 0081, 0082, 0083

BEGIN;

-- ── Periodic Reviews ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_periodic_reviews (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  review_type        TEXT        NOT NULL,
  policy_version_id  UUID        NOT NULL REFERENCES federis_mrmf_framework_versions(id),
  scheduled_date      TIMESTAMPTZ NOT NULL,
  completed_date     TIMESTAMPTZ,
  reviewing_user_id  TEXT        NOT NULL,
  contract_document  TEXT,
  model_change_flag  BOOLEAN     NOT NULL DEFAULT FALSE,
  tier_change_flag   BOOLEAN     NOT NULL DEFAULT FALSE,
  use_case_change_flag BOOLEAN   NOT NULL DEFAULT FALSE,
  control_state_change_flag BOOLEAN NOT NULL DEFAULT FALSE,
  findings_summary   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  outcome            TEXT,
  outcome_rationale   TEXT,
  next_review_date   TIMESTAMPTZ,
  evidence_refs      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by         TEXT        NOT NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version        INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT review_type_valid CHECK (
    review_type IN ('INITIAL', 'ANNUAL', 'MATERIAL_CHANGE', 'TRIGGERED', 
                    'EXCEPTION_EXPIRY', 'DECOMMISSIONING')
  ),
  CONSTRAINT review_outcome_valid CHECK (
    outcome IS NULL OR outcome IN ('APPROVED', 'CONDITIONAL', 'REJECTED', 
                                   'ESCALATE', 'DEFERRED')
  )
);

CREATE INDEX IF NOT EXISTS idx_reviews_tenant_model
  ON federis_periodic_reviews (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_reviews_tenant_scheduled
  ON federis_periodic_reviews (tenant_id, scheduled_date);

ALTER TABLE federis_periodic_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_periodic_reviews FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS reviews_rls_tenant ON federis_periodic_reviews;
CREATE POLICY reviews_rls_tenant
  ON federis_periodic_reviews
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_periodic_reviews IS
  'Periodic review records with flags for changes since last review. '
  'Captures findings, outcomes and evidence for governance decisions.';

-- ── Model Performance Baselines ────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_performance_baselines (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_version_id    UUID        NOT NULL REFERENCES federis_model_versions(version_id),
  baseline_at         TIMESTAMPTZ NOT NULL,
  calibration_dataset_ref TEXT    NOT NULL,
  performance_metrics  JSONB      NOT NULL NOT NULL DEFAULT '{}'::jsonb,
  fairness_metrics     JSONB      NOT NULL DEFAULT '{}'::jsonb,
  drift_thresholds     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  established_by_id   TEXT        NOT NULL,
  approved_by_id      TEXT,
  approved_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_baselines_tenant_version
  ON federis_performance_baselines (tenant_id, model_version_id);

ALTER TABLE federis_performance_baselines ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_performance_baselines FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS baselines_rls_tenant ON federis_performance_baselines;
CREATE POLICY baselines_rls_tenant
  ON federis_performance_baselines
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_performance_baselines IS
  'Model performance and fairness baselines. Serves as the comparison '
  'reference for ongoing monitoring and drift detection.';

-- ── Performance Observations ───────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_performance_observations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_version_id    UUID        NOT NULL REFERENCES federis_model_versions(version_id),
  observed_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  observation_window_start TIMESTAMPTZ NOT NULL,
  observation_window_end TIMESTAMPTZ NOT NULL,
  sample_size        BIGINT      NOT NULL,
  performance_metrics JSONB      NOT NULL DEFAULT '{}'::jsonb,
  fairness_metrics    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  drift_detected     BOOLEAN      NOT NULL DEFAULT FALSE,
  drift_alert_severity TEXT,
  deviation_register_id UUID      REFERENCES federis_deviation_register(id),
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  CONSTRAINT drift_severity_valid CHECK (
    drift_alert_severity IS NULL OR 
    drift_alert_severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
  )
);

CREATE INDEX IF NOT EXISTS idx_observations_tenant_version
  ON federis_performance_observations (tenant_id, model_version_id, observed_at DESC);

ALTER TABLE federis_performance_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_performance_observations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS observations_rls_tenant ON federis_performance_observations;
CREATE POLICY observations_rls_tenant
  ON federis_performance_observations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_performance_observations IS
  'Time-series performance and fairness observations. Supports comparison '
  'with baseline and drift detection.';

-- ── Model Incidents ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_model_incidents (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  incident_ref        TEXT        NOT NULL,
  incident_type       TEXT        NOT NULL,
  severity            TEXT        NOT NULL,
  detected_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  detection_source    TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  impact_assessment   TEXT,
  consumers_affected  INTEGER     DEFAULT 0,
  immediate_actions   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  containment_status  TEXT        NOT NULL DEFAULT 'OPEN',
  root_cause_analysis  TEXT,
  root_cause_evidence  JSONB      NOT NULL DEFAULT '[]'::jsonb,
  corrective_actions  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  lessons_learned     TEXT,
  resolved_at        TIMESTAMPTZ,
  post_incident_review_at TIMESTAMPTZ,
  post_incident_review_outcome TEXT,
  closure_evidence     JSONB      NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version        INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, incident_ref),
  CONSTRAINT incident_type_valid CHECK (
    incident_type IN ('PERFORMANCE_FAILURE', 'FAIRNESS_VIOLATION', 'SECURITY_INCIDENT',
                      'DATA_QUALITY', 'SYSTEM_OUTAGE', 'COMPLIANCE_BREACH',
                      'CONSUMER_HARM', 'UNAUTHORIZED_USE', 'OTHER')
  ),
  CONSTRAINT incident_severity_valid CHECK (
    severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT containment_status_valid CHECK (
    containment_status IN ('OPEN', 'INVESTIGATING', 'CONTAINED', 'RESOLVING', 
                           'RESOLVED', 'CLOSED', 'ESCALATED')
  )
);

CREATE INDEX IF NOT EXISTS idx_incidents_tenant_model
  ON federis_model_incidents (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_incidents_tenant_severity
  ON federis_model_incidents (tenant_id, severity, containment_status);

ALTER TABLE federis_model_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_incidents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS incidents_rls_tenant ON federis_model_incidents;
CREATE POLICY incidents_rls_tenant
  ON federis_model_incidents
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_incidents IS
  'Model incident register with impact assessment, containment, root cause '
  'analysis and corrective actions. Links to deviation register for patterns.';

-- ── Model Change Events ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_model_change_events (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  previous_version_id  UUID       REFERENCES federis_model_versions(version_id),
  new_version_id        UUID       REFERENCES federis_model_versions(version_id),
  change_type          TEXT        NOT NULL,
  change_category     TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  materiality_assessment TEXT,
  validation_required  BOOLEAN    NOT NULL DEFAULT TRUE,
  validation_completed BOOLEAN    NOT NULL DEFAULT FALSE,
  approval_required    BOOLEAN    NOT NULL DEFAULT TRUE,
  approval_decision_id UUID       REFERENCES federis_governance_decisions(id),
  effective_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  initiated_by        TEXT        NOT NULL,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT change_type_valid CHECK (
    change_type IN ('VERSION_PROMOTION', 'PARAMETER_TUNING', 'DATA_CHANGE',
                    'FEATURE_MODIFICATION', 'RETRAINING', 'DEPLOYMENT',
                    'ROLLBACK', 'SUSPENSION', 'REACTIVATION', 'DECOMMISSIONING')
  ),
  CONSTRAINT change_category_valid CHECK (
    change_category IN ('MINOR', 'MODERATE', 'MATERIAL', 'CRITICAL')
  )
);

CREATE INDEX IF NOT EXISTS idx_change_events_tenant_model
  ON federis_model_change_events (tenant_id, model_id);

ALTER TABLE federis_model_change_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_change_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS change_events_rls_tenant ON federis_model_change_events;
CREATE POLICY change_events_rls_tenant
  ON federis_model_change_events
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_change_events IS
  'Immutable model change events with materiality assessment. '
  'Links to validation and approval decisions.';

COMMIT;
