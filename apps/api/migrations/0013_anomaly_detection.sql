-- Migration: 0013_anomaly_detection.sql
-- Description: Add real-time ML-based anomaly detection for audit logs, user behavior, and model activity
-- Created: 2026-06-12
-- Dependencies: Requires tenant isolation (0005), audit logging tables

-- ============================================================================
-- SECTION 1: Create anomaly detectors table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_anomaly_detectors (
    detector_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT,
    detector_type TEXT NOT NULL CHECK (
        detector_type IN (
            'USER_BEHAVIOR',
            'ACCESS_PATTERN',
            'DATA_EXFILTRATION',
            'MODEL_DRIFT',
            'LATENCY_SPIKE',
            'VOLUME_ANOMALY'
        )
    ),
    engine TEXT NOT NULL DEFAULT 'STATISTICAL' CHECK (
        engine IN ('BEHAVIORAL', 'STATISTICAL', 'ML_BASED')
    ),
    enabled BOOLEAN NOT NULL DEFAULT true,
    sensitivity NUMERIC(3, 2) NOT NULL DEFAULT 0.75 CHECK (
        sensitivity >= 0.0 AND sensitivity <= 1.0
    ),
    lookback_window_minutes INTEGER NOT NULL DEFAULT 1440 CHECK (lookback_window_minutes > 0),
    cooldown_minutes INTEGER NOT NULL DEFAULT 30 CHECK (cooldown_minutes >= 0),
    warning_threshold NUMERIC(3, 2) NOT NULL DEFAULT 0.7 CHECK (
        warning_threshold >= 0.0 AND warning_threshold <= 1.0
    ),
    critical_threshold NUMERIC(3, 2) NOT NULL DEFAULT 0.9 CHECK (
        critical_threshold >= 0.0 AND critical_threshold <= 1.0
    ),
    min_sample_size INTEGER NOT NULL DEFAULT 50 CHECK (min_sample_size > 0),
    target_entities TEXT[] DEFAULT ARRAY[]::TEXT[],
    configuration JSONB DEFAULT '{}'::jsonb,
    last_triggered_at TIMESTAMP WITH TIME ZONE,
    alert_count INTEGER NOT NULL DEFAULT 0 CHECK (alert_count >= 0),
    tenant_id TEXT NOT NULL,
    created_by TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT check_thresholds CHECK (warning_threshold <= critical_threshold)
);

COMMENT ON TABLE federis_anomaly_detectors IS 'Configuration for anomaly detection rules and ML models';
COMMENT ON COLUMN federis_anomaly_detectors.detector_type IS 'Type of anomaly to detect: user behavior, access patterns, data exfiltration, model drift, latency spikes, volume anomalies';
COMMENT ON COLUMN federis_anomaly_detectors.engine IS 'Detection engine: BEHAVIORAL (pattern-based), STATISTICAL (z-score/sigma), ML_BASED (trained model)';
COMMENT ON COLUMN federis_anomaly_detectors.sensitivity IS 'Detection sensitivity 0.0-1.0 (higher = more sensitive, more false positives)';
COMMENT ON COLUMN federis_anomaly_detectors.lookback_window_minutes IS 'Time window for baseline calculation (e.g., 1440 = 24 hours)';
COMMENT ON COLUMN federis_anomaly_detectors.cooldown_minutes IS 'Minimum time between repeated alerts for same anomaly';
COMMENT ON COLUMN federis_anomaly_detectors.warning_threshold IS 'Anomaly score threshold for WARNING alerts';
COMMENT ON COLUMN federis_anomaly_detectors.critical_threshold IS 'Anomaly score threshold for CRITICAL alerts';
COMMENT ON COLUMN federis_anomaly_detectors.min_sample_size IS 'Minimum baseline samples required before detection starts';
COMMENT ON COLUMN federis_anomaly_detectors.target_entities IS 'Array of entity IDs to monitor (users, models, endpoints, etc.)';
COMMENT ON COLUMN federis_anomaly_detectors.configuration IS 'Detector-specific configuration (model parameters, feature weights, etc.)';

-- ============================================================================
-- SECTION 2: Create anomaly alerts table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_anomaly_alerts (
    alert_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    detector_id UUID NOT NULL,
    detector_name TEXT NOT NULL,
    detector_type TEXT NOT NULL CHECK (
        detector_type IN (
            'USER_BEHAVIOR',
            'ACCESS_PATTERN',
            'DATA_EXFILTRATION',
            'MODEL_DRIFT',
            'LATENCY_SPIKE',
            'VOLUME_ANOMALY'
        )
    ),
    severity TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (
        severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
    ),
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (
        status IN ('OPEN', 'ACKNOWLEDGED', 'INVESTIGATING', 'RESOLVED', 'FALSE_POSITIVE')
    ),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    confidence NUMERIC(3, 2) NOT NULL CHECK (
        confidence >= 0.0 AND confidence <= 1.0
    ),
    affected_entities JSONB DEFAULT '[]'::jsonb,
    root_cause_hypothesis TEXT,
    contributing_factors TEXT[] DEFAULT ARRAY[]::TEXT[],
    related_event_count INTEGER DEFAULT 0 CHECK (related_event_count >= 0),
    baseline_value NUMERIC,
    observed_value NUMERIC,
    deviation_percent NUMERIC,
    z_score NUMERIC,
    metrics JSONB DEFAULT '{}'::jsonb,
    detected_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    acknowledged_at TIMESTAMP WITH TIME ZONE,
    acknowledged_by TEXT,
    acknowledged_by_name TEXT,
    resolved_at TIMESTAMP WITH TIME ZONE,
    resolved_by TEXT,
    resolved_by_name TEXT,
    resolution_notes TEXT,
    incident_id UUID,
    tenant_id TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_alerts_detector
        FOREIGN KEY (detector_id)
        REFERENCES federis_anomaly_detectors(detector_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_anomaly_alerts IS 'Anomaly detection alerts with investigation workflow';
COMMENT ON COLUMN federis_anomaly_alerts.confidence IS 'Detection confidence score 0.0-1.0';
COMMENT ON COLUMN federis_anomaly_alerts.affected_entities IS 'JSON array of affected entities with type, ID, and role';
COMMENT ON COLUMN federis_anomaly_alerts.root_cause_hypothesis IS 'AI-generated hypothesis about root cause';
COMMENT ON COLUMN federis_anomaly_alerts.contributing_factors IS 'List of contributing factors identified';
COMMENT ON COLUMN federis_anomaly_alerts.baseline_value IS 'Expected baseline value for the metric';
COMMENT ON COLUMN federis_anomaly_alerts.observed_value IS 'Actual observed value that triggered alert';
COMMENT ON COLUMN federis_anomaly_alerts.deviation_percent IS 'Percentage deviation from baseline';
COMMENT ON COLUMN federis_anomaly_alerts.z_score IS 'Statistical z-score (standard deviations from mean)';
COMMENT ON COLUMN federis_anomaly_alerts.incident_id IS 'Optional link to incident if alert escalated';

-- ============================================================================
-- SECTION 3: Create anomaly detection metrics table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_anomaly_detection_metrics (
    metric_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    detector_id UUID NOT NULL,
    metric_timestamp TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    detections_count INTEGER NOT NULL DEFAULT 0 CHECK (detections_count >= 0),
    true_positives INTEGER NOT NULL DEFAULT 0 CHECK (true_positives >= 0),
    false_positives INTEGER NOT NULL DEFAULT 0 CHECK (false_positives >= 0),
    false_negatives INTEGER NOT NULL DEFAULT 0 CHECK (false_negatives >= 0),
    precision NUMERIC(5, 4),
    recall NUMERIC(5, 4),
    f1_score NUMERIC(5, 4),
    mean_confidence NUMERIC(3, 2),
    mean_time_to_acknowledge_seconds INTEGER,
    mean_time_to_resolve_seconds INTEGER,
    baseline_samples_count INTEGER NOT NULL DEFAULT 0,
    tenant_id TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_metrics_detector
        FOREIGN KEY (detector_id)
        REFERENCES federis_anomaly_detectors(detector_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_anomaly_detection_metrics IS 'Performance metrics for anomaly detectors over time';
COMMENT ON COLUMN federis_anomaly_detection_metrics.true_positives IS 'Confirmed anomalies correctly detected';
COMMENT ON COLUMN federis_anomaly_detection_metrics.false_positives IS 'False alarms (marked as FALSE_POSITIVE)';
COMMENT ON COLUMN federis_anomaly_detection_metrics.false_negatives IS 'Missed anomalies (retroactively identified)';
COMMENT ON COLUMN federis_anomaly_detection_metrics.precision IS 'TP / (TP + FP) - accuracy of positive predictions';
COMMENT ON COLUMN federis_anomaly_detection_metrics.recall IS 'TP / (TP + FN) - coverage of actual anomalies';
COMMENT ON COLUMN federis_anomaly_detection_metrics.f1_score IS 'Harmonic mean of precision and recall';

-- ============================================================================
-- SECTION 4: Create anomaly baselines table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_anomaly_baselines (
    baseline_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    detector_id UUID NOT NULL,
    entity_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    metric_name TEXT NOT NULL,
    baseline_mean NUMERIC NOT NULL,
    baseline_stddev NUMERIC NOT NULL,
    baseline_median NUMERIC,
    baseline_p95 NUMERIC,
    baseline_p99 NUMERIC,
    sample_count INTEGER NOT NULL CHECK (sample_count > 0),
    window_start TIMESTAMP WITH TIME ZONE NOT NULL,
    window_end TIMESTAMP WITH TIME ZONE NOT NULL,
    last_updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    tenant_id TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_baselines_detector
        FOREIGN KEY (detector_id)
        REFERENCES federis_anomaly_detectors(detector_id)
        ON DELETE CASCADE,
    CONSTRAINT unique_baseline_per_entity
        UNIQUE (detector_id, entity_id, entity_type, metric_name)
);

COMMENT ON TABLE federis_anomaly_baselines IS 'Statistical baselines for anomaly detection per entity';
COMMENT ON COLUMN federis_anomaly_baselines.entity_id IS 'Unique identifier for the entity being monitored';
COMMENT ON COLUMN federis_anomaly_baselines.entity_type IS 'Type of entity: user, model, endpoint, tenant, etc.';
COMMENT ON COLUMN federis_anomaly_baselines.metric_name IS 'Name of the metric being baselined';
COMMENT ON COLUMN federis_anomaly_baselines.baseline_mean IS 'Mean value over baseline window';
COMMENT ON COLUMN federis_anomaly_baselines.baseline_stddev IS 'Standard deviation over baseline window';
COMMENT ON COLUMN federis_anomaly_baselines.window_start IS 'Start of time window used for baseline calculation';
COMMENT ON COLUMN federis_anomaly_baselines.window_end IS 'End of time window used for baseline calculation';

-- ============================================================================
-- SECTION 5: Create indexes for performance
-- ============================================================================

-- Detector indexes
CREATE INDEX idx_detectors_tenant ON federis_anomaly_detectors(tenant_id);
CREATE INDEX idx_detectors_enabled ON federis_anomaly_detectors(enabled) WHERE enabled = true;
CREATE INDEX idx_detectors_type ON federis_anomaly_detectors(detector_type);

-- Alert indexes
CREATE INDEX idx_alerts_detector ON federis_anomaly_alerts(detector_id);
CREATE INDEX idx_alerts_tenant ON federis_anomaly_alerts(tenant_id);
CREATE INDEX idx_alerts_status ON federis_anomaly_alerts(status);
CREATE INDEX idx_alerts_severity ON federis_anomaly_alerts(severity);
CREATE INDEX idx_alerts_detected_at ON federis_anomaly_alerts(detected_at DESC);
CREATE INDEX idx_alerts_open ON federis_anomaly_alerts(tenant_id, status, detected_at DESC)
    WHERE status IN ('OPEN', 'ACKNOWLEDGED', 'INVESTIGATING');

-- Metrics indexes
CREATE INDEX idx_metrics_detector ON federis_anomaly_detection_metrics(detector_id);
CREATE INDEX idx_metrics_tenant ON federis_anomaly_detection_metrics(tenant_id);
CREATE INDEX idx_metrics_timestamp ON federis_anomaly_detection_metrics(metric_timestamp DESC);

-- Baseline indexes
CREATE INDEX idx_baselines_detector ON federis_anomaly_baselines(detector_id);
CREATE INDEX idx_baselines_tenant ON federis_anomaly_baselines(tenant_id);
CREATE INDEX idx_baselines_entity ON federis_anomaly_baselines(entity_id, entity_type);
CREATE INDEX idx_baselines_updated ON federis_anomaly_baselines(last_updated_at DESC);

-- ============================================================================
-- SECTION 6: Create update trigger for updated_at
-- ============================================================================

CREATE OR REPLACE FUNCTION update_anomaly_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_detectors_updated_at ON federis_anomaly_detectors;
CREATE TRIGGER trigger_detectors_updated_at
    BEFORE UPDATE ON federis_anomaly_detectors
    FOR EACH ROW
    EXECUTE FUNCTION update_anomaly_updated_at();

DROP TRIGGER IF EXISTS trigger_alerts_updated_at ON federis_anomaly_alerts;
CREATE TRIGGER trigger_alerts_updated_at
    BEFORE UPDATE ON federis_anomaly_alerts
    FOR EACH ROW
    EXECUTE FUNCTION update_anomaly_updated_at();

-- ============================================================================
-- SECTION 7: Row Level Security (RLS) policies
-- ============================================================================

-- Enable RLS on all tables
ALTER TABLE federis_anomaly_detectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_anomaly_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_anomaly_detection_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_anomaly_baselines ENABLE ROW LEVEL SECURITY;

-- Detectors policies
DROP POLICY IF EXISTS detectors_tenant_isolation ON federis_anomaly_detectors;
CREATE POLICY detectors_tenant_isolation ON federis_anomaly_detectors
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true)::text);

-- Alerts policies
DROP POLICY IF EXISTS alerts_tenant_isolation ON federis_anomaly_alerts;
CREATE POLICY alerts_tenant_isolation ON federis_anomaly_alerts
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true)::text);

-- Metrics policies
DROP POLICY IF EXISTS metrics_tenant_isolation ON federis_anomaly_detection_metrics;
CREATE POLICY metrics_tenant_isolation ON federis_anomaly_detection_metrics
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true)::text);

-- Baselines policies
DROP POLICY IF EXISTS baselines_tenant_isolation ON federis_anomaly_baselines;
CREATE POLICY baselines_tenant_isolation ON federis_anomaly_baselines
    FOR ALL
    USING (tenant_id = current_setting('app.current_tenant_id', true)::text);

-- ============================================================================
-- SECTION 8: Seed default detectors (optional)
-- ============================================================================

-- Insert default anomaly detectors
-- Note: Only inserts if a default tenant exists in federis_tenants table
INSERT INTO federis_anomaly_detectors (
    name,
    description,
    detector_type,
    engine,
    enabled,
    sensitivity,
    lookback_window_minutes,
    cooldown_minutes,
    warning_threshold,
    critical_threshold,
    min_sample_size,
    target_entities,
    tenant_id
)
SELECT
    name,
    description,
    detector_type,
    engine,
    enabled,
    sensitivity,
    lookback_window_minutes,
    cooldown_minutes,
    warning_threshold,
    critical_threshold,
    min_sample_size,
    target_entities,
    tenant_id
FROM (VALUES
    (
        'Unusual Login Pattern Detector',
        'Detects anomalous login patterns including impossible travel, unusual hours, and device fingerprint mismatches',
        'USER_BEHAVIOR',
        'ML_BASED',
        true,
        0.85,
        1440,
        30,
        0.7,
        0.9,
        50,
        ARRAY['all_users'],
        'default-tenant'
    ),
    (
        'Data Exfiltration Monitor',
        'Monitors for abnormal data download volumes, bulk API extractions, and unusual export patterns',
        'DATA_EXFILTRATION',
        'STATISTICAL',
        true,
        0.90,
        10080,
        60,
        0.75,
        0.90,
        100,
        ARRAY['api_endpoints', 'data_exports'],
        'default-tenant'
    ),
    (
        'Model Performance Drift Detector',
        'Detects significant changes in model accuracy, latency, or output distribution',
        'MODEL_DRIFT',
        'ML_BASED',
        true,
        0.80,
        4320,
        120,
        0.70,
        0.85,
        200,
        ARRAY['all_models'],
        'default-tenant'
    )
) AS seed_data(
    name, description, detector_type, engine, enabled, sensitivity,
    lookback_window_minutes, cooldown_minutes, warning_threshold,
    critical_threshold, min_sample_size, target_entities, tenant_id
)
WHERE EXISTS (
    SELECT 1 FROM federis_tenants WHERE tenant_id = 'default-tenant'
)
ON CONFLICT DO NOTHING;

-- ============================================================================
-- Migration complete
-- ============================================================================
