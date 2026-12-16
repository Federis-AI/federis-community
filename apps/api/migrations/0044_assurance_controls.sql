-- Federis assurance controls: durable MRMC baselines and automated containment.

CREATE TABLE IF NOT EXISTS federis_model_output_baselines (
    tenant_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    minimum_sample_size INTEGER NOT NULL DEFAULT 20 CHECK (minimum_sample_size >= 5),
    maximum_refusal_rate NUMERIC(5,4) NOT NULL CHECK (maximum_refusal_rate BETWEEN 0 AND 1),
    maximum_p95_latency_ms INTEGER NOT NULL CHECK (maximum_p95_latency_ms > 0),
    minimum_average_confidence NUMERIC(5,4) CHECK (minimum_average_confidence BETWEEN 0 AND 1),
    auto_contain BOOLEAN NOT NULL DEFAULT FALSE,
    rollback_version_id UUID REFERENCES federis_model_versions(version_id) ON DELETE SET NULL,
    approved_by TEXT NOT NULL,
    approved_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, model_id)
);

CREATE TABLE IF NOT EXISTS federis_model_output_samples (
    sample_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL,
    latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
    output_length_chars INTEGER NOT NULL CHECK (output_length_chars >= 0),
    refused BOOLEAN NOT NULL,
    confidence NUMERIC(5,4) CHECK (confidence BETWEEN 0 AND 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_model_output_samples_window
    ON federis_model_output_samples (tenant_id, model_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS federis_model_containment_events (
    containment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    deployment_id UUID REFERENCES federis_model_deployments(deployment_id) ON DELETE SET NULL,
    reason TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('ROLLED_BACK','TRAFFIC_SUSPENDED','NO_ACTIVE_DEPLOYMENT')),
    rollback_version_id UUID REFERENCES federis_model_versions(version_id) ON DELETE SET NULL,
    triggered_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE federis_model_output_baselines ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_output_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_containment_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS model_output_baselines_tenant_isolation ON federis_model_output_baselines;
CREATE POLICY model_output_baselines_tenant_isolation ON federis_model_output_baselines
    FOR ALL USING (tenant_id = current_setting('app.current_tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS model_output_samples_tenant_isolation ON federis_model_output_samples;
CREATE POLICY model_output_samples_tenant_isolation ON federis_model_output_samples
    FOR ALL USING (tenant_id = current_setting('app.current_tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS model_containment_events_tenant_isolation ON federis_model_containment_events;
CREATE POLICY model_containment_events_tenant_isolation ON federis_model_containment_events
    FOR ALL USING (tenant_id = current_setting('app.current_tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
