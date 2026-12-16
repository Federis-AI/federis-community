-- Migration 0023: LLM Router
-- Description: Intelligent model routing with complexity detection and cost optimization
-- Created: 2026-06-13

-- ============================================================================
-- 1. LLM Routing Log Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_llm_routing_log (
  log_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  prompt_preview TEXT NOT NULL, -- First 200 chars
  detected_complexity TEXT NOT NULL CHECK (detected_complexity IN ('SIMPLE', 'MEDIUM', 'COMPLEX', 'EXPERT')),
  confidence NUMERIC NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  selected_model_id TEXT NOT NULL,
  selected_tier TEXT NOT NULL CHECK (selected_tier IN ('SMALL', 'MEDIUM', 'LARGE', 'EXPERT')),
  cost_per_1k_tokens NUMERIC NOT NULL,
  estimated_tokens INTEGER,
  estimated_cost NUMERIC,
  estimated_latency_ms INTEGER,
  actual_latency_ms INTEGER,
  actual_cost NUMERIC,
  cost_sensitivity TEXT CHECK (cost_sensitivity IN ('LOW', 'MEDIUM', 'HIGH')),
  user_hint TEXT CHECK (user_hint IN ('SIMPLE', 'MEDIUM', 'COMPLEX', 'EXPERT')),
  fallback_used BOOLEAN DEFAULT FALSE,
  timestamp TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_llm_routing_tenant ON federis_llm_routing_log(tenant_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_llm_routing_complexity ON federis_llm_routing_log(detected_complexity);
CREATE INDEX IF NOT EXISTS idx_llm_routing_tier ON federis_llm_routing_log(selected_tier);
CREATE INDEX IF NOT EXISTS idx_llm_routing_timestamp ON federis_llm_routing_log(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_llm_routing_model ON federis_llm_routing_log(selected_model_id);

COMMENT ON TABLE federis_llm_routing_log IS 'Log of all LLM routing decisions for analytics and cost tracking';

-- ============================================================================
-- 2. Model Performance Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_model_performance (
  perf_id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  model_tier TEXT NOT NULL,
  task_complexity TEXT NOT NULL,
  avg_latency_ms NUMERIC NOT NULL,
  p50_latency_ms NUMERIC,
  p95_latency_ms NUMERIC,
  p99_latency_ms NUMERIC,
  success_rate NUMERIC NOT NULL CHECK (success_rate >= 0 AND success_rate <= 1),
  total_requests INTEGER NOT NULL DEFAULT 0,
  total_cost_usd NUMERIC NOT NULL DEFAULT 0,
  avg_quality_score NUMERIC CHECK (avg_quality_score >= 0 AND avg_quality_score <= 10),
  last_updated TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Indexes
CREATE UNIQUE INDEX IF NOT EXISTS idx_model_perf_unique ON federis_model_performance(model_id, task_complexity);
CREATE INDEX IF NOT EXISTS idx_model_perf_tier ON federis_model_performance(model_tier, task_complexity);

COMMENT ON TABLE federis_model_performance IS 'Aggregated performance metrics per model and task complexity';

-- ============================================================================
-- 3. Helper Functions
-- ============================================================================

-- Get routing statistics
CREATE OR REPLACE FUNCTION get_routing_stats(p_tenant_id TEXT, p_days INTEGER DEFAULT 30)
RETURNS TABLE (
  total_routes BIGINT,
  by_complexity_simple BIGINT,
  by_complexity_medium BIGINT,
  by_complexity_complex BIGINT,
  by_complexity_expert BIGINT,
  by_tier_small BIGINT,
  by_tier_medium BIGINT,
  by_tier_large BIGINT,
  by_tier_expert BIGINT,
  total_cost_actual NUMERIC,
  avg_latency_ms NUMERIC,
  most_used_model TEXT
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    COUNT(*) as total_routes,
    COUNT(*) FILTER (WHERE detected_complexity = 'SIMPLE') as by_complexity_simple,
    COUNT(*) FILTER (WHERE detected_complexity = 'MEDIUM') as by_complexity_medium,
    COUNT(*) FILTER (WHERE detected_complexity = 'COMPLEX') as by_complexity_complex,
    COUNT(*) FILTER (WHERE detected_complexity = 'EXPERT') as by_complexity_expert,
    COUNT(*) FILTER (WHERE selected_tier = 'SMALL') as by_tier_small,
    COUNT(*) FILTER (WHERE selected_tier = 'MEDIUM') as by_tier_medium,
    COUNT(*) FILTER (WHERE selected_tier = 'LARGE') as by_tier_large,
    COUNT(*) FILTER (WHERE selected_tier = 'EXPERT') as by_tier_expert,
    SUM(actual_cost) as total_cost_actual,
    AVG(actual_latency_ms) as avg_latency_ms,
    (SELECT selected_model_id
     FROM federis_llm_routing_log
     WHERE tenant_id = p_tenant_id
       AND timestamp >= CURRENT_TIMESTAMP - (p_days || ' days')::INTERVAL
     GROUP BY selected_model_id
     ORDER BY COUNT(*) DESC
     LIMIT 1) as most_used_model
  FROM federis_llm_routing_log
  WHERE tenant_id = p_tenant_id
    AND timestamp >= CURRENT_TIMESTAMP - (p_days || ' days')::INTERVAL;
$$;

COMMENT ON FUNCTION get_routing_stats IS 'Get routing statistics for a tenant over N days';

-- Calculate cost savings
CREATE OR REPLACE FUNCTION calculate_cost_savings(p_tenant_id TEXT, p_days INTEGER DEFAULT 30)
RETURNS TABLE (
  actual_cost NUMERIC,
  cost_if_all_expert NUMERIC,
  savings_usd NUMERIC,
  savings_percent NUMERIC
)
LANGUAGE sql
STABLE
AS $$
  WITH stats AS (
    SELECT
      SUM(actual_cost) as actual_cost,
      COUNT(*) * 0.03 * AVG(estimated_tokens) / 1000 as cost_if_all_expert
    FROM federis_llm_routing_log
    WHERE tenant_id = p_tenant_id
      AND timestamp >= CURRENT_TIMESTAMP - (p_days || ' days')::INTERVAL
  )
  SELECT
    actual_cost,
    cost_if_all_expert,
    cost_if_all_expert - actual_cost as savings_usd,
    CASE
      WHEN cost_if_all_expert > 0
      THEN ((cost_if_all_expert - actual_cost) / cost_if_all_expert * 100)
      ELSE 0
    END as savings_percent
  FROM stats;
$$;

COMMENT ON FUNCTION calculate_cost_savings IS 'Calculate cost savings vs using only expert models';

-- Update model performance metrics
CREATE OR REPLACE FUNCTION update_model_performance()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO federis_model_performance (
    perf_id,
    model_id,
    model_tier,
    task_complexity,
    avg_latency_ms,
    success_rate,
    total_requests,
    total_cost_usd,
    last_updated
  )
  SELECT
    NEW.selected_model_id || '_' || NEW.detected_complexity,
    NEW.selected_model_id,
    NEW.selected_tier,
    NEW.detected_complexity,
    NEW.actual_latency_ms,
    1.0,
    1,
    COALESCE(NEW.actual_cost, 0),
    CURRENT_TIMESTAMP
  ON CONFLICT (model_id, task_complexity) DO UPDATE SET
    avg_latency_ms = (federis_model_performance.avg_latency_ms * federis_model_performance.total_requests + NEW.actual_latency_ms) / (federis_model_performance.total_requests + 1),
    total_requests = federis_model_performance.total_requests + 1,
    total_cost_usd = federis_model_performance.total_cost_usd + COALESCE(NEW.actual_cost, 0),
    last_updated = CURRENT_TIMESTAMP;

  RETURN NEW;
END;
$$;

-- Trigger to update performance metrics
DROP TRIGGER IF EXISTS trigger_update_model_performance ON federis_llm_routing_log;
CREATE TRIGGER trigger_update_model_performance
  AFTER INSERT ON federis_llm_routing_log
  FOR EACH ROW
  WHEN (NEW.actual_latency_ms IS NOT NULL)
  EXECUTE FUNCTION update_model_performance();

-- ============================================================================
-- 4. Row-Level Security
-- ============================================================================

ALTER TABLE federis_llm_routing_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_performance ENABLE ROW LEVEL SECURITY;

-- Users can see their own routing logs or be admin
CREATE POLICY llm_routing_log_tenant_select ON federis_llm_routing_log
  FOR SELECT
  TO PUBLIC
  USING (
    tenant_id = current_setting('app.current_tenant_id', true)
    OR current_setting('app.current_user_role', true) IN ('platform-admin', 'devops')
  );

-- Only system can insert routing logs
CREATE POLICY llm_routing_log_system_insert ON federis_llm_routing_log
  FOR INSERT
  TO PUBLIC
  WITH CHECK (true); -- Validated at application layer

-- Performance metrics are read-only for admins
CREATE POLICY model_performance_admin_select ON federis_model_performance
  FOR SELECT
  TO PUBLIC
  USING (
    current_setting('app.current_user_role', true) IN ('platform-admin', 'devops')
  );

-- ============================================================================
-- Migration Complete
-- ============================================================================

DO $$
BEGIN
  RAISE NOTICE 'Migration 0023 completed successfully. LLM Router tables and functions created.';
END $$;
