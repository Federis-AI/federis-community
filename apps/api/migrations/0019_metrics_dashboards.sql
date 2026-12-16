-- Migration: 0019_metrics_dashboards.sql
-- Description: Add real-time metrics streaming, custom dashboards, and metric correlation
-- Created: 2026-06-12
-- Dependencies: Requires tenant isolation (0005), observability infrastructure

-- ============================================================================
-- SECTION 1: Create metrics streams table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_metrics_streams (
    stream_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    metric_name TEXT NOT NULL,
    metric_type TEXT NOT NULL CHECK (
        metric_type IN ('COUNTER', 'GAUGE', 'HISTOGRAM', 'SUMMARY')
    ),
    value NUMERIC NOT NULL,
    unit TEXT,
    dimensions JSONB DEFAULT '{}'::jsonb,
    timestamp TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    tenant_id UUID,
    service_name TEXT,
    environment TEXT CHECK (
        environment IS NULL OR environment IN ('PRODUCTION', 'STAGING', 'DEVELOPMENT', 'QA')
    ),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Partition by timestamp for better query performance
CREATE INDEX idx_metrics_streams_timestamp ON federis_metrics_streams(timestamp DESC);
CREATE INDEX idx_metrics_streams_metric_name ON federis_metrics_streams(metric_name, timestamp DESC);
CREATE INDEX idx_metrics_streams_tenant ON federis_metrics_streams(tenant_id, timestamp DESC);
CREATE INDEX idx_metrics_streams_service ON federis_metrics_streams(service_name, timestamp DESC);
CREATE INDEX idx_metrics_streams_dimensions ON federis_metrics_streams USING GIN (dimensions);

COMMENT ON TABLE federis_metrics_streams IS 'Real-time metrics data streams with multi-dimensional tags';
COMMENT ON COLUMN federis_metrics_streams.dimensions IS 'JSON object with metric dimensions (tags/labels)';

-- ============================================================================
-- SECTION 2: Create custom dashboards table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_custom_dashboards (
    dashboard_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT,
    layout_config JSONB NOT NULL DEFAULT '{
        "grid": {"columns": 12, "rows": "auto"},
        "widgets": []
    }'::jsonb,
    refresh_interval_seconds INTEGER DEFAULT 30 CHECK (refresh_interval_seconds >= 5),
    visibility TEXT NOT NULL DEFAULT 'PRIVATE' CHECK (
        visibility IN ('PRIVATE', 'TEAM', 'ORGANIZATION', 'PUBLIC')
    ),
    starred BOOLEAN NOT NULL DEFAULT false,
    tags TEXT[] DEFAULT ARRAY[]::TEXT[],
    tenant_id UUID,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_custom_dashboards IS 'User-defined dashboards with customizable layouts';
COMMENT ON COLUMN federis_custom_dashboards.layout_config IS 'JSON configuration for dashboard layout and widget positions';

CREATE INDEX idx_dashboards_tenant ON federis_custom_dashboards(tenant_id);
CREATE INDEX idx_dashboards_created_by ON federis_custom_dashboards(created_by);
CREATE INDEX idx_dashboards_visibility ON federis_custom_dashboards(visibility);
CREATE INDEX idx_dashboards_starred ON federis_custom_dashboards(starred) WHERE starred = true;

-- ============================================================================
-- SECTION 3: Create dashboard widgets table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_dashboard_widgets (
    widget_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dashboard_id UUID NOT NULL,
    widget_type TEXT NOT NULL CHECK (
        widget_type IN (
            'LINE_CHART', 'BAR_CHART', 'PIE_CHART', 'GAUGE', 'COUNTER',
            'TABLE', 'HEATMAP', 'SCATTER', 'AREA_CHART', 'SPARKLINE',
            'STAT_CARD', 'LOG_STREAM', 'ALERT_LIST', 'SERVICE_MAP'
        )
    ),
    title TEXT NOT NULL,
    position JSONB NOT NULL DEFAULT '{"x": 0, "y": 0, "w": 4, "h": 4}'::jsonb,
    query_config JSONB NOT NULL,
    display_config JSONB DEFAULT '{}'::jsonb,
    thresholds JSONB DEFAULT '[]'::jsonb,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_widgets_dashboard
        FOREIGN KEY (dashboard_id)
        REFERENCES federis_custom_dashboards(dashboard_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_dashboard_widgets IS 'Individual widgets within dashboards';
COMMENT ON COLUMN federis_dashboard_widgets.query_config IS 'Metric query configuration (metric name, aggregation, filters)';
COMMENT ON COLUMN federis_dashboard_widgets.display_config IS 'Visual configuration (colors, axis labels, legend)';
COMMENT ON COLUMN federis_dashboard_widgets.thresholds IS 'Alert thresholds for visual indicators';

CREATE INDEX idx_widgets_dashboard ON federis_dashboard_widgets(dashboard_id, sort_order);

-- ============================================================================
-- SECTION 4: Create metric correlations table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_metric_correlations (
    correlation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    metric_a TEXT NOT NULL,
    metric_b TEXT NOT NULL,
    correlation_coefficient NUMERIC(5, 4) NOT NULL CHECK (
        correlation_coefficient >= -1.0 AND correlation_coefficient <= 1.0
    ),
    correlation_type TEXT NOT NULL CHECK (
        correlation_type IN ('POSITIVE', 'NEGATIVE', 'NONE')
    ),
    confidence_level NUMERIC(3, 2) CHECK (
        confidence_level >= 0.0 AND confidence_level <= 1.0
    ),
    sample_size INTEGER NOT NULL CHECK (sample_size > 0),
    time_window_start TIMESTAMP WITH TIME ZONE NOT NULL,
    time_window_end TIMESTAMP WITH TIME ZONE NOT NULL,
    lag_seconds INTEGER DEFAULT 0,
    causality_direction TEXT CHECK (
        causality_direction IS NULL OR causality_direction IN ('A_CAUSES_B', 'B_CAUSES_A', 'BIDIRECTIONAL', 'UNKNOWN')
    ),
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT unique_metric_correlation
        UNIQUE (metric_a, metric_b, time_window_start, tenant_id)
);

COMMENT ON TABLE federis_metric_correlations IS 'Discovered correlations between metrics';
COMMENT ON COLUMN federis_metric_correlations.correlation_coefficient IS 'Pearson correlation coefficient (-1.0 to 1.0)';
COMMENT ON COLUMN federis_metric_correlations.lag_seconds IS 'Time lag between metrics (for causal analysis)';

CREATE INDEX idx_correlations_metrics ON federis_metric_correlations(metric_a, metric_b);
CREATE INDEX idx_correlations_tenant ON federis_metric_correlations(tenant_id);
CREATE INDEX idx_correlations_strength ON federis_metric_correlations(ABS(correlation_coefficient) DESC);

-- ============================================================================
-- SECTION 5: Create metric alerts table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_metric_alerts (
    alert_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    metric_name TEXT NOT NULL,
    condition TEXT NOT NULL CHECK (
        condition IN ('ABOVE', 'BELOW', 'EQUALS', 'NOT_EQUALS', 'CHANGE_RATE', 'MISSING_DATA')
    ),
    threshold_value NUMERIC,
    threshold_percentage NUMERIC,
    evaluation_window_seconds INTEGER NOT NULL DEFAULT 300,
    cooldown_seconds INTEGER NOT NULL DEFAULT 600,
    severity TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (
        severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
    ),
    enabled BOOLEAN NOT NULL DEFAULT true,
    notification_channels TEXT[] DEFAULT ARRAY[]::TEXT[],
    last_triggered_at TIMESTAMP WITH TIME ZONE,
    trigger_count INTEGER NOT NULL DEFAULT 0,
    tenant_id UUID,
    created_by UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_metric_alerts IS 'Threshold-based alerts on metrics';
COMMENT ON COLUMN federis_metric_alerts.evaluation_window_seconds IS 'Time window for metric evaluation';
COMMENT ON COLUMN federis_metric_alerts.notification_channels IS 'Array of notification channels (email, slack, pagerduty)';

CREATE INDEX idx_metric_alerts_tenant ON federis_metric_alerts(tenant_id);
CREATE INDEX idx_metric_alerts_metric ON federis_metric_alerts(metric_name);
CREATE INDEX idx_metric_alerts_enabled ON federis_metric_alerts(enabled) WHERE enabled = true;

-- ============================================================================
-- SECTION 6: Create aggregated metrics view
-- ============================================================================

CREATE MATERIALIZED VIEW federis_metrics_hourly AS
SELECT
    date_trunc('hour', timestamp) AS hour,
    metric_name,
    service_name,
    tenant_id,
    COUNT(*) AS sample_count,
    AVG(value) AS avg_value,
    MIN(value) AS min_value,
    MAX(value) AS max_value,
    PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY value) AS p50_value,
    PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY value) AS p95_value,
    PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY value) AS p99_value,
    STDDEV(value) AS stddev_value
FROM federis_metrics_streams
WHERE timestamp >= CURRENT_TIMESTAMP - INTERVAL '7 days'
GROUP BY date_trunc('hour', timestamp), metric_name, service_name, tenant_id;

CREATE INDEX idx_metrics_hourly_hour ON federis_metrics_hourly(hour DESC);
CREATE INDEX idx_metrics_hourly_metric ON federis_metrics_hourly(metric_name, hour DESC);
CREATE INDEX idx_metrics_hourly_tenant ON federis_metrics_hourly(tenant_id, hour DESC);
CREATE UNIQUE INDEX idx_metrics_hourly_unique ON federis_metrics_hourly(hour, metric_name, service_name, tenant_id);

COMMENT ON MATERIALIZED VIEW federis_metrics_hourly IS 'Hourly aggregated metrics for faster querying';

-- Function to refresh materialized view
CREATE OR REPLACE FUNCTION refresh_metrics_hourly()
RETURNS void AS $$
BEGIN
    REFRESH MATERIALIZED VIEW CONCURRENTLY federis_metrics_hourly;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- SECTION 7: Create update triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION update_metrics_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_dashboards_updated_at ON federis_custom_dashboards;
CREATE TRIGGER trigger_dashboards_updated_at
    BEFORE UPDATE ON federis_custom_dashboards
    FOR EACH ROW
    EXECUTE FUNCTION update_metrics_updated_at();

DROP TRIGGER IF EXISTS trigger_widgets_updated_at ON federis_dashboard_widgets;
CREATE TRIGGER trigger_widgets_updated_at
    BEFORE UPDATE ON federis_dashboard_widgets
    FOR EACH ROW
    EXECUTE FUNCTION update_metrics_updated_at();

DROP TRIGGER IF EXISTS trigger_metric_alerts_updated_at ON federis_metric_alerts;
CREATE TRIGGER trigger_metric_alerts_updated_at
    BEFORE UPDATE ON federis_metric_alerts
    FOR EACH ROW
    EXECUTE FUNCTION update_metrics_updated_at();

-- ============================================================================
-- SECTION 8: Row Level Security (RLS) policies
-- ============================================================================

ALTER TABLE federis_metrics_streams ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_custom_dashboards ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_dashboard_widgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_metric_correlations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_metric_alerts ENABLE ROW LEVEL SECURITY;

-- Metrics streams policies
DROP POLICY IF EXISTS metrics_streams_tenant_isolation ON federis_metrics_streams;
CREATE POLICY metrics_streams_tenant_isolation ON federis_metrics_streams
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Dashboards policies
DROP POLICY IF EXISTS dashboards_access ON federis_custom_dashboards;
CREATE POLICY dashboards_access ON federis_custom_dashboards
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid OR
        visibility IN ('ORGANIZATION', 'PUBLIC')
    );

-- Widgets policies (inherit from dashboard)
DROP POLICY IF EXISTS widgets_access ON federis_dashboard_widgets;
CREATE POLICY widgets_access ON federis_dashboard_widgets
    FOR ALL
    USING (
        EXISTS (
            SELECT 1
            FROM federis_custom_dashboards
            WHERE federis_custom_dashboards.dashboard_id = federis_dashboard_widgets.dashboard_id
            AND (
                tenant_id IS NULL OR
                tenant_id = current_setting('app.current_tenant_id', true)::uuid OR
                visibility IN ('ORGANIZATION', 'PUBLIC')
            )
        )
    );

-- Correlations policies
DROP POLICY IF EXISTS correlations_tenant_isolation ON federis_metric_correlations;
CREATE POLICY correlations_tenant_isolation ON federis_metric_correlations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Metric alerts policies
DROP POLICY IF EXISTS metric_alerts_tenant_isolation ON federis_metric_alerts;
CREATE POLICY metric_alerts_tenant_isolation ON federis_metric_alerts
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- ============================================================================
-- SECTION 9: Seed default dashboards
-- ============================================================================

INSERT INTO federis_custom_dashboards (
    name,
    description,
    layout_config,
    visibility,
    tenant_id
) VALUES
(
    'Platform Overview',
    'High-level platform health and performance metrics',
    '{
        "grid": {"columns": 12, "rows": "auto"},
        "widgets": [
            {"type": "STAT_CARD", "x": 0, "y": 0, "w": 3, "h": 2},
            {"type": "LINE_CHART", "x": 3, "y": 0, "w": 9, "h": 4},
            {"type": "BAR_CHART", "x": 0, "y": 2, "w": 6, "h": 4},
            {"type": "PIE_CHART", "x": 6, "y": 2, "w": 6, "h": 4}
        ]
    }'::jsonb,
    'ORGANIZATION',
    NULL
),
(
    'Model Performance',
    'AI model metrics and inference performance',
    '{
        "grid": {"columns": 12, "rows": "auto"},
        "widgets": [
            {"type": "LINE_CHART", "x": 0, "y": 0, "w": 12, "h": 4},
            {"type": "HEATMAP", "x": 0, "y": 4, "w": 8, "h": 4},
            {"type": "GAUGE", "x": 8, "y": 4, "w": 4, "h": 4}
        ]
    }'::jsonb,
    'ORGANIZATION',
    NULL
)
ON CONFLICT DO NOTHING;

-- ============================================================================
-- Migration complete
-- ============================================================================
