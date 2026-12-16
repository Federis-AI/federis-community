-- Migration: 0079_mrmf_phase1_framework.sql
-- Description: Phase 1 - MRMF Policy Administration Foundation
--   Creates the authoritative governance ledger for:
--   - MRMF Framework versions with taxonomy, control profiles
--   - Control definitions and obligation-control mappings
--   - Risk tier profiles with proportionate control requirements
-- Created: 2026-09-03
-- Dependencies: Migration 0078 (tenant-isolated governance safety)

BEGIN;

-- ── MRMF Framework Versions ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_mrmf_framework_versions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  version_number      INTEGER     NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  effective_from      TIMESTAMPTZ NOT NULL,
  effective_until     TIMESTAMPTZ,
  approved_at         TIMESTAMPTZ,
  approved_by_id      TEXT,
  approval_evidence_ref TEXT,
  predecessor_id      UUID        REFERENCES federis_mrmf_framework_versions(id),
  review_due_at       TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,
  publication_status  TEXT        NOT NULL DEFAULT 'DRAFT',
  
  CONSTRAINT mrmf_version_number_positive CHECK (version_number > 0),
  CONSTRAINT mrmf_effective_until_after_from CHECK (
    effective_until IS NULL OR effective_until > effective_from
  ),
  CONSTRAINT mrmf_review_after_effective CHECK (review_due_at >= effective_from),
  CONSTRAINT mrmf_publication_status_valid CHECK (publication_status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED')),
  CONSTRAINT mrmf_published_has_approval CHECK (
    publication_status <> 'PUBLISHED' OR (approved_at IS NOT NULL AND approved_by_id IS NOT NULL)
  ),
  CONSTRAINT mrmf_framework_maker_checker CHECK (
    publication_status <> 'PUBLISHED' OR approved_by_id <> created_by
  )
);

ALTER TABLE federis_mrmf_framework_versions
  ALTER COLUMN approved_at DROP NOT NULL,
  ALTER COLUMN approved_by_id DROP NOT NULL;
ALTER TABLE federis_mrmf_framework_versions
  ADD COLUMN IF NOT EXISTS publication_status TEXT NOT NULL DEFAULT 'DRAFT';

CREATE INDEX IF NOT EXISTS idx_mrmf_framework_tenant_effective
  ON federis_mrmf_framework_versions (tenant_id, effective_from, effective_until);
CREATE INDEX IF NOT EXISTS idx_mrmf_framework_tenant_version
  ON federis_mrmf_framework_versions (tenant_id, version_number);

ALTER TABLE federis_mrmf_framework_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_mrmf_framework_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mrmf_framework_rls_tenant ON federis_mrmf_framework_versions;
CREATE POLICY mrmf_framework_rls_tenant
  ON federis_mrmf_framework_versions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_mrmf_framework_versions IS
  'Versioned MRMF policy documents. Each version is immutable after approval; '
  'changes create new versions with explicit predecessor linkage.';

CREATE OR REPLACE FUNCTION federis_reject_published_framework_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.publication_status = 'PUBLISHED' THEN
    RAISE EXCEPTION 'published MRMF framework versions are immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS mrmf_framework_published_immutable
  ON federis_mrmf_framework_versions;
CREATE TRIGGER mrmf_framework_published_immutable
  BEFORE UPDATE OR DELETE ON federis_mrmf_framework_versions
  FOR EACH ROW EXECUTE FUNCTION federis_reject_published_framework_mutation();

-- ── Model Taxonomy Versions ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_model_taxonomy_versions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  framework_id        UUID        NOT NULL REFERENCES federis_mrmf_framework_versions(id),
  version_number      INTEGER     NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  model_types         JSONB       NOT NULL DEFAULT '[]'::jsonb,
  approved_at         TIMESTAMPTZ NOT NULL,
  approved_by_id      TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, framework_id, version_number)
);

ALTER TABLE federis_model_taxonomy_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_taxonomy_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS model_taxonomy_rls_tenant ON federis_model_taxonomy_versions;
CREATE POLICY model_taxonomy_rls_tenant
  ON federis_model_taxonomy_versions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_model_taxonomy_versions IS
  'Canonical model classification taxonomy. model_types contains approved '
  'model type definitions (statistical, rules, AI/ML, spreadsheet, hybrid, etc.).';

-- ── Control Definitions ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_control_definitions (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  control_code        TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  category            TEXT        NOT NULL,
  severity            TEXT        NOT NULL DEFAULT 'MEDIUM',
  frequency            TEXT        NOT NULL DEFAULT 'CONTINUOUS',
  owner_role          TEXT,
  evidence_requirements JSONB      NOT NULL DEFAULT '[]'::jsonb,
  scope_criteria      JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, control_code),
  CONSTRAINT control_severity_valid CHECK (
    severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT control_frequency_valid CHECK (
    frequency IN ('CONTINUOUS', 'DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'ANNUALLY', 'ON_DEMAND')
  )
);

CREATE INDEX IF NOT EXISTS idx_control_def_tenant_category
  ON federis_control_definitions (tenant_id, category);
CREATE INDEX IF NOT EXISTS idx_control_def_tenant_code
  ON federis_control_definitions (tenant_id, control_code);

ALTER TABLE federis_control_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_control_definitions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS control_def_rls_tenant ON federis_control_definitions;
CREATE POLICY control_def_rls_tenant
  ON federis_control_definitions
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_control_definitions IS
  'Platform control catalogue. control_code is the stable identifier; '
  'evidence_requirements specifies what evidence proves control operation.';

-- ── Control Profiles (tier-specific control configurations) ─────────────────

CREATE TABLE IF NOT EXISTS federis_control_profiles (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  framework_id        UUID        NOT NULL REFERENCES federis_mrmf_framework_versions(id),
  profile_code        TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT,
  tier_threshold      TEXT        NOT NULL,
  control_overrides   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  approved_at         TIMESTAMPTZ NOT NULL,
  approved_by_id      TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, framework_id, profile_code),
  CONSTRAINT control_profile_tier_valid CHECK (
    tier_threshold IN ('TIER_1_CRITICAL', 'TIER_2_HIGH', 'TIER_3_MEDIUM', 'TIER_4_LOW', 'ALL')
  )
);

ALTER TABLE federis_control_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_control_profiles FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS control_profile_rls_tenant ON federis_control_profiles;
CREATE POLICY control_profile_rls_tenant
  ON federis_control_profiles
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_control_profiles IS
  'Risk-tier-proportionate control profiles. control_overrides maps control_code '
  'to tier-specific requirements (frequency, evidence type, approval level).';

-- ── Obligation-Control Mappings ────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_obligation_control_mappings (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  framework_id        UUID        NOT NULL REFERENCES federis_mrmf_framework_versions(id),
  control_id          UUID        NOT NULL REFERENCES federis_control_definitions(id),
  obligation_ref      TEXT        NOT NULL,
  obligation_text     TEXT        NOT NULL,
  control_owner       TEXT,
  implementation_status TEXT      NOT NULL DEFAULT 'NOT_IMPLEMENTED',
  evidence_location   TEXT,
  last_verified_at    TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT oblication_status_valid CHECK (
    implementation_status IN (
      'NOT_IMPLEMENTED', 'PARTIAL', 'IMPLEMENTED', 'RUNTIME_VERIFIED', 
      'SITE_ACCEPTED', 'EXTERNALLY_ASSURED', 'NOT_APPLICABLE'
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_obligation_mapping_framework
  ON federis_obligation_control_mappings (framework_id);
CREATE INDEX IF NOT EXISTS idx_obligation_mapping_control
  ON federis_obligation_control_mappings (control_id);
CREATE INDEX IF NOT EXISTS idx_obligation_mapping_tenant_obligation
  ON federis_obligation_control_mappings (tenant_id, obligation_ref);

ALTER TABLE federis_obligation_control_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_obligation_control_mappings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS obligation_mapping_rls_tenant ON federis_obligation_control_mappings;
CREATE POLICY obligation_mapping_rls_tenant
  ON federis_obligation_control_mappings
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_obligation_control_mappings IS
  'Traceability from regulatory/banking obligations to platform controls. '
  'obligation_ref typically cites RBI MRMF paragraph numbers or other standards.';

-- ── Immutable governance audit ledger ───────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_governance_audit_events (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  event_type          TEXT        NOT NULL,
  aggregate_type      TEXT        NOT NULL,
  aggregate_id        UUID        NOT NULL,
  aggregate_version   INTEGER     NOT NULL,
  actor_id            TEXT        NOT NULL,
  event_payload       JSONB       NOT NULL DEFAULT '{}'::jsonb,
  occurred_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_governance_audit_tenant_aggregate
  ON federis_governance_audit_events
  (tenant_id, aggregate_type, aggregate_id, aggregate_version);

ALTER TABLE federis_governance_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governance_audit_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS governance_audit_rls_tenant ON federis_governance_audit_events;
CREATE POLICY governance_audit_rls_tenant
  ON federis_governance_audit_events
  AS PERMISSIVE FOR ALL
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

CREATE OR REPLACE FUNCTION federis_reject_governance_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'governance audit events are append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS governance_audit_events_immutable
  ON federis_governance_audit_events;
CREATE TRIGGER governance_audit_events_immutable
  BEFORE UPDATE OR DELETE ON federis_governance_audit_events
  FOR EACH ROW EXECUTE FUNCTION federis_reject_governance_audit_mutation();

COMMENT ON TABLE federis_governance_audit_events IS
  'Append-only audit events committed atomically with MRMF aggregate mutations.';

-- ── Outbox for governance domain events ─────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_governance_outbox (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  event_type          TEXT        NOT NULL,
  schema_version      TEXT        NOT NULL,
  aggregate_type      TEXT        NOT NULL,
  aggregate_id        UUID        NOT NULL,
  aggregate_version   INTEGER     NOT NULL,
  payload             JSONB       NOT NULL,
  occurred_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  actor_id            TEXT        NOT NULL,
  correlation_id      UUID,
  causation_id        UUID,
  policy_version_id   UUID,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  delivered_at        TIMESTAMPTZ,
  delivery_attempts   INTEGER     NOT NULL DEFAULT 0,
  next_attempt_at     TIMESTAMPTZ,
  last_error          TEXT,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  CONSTRAINT outbox_delivery_attempts_positive CHECK (delivery_attempts >= 0)
);

CREATE INDEX IF NOT EXISTS idx_outbox_tenant_undelivered
  ON federis_governance_outbox (tenant_id, delivered_at, next_attempt_at)
  WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_outbox_aggregate
  ON federis_governance_outbox (aggregate_type, aggregate_id);

ALTER TABLE federis_governance_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_governance_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS outbox_rls_tenant ON federis_governance_outbox;
CREATE POLICY outbox_rls_tenant
  ON federis_governance_outbox
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_governance_outbox IS
  'Transactional outbox for governance domain events. Workers deliver to '
  'integration adapters and record delivery receipts.';

COMMIT;
