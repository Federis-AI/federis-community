-- Migration: 0094_mrmf_grievance_model_link.sql
-- Description: Adds model linkage columns to federis_consumer_grievances so
--   grievances can be traced to the exact model, version and decision that
--   influenced the outcome — required by MRMF Phase 5 consumer protection workflow.

BEGIN;

ALTER TABLE federis_consumer_grievances
  ADD COLUMN IF NOT EXISTS related_model_id UUID REFERENCES federis_mrmf_models(id),
  ADD COLUMN IF NOT EXISTS related_model_version_id UUID,
  ADD COLUMN IF NOT EXISTS related_decision_ref TEXT;

CREATE INDEX IF NOT EXISTS idx_fcg_model_id
  ON federis_consumer_grievances (tenant_id, related_model_id)
  WHERE related_model_id IS NOT NULL;

COMMIT;
