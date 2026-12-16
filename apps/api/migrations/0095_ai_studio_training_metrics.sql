-- Append-only training-run metrics — PRD gap 06 / Phase 3
-- (apps/ai-studio/PRD.md §3): before this, a training job's `metrics` was a
-- flat key-value bag accepted once, at completion, with no ingestion during
-- a run at all. The training container now POSTs here periodically via
-- POST /api/admin/ai-studio/training-jobs/:id/metrics.

CREATE TABLE IF NOT EXISTS federis_ai_studio_training_metrics (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  step INTEGER,
  metric_name TEXT NOT NULL,
  metric_value DOUBLE PRECISION NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_studio_training_metrics_job
  ON federis_ai_studio_training_metrics (tenant_id, job_id, recorded_at ASC, id ASC);

ALTER TABLE federis_ai_studio_training_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_ai_studio_training_metrics FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_studio_training_metrics_tenant_policy ON federis_ai_studio_training_metrics;
CREATE POLICY ai_studio_training_metrics_tenant_policy
  ON federis_ai_studio_training_metrics
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

COMMENT ON TABLE federis_ai_studio_training_metrics IS
  'Append-only, tenant-isolated per-step metrics ingested during a training job run (loss, learning rate, etc.) — distinct from the one-time completion metrics bag on federis_ai_studio_resources.';
