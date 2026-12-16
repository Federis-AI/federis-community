-- Migration: 0122_mrmf_validation_independence.sql
-- Description: RBI MRMF F02 — validation independence and substance on the
--   v2 ledger. A validation case's assigned validator must be a real person
--   other than the model owner, the model developer and the case creator,
--   and a case enters ACCEPTED / CONDITIONAL_ACCEPTANCE only with an
--   APPROVED or SUBMITTED report drafted independently of the owner and
--   developer, at least one test execution, and no unresolved CRITICAL
--   finding unless it cites an ACTIVE, unexpired exception for the model.
--   The API checks this through the policy kernel
--   (apps/api/src/domain/mrmf/policy/validation.ts, precise 409); this
--   trigger enforces the same rules for every write path. Withdrawing or
--   rejecting a case skips the independence checks, so a non-independent
--   case can still be closed. A second trigger stops an owner / developer
--   change from making the validator of an open case the owner or developer.
-- Created: 2026-10-19
-- Dependencies: 0049, 0078 (exception approvals), 0080 (inventory), 0085 (validation)

BEGIN;

ALTER TABLE federis_validation_findings
  ADD COLUMN IF NOT EXISTS waiver_exception_id UUID
    REFERENCES federis_model_exception_approvals(id);

COMMENT ON COLUMN federis_validation_findings.waiver_exception_id IS
  'Exception that covers this finding while it is unresolved; a CRITICAL finding without a valid one blocks acceptance of the validation case.';

-- Runs as the invoking role, so every lookup is also subject to the tables'
-- tenant RLS; tenant_id is matched explicitly as well. Identities compare
-- trimmed and case-insensitively, and placeholders never count as a person
-- (mirrors sameIdentity / evaluateIndependence in the policy kernel).
CREATE OR REPLACE FUNCTION federis_mrmf_enforce_validation_independence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  placeholders CONSTANT TEXT[] := ARRAY['', 'unassigned', 'unspecified'];
  validator TEXT := lower(btrim(COALESCE(NEW.assigned_validator_id, '')));
  creator TEXT := lower(btrim(COALESCE(NEW.created_by, '')));
  owner_id TEXT;
  developer_id TEXT;
  catalog_id TEXT;
BEGIN
  SELECT lower(btrim(COALESCE(m.owner_user_id, ''))),
         lower(btrim(COALESCE(m.developer_user_id, ''))),
         m.model_catalog_id::text
    INTO owner_id, developer_id, catalog_id
    FROM federis_mrmf_models m
   WHERE m.id = NEW.model_id AND m.tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: inventory model % was not found in the case tenant', NEW.model_id
      USING ERRCODE = 'P0001';
  END IF;

  -- Withdrawing or rejecting an existing case skips the independence checks,
  -- so a non-independent (e.g. legacy) case can still be closed. Only a pure
  -- status change qualifies; reassignment never does.
  IF TG_OP = 'UPDATE'
     AND NEW.status IN ('WITHDRAWN', 'REJECTED')
     AND OLD.status IS DISTINCT FROM NEW.status
     AND NEW.assigned_validator_id IS NOT DISTINCT FROM OLD.assigned_validator_id
     AND NEW.model_id IS NOT DISTINCT FROM OLD.model_id
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by THEN
    RETURN NEW;
  END IF;

  IF validator <> '' AND validator = owner_id THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: validator % is the model owner', btrim(NEW.assigned_validator_id)
      USING ERRCODE = 'P0001';
  END IF;
  IF validator <> '' AND validator = developer_id THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: validator % is a model developer', btrim(NEW.assigned_validator_id)
      USING ERRCODE = 'P0001';
  END IF;
  IF validator <> '' AND validator = creator THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: validator % is the requester', btrim(NEW.assigned_validator_id)
      USING ERRCODE = 'P0001';
  END IF;
  IF validator = ANY (placeholders) OR owner_id = ANY (placeholders)
     OR developer_id = ANY (placeholders) OR creator = ANY (placeholders) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: validation independence cannot be established: validator, owner, developer and requester must all be recorded'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.status IN ('ACCEPTED', 'CONDITIONAL_ACCEPTANCE')
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    IF NOT EXISTS (
      SELECT 1
        FROM federis_validation_reports r
       WHERE r.case_id = NEW.id
         AND r.tenant_id = NEW.tenant_id
         AND r.report_status IN ('APPROVED', 'SUBMITTED')
         AND NOT (lower(btrim(COALESCE(r.draft_author_id, ''))) = ANY (placeholders || ARRAY[owner_id, developer_id]))
    ) THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: no APPROVED or SUBMITTED validation report authored independently of the model owner and developers'
        USING ERRCODE = 'P0001';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM federis_validation_test_executions t
       WHERE t.case_id = NEW.id AND t.tenant_id = NEW.tenant_id
    ) THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: no test execution recorded for this validation case'
        USING ERRCODE = 'P0001';
    END IF;

    IF EXISTS (
      SELECT 1
        FROM federis_validation_findings f
       WHERE f.case_id = NEW.id
         AND f.tenant_id = NEW.tenant_id
         AND f.severity = 'CRITICAL'
         AND f.remediation_status IN ('OPEN', 'IN_PROGRESS')
         AND NOT EXISTS (
           SELECT 1
             FROM federis_model_exception_approvals e
            WHERE e.id = f.waiver_exception_id
              AND e.tenant_id = NEW.tenant_id
              AND e.status = 'ACTIVE'
              AND e.expires_at > now()
              AND e.model_id IN (NEW.model_id::text, catalog_id)
              AND NOT (lower(btrim(COALESCE(e.approved_by_id, ''))) = ANY (placeholders || ARRAY[owner_id, developer_id, validator]))
         )
    ) THEN
      RAISE EXCEPTION 'MRMF_INVARIANT: an open CRITICAL finding is not covered by an ACTIVE, unexpired exception for this model approved independently of the model owner, developers and validator'
        USING ERRCODE = 'P0001';
    END IF;

    NEW.actual_completion_date := COALESCE(NEW.actual_completion_date, now());
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS federis_validation_cases_independence ON federis_validation_cases;
CREATE TRIGGER federis_validation_cases_independence
  BEFORE INSERT OR UPDATE OF status, assigned_validator_id, model_id, created_by
  ON federis_validation_cases
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_enforce_validation_independence();

-- Owner / developer changes may not make the validator of an open case the
-- owner or developer (mirrors evaluateModelPartiesChange). Placeholders are
-- refused by the API only: the catalog sync still writes "Unassigned" owners.
CREATE OR REPLACE FUNCTION federis_mrmf_enforce_model_parties()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  conflict RECORD;
BEGIN
  IF NEW.owner_user_id IS NOT DISTINCT FROM OLD.owner_user_id
     AND NEW.developer_user_id IS NOT DISTINCT FROM OLD.developer_user_id THEN
    RETURN NEW;
  END IF;

  SELECT c.case_ref,
         btrim(c.assigned_validator_id) AS validator,
         CASE WHEN lower(btrim(c.assigned_validator_id)) = lower(btrim(COALESCE(NEW.owner_user_id, '')))
              THEN 'owner' ELSE 'developer' END AS role
    INTO conflict
    FROM federis_validation_cases c
   WHERE c.model_id = NEW.id
     AND c.tenant_id = NEW.tenant_id
     AND c.status NOT IN ('ACCEPTED', 'REJECTED', 'WITHDRAWN')
     AND lower(btrim(c.assigned_validator_id)) NOT IN ('', 'unassigned', 'unspecified')
     AND lower(btrim(c.assigned_validator_id)) IN (
       lower(btrim(COALESCE(NEW.owner_user_id, ''))),
       lower(btrim(COALESCE(NEW.developer_user_id, '')))
     )
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: validator % of open validation case % would become the model %',
      conflict.validator, conflict.case_ref, conflict.role
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS federis_mrmf_models_parties ON federis_mrmf_models;
CREATE TRIGGER federis_mrmf_models_parties
  BEFORE UPDATE OF owner_user_id, developer_user_id ON federis_mrmf_models
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_enforce_model_parties();

COMMIT;
