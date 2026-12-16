-- Migration: 0088_mrmf_phase3_deployment_control.sql
-- Description: Phase 3 - Deployment Control and Admission Gates
--   Creates tables for release manifests, admission gates, runtime attestation
-- Created: 2026-09-03
-- Dependencies: Migration 0087

BEGIN;

-- ── Release Manifests ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_release_manifests (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  manifest_ref        TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  model_version_id    UUID        NOT NULL REFERENCES federis_model_versions(version_id),
  use_case_id         UUID        REFERENCES federis_model_use_cases(id),
  release_type        TEXT        NOT NULL,
  artifact_digest     TEXT        NOT NULL,
  artifact_uri        TEXT        NOT NULL,
  runtime_manifest    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  dependency_manifest  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  configuration_manifest JSONB     NOT NULL DEFAULT '{}'::jsonb,
  security_manifest   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  data_manifest       JSONB       NOT NULL DEFAULT '{}'::jsonb,
  attestation_bundle  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  approval_request_id UUID       REFERENCES federis_approval_requests(id),
  approved_at        TIMESTAMPTZ,
  approved_by_id     TEXT,
  approval_digest    TEXT,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, manifest_ref),
  CONSTRAINT release_type_valid CHECK (
    release_type IN ('INITIAL_RELEASE', 'UPDATE', 'HOTFIX', 'ROLLBACK',
                     'MIGRATION', 'REACTIVATION', 'DECOMMISSIONING')
  )
);

CREATE INDEX IF NOT EXISTS idx_release_manifests_tenant_model
  ON federis_release_manifests (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_release_manifests_tenant_version
  ON federis_release_manifests (tenant_id, model_version_id);
CREATE INDEX IF NOT EXISTS idx_release_manifests_digest
  ON federis_release_manifests (artifact_digest);

ALTER TABLE federis_release_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_release_manifests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS release_manifests_rls_tenant ON federis_release_manifests;
CREATE POLICY release_manifests_rls_tenant
  ON federis_release_manifests
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_release_manifests IS
  'Immutable release manifests bound to exact artifact digest with complete '
  'runtime, dependency, configuration and attestation bundles';

-- ── Admission Gates ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_admission_gates (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  gate_ref            TEXT        NOT NULL,
  release_manifest_id UUID        NOT NULL REFERENCES federis_release_manifests(id),
  deployment_id       UUID        REFERENCES federis_governed_deployments(id),
  environment         TEXT        NOT NULL,
  admission_snapshot_id UUID      REFERENCES federis_admission_snapshots(id),
  gate_checklist      JSONB       NOT NULL DEFAULT '{}'::jsonb,
  validation_status   TEXT        NOT NULL,
  approval_status     TEXT        NOT NULL,
  attestation_status  TEXT        NOT NULL,
  exception_status    TEXT        NOT NULL,
  policy_status       TEXT        NOT NULL,
  admission_decision  TEXT        NOT NULL,
  decision_rationale  TEXT        NOT NULL,
  decision_timestamp  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decision_by_id      TEXT        NOT NULL,
  restrictions        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  conditions          JSONB       NOT NULL DEFAULT '[]'::jsonb,
  monitoring_requirements JSONB   NOT NULL DEFAULT '{}'::jsonb,
  human_review_required BOOLEAN   NOT NULL DEFAULT FALSE,
  human_review_case_id UUID,
  valid_from          TIMESTAMPTZ NOT NULL,
  valid_until         TIMESTAMPTZ,
  revoked_at          TIMESTAMPTZ,
  revocation_reason   TEXT,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, gate_ref),
  CONSTRAINT admission_gate_environment_valid CHECK (
    environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION', 'DR_FAILOVER')
  ),
  CONSTRAINT admission_gate_validation_status_valid CHECK (
    validation_status IN ('VALID', 'INVALID', 'STALE', 'EXPIRED', 'NOT_REQUIRED')
  ),
  CONSTRAINT admission_gate_approval_status_valid CHECK (
    approval_status IN ('APPROVED', 'CONDITIONALLY_APPROVED', 'PENDING', 'REJECTED', 'EXPIRED')
  ),
  CONSTRAINT admission_gate_attestation_status_valid CHECK (
    attestation_status IN ('COMPLETE', 'PARTIAL', 'MISSING', 'EXPIRED')
  ),
  CONSTRAINT admission_gate_exception_status_valid CHECK (
    exception_status IN ('NONE', 'ACTIVE', 'EXPIRED', 'REVOKED')
  ),
  CONSTRAINT admission_gate_policy_status_valid CHECK (
    policy_status IN ('COMPLIANT', 'VIOLATION_DETECTED', 'ERROR', 'UNKNOWN')
  ),
  CONSTRAINT admission_gate_decision_valid CHECK (
    admission_decision IN ('ALLOW', 'ALLOW_WITH_CONDITIONS', 'REQUIRE_HUMAN_REVIEW',
                           'DENY', 'CONTAIN')
  )
);

CREATE INDEX IF NOT EXISTS idx_admission_gates_tenant_manifest
  ON federis_admission_gates (tenant_id, release_manifest_id);
CREATE INDEX IF NOT EXISTS idx_admission_gates_tenant_environment
  ON federis_admission_gates (tenant_id, environment);

ALTER TABLE federis_admission_gates ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_admission_gates FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admission_gates_rls_tenant ON federis_admission_gates;
CREATE POLICY admission_gates_rls_tenant
  ON federis_admission_gates
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_admission_gates IS
  'Admission gates enforcing validation, approval, attestation, exception and policy '
  'checks before deployment with signed decision and runtime restrictions';

-- ── Rollout Plans ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_rollout_plans (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  plan_ref            TEXT        NOT NULL,
  admission_gate_id   UUID        NOT NULL REFERENCES federis_admission_gates(id),
  rollout_strategy    TEXT        NOT NULL,
  target_environment  TEXT        NOT NULL,
  rollout_phases      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  current_phase       INTEGER     DEFAULT 0,
  rollout_status      TEXT        NOT NULL DEFAULT 'PLANNED',
  rollout_parameters  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  success_criteria    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  rollback_triggers   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  started_at         TIMESTAMPTZ,
  completed_at       TIMESTAMPTZ,
  execution_log       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, plan_ref),
  CONSTRAINT rollout_strategy_valid CHECK (
    rollout_strategy IN ('IMMEDIATE', 'CANARY', 'BLUE_GREEN', 'PARALLEL',
                          'PERCENTAGE_BASED', 'GEOGRAPHIC', 'USE_CASE_BASED')
  ),
  CONSTRAINT rollout_status_valid CHECK (
    rollout_status IN ('PLANNED', 'APPROVED', 'IN_PROGRESS', 'PAUSED', 'COMPLETED',
                       'ROLLED_BACK', 'FAILED', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_rollout_plans_tenant_gate
  ON federis_rollout_plans (tenant_id, admission_gate_id);

ALTER TABLE federis_rollout_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_rollout_plans FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rollout_plans_rls_tenant ON federis_rollout_plans;
CREATE POLICY rollout_plans_rls_tenant
  ON federis_rollout_plans
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_rollout_plans IS
  'Rollout plans with phases, success criteria, rollback triggers and execution log';

-- ── Runtime Attestations ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_runtime_attestations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  deployment_id       UUID        NOT NULL REFERENCES federis_governed_deployments(id),
  attestation_type    TEXT        NOT NULL,
  attestation_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attester_identity   TEXT        NOT NULL,
  attester_certificate_ref TEXT,
  attested_artifact_digest TEXT    NOT NULL,
  attested_configuration JSONB    NOT NULL DEFAULT '{}'::jsonb,
  attestation_result  TEXT        NOT NULL,
  verification_status  TEXT       NOT NULL DEFAULT 'PENDING',
  verification_timestamp TIMESTAMPTZ,
  verifier_id         TEXT,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT runtime_attestation_type_valid CHECK (
    attestation_type IN ('ARTIFACT_INTEGRITY', 'CONFIGURATION_INTEGRITY',
                         'DEPLOYMENT_IDENTITY', 'SECURITY_HARDENING',
                         'POLICY_COMPLIANCE', 'LICENSE_COMPLIANCE')
  ),
  CONSTRAINT runtime_attestation_result_valid CHECK (
    attestation_result IN ('PASS', 'FAIL', 'WARNING', 'ERROR', 'UNKNOWN')
  ),
  CONSTRAINT runtime_attestation_verification_valid CHECK (
    verification_status IN ('PENDING', 'VERIFIED', 'FAILED', 'EXPIRED')
  )
);

CREATE INDEX IF NOT EXISTS idx_runtime_attestations_tenant_deployment
  ON federis_runtime_attestations (tenant_id, deployment_id);

ALTER TABLE federis_runtime_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_runtime_attestations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS runtime_attestations_rls_tenant ON federis_runtime_attestations;
CREATE POLICY runtime_attestations_rls_tenant
  ON federis_runtime_attestations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_runtime_attestations IS
  'Runtime attestations verifying artifact integrity, configuration and policy compliance '
  'for deployed models';

-- ── Gateway Synchronization ─────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_gateway_sync_logs (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  gateway_id          TEXT        NOT NULL,
  sync_type          TEXT        NOT NULL,
  sync_timestamp      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  manifest_id         UUID        REFERENCES federis_release_manifests(id),
  admission_gate_id   UUID        REFERENCES federis_admission_gates(id),
  sync_status         TEXT        NOT NULL,
  gateway_response    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  retries             INTEGER     NOT NULL DEFAULT 0,
  error_message       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT gateway_sync_type_valid CHECK (
    sync_type IN ('ADMISSION_RULE_UPDATE', 'MANIFEST_PUSH', 'REVOCATION_PUSH',
                  'MONITORING_POLICY_UPDATE', 'CONFIGURATION_SYNC')
  ),
  CONSTRAINT gateway_sync_status_valid CHECK (
    sync_status IN ('PENDING', 'SUCCESS', 'FAILED', 'RETRYING', 'TIMEOUT')
  )
);

CREATE INDEX IF NOT EXISTS idx_gateway_sync_tenant_gateway
  ON federis_gateway_sync_logs (tenant_id, gateway_id, sync_timestamp DESC);

ALTER TABLE federis_gateway_sync_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_gateway_sync_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gateway_sync_rls_tenant ON federis_gateway_sync_logs;
CREATE POLICY gateway_sync_rls_tenant
  ON federis_gateway_sync_logs
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_gateway_sync_logs IS
  'Gateway synchronization logs tracking admission rule, manifest and revocation '
  'push operations';

COMMIT;
