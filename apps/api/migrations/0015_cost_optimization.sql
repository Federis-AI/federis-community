-- Migration: 0015_cost_optimization.sql
-- Description: Add FinOps module for cost tracking, budgeting, forecasting, and optimization recommendations
-- Created: 2026-06-12
-- Dependencies: Requires tenant isolation (0005), model catalog tables

-- ============================================================================
-- SECTION 0: Create model catalog table (if not exists)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_model_catalog (
    model_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    model_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    model_version TEXT,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_model_catalog IS 'Catalog of AI models for tracking and cost attribution';

-- ============================================================================
-- SECTION 1: Create cost tracking table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_cost_tracking (
    cost_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    record_date DATE NOT NULL,
    tenant_id UUID NOT NULL,
    model_id UUID,
    model_name TEXT,
    provider TEXT,
    cost_category TEXT NOT NULL CHECK (
        cost_category IN ('COMPUTE', 'STORAGE', 'INFERENCE', 'EGRESS', 'LICENSING', 'SUPPORT', 'OTHER')
    ),
    amount_inr NUMERIC(12, 2) NOT NULL CHECK (amount_inr >= 0),
    amount_usd NUMERIC(12, 2),
    currency TEXT NOT NULL DEFAULT 'INR',
    request_count INTEGER DEFAULT 0 CHECK (request_count >= 0),
    total_tokens BIGINT DEFAULT 0 CHECK (total_tokens >= 0),
    input_tokens BIGINT DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens BIGINT DEFAULT 0 CHECK (output_tokens >= 0),
    gpu_hours NUMERIC(10, 2) DEFAULT 0,
    storage_gb NUMERIC(10, 2) DEFAULT 0,
    egress_gb NUMERIC(10, 2) DEFAULT 0,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT unique_cost_per_day_tenant_model
        UNIQUE (record_date, tenant_id, model_id, cost_category)
);

COMMENT ON TABLE federis_cost_tracking IS 'Daily cost tracking per tenant and model';
COMMENT ON COLUMN federis_cost_tracking.record_date IS 'Date for this cost record (granularity: daily)';
COMMENT ON COLUMN federis_cost_tracking.cost_category IS 'Category of cost: compute, storage, inference tokens, data egress, etc.';
COMMENT ON COLUMN federis_cost_tracking.amount_inr IS 'Cost in Indian Rupees';
COMMENT ON COLUMN federis_cost_tracking.amount_usd IS 'Cost in US Dollars (for reference)';
COMMENT ON COLUMN federis_cost_tracking.total_tokens IS 'Total tokens processed (input + output)';
COMMENT ON COLUMN federis_cost_tracking.gpu_hours IS 'GPU compute hours consumed';

-- ============================================================================
-- SECTION 2: Create budgets table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_budgets (
    budget_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT,
    tenant_id UUID,
    cost_category TEXT NOT NULL CHECK (
        cost_category IN ('COMPUTE', 'STORAGE', 'INFERENCE', 'EGRESS', 'LICENSING', 'SUPPORT', 'ALL')
    ),
    limit_inr NUMERIC(12, 2) NOT NULL CHECK (limit_inr > 0),
    period TEXT NOT NULL DEFAULT 'MONTHLY' CHECK (
        period IN ('MONTHLY', 'QUARTERLY', 'ANNUAL')
    ),
    start_date DATE NOT NULL,
    end_date DATE,
    alert_thresholds INTEGER[] DEFAULT ARRAY[75, 90, 100]::INTEGER[],
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT check_budget_dates CHECK (end_date IS NULL OR end_date > start_date)
);

COMMENT ON TABLE federis_budgets IS 'Cost budgets with alert thresholds';
COMMENT ON COLUMN federis_budgets.tenant_id IS 'Tenant-specific budget (NULL for platform-wide budget)';
COMMENT ON COLUMN federis_budgets.cost_category IS 'Budget category (ALL for total spend limit)';
COMMENT ON COLUMN federis_budgets.alert_thresholds IS 'Array of percentage thresholds for alerts (e.g., [75, 90, 100])';
COMMENT ON COLUMN federis_budgets.period IS 'Budget period: MONTHLY, QUARTERLY, or ANNUAL';

-- ============================================================================
-- SECTION 3: Create budget alerts table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_budget_alerts (
    alert_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    budget_id UUID NOT NULL,
    threshold_percent INTEGER NOT NULL CHECK (threshold_percent > 0 AND threshold_percent <= 200),
    current_spend_inr NUMERIC(12, 2) NOT NULL CHECK (current_spend_inr >= 0),
    budget_limit_inr NUMERIC(12, 2) NOT NULL,
    utilization_percent NUMERIC(5, 2) NOT NULL,
    status TEXT NOT NULL DEFAULT 'WITHIN_BUDGET' CHECK (
        status IN ('WITHIN_BUDGET', 'WARNING', 'EXCEEDED', 'CRITICAL')
    ),
    alert_message TEXT NOT NULL,
    acknowledged BOOLEAN NOT NULL DEFAULT false,
    acknowledged_by UUID,
    acknowledged_by_name TEXT,
    acknowledged_at TIMESTAMP WITH TIME ZONE,
    tenant_id UUID,
    triggered_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_budget_alerts_budget
        FOREIGN KEY (budget_id)
        REFERENCES federis_budgets(budget_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_budget_alerts IS 'Budget threshold alerts and notifications';
COMMENT ON COLUMN federis_budget_alerts.threshold_percent IS 'Threshold percentage that triggered this alert';
COMMENT ON COLUMN federis_budget_alerts.utilization_percent IS 'Current budget utilization percentage';
COMMENT ON COLUMN federis_budget_alerts.status IS 'Alert severity based on utilization';

-- ============================================================================
-- SECTION 4: Create cost forecasts table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_cost_forecasts (
    forecast_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID,
    forecast_date DATE NOT NULL,
    forecast_horizon_days INTEGER NOT NULL CHECK (forecast_horizon_days > 0),
    predicted_amount_inr NUMERIC(12, 2) NOT NULL CHECK (predicted_amount_inr >= 0),
    confidence_lower_inr NUMERIC(12, 2),
    confidence_upper_inr NUMERIC(12, 2),
    confidence_interval NUMERIC(3, 2) DEFAULT 0.95 CHECK (
        confidence_interval >= 0.0 AND confidence_interval <= 1.0
    ),
    forecast_method TEXT NOT NULL CHECK (
        forecast_method IN ('LINEAR_REGRESSION', 'ARIMA', 'PROPHET', 'EXPONENTIAL_SMOOTHING', 'ML_MODEL')
    ),
    model_accuracy NUMERIC(5, 4),
    historical_days_used INTEGER,
    breakdown JSONB DEFAULT '{}'::jsonb,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT unique_forecast_per_tenant_date
        UNIQUE (tenant_id, forecast_date, forecast_horizon_days)
);

COMMENT ON TABLE federis_cost_forecasts IS 'Cost forecasts with confidence intervals';
COMMENT ON COLUMN federis_cost_forecasts.forecast_date IS 'Date this forecast was generated';
COMMENT ON COLUMN federis_cost_forecasts.forecast_horizon_days IS 'Number of days ahead being forecasted (e.g., 30, 90)';
COMMENT ON COLUMN federis_cost_forecasts.predicted_amount_inr IS 'Predicted cost for the horizon period';
COMMENT ON COLUMN federis_cost_forecasts.confidence_lower_inr IS 'Lower bound of confidence interval';
COMMENT ON COLUMN federis_cost_forecasts.confidence_upper_inr IS 'Upper bound of confidence interval';
COMMENT ON COLUMN federis_cost_forecasts.forecast_method IS 'Forecasting algorithm used';
COMMENT ON COLUMN federis_cost_forecasts.model_accuracy IS 'Historical accuracy of forecast model (MAPE or R²)';

-- ============================================================================
-- SECTION 5: Create cost recommendations table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_cost_recommendations (
    recommendation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    recommendation_type TEXT NOT NULL CHECK (
        recommendation_type IN (
            'RIGHT_SIZING', 'RESERVED_CAPACITY', 'SPOT_INSTANCES', 'MODEL_SELECTION',
            'CACHING', 'BATCH_PROCESSING', 'SCHEDULE_OPTIMIZATION', 'STORAGE_TIERING',
            'IDLE_RESOURCE_REMOVAL', 'RATE_LIMITING', 'OTHER'
        )
    ),
    cost_category TEXT NOT NULL CHECK (
        cost_category IN ('COMPUTE', 'STORAGE', 'INFERENCE', 'EGRESS', 'LICENSING', 'SUPPORT', 'OTHER')
    ),
    priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (
        priority IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
    ),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'IMPLEMENTED', 'OBSOLETE')
    ),
    estimated_savings_inr NUMERIC(12, 2) NOT NULL CHECK (estimated_savings_inr >= 0),
    estimated_savings_percent NUMERIC(5, 2),
    implementation_effort TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (
        implementation_effort IN ('LOW', 'MEDIUM', 'HIGH')
    ),
    affected_resources JSONB DEFAULT '[]'::jsonb,
    implementation_steps TEXT,
    tenant_id UUID,
    model_id UUID,
    created_by_system BOOLEAN NOT NULL DEFAULT true,
    reviewed_by UUID,
    reviewed_by_name TEXT,
    reviewed_at TIMESTAMP WITH TIME ZONE,
    review_notes TEXT,
    implemented_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_cost_recommendations IS 'AI-generated cost optimization recommendations';
COMMENT ON COLUMN federis_cost_recommendations.recommendation_type IS 'Type of optimization: right-sizing, reserved capacity, model selection, etc.';
COMMENT ON COLUMN federis_cost_recommendations.estimated_savings_inr IS 'Estimated monthly savings in INR';
COMMENT ON COLUMN federis_cost_recommendations.implementation_effort IS 'Effort required to implement: LOW (config change), MEDIUM (minor refactor), HIGH (major change)';
COMMENT ON COLUMN federis_cost_recommendations.affected_resources IS 'JSON array of resources affected (models, tenants, services)';

-- ============================================================================
-- SECTION 6: Create cost allocation rules table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_cost_allocation_rules (
    rule_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    rule_name TEXT NOT NULL,
    source_tenant_id UUID,
    target_tenant_id UUID NOT NULL,
    allocation_method TEXT NOT NULL CHECK (
        allocation_method IN ('FIXED_PERCENTAGE', 'USAGE_BASED', 'EQUAL_SPLIT', 'WEIGHTED')
    ),
    allocation_value NUMERIC(10, 4),
    cost_category TEXT NOT NULL CHECK (
        cost_category IN ('COMPUTE', 'STORAGE', 'INFERENCE', 'EGRESS', 'LICENSING', 'SUPPORT', 'ALL')
    ),
    enabled BOOLEAN NOT NULL DEFAULT true,
    effective_date DATE NOT NULL,
    expiry_date DATE,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT check_allocation_dates CHECK (expiry_date IS NULL OR expiry_date > effective_date)
);

COMMENT ON TABLE federis_cost_allocation_rules IS 'Rules for allocating shared costs across tenants';
COMMENT ON COLUMN federis_cost_allocation_rules.source_tenant_id IS 'Source tenant (NULL for platform shared costs)';
COMMENT ON COLUMN federis_cost_allocation_rules.allocation_method IS 'How to split costs: fixed %, usage-based, equal, or weighted';
COMMENT ON COLUMN federis_cost_allocation_rules.allocation_value IS 'Percentage or weight for allocation (e.g., 0.25 for 25%)';

-- ============================================================================
-- SECTION 7: Create indexes for performance
-- ============================================================================

-- Cost tracking indexes
DROP INDEX IF EXISTS idx_cost_tracking_date;
CREATE INDEX idx_cost_tracking_date ON federis_cost_tracking(record_date DESC);
DROP INDEX IF EXISTS idx_cost_tracking_tenant;
CREATE INDEX idx_cost_tracking_tenant ON federis_cost_tracking(tenant_id, record_date DESC);
DROP INDEX IF EXISTS idx_cost_tracking_model;
CREATE INDEX idx_cost_tracking_model ON federis_cost_tracking(model_id, record_date DESC);
DROP INDEX IF EXISTS idx_cost_tracking_category;
CREATE INDEX idx_cost_tracking_category ON federis_cost_tracking(cost_category);
DROP INDEX IF EXISTS idx_cost_tracking_tenant_category;
CREATE INDEX idx_cost_tracking_tenant_category ON federis_cost_tracking(tenant_id, cost_category, record_date DESC);

-- Budgets indexes
DROP INDEX IF EXISTS idx_budgets_tenant;
CREATE INDEX idx_budgets_tenant ON federis_budgets(tenant_id);
DROP INDEX IF EXISTS idx_budgets_enabled;
CREATE INDEX idx_budgets_enabled ON federis_budgets(enabled) WHERE enabled = true;
DROP INDEX IF EXISTS idx_budgets_category;
CREATE INDEX idx_budgets_category ON federis_budgets(cost_category);

-- Budget alerts indexes
DROP INDEX IF EXISTS idx_budget_alerts_budget;
CREATE INDEX idx_budget_alerts_budget ON federis_budget_alerts(budget_id);
DROP INDEX IF EXISTS idx_budget_alerts_tenant;
CREATE INDEX idx_budget_alerts_tenant ON federis_budget_alerts(tenant_id);
DROP INDEX IF EXISTS idx_budget_alerts_triggered;
CREATE INDEX idx_budget_alerts_triggered ON federis_budget_alerts(triggered_at DESC);
DROP INDEX IF EXISTS idx_budget_alerts_unacknowledged;
CREATE INDEX idx_budget_alerts_unacknowledged ON federis_budget_alerts(budget_id, acknowledged)
    WHERE acknowledged = false;

-- Forecasts indexes
DROP INDEX IF EXISTS idx_cost_forecasts_tenant;
CREATE INDEX idx_cost_forecasts_tenant ON federis_cost_forecasts(tenant_id);
DROP INDEX IF EXISTS idx_cost_forecasts_date;
CREATE INDEX idx_cost_forecasts_date ON federis_cost_forecasts(forecast_date DESC);
DROP INDEX IF EXISTS idx_cost_forecasts_tenant_date;
CREATE INDEX idx_cost_forecasts_tenant_date ON federis_cost_forecasts(tenant_id, forecast_date DESC);

-- Recommendations indexes
DROP INDEX IF EXISTS idx_cost_recommendations_tenant;
CREATE INDEX idx_cost_recommendations_tenant ON federis_cost_recommendations(tenant_id);
DROP INDEX IF EXISTS idx_cost_recommendations_status;
CREATE INDEX idx_cost_recommendations_status ON federis_cost_recommendations(status);
DROP INDEX IF EXISTS idx_cost_recommendations_priority;
CREATE INDEX idx_cost_recommendations_priority ON federis_cost_recommendations(priority);
DROP INDEX IF EXISTS idx_cost_recommendations_savings;
CREATE INDEX idx_cost_recommendations_savings ON federis_cost_recommendations(estimated_savings_inr DESC);
DROP INDEX IF EXISTS idx_cost_recommendations_pending;
CREATE INDEX idx_cost_recommendations_pending ON federis_cost_recommendations(tenant_id, status)
    WHERE status = 'PENDING';

-- Allocation rules indexes
DROP INDEX IF EXISTS idx_cost_allocation_source;
CREATE INDEX idx_cost_allocation_source ON federis_cost_allocation_rules(source_tenant_id);
DROP INDEX IF EXISTS idx_cost_allocation_target;
CREATE INDEX idx_cost_allocation_target ON federis_cost_allocation_rules(target_tenant_id);
DROP INDEX IF EXISTS idx_cost_allocation_enabled;
CREATE INDEX idx_cost_allocation_enabled ON federis_cost_allocation_rules(enabled) WHERE enabled = true;

-- ============================================================================
-- SECTION 8: Create aggregation views
-- ============================================================================

-- Monthly cost summary per tenant
CREATE OR REPLACE VIEW federis_monthly_tenant_costs AS
SELECT
    date_trunc('month', record_date) AS month,
    tenant_id,
    cost_category,
    SUM(amount_inr) AS total_amount_inr,
    SUM(request_count) AS total_requests,
    SUM(total_tokens) AS total_tokens,
    AVG(amount_inr / NULLIF(request_count, 0)) AS avg_cost_per_request
FROM federis_cost_tracking
GROUP BY date_trunc('month', record_date), tenant_id, cost_category;

COMMENT ON VIEW federis_monthly_tenant_costs IS 'Monthly cost aggregation per tenant and category';

-- Model cost summary
CREATE OR REPLACE VIEW federis_model_cost_summary AS
SELECT
    model_id,
    model_name,
    provider,
    SUM(amount_inr) AS total_cost_inr,
    SUM(request_count) AS total_requests,
    SUM(total_tokens) AS total_tokens,
    AVG(amount_inr / NULLIF(request_count, 0)) AS avg_cost_per_request,
    (SUM(amount_inr) / NULLIF(SUM(total_tokens), 0)) * 1000000 AS cost_per_million_tokens
FROM federis_cost_tracking
WHERE model_id IS NOT NULL
GROUP BY model_id, model_name, provider;

COMMENT ON VIEW federis_model_cost_summary IS 'Cost metrics aggregated per model';

-- ============================================================================
-- SECTION 9: Create helper functions
-- ============================================================================

-- Function to calculate budget utilization
CREATE OR REPLACE FUNCTION calculate_budget_utilization(
    p_budget_id UUID,
    p_as_of_date DATE DEFAULT CURRENT_DATE
)
RETURNS TABLE (
    current_spend_inr NUMERIC,
    budget_limit_inr NUMERIC,
    utilization_percent NUMERIC,
    status TEXT
) AS $$
DECLARE
    v_budget RECORD;
    v_period_start DATE;
    v_current_spend NUMERIC;
    v_utilization NUMERIC;
    v_status TEXT;
BEGIN
    SELECT * INTO v_budget
    FROM federis_budgets
    WHERE budget_id = p_budget_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Budget not found: %', p_budget_id;
    END IF;

    -- Calculate period start based on budget period
    CASE v_budget.period
        WHEN 'MONTHLY' THEN
            v_period_start := date_trunc('month', p_as_of_date);
        WHEN 'QUARTERLY' THEN
            v_period_start := date_trunc('quarter', p_as_of_date);
        WHEN 'ANNUAL' THEN
            v_period_start := date_trunc('year', p_as_of_date);
    END CASE;

    -- Calculate current spend
    SELECT COALESCE(SUM(amount_inr), 0)
    INTO v_current_spend
    FROM federis_cost_tracking
    WHERE (v_budget.tenant_id IS NULL OR tenant_id = v_budget.tenant_id)
      AND (v_budget.cost_category = 'ALL' OR cost_category = v_budget.cost_category)
      AND record_date >= v_period_start
      AND record_date <= p_as_of_date;

    v_utilization := (v_current_spend / v_budget.limit_inr) * 100;

    -- Determine status
    IF v_utilization >= 100 THEN
        v_status := 'EXCEEDED';
    ELSIF v_utilization >= 90 THEN
        v_status := 'CRITICAL';
    ELSIF v_utilization >= 75 THEN
        v_status := 'WARNING';
    ELSE
        v_status := 'WITHIN_BUDGET';
    END IF;

    RETURN QUERY SELECT v_current_spend, v_budget.limit_inr, v_utilization, v_status;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION calculate_budget_utilization IS 'Calculate current budget utilization and status';

-- ============================================================================
-- SECTION 10: Create update triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION update_cost_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_cost_tracking_updated_at ON federis_cost_tracking;
CREATE TRIGGER trigger_cost_tracking_updated_at
    BEFORE UPDATE ON federis_cost_tracking
    FOR EACH ROW
    EXECUTE FUNCTION update_cost_updated_at();

DROP TRIGGER IF EXISTS trigger_budgets_updated_at ON federis_budgets;
CREATE TRIGGER trigger_budgets_updated_at
    BEFORE UPDATE ON federis_budgets
    FOR EACH ROW
    EXECUTE FUNCTION update_cost_updated_at();

DROP TRIGGER IF EXISTS trigger_cost_recommendations_updated_at ON federis_cost_recommendations;
CREATE TRIGGER trigger_cost_recommendations_updated_at
    BEFORE UPDATE ON federis_cost_recommendations
    FOR EACH ROW
    EXECUTE FUNCTION update_cost_updated_at();

DROP TRIGGER IF EXISTS trigger_cost_allocation_rules_updated_at ON federis_cost_allocation_rules;
CREATE TRIGGER trigger_cost_allocation_rules_updated_at
    BEFORE UPDATE ON federis_cost_allocation_rules
    FOR EACH ROW
    EXECUTE FUNCTION update_cost_updated_at();

-- ============================================================================
-- SECTION 11: Row Level Security (RLS) policies
-- ============================================================================

-- Enable RLS on all tables
ALTER TABLE federis_cost_tracking ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_budget_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_cost_forecasts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_cost_recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_cost_allocation_rules ENABLE ROW LEVEL SECURITY;

-- Cost tracking policies
DROP POLICY IF EXISTS cost_tracking_tenant_isolation ON federis_cost_tracking;
CREATE POLICY cost_tracking_tenant_isolation ON federis_cost_tracking
    FOR ALL
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Budgets policies (allow access to tenant-specific + platform-wide budgets)
DROP POLICY IF EXISTS budgets_access ON federis_budgets;
CREATE POLICY budgets_access ON federis_budgets
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Budget alerts policies
DROP POLICY IF EXISTS budget_alerts_tenant_isolation ON federis_budget_alerts;
CREATE POLICY budget_alerts_tenant_isolation ON federis_budget_alerts
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Forecasts policies
DROP POLICY IF EXISTS cost_forecasts_access ON federis_cost_forecasts;
CREATE POLICY cost_forecasts_access ON federis_cost_forecasts
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Recommendations policies
DROP POLICY IF EXISTS cost_recommendations_tenant_isolation ON federis_cost_recommendations;
CREATE POLICY cost_recommendations_tenant_isolation ON federis_cost_recommendations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Allocation rules policies
DROP POLICY IF EXISTS cost_allocation_rules_access ON federis_cost_allocation_rules;
CREATE POLICY cost_allocation_rules_access ON federis_cost_allocation_rules
    FOR ALL
    USING (
        source_tenant_id IS NULL OR
        source_tenant_id::text = current_setting('app.current_tenant_id', true)::text OR
        target_tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- ============================================================================
-- SECTION 12: Seed sample data
-- ============================================================================

-- Insert sample budgets
INSERT INTO federis_budgets (
    name,
    description,
    tenant_id,
    cost_category,
    limit_inr,
    period,
    start_date
) VALUES
(
    'Platform Inference Budget',
    'Monthly budget for all inference costs across platform',
    NULL,
    'INFERENCE',
    1000000.00,
    'MONTHLY',
    date_trunc('month', CURRENT_DATE)
),
(
    'Platform Total Budget',
    'Monthly total spend limit for platform',
    NULL,
    'ALL',
    2500000.00,
    'MONTHLY',
    date_trunc('month', CURRENT_DATE)
)
ON CONFLICT DO NOTHING;

-- ============================================================================
-- Migration complete
-- ============================================================================
