-- Migration: 0080_mrmf_phase1_inventory.sql
-- Description: Phase 1 - Universal Model Inventory and Dependency Graph
--   Creates the authoritative governance ledger for:
--   - Models with stable logical IDs
--   - Model versions with immutable identity
--   - Model use cases, deployments and dependencies
--   - Model passport attestations
-- Created: 2026-09-03
-- Dependencies: Migration 0079

BEGIN;

-- ── MRMF Model Registry (links to existing model_catalog) ─────────────────────

CREATE TABLE IF NOT EXISTS federis_mrmf_models (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_catalog_id    UUID        NOT NULL REFERENCES federis_model_catalog(model_id),
  logical_id          TEXT        NOT NULL,
  model_type          TEXT        NOT NULL,
  taxonomy_version_id UUID        REFERENCES federis_model_taxonomy_versions(id),
  origin              TEXT        NOT NULL DEFAULT 'INTERNAL',
  current_version_id  UUID        REFERENCES federis_model_versions(version_id),
  owner_user_id       TEXT        NOT NULL,
  developer_user_id   TEXT,
  business_line       TEXT,
  critical_process    TEXT,
  description         TEXT,
  intended_use        TEXT        NOT NULL,
  limitations         TEXT,
  prohibited_uses     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  lifecycle_state     TEXT        NOT NULL DEFAULT 'PROPOSED',
  governance_status   TEXT        NOT NULL DEFAULT 'INCOMPLETE',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, logical_id),
  CONSTRAINT mrmf_model_type_valid CHECK (
    model_type IN ('STATISTICAL', 'ML', 'RULES', 'SCORECARD', 'SPREADSHEET', 
                   'AI_GENERATIVE', 'FOUNDATION_MODEL', 'HYBRID', 'OTHER')
  ),
  CONSTRAINT mrmf_model_origin_valid CHECK (
    origin IN ('INTERNAL', 'VENDOR', 'HYBRID', 'OPEN_SOURCE')
  ),
  CONSTRAINT mrmf_model_lifecycle_state_valid CHECK (
    lifecycle_state IN ('PROPOSED', 'UNDER_DEVELOPMENT', 'VALIDATION_PENDING',
                        'APPROVAL_PENDING', 'APPROVED', 'DEPLOYMENT_PENDING',
                        'ACTIVE', 'RESTRICTED', 'SUSPENDED', 'INACTIVE',
                        'DECOMMISSIONED', 'MATERIAL_CHANGE_PENDING', 'REJECTED')
  ),
  CONSTRAINT mrmf_model_governance_status_valid CHECK (
    governance_status IN ('INCOMPLETE', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'ARCHIVED')
  )
);

CREATE INDEX IF NOT EXISTS idx_mrmf_models_tenant_owner
  ON federis_mrmf_models (tenant_id, owner_user_id);
CREATE INDEX IF NOT EXISTS idx_mrmf_models_tenant_state
  ON federis_mrmf_models (tenant_id, lifecycle_state);
CREATE INDEX IF NOT EXISTS idx_mrmf_models_tenant_type
  ON federis_mrmf_models (tenant_id, model_type);
CREATE INDEX IF NOT EXISTS idx_mrmf_models_catalog
  ON federis_mrmf_models (model_catalog_id);

ALTER TABLE federis_mrmf_models ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_mrmf_models FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mrmf_models_rls_tenant ON federis_mrmf_models;
CREATE POLICY mrmf_models_rls_tenant
  ON federis_mrmf_models
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_mrmf_models IS
  'MRMF governance layer for models. Links to existing model_catalog for artifact '
  'management while adding governance-specific metadata like logical_id, lifecycle, and attestations.';

-- ── Model Use Cases ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_model_use_cases (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  use_case_code       TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  decision_type       TEXT        NOT NULL,
  customer_facing      BOOLEAN     NOT NULL DEFAULT FALSE,
  approved_channels   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  permitted_users     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  permitted_roles     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  human_oversight_mode TEXT       NOT NULL DEFAULT 'HUMAN_IN_LOOP',
  confirmation_required BOOLEAN   NOT NULL DEFAULT FALSE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, model_id, use_case_code),
  CONSTRAINT use_case_decision_type_valid CHECK (
    decision_type IN ('ADVISORY', 'INFLUENTIAL', 'DETERMINATIVE')
  ),
  CONSTRAINT use_case_human_oversight_mode_valid CHECK (
    human_oversight_mode IN ('HUMAN_IN_LOOP', 'HUMAN_ON_LOOP', 'HUMAN_IN_COMMAND')
  )
);

CREATE INDEX IF NOT EXISTS idx_use_cases_tenant_model
  ON federis_model_use_cases (tenant_id, model_id);

ALTER TABLE federis_model_use_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_use_cases FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS use_cases_rls_tenant ON federis_model_use_cases;
CREATE POLICY use_cases_rls_tenant
  ON federis_model_use_cases
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_use_cases IS
  'Approved use cases per model. decision_type and human_oversight_mode '
  'determine proportionate controls and required human intervention.';

-- ── Model Deployments ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_governed_deployments (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_version_id    UUID        NOT NULL REFERENCES federis_model_versions(version_id),
  use_case_id         UUID        REFERENCES federis_model_use_cases(id),
  environment         TEXT        NOT NULL,
  deployment_manifest  JSONB       NOT NULL,
  release_manifest_ref TEXT,
  deployed_at         TIMESTAMPTZ,
  deployed_by_id      TEXT,
  rollout_strategy    TEXT        NOT NULL DEFAULT 'IMMEDIATE',
  rollback_target_id  UUID        REFERENCES federis_governed_deployments(id),
  current_status      TEXT        NOT NULL DEFAULT 'PENDING',
  termination_at      TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT governed_deployment_environment_valid CHECK (
    environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION', 'DR_FAILOVER')
  ),
  CONSTRAINT governed_deployment_rollout_strategy_valid CHECK (
    rollout_strategy IN ('IMMEDIATE', 'CANARY', 'BLUE_GREEN', 'PARALLEL')
  ),
  CONSTRAINT governed_deployment_status_valid CHECK (
    current_status IN ('PENDING', 'ACTIVATING', 'ACTIVE', 'SCALING',
                       'CONTAINED', 'ROLLING_BACK', 'INACTIVE', 'FAILED')
  )
);

CREATE INDEX IF NOT EXISTS idx_governed_deployments_tenant_version
  ON federis_governed_deployments (tenant_id, model_version_id);
CREATE INDEX IF NOT EXISTS idx_governed_deployments_tenant_status
  ON federis_governed_deployments (tenant_id, current_status);

ALTER TABLE federis_governed_deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governed_deployments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS governed_deployments_rls_tenant ON federis_governed_deployments;
CREATE POLICY governed_deployments_rls_tenant
  ON federis_governed_deployments
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_governed_deployments IS
  'Controlled deployments bound to exact version manifest. '
  'Runtime identity must match release_manifest_ref for governed traffic.';

-- ── Model Dependencies ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_model_dependencies (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  source_model_id     UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  target_model_id     UUID        REFERENCES federis_mrmf_models(id),
  target_dataset_id   TEXT,
  target_provider_id  TEXT,
  target_system_id    TEXT,
  dependency_type     TEXT        NOT NULL,
  criticality         TEXT        NOT NULL DEFAULT 'MEDIUM',
  substitution_available BOOLEAN  NOT NULL DEFAULT FALSE,
  substitution_model_id UUID      REFERENCES federis_mrmf_models(id),
  description         TEXT,
  effective_from      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  effective_until     TIMESTAMPTZ,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT dependency_type_valid CHECK (
    dependency_type IN ('INPUT', 'MODEL', 'DATASET', 'PROVIDER', 'SYSTEM', 'OTHER')
  ),
  CONSTRAINT dependency_criticality_valid CHECK (
    criticality IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT dependency_has_target CHECK (
    target_model_id IS NOT NULL OR target_dataset_id IS NOT NULL OR
    target_provider_id IS NOT NULL OR target_system_id IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_dependencies_tenant_source
  ON federis_model_dependencies (tenant_id, source_model_id);
CREATE INDEX IF NOT EXISTS idx_dependencies_tenant_target_model
  ON federis_model_dependencies (tenant_id, target_model_id);

ALTER TABLE federis_model_dependencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_dependencies FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dependencies_rls_tenant ON federis_model_dependencies;
CREATE POLICY dependencies_rls_tenant
  ON federis_model_dependencies
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_dependencies IS
  'Upstream and downstream dependency graph. Supports model, dataset, provider '
  'and system-level dependencies with criticality and substitution metadata.';

-- ── Model Passport Attestations ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_model_passport_attestations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  attestation_type    TEXT        NOT NULL,
  attested_by_id      TEXT        NOT NULL,
  attested_by         TEXT        NOT NULL,
  attested_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  valid_from          TIMESTAMPTZ  NOT NULL,
  valid_until         TIMESTAMPTZ,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  status              TEXT        NOT NULL DEFAULT 'VALID',
  revocation_reason   TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT passport_attestation_type_valid CHECK (
    attestation_type IN (
      'OWNER_ACCOUNTABILITY', 'VALIDATOR_INDEPENDENCE', 'DATA_GOVERNANCE',
      'SECURITY_READINESS', 'BCM_PLANNED', 'PERFORMANCE_ACCEPTABLE',
      'FAIRNESS_REVIEWED', 'EXPLAINABILITY_ACCEPTABLE', 'HUMAN_OVERSIGHT_READY',
      'CUSTOMER_DISCLOSED', 'VENDOR_DUE_DILIGENCE'
    )
  ),
  CONSTRAINT passport_attestation_status_valid CHECK (
    status IN ('VALID', 'EXPIRED', 'REVOKED', 'SUPERSEDED')
  )
);

CREATE INDEX IF NOT EXISTS idx_passport_tenant_model
  ON federis_model_passport_attestations (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_passport_tenant_status
  ON federis_model_passport_attestations (tenant_id, status);

ALTER TABLE federis_model_passport_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_passport_attestations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS passport_rls_tenant ON federis_model_passport_attestations;
CREATE POLICY passport_rls_tenant
  ON federis_model_passport_attestations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_passport_attestations IS
  'Immutable model passport attestations covering accountability, independence, '
  'readiness, fairness, explainability, oversight and consumer protection fields.';

COMMIT;
