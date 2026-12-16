-- Migration: 0123_mrmf_admission_prerequisites.sql
-- Description: Admission from real prerequisites (RBI MRMF finding F04).
--   The API derives every admission prerequisite from the ledger
--   (domain/mrmf/policy/admission.ts); these triggers keep the stored rows
--   consistent whatever writes them:
--   * an approval step decision records the roles the reviewer held, so
--     "approved by the RMCB" is provable later;
--   * an ALLOW / ALLOW_WITH_CONDITIONS admission decision is stored only
--     with prerequisite statuses that permit it;
--   * the owner accountability attestation is made by the model's owner, and
--     the validator independence attestation by neither owner nor developer.
-- Created: 2026-10-19
-- Dependencies: Migrations 0080, 0086, 0088

BEGIN;

ALTER TABLE federis_approval_steps
  ADD COLUMN IF NOT EXISTS reviewer_roles TEXT[];

CREATE OR REPLACE FUNCTION federis_mrmf_approval_step_decision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.review_outcome IS NOT NULL AND OLD.review_outcome IS NULL THEN
    IF NEW.reviewer_roles IS NULL OR cardinality(NEW.reviewer_roles) = 0 THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: an approval step decision must record the roles the reviewer held'
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.assigned_to_id IS NULL OR btrim(NEW.assigned_to_id) = '' THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: an approval step decision must record who decided it'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD.review_outcome IS NOT NULL AND NEW.review_outcome IS DISTINCT FROM OLD.review_outcome THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a decided approval step cannot be changed'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS federis_mrmf_approval_step_decision ON federis_approval_steps;
CREATE TRIGGER federis_mrmf_approval_step_decision
  BEFORE UPDATE ON federis_approval_steps
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_approval_step_decision();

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
       OR NEW.policy_status <> 'COMPLIANT' THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: a production release is admitted only with validation VALID, approval APPROVED, attestation COMPLETE and policy COMPLIANT'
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

DROP TRIGGER IF EXISTS federis_mrmf_admission_decision ON federis_admission_gates;
CREATE TRIGGER federis_mrmf_admission_decision
  BEFORE INSERT OR UPDATE ON federis_admission_gates
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_admission_decision();

CREATE OR REPLACE FUNCTION federis_mrmf_passport_attestation_party()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_owner TEXT;
  v_developer TEXT;
BEGIN
  SELECT owner_user_id, developer_user_id INTO v_owner, v_developer
    FROM federis_mrmf_models
   WHERE id = NEW.model_id AND tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: the attested model is not in this tenant''s inventory'
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.attestation_type = 'OWNER_ACCOUNTABILITY' AND NEW.attested_by_id IS DISTINCT FROM v_owner THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: owner accountability is attested by the model owner'
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.attestation_type = 'VALIDATOR_INDEPENDENCE'
     AND (NEW.attested_by_id = v_owner OR NEW.attested_by_id = v_developer) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: validator independence cannot be attested by the model owner or developer'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS federis_mrmf_passport_attestation_party ON federis_model_passport_attestations;
CREATE TRIGGER federis_mrmf_passport_attestation_party
  BEFORE INSERT OR UPDATE OF attestation_type, attested_by_id, model_id ON federis_model_passport_attestations
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_passport_attestation_party();

COMMIT;
