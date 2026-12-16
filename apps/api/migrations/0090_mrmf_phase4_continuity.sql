-- Migration: 0090_mrmf_phase4_continuity.sql
-- Description: Phase 4 - Business Continuity and Model Lifecycle Management
--   Creates tables for continuity plans, scenarios, exercises, transitions
-- Created: 2026-09-03
-- Dependencies: Migration 0089

BEGIN;

-- ── Continuity Plans ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_continuity_plans (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  plan_ref            TEXT        NOT NULL,
  plan_name           TEXT        NOT NULL,
  plan_type           TEXT        NOT NULL,
  description         TEXT,
  scope_models        JSONB       NOT NULL DEFAULT '[]'::jsonb,
  scope_deployments   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  scope_use_cases     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  rto_target_minutes  INTEGER     NOT NULL,
  rpo_target_minutes  INTEGER     NOT NULL,
  fallback_model_id   UUID        REFERENCES federis_mrmf_models(id),
  fallback_version_id UUID        REFERENCES federis_model_versions(version_id),
  fallback_strategy   TEXT        NOT NULL,
  fallback_configuration JSONB    NOT NULL DEFAULT '{}'::jsonb,
  activation_criteria JSONB       NOT NULL DEFAULT '[]'::jsonb,
  escalation_contacts  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  communication_plan  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  last_exercise_date  TIMESTAMPTZ,
  next_exercise_date  TIMESTAMPTZ NOT NULL,
  plan_status         TEXT        NOT NULL DEFAULT 'DRAFT',
  approved_by_id      TEXT,
  approved_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, plan_ref),
  CONSTRAINT continuity_plan_type_valid CHECK (
    plan_type IN ('FAILOVER', 'DEGRADATION', 'MANUAL_FALLBACK', 'SERVICE_CONTINUATION',
                  'DECOMMISSIONING', 'EMERGENCY_RECOVERY')
  ),
  CONSTRAINT continuity_plan_status_valid CHECK (
    plan_status IN ('DRAFT', 'UNDER_REVIEW', 'APPROVED', 'ACTIVE', 'TESTING',
                    'EXERCISING', 'ACTIVATED', 'SUSPENDED', 'RETIRED')
  )
);

CREATE INDEX IF NOT EXISTS idx_continuity_plans_tenant_status
  ON federis_continuity_plans (tenant_id, plan_status);

ALTER TABLE federis_continuity_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_continuity_plans FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS continuity_plans_rls_tenant ON federis_continuity_plans;
CREATE POLICY continuity_plans_rls_tenant
  ON federis_continuity_plans
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_continuity_plans IS
  'Business continuity plans for model failover, degradation and recovery with '
  'RTO/RPO targets, fallback strategies and exercise schedules';

-- ── Continuity Scenarios ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_continuity_scenarios (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  scenario_ref        TEXT        NOT NULL,
  scenario_name       TEXT        NOT NULL,
  scenario_type       TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  affected_systems    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  affected_models     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  trigger_conditions  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  impact_assessment   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  response_procedures JSONB       NOT NULL DEFAULT '[]'::jsonb,
  communication_templates JSONB   NOT NULL DEFAULT '{}'::jsonb,
  test_requirements   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  status             TEXT         NOT NULL DEFAULT 'ACTIVE',
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, scenario_ref),
  CONSTRAINT continuity_scenario_type_valid CHECK (
    scenario_type IN ('SYSTEM_FAILURE', 'PROVIDER_OUTAGE', 'DATA_UNAVAILABLE',
                       'SECURITY_INCIDENT', 'PERFORMANCE_DEGRADATION', 'CASCADE_FAILURE',
                       'NATURAL_DISASTER', 'CYBER_ATTACK', 'CUSTOM')
  )
);

ALTER TABLE federis_continuity_scenarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_continuity_scenarios FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS continuity_scenarios_rls_tenant ON federis_continuity_scenarios;
CREATE POLICY continuity_scenarios_rls_tenant
  ON federis_continuity_scenarios
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_continuity_scenarios IS
  'Continuity scenarios defining trigger conditions, impacts and response procedures '
  'for various failure modes';

-- ── Continuity Exercises ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_continuity_exercises (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  exercise_ref        TEXT        NOT NULL,
  plan_id             UUID        NOT NULL REFERENCES federis_continuity_plans(id),
  scenario_id         UUID        REFERENCES federis_continuity_scenarios(id),
  exercise_type       TEXT        NOT NULL,
  exercise_date       TIMESTAMPTZ NOT NULL,
  duration_minutes    INTEGER,
  participants        JSONB       NOT NULL DEFAULT '[]'::jsonb,
  objectives          JSONB       NOT NULL DEFAULT '[]'::jsonb,
  activated_plans     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  metrics_observed    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  issues_identified   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  lessons_learned     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  recovery_time_achieved_minutes INTEGER,
  objectives_met      BOOLEAN,
  overall_assessment  TEXT,
  improvement_actions JSONB       NOT NULL DEFAULT '[]'::jsonb,
  next_exercise_date  TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, exercise_ref),
  CONSTRAINT continuity_exercise_type_valid CHECK (
    exercise_type IN ('TABLETOP', 'DRILL', 'SIMULATION', 'PARTIAL_FAILOVER',
                       'FULL_FAILOVER', 'SURPRISE_DRILL')
  )
);

CREATE INDEX IF NOT EXISTS idx_continuity_exercises_tenant_plan
  ON federis_continuity_exercises (tenant_id, plan_id);

ALTER TABLE federis_continuity_exercises ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_continuity_exercises FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS continuity_exercises_rls_tenant ON federis_continuity_exercises;
CREATE POLICY continuity_exercises_rls_tenant
  ON federis_continuity_exercises
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_continuity_exercises IS
  'Continuity exercises with objectives, metrics, issues, lessons learned and '
  'improvement actions';

-- ── Model Transitions ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_model_transitions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  transition_ref      TEXT        NOT NULL,
  transition_type     TEXT        NOT NULL,
  from_model_id       UUID        REFERENCES federis_mrmf_models(id),
  to_model_id         UUID        REFERENCES federis_mrmf_models(id),
  from_version_id     UUID        REFERENCES federis_model_versions(version_id),
  to_version_id       UUID        REFERENCES federis_model_versions(version_id),
  transition_reason   TEXT        NOT NULL,
  impact_assessment_id UUID,
  approval_request_id UUID        REFERENCES federis_approval_requests(id),
  planned_date       TIMESTAMPTZ  NOT NULL,
  executed_date      TIMESTAMPTZ,
  rollback_date      TIMESTAMPTZ,
  rollback_reason    TEXT,
  transition_status  TEXT         NOT NULL DEFAULT 'PLANNED',
  affected_deployments JSONB       NOT NULL DEFAULT '[]'::jsonb,
  affected_use_cases  JSONB        NOT NULL DEFAULT '[]'::jsonb,
  transition_checklist JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, transition_ref),
  CONSTRAINT model_transition_type_valid CHECK (
    transition_type IN ('UPGRADE', 'ROLLBACK', 'REPLACEMENT', 'MIGRATION',
                         'RETIREMENT', 'REACTIVATION', 'PLATFORM_CHANGE')
  ),
  CONSTRAINT model_transition_status_valid CHECK (
    transition_status IN ('PLANNED', 'APPROVED', 'IN_PROGRESS', 'COMPLETED',
                          'ROLLED_BACK', 'FAILED', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_model_transitions_tenant_model
  ON federis_model_transitions (tenant_id, from_model_id, to_model_id);

ALTER TABLE federis_model_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_transitions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS model_transitions_rls_tenant ON federis_model_transitions;
CREATE POLICY model_transitions_rls_tenant
  ON federis_model_transitions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_transitions IS
  'Model transitions tracking upgrades, rollbacks, replacements and retirements '
  'with impact assessment and approval';

-- ── Decommissioning Records ─────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_decommissioning_records (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  decommission_ref    TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  decommission_type   TEXT        NOT NULL,
  decommission_reason TEXT        NOT NULL,
  requested_by_id     TEXT        NOT NULL,
  request_date        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approval_request_id UUID        REFERENCES federis_approval_requests(id),
  planned_date       TIMESTAMPTZ  NOT NULL,
  execution_date     TIMESTAMPTZ,
  data_retention_policy JSONB     NOT NULL DEFAULT '{}'::jsonb,
  data_archive_location TEXT,
  archive_completion_date TIMESTAMPTZ,
  dependent_model_actions JSONB   NOT NULL DEFAULT '[]'::jsonb,
  notification_status  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  decommission_status  TEXT        NOT NULL DEFAULT 'PLANNED',
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by          TEXT         NOT NULL,
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version         INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, decommission_ref),
  CONSTRAINT decommission_type_valid CHECK (
    decommission_type IN ('NORMAL_RETIREMENT', 'EARLY_RETIREMENT', 'REPLACEMENT',
                           'CONSOLIDATION', 'REGULATORY_REQUIREMENT', 'RISK_MITIGATION')
  ),
  CONSTRAINT decommission_status_valid CHECK (
    decommission_status IN ('PLANNED', 'APPROVED', 'DATA_EXTRACTION', 'ARCHIVING',
                            'NOTIFICATION', 'DEPLOYMENT_SHUTDOWN', 'COMPLETED',
                            'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_decommissioning_tenant_model
  ON federis_decommissioning_records (tenant_id, model_id);

ALTER TABLE federis_decommissioning_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_decommissioning_records FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS decommissioning_rls_tenant ON federis_decommissioning_records;
CREATE POLICY decommissioning_rls_tenant
  ON federis_decommissioning_records
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_decommissioning_records IS
  'Decommissioning records with data retention, archiving and dependent model actions';

COMMIT;
