-- Migration: 0130_mrmf_drift_baselines.sql
-- Description: Per-version drift baselines (RBI MRMF §54(7), finding F08).
--   The drift monitor compares a model's recent per-request telemetry
--   (federis_model_output_samples) with a baseline taken from the first
--   window of traffic after the model version went live. The baseline is
--   binned once and stored here, per tenant whose traffic it describes, so
--   later sweeps compare against the same reference. A new model version
--   gets a new baseline; an existing one is never rewritten.
-- Created: 2026-10-19
-- Dependencies: Migration 0044 (federis_model_output_samples)

BEGIN;

CREATE TABLE IF NOT EXISTS federis_mrmf_drift_baselines (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     TEXT        NOT NULL,
  -- Catalog model id, as recorded on federis_model_output_samples.model_id.
  model_id      TEXT        NOT NULL,
  -- The model version the baseline belongs to (catalog modelVersionId, or
  -- the provider model id with its activation time when there is none).
  version_key   TEXT        NOT NULL,
  window_start  TIMESTAMPTZ NOT NULL,
  window_end    TIMESTAMPTZ NOT NULL,
  sample_count  INTEGER     NOT NULL,
  -- Per feature: quantile bin edges, baseline proportions, sample count.
  features      JSONB       NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT drift_baseline_window_valid CHECK (window_end > window_start),
  CONSTRAINT drift_baseline_samples_positive CHECK (sample_count > 0),
  CONSTRAINT drift_baseline_one_per_version UNIQUE (tenant_id, model_id, version_key)
);

ALTER TABLE federis_mrmf_drift_baselines ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_mrmf_drift_baselines FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS drift_baselines_rls_tenant ON federis_mrmf_drift_baselines;
CREATE POLICY drift_baselines_rls_tenant
  ON federis_mrmf_drift_baselines
  AS PERMISSIVE FOR ALL
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- A stored baseline is the fixed reference for its version: comparing later
-- traffic against a rewritten baseline would hide drift.
CREATE OR REPLACE FUNCTION federis_mrmf_drift_baseline_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'MRMF_INVARIANT: a stored drift baseline cannot be changed'
    USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS federis_mrmf_drift_baseline_immutable ON federis_mrmf_drift_baselines;
CREATE TRIGGER federis_mrmf_drift_baseline_immutable
  BEFORE UPDATE ON federis_mrmf_drift_baselines
  FOR EACH ROW EXECUTE FUNCTION federis_mrmf_drift_baseline_immutable();

COMMENT ON TABLE federis_mrmf_drift_baselines IS
  'RBI MRMF §54(7): per tenant and model version, the binned telemetry baseline drift is measured against. Immutable once stored.';

COMMIT;
