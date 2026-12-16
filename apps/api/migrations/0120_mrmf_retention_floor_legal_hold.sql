-- Migration: 0120_mrmf_retention_floor_legal_hold.sql
-- Description: RBI MRMF §§23-24 (MRM-036/037/038, finding F01).
--   Model inventory records and their validation reports are kept for at
--   least ten years after the later of decommissioning and the end of any
--   backup/benchmark use, and never while a legal hold is active.
--   - federis_mrmf_models gains retain_until, backup_reference_ended_at and
--     legal hold columns (the application computes retain_until with the
--     MRMF kernel and syncs it from the catalog record).
--   - BEFORE DELETE triggers on federis_mrmf_models and
--     federis_validation_reports refuse the delete while the record is
--     retained, so no write path (route, script, future code) can bypass it.
--     They raise SQLSTATE P0001 with an MRMF_INVARIANT: message, which the
--     API maps to 409.
--   Re-runnable: IF NOT EXISTS, CREATE OR REPLACE, DROP TRIGGER IF EXISTS.
-- Created: 2026-10-19
-- Dependencies: 0080, 0085

BEGIN;

ALTER TABLE federis_mrmf_models
  ADD COLUMN IF NOT EXISTS backup_reference_ended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS legal_hold_active BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS legal_hold_reason TEXT,
  ADD COLUMN IF NOT EXISTS retain_until TIMESTAMPTZ;

COMMENT ON COLUMN federis_mrmf_models.retain_until IS
  'End of the retention period. NULL means retention has not been established; the record cannot be deleted.';

-- Fails closed: no retain_until means retention cannot be shown to have
-- elapsed, so the delete is refused.
CREATE OR REPLACE FUNCTION federis_mrmf_model_is_retained(
  p_legal_hold_active BOOLEAN,
  p_retain_until TIMESTAMPTZ
) RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(p_legal_hold_active, TRUE) OR p_retain_until IS NULL OR p_retain_until > NOW();
$$;

CREATE OR REPLACE FUNCTION federis_mrmf_models_guard_retention_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF federis_mrmf_model_is_retained(OLD.legal_hold_active, OLD.retain_until) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: model inventory record is under retention'
      USING ERRCODE = 'P0001',
            DETAIL = format('model %s: legal_hold_active=%s, retain_until=%s',
                            OLD.id, OLD.legal_hold_active, COALESCE(OLD.retain_until::text, 'not set'));
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_mrmf_models_guard_retention_delete ON federis_mrmf_models;
CREATE TRIGGER trg_mrmf_models_guard_retention_delete
  BEFORE DELETE ON federis_mrmf_models
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_models_guard_retention_delete();

-- Documentation follows inventory retention (§24): a validation report is
-- retained for as long as its model's inventory record. A parent that
-- cannot be read (e.g. outside the caller's tenant) also blocks.
CREATE OR REPLACE FUNCTION federis_validation_reports_guard_retention_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_legal_hold_active BOOLEAN;
  v_retain_until TIMESTAMPTZ;
  v_found BOOLEAN := FALSE;
BEGIN
  SELECT m.legal_hold_active, m.retain_until, TRUE
    INTO v_legal_hold_active, v_retain_until, v_found
    FROM federis_validation_cases c
    JOIN federis_mrmf_models m ON m.id = c.model_id
   WHERE c.id = OLD.case_id;

  IF NOT COALESCE(v_found, FALSE) OR federis_mrmf_model_is_retained(v_legal_hold_active, v_retain_until) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: validation report is under retention with its model inventory record'
      USING ERRCODE = 'P0001',
            DETAIL = format('validation report %s (case %s)', OLD.id, OLD.case_id);
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_validation_reports_guard_retention_delete ON federis_validation_reports;
CREATE TRIGGER trg_validation_reports_guard_retention_delete
  BEFORE DELETE ON federis_validation_reports
  FOR EACH ROW EXECUTE FUNCTION federis_validation_reports_guard_retention_delete();

COMMIT;
