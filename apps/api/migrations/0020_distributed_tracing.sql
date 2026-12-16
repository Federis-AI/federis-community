-- Migration: 0020_distributed_tracing.sql
-- Description: Add distributed tracing, service dependency mapping, and performance profiling
-- Created: 2026-06-12
-- Dependencies: Requires observability infrastructure (Phase 4)

-- ============================================================================
-- SECTION 1: Create trace spans table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_trace_spans (
    span_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    trace_id UUID NOT NULL,
    parent_span_id UUID,
    service_name TEXT NOT NULL,
    operation_name TEXT NOT NULL,
    span_kind TEXT NOT NULL CHECK (
        span_kind IN ('SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER', 'INTERNAL')
    ),
    start_time TIMESTAMP WITH TIME ZONE NOT NULL,
    end_time TIMESTAMP WITH TIME ZONE NOT NULL,
    duration_ms NUMERIC GENERATED ALWAYS AS (
        EXTRACT(EPOCH FROM (end_time - start_time)) * 1000
    ) STORED,
    status_code TEXT NOT NULL CHECK (
        status_code IN ('OK', 'ERROR', 'UNSET')
    ),
    status_message TEXT,
    attributes JSONB DEFAULT '{}'::jsonb,
    events JSONB DEFAULT '[]'::jsonb,
    links JSONB DEFAULT '[]'::jsonb,
    tenant_id UUID,
    environment TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_parent_span
        FOREIGN KEY (parent_span_id)
        REFERENCES federis_trace_spans(span_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_trace_spans IS 'OpenTelemetry-compatible distributed trace spans';
COMMENT ON COLUMN federis_trace_spans.trace_id IS 'Unique trace identifier across all services';
COMMENT ON COLUMN federis_trace_spans.parent_span_id IS 'Parent span for hierarchical traces';
COMMENT ON COLUMN federis_trace_spans.attributes IS 'Span attributes (HTTP method, status code, etc.)';
COMMENT ON COLUMN federis_trace_spans.events IS 'Span events (logs, exceptions)';
COMMENT ON COLUMN federis_trace_spans.links IS 'Links to other spans';

CREATE INDEX IF NOT EXISTS idx_trace_spans_trace_id ON federis_trace_spans(trace_id, start_time);
CREATE INDEX IF NOT EXISTS idx_trace_spans_service ON federis_trace_spans(service_name, start_time DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_operation ON federis_trace_spans(operation_name, start_time DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_parent ON federis_trace_spans(parent_span_id);
CREATE INDEX IF NOT EXISTS idx_trace_spans_tenant ON federis_trace_spans(tenant_id, start_time DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_duration ON federis_trace_spans(duration_ms DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_status ON federis_trace_spans(status_code, start_time DESC);
CREATE INDEX IF NOT EXISTS idx_trace_spans_attributes ON federis_trace_spans USING GIN (attributes);

-- ============================================================================
-- SECTION 2: Create service dependencies table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_service_dependencies (
    dependency_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    from_service TEXT NOT NULL,
    to_service TEXT NOT NULL,
    operation_name TEXT,
    call_count INTEGER NOT NULL DEFAULT 0 CHECK (call_count >= 0),
    error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
    avg_latency_ms NUMERIC,
    p95_latency_ms NUMERIC,
    p99_latency_ms NUMERIC,
    last_call_at TIMESTAMP WITH TIME ZONE,
    time_window_start TIMESTAMP WITH TIME ZONE NOT NULL,
    time_window_end TIMESTAMP WITH TIME ZONE NOT NULL,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT unique_service_dependency
        UNIQUE (from_service, to_service, operation_name, time_window_start, tenant_id)
);

COMMENT ON TABLE federis_service_dependencies IS 'Service-to-service dependency graph with metrics';
COMMENT ON COLUMN federis_service_dependencies.call_count IS 'Total calls in time window';
COMMENT ON COLUMN federis_service_dependencies.error_count IS 'Failed calls in time window';

CREATE INDEX IF NOT EXISTS idx_service_deps_from ON federis_service_dependencies(from_service);
CREATE INDEX IF NOT EXISTS idx_service_deps_to ON federis_service_dependencies(to_service);
CREATE INDEX IF NOT EXISTS idx_service_deps_tenant ON federis_service_dependencies(tenant_id);
CREATE INDEX IF NOT EXISTS idx_service_deps_time_window ON federis_service_dependencies(time_window_start DESC);

-- ============================================================================
-- SECTION 3: Create performance profiles table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_performance_profiles (
    profile_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_name TEXT NOT NULL,
    operation_name TEXT NOT NULL,
    profile_type TEXT NOT NULL CHECK (
        profile_type IN ('CPU', 'MEMORY', 'IO', 'NETWORK', 'MIXED')
    ),
    profiling_duration_seconds INTEGER NOT NULL,
    flame_graph_data JSONB,
    hotspots JSONB DEFAULT '[]'::jsonb,
    cpu_usage_percent NUMERIC,
    memory_usage_mb NUMERIC,
    gc_time_ms NUMERIC,
    thread_count INTEGER,
    profiled_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_performance_profiles IS 'Performance profiling results with flame graphs';
COMMENT ON COLUMN federis_performance_profiles.flame_graph_data IS 'Flame graph data structure for visualization';
COMMENT ON COLUMN federis_performance_profiles.hotspots IS 'Detected performance hotspots with line numbers';

CREATE INDEX IF NOT EXISTS idx_perf_profiles_service ON federis_performance_profiles(service_name, profiled_at DESC);
CREATE INDEX IF NOT EXISTS idx_perf_profiles_operation ON federis_performance_profiles(operation_name, profiled_at DESC);
CREATE INDEX IF NOT EXISTS idx_perf_profiles_tenant ON federis_performance_profiles(tenant_id);

-- ============================================================================
-- SECTION 4: Create bottleneck analysis table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_bottleneck_analysis (
    bottleneck_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_name TEXT NOT NULL,
    operation_name TEXT NOT NULL,
    bottleneck_type TEXT NOT NULL CHECK (
        bottleneck_type IN (
            'SLOW_DATABASE_QUERY', 'EXTERNAL_API_CALL', 'CPU_BOUND',
            'MEMORY_ALLOCATION', 'LOCK_CONTENTION', 'IO_WAIT',
            'NETWORK_LATENCY', 'SERIALIZATION'
        )
    ),
    severity TEXT NOT NULL CHECK (
        severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
    ),
    description TEXT NOT NULL,
    impact_latency_ms NUMERIC NOT NULL,
    impact_percentage NUMERIC NOT NULL CHECK (
        impact_percentage >= 0 AND impact_percentage <= 100
    ),
    affected_traces INTEGER NOT NULL DEFAULT 0,
    root_cause JSONB,
    recommendations TEXT[],
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (
        status IN ('OPEN', 'INVESTIGATING', 'RESOLVED', 'IGNORED')
    ),
    detected_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMP WITH TIME ZONE,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_bottleneck_analysis IS 'Automatically detected performance bottlenecks';
COMMENT ON COLUMN federis_bottleneck_analysis.impact_percentage IS 'Percentage of total latency caused by this bottleneck';
COMMENT ON COLUMN federis_bottleneck_analysis.root_cause IS 'Detailed root cause analysis with evidence';

CREATE INDEX IF NOT EXISTS idx_bottleneck_service ON federis_bottleneck_analysis(service_name, detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_bottleneck_severity ON federis_bottleneck_analysis(severity, status);
CREATE INDEX IF NOT EXISTS idx_bottleneck_status ON federis_bottleneck_analysis(status);
CREATE INDEX IF NOT EXISTS idx_bottleneck_tenant ON federis_bottleneck_analysis(tenant_id);

-- ============================================================================
-- SECTION 5: Create trace summary view
-- ============================================================================

DROP MATERIALIZED VIEW IF EXISTS federis_trace_summary;

CREATE MATERIALIZED VIEW federis_trace_summary AS
SELECT
    trace_id,
    MIN(start_time) AS trace_start,
    MAX(end_time) AS trace_end,
    MAX(end_time) - MIN(start_time) AS total_duration,
    COUNT(*) AS span_count,
    COUNT(*) FILTER (WHERE status_code = 'ERROR') AS error_count,
    ARRAY_AGG(DISTINCT service_name) AS services,
    MAX(CASE WHEN parent_span_id IS NULL THEN operation_name END) AS root_operation,
    (ARRAY_AGG(DISTINCT tenant_id))[1] AS tenant_id
FROM federis_trace_spans
WHERE start_time >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
GROUP BY trace_id;

CREATE UNIQUE INDEX idx_trace_summary_trace_id ON federis_trace_summary(trace_id);
CREATE INDEX idx_trace_summary_start ON federis_trace_summary(trace_start DESC);
CREATE INDEX idx_trace_summary_duration ON federis_trace_summary(total_duration DESC);
CREATE INDEX idx_trace_summary_errors ON federis_trace_summary(error_count DESC);

COMMENT ON MATERIALIZED VIEW federis_trace_summary IS 'Aggregated trace-level metrics';

-- ============================================================================
-- SECTION 6: Create helper functions
-- ============================================================================

-- Function to analyze trace for bottlenecks
CREATE OR REPLACE FUNCTION analyze_trace_bottlenecks(p_trace_id UUID)
RETURNS TABLE (
    operation_name TEXT,
    service_name TEXT,
    duration_ms NUMERIC,
    percentage NUMERIC
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        s.operation_name,
        s.service_name,
        s.duration_ms,
        ROUND(100.0 * s.duration_ms / SUM(s.duration_ms) OVER (), 2) AS percentage
    FROM federis_trace_spans s
    WHERE s.trace_id = p_trace_id
    ORDER BY s.duration_ms DESC
    LIMIT 10;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION analyze_trace_bottlenecks IS 'Identify slowest spans in a trace';

-- Function to build service dependency graph
CREATE OR REPLACE FUNCTION build_service_dependency_graph(
    p_time_window_hours INTEGER DEFAULT 24
)
RETURNS TABLE (
    from_service TEXT,
    to_service TEXT,
    call_count INTEGER,
    avg_latency_ms NUMERIC,
    error_rate NUMERIC
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        sd.from_service,
        sd.to_service,
        SUM(sd.call_count)::INTEGER AS call_count,
        AVG(sd.avg_latency_ms) AS avg_latency_ms,
        CASE
            WHEN SUM(sd.call_count) > 0 THEN
                ROUND(100.0 * SUM(sd.error_count) / SUM(sd.call_count), 2)
            ELSE 0
        END AS error_rate
    FROM federis_service_dependencies sd
    WHERE sd.time_window_start >= CURRENT_TIMESTAMP - (p_time_window_hours || ' hours')::INTERVAL
    GROUP BY sd.from_service, sd.to_service
    HAVING SUM(sd.call_count) > 0
    ORDER BY SUM(sd.call_count) DESC;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION build_service_dependency_graph IS 'Generate service dependency graph with metrics';

-- ============================================================================
-- SECTION 7: Create update triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION update_tracing_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_service_deps_updated_at ON federis_service_dependencies;

CREATE TRIGGER trigger_service_deps_updated_at
    BEFORE UPDATE ON federis_service_dependencies
    FOR EACH ROW
    EXECUTE FUNCTION update_tracing_updated_at();

-- ============================================================================
-- SECTION 8: Row Level Security (RLS) policies
-- ============================================================================

ALTER TABLE federis_trace_spans ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_service_dependencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_performance_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_bottleneck_analysis ENABLE ROW LEVEL SECURITY;

-- Trace spans policies
DROP POLICY IF EXISTS trace_spans_tenant_isolation ON federis_trace_spans;

CREATE POLICY trace_spans_tenant_isolation ON federis_trace_spans
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Service dependencies policies
DROP POLICY IF EXISTS service_deps_tenant_isolation ON federis_service_dependencies;

CREATE POLICY service_deps_tenant_isolation ON federis_service_dependencies
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Performance profiles policies
DROP POLICY IF EXISTS perf_profiles_tenant_isolation ON federis_performance_profiles;

CREATE POLICY perf_profiles_tenant_isolation ON federis_performance_profiles
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Bottleneck analysis policies
DROP POLICY IF EXISTS bottleneck_tenant_isolation ON federis_bottleneck_analysis;

CREATE POLICY bottleneck_tenant_isolation ON federis_bottleneck_analysis
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- ============================================================================
-- Migration complete
-- ============================================================================
