-- Migration: 0139_mrmf_use_case_lifecycle.sql
-- Description: RBI MRMF §§21, 60-61: a model's use cases can be corrected
--   and retired. A retired use case stays (history; approval requests and
--   review cases refer to it) but no longer decides how answers are
--   overseen. Its code may be registered again for the model; only one
--   active use case per code. Use cases are never deleted, and a retired
--   one never changes. Re-runnable.
-- Created: 2026-10-21

ALTER TABLE federis_model_use_cases
  ADD COLUMN IF NOT EXISTS retired_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS retired_by        TEXT,
  ADD COLUMN IF NOT EXISTS retirement_reason TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'use_case_retirement_complete') THEN
    ALTER TABLE federis_model_use_cases
      ADD CONSTRAINT use_case_retirement_complete
      CHECK (
        (retired_at IS NULL AND retired_by IS NULL AND retirement_reason IS NULL)
        OR (retired_at IS NOT NULL AND btrim(COALESCE(retired_by, '')) <> '' AND length(btrim(COALESCE(retirement_reason, ''))) >= 10)
      );
  END IF;
END $$;

-- One active use case per code and model; retired ones keep their code.
ALTER TABLE federis_model_use_cases DROP CONSTRAINT IF EXISTS federis_model_use_cases_tenant_id_model_id_use_case_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS federis_model_use_cases_active_code
  ON federis_model_use_cases (tenant_id, model_id, use_case_code) WHERE retired_at IS NULL;

CREATE OR REPLACE FUNCTION federis_mrmf_use_case_history_guard()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a use case is retired, never deleted'
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a retired use case cannot change'
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.use_case_code IS DISTINCT FROM OLD.use_case_code
     OR NEW.model_id IS DISTINCT FROM OLD.model_id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a use case keeps its code, model and registration'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS federis_mrmf_use_case_history ON federis_model_use_cases;
CREATE TRIGGER federis_mrmf_use_case_history
  BEFORE UPDATE OR DELETE ON federis_model_use_cases
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_use_case_history_guard();

COMMENT ON COLUMN federis_model_use_cases.retired_at IS
  'When the use case was retired: it then no longer decides how the model''s answers are overseen. Answers already held stay in review.';
