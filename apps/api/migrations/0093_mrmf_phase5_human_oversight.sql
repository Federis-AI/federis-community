-- Migration: 0093_mrmf_phase5_human_oversight.sql
-- Description: Phase 5 - Human Oversight and Consumer Protection
--   Creates tables for review queues, interventions, escalations, grievances
-- Created: 2026-09-03
-- Dependencies: Migration 0092

BEGIN;

-- ── Human Review Queues ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_human_review_queues (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  queue_ref           TEXT        NOT NULL,
  queue_name          TEXT        NOT NULL,
  queue_type          TEXT        NOT NULL,
  review_category     TEXT        NOT NULL,
  model_id            UUID        REFERENCES federis_mrmf_models(id),
  use_case_id         UUID        REFERENCES federis_model_use_cases(id),
  description         TEXT,
  reviewer_eligibility JSONB      NOT NULL DEFAULT '[]'::jsonb,
  competency_requirements JSONB  NOT NULL DEFAULT '[]'::jsonb,
  sla_hours          INTEGER     NOT NULL,
  escalation_threshold_hours INTEGER,
  current_queue_depth INTEGER     NOT NULL DEFAULT 0,
  avg_review_time_minutes INTEGER,
  queue_status       TEXT        NOT NULL DEFAULT 'ACTIVE',
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, queue_ref),
  CONSTRAINT review_queue_type_valid CHECK (
    queue_type IN ('ADMISSION_REVIEW', 'TIER_CONFIRMATION', 'EXCEPTION_REVIEW',
                   'INCIDENT_REVIEW', 'CHANGE_APPROVAL', 'VALIDATION_REVIEW',
                   'ESCALATION_REVIEW', 'CONSUMER_IMPACT')
  ),
  CONSTRAINT review_queue_category_valid CHECK (
    review_category IN ('CRITICAL', 'HIGH_RISK', 'STANDARD', 'LOW_RISK', 'EXCEPTIONAL')
  ),
  CONSTRAINT review_queue_status_valid CHECK (
    queue_status IN ('ACTIVE', 'PAUSED', 'CLOSED')
  )
);

ALTER TABLE federis_human_review_queues ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_human_review_queues FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS review_queues_rls_tenant ON federis_human_review_queues;
CREATE POLICY review_queues_rls_tenant
  ON federis_human_review_queues
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_human_review_queues IS
  'Human review queues with eligibility, competency requirements and SLAs';

-- ── Review Cases ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_review_cases (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  case_ref           TEXT         NOT NULL,
  queue_id           UUID         NOT NULL REFERENCES federis_human_review_queues(id),
  case_type          TEXT         NOT NULL,
  model_id           UUID         REFERENCES federis_mrmf_models(id),
  model_version_id   UUID         REFERENCES federis_model_versions(version_id),
  deployment_id      UUID         REFERENCES federis_governed_deployments(id),
  request_id         UUID,
  admission_gate_id  UUID         REFERENCES federis_admission_gates(id),
  priority          TEXT         NOT NULL,
  submitted_by_id    TEXT         NOT NULL,
  submitted_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  assigned_to_id    TEXT,
  assigned_at       TIMESTAMPTZ,
  due_date          TIMESTAMPTZ   NOT NULL,
  review_data       JSONB        NOT NULL DEFAULT '{}'::jsonb,
  decision_required  TEXT         NOT NULL,
  review_status     TEXT         NOT NULL DEFAULT 'QUEUED',
  decision          TEXT,
  decision_rationale TEXT,
  decided_at        TIMESTAMPTZ,
  decided_by_id     TEXT,
  conditions        JSONB        NOT NULL DEFAULT '[]'::jsonb,
  escalation_count  INTEGER      NOT NULL DEFAULT 0,
  evidence_refs     JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version       INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, case_ref),
  CONSTRAINT review_case_type_valid CHECK (
    case_type IN ('ADMISSION_DECISION', 'TIER_CONFIRMATION', 'EXCEPTION_APPROVAL',
                  'INCIDENT_RESPONSE', 'CHANGE_APPROVAL', 'VALIDATION_OUTCOME',
                  'MONITORING_BREACH', 'CONSUMER_IMPACT')
  ),
  CONSTRAINT review_case_priority_valid CHECK (
    priority IN ('URGENT', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT review_case_status_valid CHECK (
    review_status IN ('QUEUED', 'ASSIGNED', 'IN_REVIEW', 'PENDING_INFORMATION',
                       'ESCALATED', 'DECIDED', 'CLOSED', 'CANCELLED')
  ),
  CONSTRAINT review_case_decision_valid CHECK (
    decision IS NULL OR decision IN ('APPROVED', 'REJECTED', 'CONDITIONALLY_APPROVED',
                                     'ESCALATED', 'DEFERRED')
  )
);

CREATE INDEX IF NOT EXISTS idx_review_cases_tenant_queue
  ON federis_review_cases (tenant_id, queue_id);
CREATE INDEX IF NOT EXISTS idx_review_cases_tenant_assigned
  ON federis_review_cases (tenant_id, assigned_to_id);
CREATE INDEX IF NOT EXISTS idx_review_cases_tenant_status
  ON federis_review_cases (tenant_id, review_status);

ALTER TABLE federis_review_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_review_cases FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS review_cases_rls_tenant ON federis_review_cases;
CREATE POLICY review_cases_rls_tenant
  ON federis_review_cases
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_review_cases IS
  'Review cases requiring human decision with assignment, SLAs and decision tracking';

-- ── Review Interventions ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_review_interventions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  intervention_ref    TEXT        NOT NULL,
  review_case_id      UUID        NOT NULL REFERENCES federis_review_cases(id),
  intervention_type   TEXT        NOT NULL,
  intervention_reason TEXT        NOT NULL,
  intervened_by_id    TEXT        NOT NULL,
  intervention_date   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  pre_intervention_state JSONB    NOT NULL DEFAULT '{}'::jsonb,
  intervention_actions JSONB       NOT NULL DEFAULT '[]'::jsonb,
  post_intervention_state JSONB   NOT NULL DEFAULT '{}'::jsonb,
  outcome            TEXT,
  outcome_date       TIMESTAMPTZ,
  evidence_refs      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, intervention_ref),
  CONSTRAINT intervention_type_valid CHECK (
    intervention_type IN ('OVERRIDE', 'STOP_INFERENCE', 'REDIRECT', 'HOLD_DECISION',
                           'ADDITIONAL_REVIEW', 'MANUAL_DECISION', 'ROLLBACK',
                           'CONTAINMENT')
  )
);

CREATE INDEX IF NOT EXISTS idx_review_interventions_tenant_case
  ON federis_review_interventions (tenant_id, review_case_id);

ALTER TABLE federis_review_interventions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_review_interventions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS review_interventions_rls_tenant ON federis_review_interventions;
CREATE POLICY review_interventions_rls_tenant
  ON federis_review_interventions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_review_interventions IS
  'Review interventions with pre/post state, actions taken and outcome tracking';

-- ── Near Miss Records ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_near_miss_records (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  near_miss_ref       TEXT        NOT NULL,
  model_id            UUID        REFERENCES federis_mrmf_models(id),
  deployment_id       UUID        REFERENCES federis_governed_deployments(id),
  detected_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  detection_method    TEXT        NOT NULL,
  near_miss_type     TEXT        NOT NULL,
  near_miss_category  TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  potential_impact    TEXT,
  affected_inference_count BIGINT DEFAULT 0,
  affected_consumers  INTEGER    DEFAULT 0,
  detection_latency_ms BIGINT,
  root_cause         TEXT,
  corrective_actions  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  prevention_measures JSONB       NOT NULL DEFAULT '[]'::jsonb,
  review_case_id     UUID         REFERENCES federis_review_cases(id),
  status            TEXT         NOT NULL DEFAULT 'OPEN',
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by        TEXT         NOT NULL,
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version       INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, near_miss_ref),
  CONSTRAINT near_miss_type_valid CHECK (
    near_miss_type IN ('PREDICTION_ERROR', 'OUTPUT_ANOMALY', 'PERFORMANCE_DEGRADATION',
                       'FAIRNESS_VIOLATION', 'SECURITY_NEAR_MISS', 'DATA_QUALITY_ISSUE',
                       'HUMAN_ERROR_NEAR_MISS', 'SYSTEM_NEAR_MISS', 'OTHER')
  ),
  CONSTRAINT near_miss_category_valid CHECK (
    near_miss_category IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT near_miss_status_valid CHECK (
    status IN ('OPEN', 'INVESTIGATING', 'IN_REVIEW', 'ACTION_TAKEN', 'CLOSED', 'ESCALATED')
  )
);

CREATE INDEX IF NOT EXISTS idx_near_miss_tenant_model
  ON federis_near_miss_records (tenant_id, model_id);

ALTER TABLE federis_near_miss_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_near_miss_records FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS near_miss_rls_tenant ON federis_near_miss_records;
CREATE POLICY near_miss_rls_tenant
  ON federis_near_miss_records
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_near_miss_records IS
  'Near miss records tracking potential incidents with corrective actions and '
  'prevention measures';

-- ── Human Escalations ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_human_escalations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  escalation_ref      TEXT        NOT NULL,
  escalation_type     TEXT        NOT NULL,
  escalation_level    INTEGER     NOT NULL DEFAULT 1,
  escalated_from_id   TEXT        NOT NULL,
  escalated_to_id    TEXT,
  escalation_reason  TEXT        NOT NULL,
  escalation_context JSONB       NOT NULL DEFAULT '{}'::jsonb,
  model_id           UUID         REFERENCES federis_mrmf_models(id),
  review_case_id     UUID         REFERENCES federis_review_cases(id),
  incident_id        UUID         REFERENCES federis_model_incidents(id),
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  acknowledged_at    TIMESTAMPTZ,
  acknowledged_by_id TEXT,
  resolved_at        TIMESTAMPTZ,
  resolution_by_id   TEXT,
  resolution_notes   TEXT,
  escalation_status  TEXT        NOT NULL DEFAULT 'PENDING',

  UNIQUE(tenant_id, escalation_ref),
  CONSTRAINT escalation_type_valid CHECK (
    escalation_type IN ('ADMISSION', 'INCIDENT', 'EXCEPTION', 'CHANGE_APPROVAL',
                         'COMPLAINT', 'TECHNICAL', 'MONITORING_BREACH', 'MANAGEMENT')
  ),
  CONSTRAINT escalation_status_valid CHECK (
    escalation_status IN ('PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED',
                          'ESCALATED_FURTHER', 'CLOSED')
  )
);

CREATE INDEX IF NOT EXISTS idx_human_escalations_tenant_status
  ON federis_human_escalations (tenant_id, escalation_status);

ALTER TABLE federis_human_escalations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_human_escalations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS human_escalations_rls_tenant ON federis_human_escalations;
CREATE POLICY human_escalations_rls_tenant
  ON federis_human_escalations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_human_escalations IS
  'Human escalation tracking with acknowledgment, resolution and status progression';

-- ── Disclosure Receipts ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_disclosure_receipts (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  disclosure_ref      TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  use_case_id         UUID        REFERENCES federis_model_use_cases(id),
  disclosure_type     TEXT        NOT NULL,
  disclosure_method   TEXT        NOT NULL,
  disclosure_text     TEXT        NOT NULL,
  disclosed_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  disclosed_to       JSONB        NOT NULL DEFAULT '{}'::jsonb,
  receipt_method     TEXT,
  receipt_date       TIMESTAMPTZ,
  acknowledged       BOOLEAN     NOT NULL DEFAULT FALSE,
  acknowledgement_text TEXT,
  acknowledgement_date TIMESTAMPTZ,
  retention_until    TIMESTAMPTZ,
  evidence_ref       TEXT,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, disclosure_ref),
  CONSTRAINT disclosure_type_valid CHECK (
    disclosure_type IN ('AI_USE_DISCLOSURE', 'DATA_PROCESSING', 'DECISION_AUTOMATION',
                         'RIGHT_TO_EXPLANATION', 'RIGHT_TO_REVIEW', 'RIGHT_TO_APPEAL',
                         'RIGHT_TO_HUMAN_DECISION', 'LIMITATION_NOTICE', 'OTHER')
  )
);

CREATE INDEX IF NOT EXISTS idx_disclosure_receipts_tenant_model
  ON federis_disclosure_receipts (tenant_id, model_id);

ALTER TABLE federis_disclosure_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_disclosure_receipts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS disclosure_receipts_rls_tenant ON federis_disclosure_receipts;
CREATE POLICY disclosure_receipts_rls_tenant
  ON federis_disclosure_receipts
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_disclosure_receipts IS
  'Disclosure receipts tracking consumer notifications about AI use, data processing '
  'and rights';

-- ── Grievance Pattern Analysis ───────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_grievance_pattern_analyses (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  analysis_date       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  analysis_period_start TIMESTAMPTZ NOT NULL,
  analysis_period_end TIMESTAMPTZ NOT NULL,
  grievances_analyzed INTEGER     NOT NULL,
  patterns_identified JSONB       NOT NULL DEFAULT '[]'::jsonb,
  high_frequency_models JSONB     NOT NULL DEFAULT '[]'::jsonb,
  high_frequency_issues JSONB     NOT NULL DEFAULT '[]'::jsonb,
  trend_analysis     JSONB        NOT NULL DEFAULT '{}'::jsonb,
  recommendations    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  threshold_triggers JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_grievance_patterns_tenant_date
  ON federis_grievance_pattern_analyses (tenant_id, analysis_date DESC);

ALTER TABLE federis_grievance_pattern_analyses ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_grievance_pattern_analyses FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS grievance_patterns_rls_tenant ON federis_grievance_pattern_analyses;
CREATE POLICY grievance_patterns_rls_tenant
  ON federis_grievance_pattern_analyses
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_grievance_pattern_analyses IS
  'Grievance pattern analyses identifying high-frequency issues, models and trends '
  'triggering reviews';

COMMIT;
