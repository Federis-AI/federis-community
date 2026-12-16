-- Migration: 0138_mrmf_risk_assessment_policy_optional.sql
-- Description: RBI MRMF §§17-20: a risk assessment cites the framework
--   version in force when it was made. Before the RMCB approves a framework
--   there is none: the assessment was made under the platform baseline, and
--   policy_version_id is NULL rather than pointing at an unapproved draft.
--   Re-runnable.
-- Created: 2026-10-21

ALTER TABLE federis_risk_assessments ALTER COLUMN policy_version_id DROP NOT NULL;

COMMENT ON COLUMN federis_risk_assessments.policy_version_id IS
  'The MRMF framework version in force when the assessment was made; NULL = assessed under the platform baseline (no RMCB-approved framework in force).';
