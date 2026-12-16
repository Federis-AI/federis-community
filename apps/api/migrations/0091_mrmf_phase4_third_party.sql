-- Migration: 0091_mrmf_phase4_third_party.sql
-- Description: Phase 4 - Third Party Governance and Vendor Management
--   Creates tables for providers, services, contracts, assessments, audits
-- Created: 2026-09-03
-- Dependencies: Migration 0090

BEGIN;

-- ── Third Party Providers ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_third_party_providers (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  provider_ref        TEXT        NOT NULL,
  provider_name       TEXT        NOT NULL,
  provider_type       TEXT        NOT NULL,
  legal_entity_name   TEXT        NOT NULL,
  registration_number TEXT,
  jurisdiction        TEXT,
  website_url        TEXT,
  primary_contact     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  technical_contact  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  finance_contact     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  risk_rating        TEXT,
  risk_rating_date   TIMESTAMPTZ,
  relationship_start_date TIMESTAMPTZ NOT NULL,
  relationship_status TEXT        NOT NULL DEFAULT 'ACTIVE',
  strategic_importance TEXT,
  annual_spend_range  TEXT,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, provider_ref),
  CONSTRAINT provider_type_valid CHECK (
    provider_type IN ('MODEL_PROVIDER', 'DATA_PROVIDER', 'INFRASTRUCTURE_PROVIDER',
                      'PLATFORM_PROVIDER', 'SERVICES_PROVIDER', 'CONSULTANT', 'OTHER')
  ),
  CONSTRAINT provider_risk_rating_valid CHECK (
    risk_rating IS NULL OR risk_rating IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT provider_relationship_status_valid CHECK (
    relationship_status IN ('PROSPECTIVE', 'ACTIVE', 'UNDER_REVIEW', 'SUSPENDED',
                           'EXITING', 'TERMINATED')
  )
);

ALTER TABLE federis_third_party_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_third_party_providers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS providers_rls_tenant ON federis_third_party_providers;
CREATE POLICY providers_rls_tenant
  ON federis_third_party_providers
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_third_party_providers IS
  'Third party provider registry with contact information, risk rating and '
  'relationship status';

-- ── Provider Services ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_provider_services (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  provider_id         UUID        NOT NULL REFERENCES federis_third_party_providers(id),
  service_ref         TEXT        NOT NULL,
  service_name        TEXT        NOT NULL,
  service_type        TEXT        NOT NULL,
  service_category    TEXT        NOT NULL,
  description         TEXT,
  models_using_service JSONB      NOT NULL DEFAULT '[]'::jsonb,
  data_processed      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  criticality        TEXT        NOT NULL,
  availability_sla    NUMERIC,
  performance_sla     NUMERIC,
  support_hours       TEXT,
  support_contact    JSONB        NOT NULL DEFAULT '{}'::jsonb,
  api_documentation_url TEXT,
  service_status     TEXT        NOT NULL DEFAULT 'ACTIVE',
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, provider_id, service_ref),
  CONSTRAINT provider_service_type_valid CHECK (
    service_type IN ('MODEL_INFERENCE', 'DATA_FEED', 'TRAINING', 'HOSTING',
                     'INTEGRATION', 'CONSULTING', 'SUPPORT', 'OTHER')
  ),
  CONSTRAINT provider_service_criticality_valid CHECK (
    criticality IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')
  ),
  CONSTRAINT provider_service_status_valid CHECK (
    service_status IN ('ACTIVE', 'DEPRECATED', 'SUSPENDED', 'TERMINATED')
  )
);

CREATE INDEX IF NOT EXISTS idx_provider_services_tenant_provider
  ON federis_provider_services (tenant_id, provider_id);

ALTER TABLE federis_provider_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_provider_services FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_services_rls_tenant ON federis_provider_services;
CREATE POLICY provider_services_rls_tenant
  ON federis_provider_services
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_provider_services IS
  'Provider services catalog with SLAs, criticality rating and model dependencies';

-- ── Provider Contracts ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_provider_contracts (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  provider_id         UUID        NOT NULL REFERENCES federis_third_party_providers(id),
  service_id         UUID         REFERENCES federis_provider_services(id),
  contract_ref       TEXT         NOT NULL,
  contract_type      TEXT         NOT NULL,
  contract_status    TEXT        NOT NULL DEFAULT 'DRAFT',
  contract_start_date DATE        NOT NULL,
  contract_end_date   DATE,
  renewal_terms      TEXT,
  annual_value       NUMERIC,
  currency           TEXT        NOT NULL DEFAULT 'INR',
  confidentiality_level TEXT      NOT NULL,
  data_processing_terms JSONB     NOT NULL DEFAULT '{}'::jsonb,
  audit_rights       JSONB       NOT NULL DEFAULT '{}'::jsonb,
  liability_terms    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  termination_clauses JSONB       NOT NULL DEFAULT '{}'::jsonb,
  sla_terms          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  data_portability_terms JSONB    NOT NULL DEFAULT '{}'::jsonb,
  security_requirements JSONB     NOT NULL DEFAULT '{}'::jsonb,
  business_continuity_clauses JSONB NOT NULL DEFAULT '{}'::jsonb,
  contract_document_ref TEXT,
  approved_by_id    TEXT,
  approved_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by        TEXT         NOT NULL,
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version       INTEGER      NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, contract_ref),
  CONSTRAINT contract_type_valid CHECK (
    contract_type IN ('MASTER_AGREEMENT', 'SERVICE_AGREEMENT', 'DATA_PROCESSING_AGREEMENT',
                      'LICENSE', 'CONSULTING_AGREEMENT', 'PILOT_AGREEMENT')
  ),
  CONSTRAINT contract_status_valid CHECK (
    contract_status IN ('DRAFT', 'NEGOTIATION', 'UNDER_REVIEW', 'SIGNED',
                        'ACTIVE', 'EXPIRED', 'TERMINATED', 'RENEWED')
  )
);

CREATE INDEX IF NOT EXISTS idx_provider_contracts_tenant_provider
  ON federis_provider_contracts (tenant_id, provider_id);

ALTER TABLE federis_provider_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_provider_contracts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_contracts_rls_tenant ON federis_provider_contracts;
CREATE POLICY provider_contracts_rls_tenant
  ON federis_provider_contracts
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_provider_contracts IS
  'Provider contracts with audit rights, liability terms, SLAs and security requirements';

-- ── Provider Assessments ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_provider_assessments (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  provider_id         UUID        NOT NULL REFERENCES federis_third_party_providers(id),
  service_id         UUID         REFERENCES federis_provider_services(id),
  assessment_type     TEXT        NOT NULL,
  assessment_date     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  assessor_id         TEXT        NOT NULL,
  assessment_scope    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  criteria_evaluated  JSONB       NOT NULL DEFAULT '{}'::jsonb,
  findings           JSONB        NOT NULL DEFAULT '[]'::jsonb,
  overall_rating      TEXT        NOT NULL,
  risks_identified    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  mitigation_recommendations JSONB NOT NULL DEFAULT '[]'::jsonb,
  follow_up_required  BOOLEAN     NOT NULL DEFAULT FALSE,
  follow_up_date      TIMESTAMPTZ,
  next_assessment_date TIMESTAMPTZ,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT provider_assessment_type_valid CHECK (
    assessment_type IN ('DUE_DILIGENCE', 'PERIODIC_REVIEW', 'INCIDENT_DRIVEN',
                         'CONTRACT_RENEWAL', 'AUDIT', 'SECURITY_ASSESSMENT')
  ),
  CONSTRAINT provider_assessment_rating_valid CHECK (
    overall_rating IN ('SATISFACTORY', 'ACCEPTABLE_WITH_CONDITIONS',
                       'NEEDS_IMPROVEMENT', 'UNSATISFACTORY')
  )
);

CREATE INDEX IF NOT EXISTS idx_provider_assessments_tenant_provider
  ON federis_provider_assessments (tenant_id, provider_id);

ALTER TABLE federis_provider_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_provider_assessments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_assessments_rls_tenant ON federis_provider_assessments;
CREATE POLICY provider_assessments_rls_tenant
  ON federis_provider_assessments
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_provider_assessments IS
  'Provider assessments with due diligence, findings, risks and mitigation recommendations';

-- ── Provider Audit Rights ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_provider_audit_rights (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  provider_id         UUID        NOT NULL REFERENCES federis_third_party_providers(id),
  contract_id        UUID         REFERENCES federis_provider_contracts(id),
  audit_type         TEXT        NOT NULL,
  audit_scope        JSONB       NOT NULL DEFAULT '[]'::jsonb,
  audit_frequency    TEXT        NOT NULL,
  last_exercise_date TIMESTAMPTZ,
  next_exercise_date  TIMESTAMPTZ,
  audit_rights_exercised BOOLEAN NOT NULL DEFAULT FALSE,
  audit_findings     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  remediation_required BOOLEAN   NOT NULL DEFAULT FALSE,
  remediation_status  TEXT,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by         TEXT         NOT NULL,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version        INTEGER      NOT NULL DEFAULT 1,

  CONSTRAINT provider_audit_type_valid CHECK (
    audit_type IN ('FINANCIAL', 'SECURITY', 'COMPLIANCE', 'OPERATIONAL', 'DATA_PROCESSING',
                   'ACCESS_CONTROL', 'BUSINESS_CONTINUITY', 'MIXED')
  ),
  CONSTRAINT provider_audit_frequency_valid CHECK (
    audit_frequency IN ('ANNUAL', 'BIENNIAL', 'QUINQUENNIAL', 'ON_DEMAND',
                        'AD_HOC', 'CONTINUOUS')
  )
);

CREATE INDEX IF NOT EXISTS idx_provider_audit_rights_tenant_provider
  ON federis_provider_audit_rights (tenant_id, provider_id);

ALTER TABLE federis_provider_audit_rights ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_provider_audit_rights FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_audit_rights_rls_tenant ON federis_provider_audit_rights;
CREATE POLICY provider_audit_rights_rls_tenant
  ON federis_provider_audit_rights
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_provider_audit_rights IS
  'Provider audit rights with exercise tracking, findings and remediation';

-- ── Provider Concentration ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_provider_concentration (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  assessment_date     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  concentration_type   TEXT        NOT NULL,
  provider_id         UUID        REFERENCES federis_third_party_providers(id),
  concentration_percentage NUMERIC NOT NULL,
  threshold_percentage NUMERIC    NOT NULL DEFAULT 25,
  exceeds_threshold    BOOLEAN    NOT NULL,
  affected_models     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  affected_deployments JSONB      NOT NULL DEFAULT '[]'::jsonb,
  risk_assessment     TEXT,
  mitigation_plan     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT provider_concentration_type_valid CHECK (
    concentration_type IN ('SINGLE_PROVIDER', 'PROVIDER_FAMILY', 'SERVICE_TYPE',
                            'GEOGRAPHY', 'TECHNOLOGY')
  )
);

CREATE INDEX IF NOT EXISTS idx_provider_concentration_tenant_date
  ON federis_provider_concentration (tenant_id, assessment_date DESC);

ALTER TABLE federis_provider_concentration ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_provider_concentration FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_concentration_rls_tenant ON federis_provider_concentration;
CREATE POLICY provider_concentration_rls_tenant
  ON federis_provider_concentration
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_provider_concentration IS
  'Provider concentration risk assessment with threshold monitoring and mitigation plans';

-- ── Provider Exit Plans ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_provider_exit_plans (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  provider_id         UUID        NOT NULL REFERENCES federis_third_party_providers(id),
  exit_type          TEXT         NOT NULL,
  exit_reason        TEXT         NOT NULL,
  planned_exit_date  TIMESTAMPTZ,
  transition_strategy TEXT        NOT NULL,
  replacement_provider_id UUID     REFERENCES federis_third_party_providers(id),
  transition_steps   JSONB        NOT NULL DEFAULT '[]'::jsonb,
  data_migration_plan JSONB       NOT NULL DEFAULT '{}'::jsonb,
  service_continuity_plan JSONB   NOT NULL DEFAULT '{}'::jsonb,
  communication_plan JSONB        NOT NULL DEFAULT '{}'::jsonb,
  risk_assessment   JSONB        NOT NULL DEFAULT '{}'::jsonb,
  cost_estimate     NUMERIC,
  exit_status       TEXT        NOT NULL DEFAULT 'PLANNING',
  test_results      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_by        TEXT         NOT NULL,
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  row_version       INTEGER      NOT NULL DEFAULT 1,

  CONSTRAINT provider_exit_type_valid CHECK (
    exit_type IN ('PLANNED_TRANSITION', 'FORCED_EXIT', 'PROVIDER_EXIT',
                  'CONTRACT_EXPIRATION', 'REGULATORY_REQUIREMENT', 'RISK_MITIGATION')
  ),
  CONSTRAINT provider_exit_status_valid CHECK (
    exit_status IN ('PLANNING', 'APPROVED', 'IN_PROGRESS', 'TESTING',
                    'EXECUTION', 'COMPLETED', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_provider_exit_plans_tenant_provider
  ON federis_provider_exit_plans (tenant_id, provider_id);

ALTER TABLE federis_provider_exit_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_provider_exit_plans FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_exit_plans_rls_tenant ON federis_provider_exit_plans;
CREATE POLICY provider_exit_plans_rls_tenant
  ON federis_provider_exit_plans
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_provider_exit_plans IS
  'Provider exit plans with transition strategy, data migration and service continuity';

COMMIT;
