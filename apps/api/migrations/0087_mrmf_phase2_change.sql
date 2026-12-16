-- Migration: 0087_mrmf_phase2_change.sql
-- Description: Phase 2 - Change Management Domain
--   Creates tables for change requests, impact assessment, classification, approvals
-- Created: 2026-09-03
-- Dependencies: Migration 0086

BEGIN;

-- ── Change Requests ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_change_requests (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  change_ref          TEXT        NOT NULL,
  model_id            UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  change_type         TEXT        NOT NULL,
  change_category     TEXT        NOT NULL,
  title               TEXT        NOT NULL,
  description         TEXT        NOT NULL,
  rationale           TEXT        NOT NULL,
  change_manifest     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  affected_versions   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  affected_deployments JSONB      NOT NULL DEFAULT '[]'::jsonb,
  affected_use_cases  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  materiality_assessment TEXT,
  risk_impact_assessment TEXT,
  requested_by_id     TEXT        NOT NULL,
  request_date        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  target_implementation_date TIMESTAMPTZ,
  current_status      TEXT        NOT NULL DEFAULT 'REQUESTED',
  approval_request_id UUID        REFERENCES federis_approval_requests(id),
  implementation_id   UUID,
  rollback_request_id UUID,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, change_ref),
  CONSTRAINT change_request_type_valid CHECK (
    change_type IN ('PARAMETER_MODIFICATION', 'DATA_CHANGE', 'FEATURE_MODIFICATION',
                    'RETRAINING', 'ALGORITHM_UPDATE', 'SYSTEM_MIGRATION',
                    'DEPENDENCY_UPDATE', 'CONFIGURATION_CHANGE', 'OTHER')
  ),
  CONSTRAINT change_request_category_valid CHECK (
    change_category IN ('MINOR', 'MODERATE', 'MATERIAL', 'CRITICAL')
  ),
  CONSTRAINT change_request_status_valid CHECK (
    current_status IN ('REQUESTED', 'IMPACT_ASSESSMENT', 'CLASSIFICATION_REVIEW',
                       'APPROVAL_PENDING', 'APPROVED', 'REJECTED', 'IMPLEMENTATION',
                       'VALIDATION_PENDING', 'COMPLETED', 'ROLLED_BACK', 'CANCELLED')
  )
);

CREATE INDEX IF NOT EXISTS idx_change_requests_tenant_model
  ON federis_change_requests (tenant_id, model_id);
CREATE INDEX IF NOT EXISTS idx_change_requests_tenant_status
  ON federis_change_requests (tenant_id, current_status);

ALTER TABLE federis_change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_change_requests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS change_requests_rls_tenant ON federis_change_requests;
CREATE POLICY change_requests_rls_tenant
  ON federis_change_requests
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_change_requests IS
  'Change requests with classification, materiality assessment and approval routing';

-- ── Change Impact Assessments ───────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_change_impact_assessments (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  change_request_id   UUID        NOT NULL REFERENCES federis_change_requests(id),
  assessed_by_id      TEXT        NOT NULL,
  assessment_date     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  performance_impact   TEXT,
  fairness_impact     TEXT,
  security_impact     TEXT,
  compliance_impact   TEXT,
  operational_impact  TEXT,
  downstream_dependency_impact TEXT,
  upstream_data_impact TEXT,
  risk_tier_change    BOOLEAN     NOT NULL DEFAULT FALSE,
  tier_impact_from    TEXT,
  tier_impact_to      TEXT,
  control_impact      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  validation_impact   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  monitoring_impact   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  revalidation_required BOOLEAN   NOT NULL DEFAULT FALSE,
  revalidation_scope  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT tier_impact_valid CHECK (
    tier_impact_from IS NULL OR tier_impact_from IN ('TIER_1_CRITICAL', 'TIER_2_HIGH',
                                                       'TIER_3_MEDIUM', 'TIER_4_LOW')
  )
);

CREATE INDEX IF NOT EXISTS idx_change_impact_request
  ON federis_change_impact_assessments (change_request_id);

ALTER TABLE federis_change_impact_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_change_impact_assessments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS change_impact_rls_tenant ON federis_change_impact_assessments;
CREATE POLICY change_impact_rls_tenant
  ON federis_change_impact_assessments
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_change_impact_assessments IS
  'Detailed impact assessments covering performance, fairness, security, compliance '
  'and dependency analysis for change requests';

-- ── Change Implementation Records ───────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_change_implementations (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  change_request_id   UUID        NOT NULL REFERENCES federis_change_requests(id),
  implementation_plan JSONB       NOT NULL DEFAULT '{}'::jsonb,
  pre_implementation_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  post_implementation_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  implemented_by_id   TEXT        NOT NULL,
  implementation_start TIMESTAMPTZ NOT NULL,
  implementation_end  TIMESTAMPTZ,
  implementation_status TEXT       NOT NULL DEFAULT 'IN_PROGRESS',
  verification_results JSONB       NOT NULL DEFAULT '{}'::jsonb,
  issues_encountered  JSONB       NOT NULL DEFAULT '[]'::jsonb,
  rollback_ready      BOOLEAN     NOT NULL DEFAULT FALSE,
  rollback_plan       JSONB       NOT NULL DEFAULT '{}'::jsonb,
  evidence_refs       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_version         INTEGER     NOT NULL DEFAULT 1,

  CONSTRAINT change_implementation_status_valid CHECK (
    implementation_status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED', 'ROLLED_BACK',
                              'VERIFICATION_PENDING', 'VERIFIED')
  )
);

CREATE INDEX IF NOT EXISTS idx_change_implementations_request
  ON federis_change_implementations (change_request_id);

ALTER TABLE federis_change_implementations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_change_implementations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS change_implementations_rls_tenant ON federis_change_implementations;
CREATE POLICY change_implementations_rls_tenant
  ON federis_change_implementations
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_change_implementations IS
  'Change implementation records with pre/post snapshots, verification results '
  'and rollback readiness';

-- ── Provider Change Notifications ────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS federis_provider_change_notifications (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT        NOT NULL,
  provider_id         TEXT        NOT NULL,
  notification_ref    TEXT        NOT NULL,
  notification_date   TIMESTAMPTZ NOT NULL,
  change_type         TEXT        NOT NULL,
  change_description  TEXT        NOT NULL,
  effective_date      TIMESTAMPTZ,
  affected_services   JSONB       NOT NULL DEFAULT '[]'::jsonb,
  affected_models     JSONB       NOT NULL DEFAULT '[]'::jsonb,
  impact_assessment_required BOOLEAN NOT NULL DEFAULT TRUE,
  impact_assessment_id UUID,
  response_due_date   TIMESTAMPTZ,
  response_date       TIMESTAMPTZ,
  response_type       TEXT,
  response_details    TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by          TEXT        NOT NULL,
  row_version         INTEGER     NOT NULL DEFAULT 1,

  UNIQUE(tenant_id, notification_ref),
  CONSTRAINT provider_notification_type_valid CHECK (
    change_type IN ('SERVICE_UPDATE', 'DEPRECATION', 'PRICING_CHANGE',
                    'TERM_CHANGE', 'SECURITY_INCIDENT', 'OUTAGE', 'NEW_FEATURE',
                    'CONTRACT_RENEWAL', 'SUPPORT_CHANGE', 'OTHER')
  ),
  CONSTRAINT provider_response_type_valid CHECK (
    response_type IS NULL OR response_type IN ('ACCEPTED', 'MITIGATING_ACTION_TAKEN',
                                                  'MIGRATION_PLANNED', 'NO_ACTION_REQUIRED',
                                                  'REJECTED', 'PENDING_REVIEW')
  )
);

CREATE INDEX IF NOT EXISTS idx_provider_notifications_tenant_provider
  ON federis_provider_change_notifications (tenant_id, provider_id);

ALTER TABLE federis_provider_change_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_provider_change_notifications FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS provider_notifications_rls_tenant ON federis_provider_change_notifications;
CREATE POLICY provider_notifications_rls_tenant
  ON federis_provider_change_notifications
  AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_provider_change_notifications IS
  'Provider-initiated changes requiring institutional impact assessment and response';

COMMIT;
