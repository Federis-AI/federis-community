-- Migration: 0124_mrmf_exception_controls.sql
-- Description: RBI MRMF §§34-35, 49-56 (finding F06). Assurance failures
--   (fairness, hallucination, out-of-sample, red-team, explainability,
--   drift) now bind catalog runtime eligibility. The only way past a failed
--   control without fixing it is an approved, time-bound exception that
--   names the controls it waives:
--   - exception_type gains ASSURANCE_RESULT;
--   - controls TEXT[] lists the waived assurance controls (the vocabulary of
--     ASSURANCE_CONTROLS in apps/api/src/domain/mrmf/policy/control-profile.ts);
--   - an ASSURANCE_RESULT exception must name at least one known control and
--     carry an expiry, so no write path can create an open-ended or empty
--     waiver (the API checks the same thing first for a precise 400).
--   Re-runnable: ADD COLUMN IF NOT EXISTS; constraints are dropped and re-added.
-- Created: 2026-10-19
-- Dependencies: 0049, 0078 (exception approvals)

BEGIN;

ALTER TABLE federis_model_exception_approvals
  ADD COLUMN IF NOT EXISTS controls TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE federis_model_exception_approvals
  DROP CONSTRAINT IF EXISTS fmea_exception_type_check;
ALTER TABLE federis_model_exception_approvals
  ADD CONSTRAINT fmea_exception_type_check CHECK (exception_type IN (
    'EXPLAINABILITY_THRESHOLD',
    'RISK_TIER_OVERRIDE',
    'OVERSIGHT_APPROVAL',
    'MATERIAL_CHANGE_BYPASS',
    'ASSURANCE_RESULT',
    'OTHER'
  ));

ALTER TABLE federis_model_exception_approvals
  DROP CONSTRAINT IF EXISTS fmea_assurance_controls_check;
ALTER TABLE federis_model_exception_approvals
  ADD CONSTRAINT fmea_assurance_controls_check CHECK (
    exception_type <> 'ASSURANCE_RESULT' OR (
      expires_at IS NOT NULL
      AND cardinality(controls) > 0
      AND controls <@ ARRAY[
        'fairness', 'hallucination', 'outOfSample', 'redTeam', 'explainability', 'drift', 'stability'
      ]::TEXT[]
    )
  );

COMMENT ON COLUMN federis_model_exception_approvals.controls IS
  'Assurance controls an ASSURANCE_RESULT exception waives at runtime while ACTIVE and unexpired. Empty for other exception types.';

COMMIT;
