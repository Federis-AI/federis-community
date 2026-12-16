-- Migration: 0142_mrmf_ledger_records.sql
-- Description: RBI MRMF ledger records, as the console works with them.
--   * §§29-32: the third-party validation method and report type are spelt
--     as the API sends them (0085 stored them as 'IZERD_PARTY' and
--     'IERD_PARTY_ASSESSMENT', so neither could be recorded); the finding
--     type 'ROL' (no meaning, never used) is dropped.
--   * A catalogue validation test is retired, never deleted: it stays as the
--     record of the executions made with it, but no new execution uses it.
--   * One finding code per validation case.
--   * §26: a business case still awaiting its decision may be withdrawn by
--     its proposer, with a reason; it then never changes.
--   Re-runnable.
-- Created: 2026-10-21

BEGIN;

-- ── Third-party spellings ──────────────────────────────────────────────────

ALTER TABLE federis_validation_cases DROP CONSTRAINT IF EXISTS validation_method_valid;
UPDATE federis_validation_cases SET validation_method = 'THIRD_PARTY' WHERE validation_method = 'IZERD_PARTY';
ALTER TABLE federis_validation_cases ADD CONSTRAINT validation_method_valid CHECK (
  validation_method IN ('INDEPENDENT', 'THIRD_PARTY', 'INTERNAL_INDEPENDENT',
                        'CHALLENGER_MODEL', 'BACK_TESTING', 'BENCHMARK_TESTING',
                        'PILOT_TESTING', 'DOCUMENTATION_REVIEW', 'HYBRID')
);

ALTER TABLE federis_validation_reports DROP CONSTRAINT IF EXISTS validation_report_type_valid;
UPDATE federis_validation_reports SET report_type = 'THIRD_PARTY_ASSESSMENT' WHERE report_type = 'IERD_PARTY_ASSESSMENT';
ALTER TABLE federis_validation_reports ADD CONSTRAINT validation_report_type_valid CHECK (
  report_type IN ('VALIDATION_REPORT', 'INDEPENDENT_REVIEW', 'THIRD_PARTY_ASSESSMENT',
                  'CHALLENGER_ANALYSIS', 'PERFORMANCE_CERTIFICATION')
);

ALTER TABLE federis_validation_findings DROP CONSTRAINT IF EXISTS validation_finding_type_valid;
ALTER TABLE federis_validation_findings ADD CONSTRAINT validation_finding_type_valid CHECK (
  finding_type IN ('DEFICIENCY', 'OBSERVATION', 'RECOMMENDATION', 'LIMITATION')
);

CREATE UNIQUE INDEX IF NOT EXISTS federis_validation_findings_case_code
  ON federis_validation_findings (tenant_id, case_id, finding_code);

-- ── Retiring a catalogue test ──────────────────────────────────────────────

ALTER TABLE federis_validation_tests
  ADD COLUMN IF NOT EXISTS retired_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS retired_by        TEXT,
  ADD COLUMN IF NOT EXISTS retirement_reason TEXT;

ALTER TABLE federis_validation_tests DROP CONSTRAINT IF EXISTS validation_test_retirement_complete;
ALTER TABLE federis_validation_tests ADD CONSTRAINT validation_test_retirement_complete CHECK (
  (retired_at IS NULL AND retired_by IS NULL AND retirement_reason IS NULL)
  OR (retired_at IS NOT NULL AND btrim(COALESCE(retired_by, '')) <> '' AND length(btrim(COALESCE(retirement_reason, ''))) >= 10)
);

CREATE OR REPLACE FUNCTION federis_mrmf_validation_test_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a validation test is retired, never deleted'
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a retired validation test cannot change'
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.test_code IS DISTINCT FROM OLD.test_code OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a validation test keeps its test id'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS federis_mrmf_validation_test_guard ON federis_validation_tests;
CREATE TRIGGER federis_mrmf_validation_test_guard
  BEFORE UPDATE OR DELETE ON federis_validation_tests
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_validation_test_guard();

-- A retired test records no new execution, however the row is written.
CREATE OR REPLACE FUNCTION federis_mrmf_execution_test_active()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM federis_validation_tests t
     WHERE t.id = NEW.test_id AND t.tenant_id = NEW.tenant_id AND t.retired_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: validation test % is retired; no new execution may use it', NEW.test_id
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS federis_mrmf_execution_test_active ON federis_validation_test_executions;
CREATE TRIGGER federis_mrmf_execution_test_active
  BEFORE INSERT ON federis_validation_test_executions
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_execution_test_active();

-- ── Withdrawing a business case ────────────────────────────────────────────

ALTER TABLE federis_business_cases
  ADD COLUMN IF NOT EXISTS withdrawn_by_id   TEXT,
  ADD COLUMN IF NOT EXISTS withdrawn_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS withdrawal_reason TEXT;

ALTER TABLE federis_business_cases DROP CONSTRAINT IF EXISTS business_case_status_valid;
ALTER TABLE federis_business_cases ADD CONSTRAINT business_case_status_valid
  CHECK (status IN ('PROPOSED', 'APPROVED', 'REJECTED', 'WITHDRAWN'));

-- Decided by someone other than the proposer, with a rationale.
ALTER TABLE federis_business_cases DROP CONSTRAINT IF EXISTS business_case_decision_independent;
ALTER TABLE federis_business_cases ADD CONSTRAINT business_case_decision_independent CHECK (
  status IN ('PROPOSED', 'WITHDRAWN')
  OR (decided_by_id IS NOT NULL AND decided_at IS NOT NULL AND decision_rationale IS NOT NULL
      AND lower(btrim(decided_by_id)) <> lower(btrim(proposed_by_id)))
);

-- Withdrawn by its proposer, before any decision, with a reason.
ALTER TABLE federis_business_cases DROP CONSTRAINT IF EXISTS business_case_withdrawal_complete;
ALTER TABLE federis_business_cases ADD CONSTRAINT business_case_withdrawal_complete CHECK (
  (status <> 'WITHDRAWN' AND withdrawn_by_id IS NULL AND withdrawn_at IS NULL AND withdrawal_reason IS NULL)
  OR (status = 'WITHDRAWN' AND withdrawn_at IS NOT NULL AND decided_by_id IS NULL
      AND lower(btrim(COALESCE(withdrawn_by_id, ''))) = lower(btrim(proposed_by_id))
      AND length(btrim(COALESCE(withdrawal_reason, ''))) >= 10)
);

-- Only a proposed business case changes, and only by its decision or withdrawal.
CREATE OR REPLACE FUNCTION federis_mrmf_business_case_history_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a business case is withdrawn or decided, never deleted'
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'PROPOSED' THEN
    RAISE EXCEPTION 'MRMF_INVARIANT: a % business case cannot change', lower(OLD.status)
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS federis_mrmf_business_case_history ON federis_business_cases;
CREATE TRIGGER federis_mrmf_business_case_history
  BEFORE UPDATE OR DELETE ON federis_business_cases
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_business_case_history_guard();

COMMIT;
