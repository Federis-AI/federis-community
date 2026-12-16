-- Migration: 0131_mrmf_lifecycle_gates.sql
-- Description: Lifecycle workflow gates (RBI MRMF §§21-22, 26, 28, 36,
--   38-44, finding F12). The API evaluates each gate with the policy kernel
--   (domain/mrmf/policy/lifecycle-gates.ts); these triggers keep the stored
--   rows consistent with it whatever writes them:
--   * a model leaves PROPOSED for development only with a business case
--     approved by someone other than its proposer (§26);
--   * an approval step of a change request is approved only once the change
--     has an impact assessment that reassesses its intended use (§§38-41);
--   * a production release is admitted only when its production readiness
--     (real owner and developer, rollback plan, and, where the tier needs
--     one, an exercised continuity plan) was evaluated COMPLETE (§§21-22,
--     36, 43).
--   Dataset lineage (§28, §54(7)) is recorded here and required by the API
--   before validation of a model type that is trained on data is accepted.
-- Created: 2026-10-19
-- Dependencies: Migrations 0080, 0085-0088, 0122, 0123

BEGIN;

CREATE TABLE IF NOT EXISTS federis_business_cases (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                TEXT        NOT NULL,
  model_id                 UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  rationale                TEXT        NOT NULL,
  objectives               TEXT        NOT NULL,
  scope                    TEXT        NOT NULL,
  alternatives_considered  TEXT        NOT NULL,
  cost_benefit             TEXT        NOT NULL,
  fairness_ethics_assessment TEXT      NOT NULL,
  proposed_by_id           TEXT        NOT NULL,
  proposed_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status                   TEXT        NOT NULL DEFAULT 'PROPOSED',
  decided_by_id            TEXT,
  decided_at               TIMESTAMPTZ,
  decision_rationale       TEXT,
  row_version              INTEGER     NOT NULL DEFAULT 1,
  CONSTRAINT business_case_status_valid CHECK (status IN ('PROPOSED', 'APPROVED', 'REJECTED')),
  -- Decided by someone other than the proposer, with a rationale.
  CONSTRAINT business_case_decision_independent CHECK (
    status = 'PROPOSED'
    OR (decided_by_id IS NOT NULL AND decided_at IS NOT NULL AND decision_rationale IS NOT NULL
        AND lower(btrim(decided_by_id)) <> lower(btrim(proposed_by_id)))
  )
);
CREATE INDEX IF NOT EXISTS idx_business_cases_tenant_model ON federis_business_cases (tenant_id, model_id);
ALTER TABLE federis_business_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_business_cases FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS business_cases_rls_tenant ON federis_business_cases;
CREATE POLICY business_cases_rls_tenant ON federis_business_cases AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

CREATE TABLE IF NOT EXISTS federis_dataset_lineage (
  id                       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                TEXT        NOT NULL,
  model_id                 UUID        NOT NULL REFERENCES federis_mrmf_models(id),
  -- NULL: applies to every version of the model.
  model_version_id         UUID        REFERENCES federis_model_versions(version_id),
  dataset_name             TEXT        NOT NULL,
  source                   TEXT        NOT NULL,
  legal_basis              TEXT        NOT NULL,
  licence                  TEXT        NOT NULL,
  quality_checks           JSONB       NOT NULL,
  representativeness_notes TEXT        NOT NULL,
  recorded_by_id           TEXT        NOT NULL,
  recorded_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT dataset_lineage_quality_checks_recorded CHECK (
    jsonb_typeof(quality_checks) = 'array' AND jsonb_array_length(quality_checks) > 0
  )
);
CREATE INDEX IF NOT EXISTS idx_dataset_lineage_tenant_model ON federis_dataset_lineage (tenant_id, model_id);
ALTER TABLE federis_dataset_lineage ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_dataset_lineage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dataset_lineage_rls_tenant ON federis_dataset_lineage;
CREATE POLICY dataset_lineage_rls_tenant ON federis_dataset_lineage AS PERMISSIVE FOR ALL
  USING (tenant_id::text = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true));

ALTER TABLE federis_change_impact_assessments ADD COLUMN IF NOT EXISTS intended_use_reassessment TEXT;
ALTER TABLE federis_release_manifests ADD COLUMN IF NOT EXISTS rollback_plan JSONB;
ALTER TABLE federis_admission_gates ADD COLUMN IF NOT EXISTS readiness_status TEXT NOT NULL DEFAULT 'NOT_EVALUATED';
ALTER TABLE federis_admission_gates DROP CONSTRAINT IF EXISTS admission_gate_readiness_status_valid;
ALTER TABLE federis_admission_gates ADD CONSTRAINT admission_gate_readiness_status_valid CHECK (
  readiness_status IN ('COMPLETE', 'INCOMPLETE', 'NOT_EVALUATED')
);

-- §26: development starts only from an independently approved business case.
CREATE OR REPLACE FUNCTION federis_mrmf_business_case_gate()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.lifecycle_state = 'PROPOSED'
     AND NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state
     AND NEW.lifecycle_state NOT IN ('REJECTED', 'DECOMMISSIONED')
     AND NOT EXISTS (
       SELECT 1 FROM federis_business_cases bc
        WHERE bc.model_id = NEW.id AND bc.tenant_id = NEW.tenant_id AND bc.status = 'APPROVED'
     ) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a proposed model moves into development only with an approved business case'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS federis_mrmf_business_case_gate ON federis_mrmf_models;
CREATE TRIGGER federis_mrmf_business_case_gate
  BEFORE UPDATE OF lifecycle_state ON federis_mrmf_models
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_business_case_gate();

-- §§38-41: a change is approved only once its impact, including on the
-- intended use, has been assessed.
CREATE OR REPLACE FUNCTION federis_mrmf_change_impact_gate()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  change_id UUID;
BEGIN
  IF NEW.review_outcome IS DISTINCT FROM 'APPROVED' OR OLD.review_outcome IS NOT DISTINCT FROM 'APPROVED' THEN
    RETURN NEW;
  END IF;
  SELECT r.change_request_id INTO change_id
    FROM federis_approval_requests r
   WHERE r.id = NEW.request_id AND r.tenant_id = NEW.tenant_id;
  IF change_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM federis_change_impact_assessments ia
        WHERE ia.change_request_id = change_id AND ia.tenant_id = NEW.tenant_id
          AND btrim(COALESCE(ia.intended_use_reassessment, '')) <> ''
     ) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a change is approved only after an impact assessment that reassesses its intended use'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS federis_mrmf_change_impact_gate ON federis_approval_steps;
CREATE TRIGGER federis_mrmf_change_impact_gate
  BEFORE UPDATE OF review_outcome ON federis_approval_steps
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_change_impact_gate();

-- Migration 0123's admission rule, plus production readiness (§§21-22, 36, 43).
CREATE OR REPLACE FUNCTION federis_mrmf_admission_decision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.admission_decision NOT IN ('ALLOW', 'ALLOW_WITH_CONDITIONS') THEN
    RETURN NEW;
  END IF;
  IF NEW.environment IN ('PRODUCTION', 'DR_FAILOVER') THEN
    IF NEW.validation_status <> 'VALID'
       OR NEW.approval_status NOT IN ('APPROVED', 'CONDITIONALLY_APPROVED')
       OR NEW.attestation_status <> 'COMPLETE'
       OR NEW.policy_status <> 'COMPLIANT'
       OR NEW.readiness_status <> 'COMPLETE' THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: a production release is admitted only with validation VALID, approval APPROVED, attestation COMPLETE, policy COMPLIANT and readiness COMPLETE'
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.environment = 'STAGING' THEN
    IF NEW.validation_status NOT IN ('VALID', 'NOT_REQUIRED')
       OR NEW.attestation_status <> 'COMPLETE' THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: a staging release is admitted only with validation under way and attestation COMPLETE'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
