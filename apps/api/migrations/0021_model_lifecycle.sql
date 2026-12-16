-- Migration: 0021_model_lifecycle.sql
-- Description: Add complete model lifecycle management, versioning, and experiment tracking
-- Created: 2026-06-12
-- Dependencies: Requires model catalog (Phase 1), model signing (Phase 3)

-- ============================================================================
-- SECTION 0: Create model catalog table (if not exists)
-- ============================================================================

-- Note: federis_model_catalog table is created in migration 0009_model_provenance.sql
-- This section ensures compatibility if running 0021 independently

DO $$
BEGIN
    -- Only create if it doesn't exist (0009 creates it with model_name column)
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'federis_model_catalog') THEN
        CREATE TABLE federis_model_catalog (
            model_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            model_name TEXT NOT NULL,
            description TEXT,
            model_type TEXT,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            tenant_id UUID
        );
        COMMENT ON TABLE federis_model_catalog IS 'Model catalog for tracking registered models';
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_model_catalog_tenant ON federis_model_catalog(tenant_id);
CREATE INDEX IF NOT EXISTS idx_model_catalog_name ON federis_model_catalog(model_name);

-- ============================================================================
-- SECTION 1: Create model versions table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_model_versions (
    version_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    model_id UUID NOT NULL,
    version_number TEXT NOT NULL,
    version_tag TEXT,
    status TEXT NOT NULL DEFAULT 'STAGING' CHECK (
        status IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION', 'ARCHIVED', 'DEPRECATED')
    ),
    model_uri TEXT NOT NULL,
    model_format TEXT NOT NULL CHECK (
        model_format IN ('PYTORCH', 'TENSORFLOW', 'ONNX', 'HUGGINGFACE', 'CUSTOM')
    ),
    model_size_bytes BIGINT,
    framework_version TEXT,
    python_version TEXT,
    dependencies JSONB DEFAULT '[]'::jsonb,
    hyperparameters JSONB DEFAULT '{}'::jsonb,
    training_metrics JSONB DEFAULT '{}'::jsonb,
    validation_metrics JSONB DEFAULT '{}'::jsonb,
    metadata JSONB DEFAULT '{}'::jsonb,
    parent_version_id UUID,
    promoted_from_version_id UUID,
    deployed_at TIMESTAMP WITH TIME ZONE,
    archived_at TIMESTAMP WITH TIME ZONE,
    tenant_id UUID,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_parent_version
        FOREIGN KEY (parent_version_id)
        REFERENCES federis_model_versions(version_id)
        ON DELETE SET NULL,
    CONSTRAINT fk_model_versions_model
        FOREIGN KEY (model_id)
        REFERENCES federis_model_catalog(model_id)
        ON DELETE CASCADE,
    CONSTRAINT unique_model_version
        UNIQUE (model_id, version_number, tenant_id)
);

COMMENT ON TABLE federis_model_versions IS 'Model version tracking with lineage';
COMMENT ON COLUMN federis_model_versions.version_number IS 'Semantic version (e.g., 1.0.0, 1.1.0-beta)';
COMMENT ON COLUMN federis_model_versions.model_uri IS 'Storage location (S3, GCS, Azure Blob)';
COMMENT ON COLUMN federis_model_versions.dependencies IS 'Required packages and versions';
COMMENT ON COLUMN federis_model_versions.parent_version_id IS 'Parent version for lineage tracking';

CREATE INDEX idx_model_versions_model ON federis_model_versions(model_id, created_at DESC);
CREATE INDEX idx_model_versions_status ON federis_model_versions(status);
CREATE INDEX idx_model_versions_tenant ON federis_model_versions(tenant_id);
CREATE INDEX idx_model_versions_created ON federis_model_versions(created_at DESC);

-- ============================================================================
-- SECTION 2: Create model experiments table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_model_experiments (
    experiment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT,
    model_type TEXT,
    dataset_name TEXT,
    dataset_version TEXT,
    hyperparameters JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (
        status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')
    ),
    metrics JSONB DEFAULT '{}'::jsonb,
    artifacts JSONB DEFAULT '[]'::jsonb,
    tags JSONB DEFAULT '{}'::jsonb,
    parent_experiment_id UUID,
    run_command TEXT,
    git_commit_hash TEXT,
    started_at TIMESTAMP WITH TIME ZONE,
    completed_at TIMESTAMP WITH TIME ZONE,
    duration_seconds INTEGER,
    tenant_id UUID,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_parent_experiment
        FOREIGN KEY (parent_experiment_id)
        REFERENCES federis_model_experiments(experiment_id)
        ON DELETE SET NULL
);

COMMENT ON TABLE federis_model_experiments IS 'MLflow-style experiment tracking';
COMMENT ON COLUMN federis_model_experiments.hyperparameters IS 'Training hyperparameters used';
COMMENT ON COLUMN federis_model_experiments.metrics IS 'Training and validation metrics';
COMMENT ON COLUMN federis_model_experiments.artifacts IS 'Generated artifacts (models, plots, logs)';

CREATE INDEX idx_experiments_tenant ON federis_model_experiments(tenant_id);
CREATE INDEX idx_experiments_status ON federis_model_experiments(status);
CREATE INDEX idx_experiments_model_type ON federis_model_experiments(model_type);
CREATE INDEX idx_experiments_created ON federis_model_experiments(created_at DESC);
CREATE INDEX idx_experiments_parent ON federis_model_experiments(parent_experiment_id);

-- ============================================================================
-- SECTION 3: Create model deployments table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_model_deployments (
    deployment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id UUID NOT NULL,
    deployment_name TEXT NOT NULL,
    environment TEXT NOT NULL CHECK (
        environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION', 'QA', 'CANARY')
    ),
    deployment_strategy TEXT NOT NULL CHECK (
        deployment_strategy IN ('BLUE_GREEN', 'CANARY', 'ROLLING', 'IMMEDIATE', 'SHADOW')
    ),
    traffic_percentage INTEGER NOT NULL DEFAULT 100 CHECK (
        traffic_percentage >= 0 AND traffic_percentage <= 100
    ),
    replicas INTEGER NOT NULL DEFAULT 1 CHECK (replicas > 0),
    resource_config JSONB DEFAULT '{
        "cpu": "1000m",
        "memory": "2Gi",
        "gpu": 0
    }'::jsonb,
    endpoint_url TEXT,
    health_check_url TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'DEPLOYING', 'HEALTHY', 'DEGRADED', 'FAILED', 'TERMINATED')
    ),
    health_status JSONB DEFAULT '{}'::jsonb,
    deployment_config JSONB DEFAULT '{}'::jsonb,
    deployed_at TIMESTAMP WITH TIME ZONE,
    last_health_check_at TIMESTAMP WITH TIME ZONE,
    terminated_at TIMESTAMP WITH TIME ZONE,
    tenant_id UUID,
    deployed_by UUID,
    deployed_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_deployments_version
        FOREIGN KEY (version_id)
        REFERENCES federis_model_versions(version_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_model_deployments IS 'Model deployment configurations and status';
COMMENT ON COLUMN federis_model_deployments.traffic_percentage IS 'Percentage of traffic routed to this deployment';
COMMENT ON COLUMN federis_model_deployments.resource_config IS 'Kubernetes resource requests/limits';

CREATE INDEX IF NOT EXISTS idx_deployments_version ON federis_model_deployments(version_id);
CREATE INDEX IF NOT EXISTS idx_deployments_environment ON federis_model_deployments(environment);
CREATE INDEX IF NOT EXISTS idx_deployments_status ON federis_model_deployments(status);
CREATE INDEX IF NOT EXISTS idx_deployments_tenant ON federis_model_deployments(tenant_id);

-- ============================================================================
-- SECTION 4: Create model rollbacks table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_model_rollbacks (
    rollback_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id UUID NOT NULL,
    from_version_id UUID NOT NULL,
    to_version_id UUID NOT NULL,
    rollback_reason TEXT NOT NULL,
    rollback_trigger TEXT NOT NULL CHECK (
        rollback_trigger IN ('MANUAL', 'AUTOMATED', 'HEALTH_CHECK_FAILED', 'ERROR_RATE_THRESHOLD', 'LATENCY_THRESHOLD')
    ),
    rollback_metrics JSONB DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK (
        status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')
    ),
    initiated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP WITH TIME ZONE,
    tenant_id UUID,
    initiated_by UUID,
    initiated_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_rollback_deployment
        FOREIGN KEY (deployment_id)
        REFERENCES federis_model_deployments(deployment_id)
        ON DELETE CASCADE,
    CONSTRAINT fk_rollback_from_version
        FOREIGN KEY (from_version_id)
        REFERENCES federis_model_versions(version_id)
        ON DELETE CASCADE,
    CONSTRAINT fk_rollback_to_version
        FOREIGN KEY (to_version_id)
        REFERENCES federis_model_versions(version_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_model_rollbacks IS 'Model rollback history with reasons';
COMMENT ON COLUMN federis_model_rollbacks.rollback_trigger IS 'What triggered the rollback';

CREATE INDEX idx_rollbacks_deployment ON federis_model_rollbacks(deployment_id);
CREATE INDEX idx_rollbacks_tenant ON federis_model_rollbacks(tenant_id);
CREATE INDEX idx_rollbacks_initiated ON federis_model_rollbacks(initiated_at DESC);

-- ============================================================================
-- SECTION 5: Create A/B experiments table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_ab_experiments (
    experiment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT,
    hypothesis TEXT,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (
        status IN ('DRAFT', 'RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED')
    ),
    traffic_allocation JSONB NOT NULL,
    success_metrics TEXT[] NOT NULL,
    primary_metric TEXT NOT NULL,
    minimum_sample_size INTEGER NOT NULL DEFAULT 1000,
    confidence_level NUMERIC(3, 2) NOT NULL DEFAULT 0.95,
    variants JSONB NOT NULL,
    results JSONB DEFAULT '{}'::jsonb,
    winner_variant TEXT,
    statistical_significance BOOLEAN,
    started_at TIMESTAMP WITH TIME ZONE,
    ended_at TIMESTAMP WITH TIME ZONE,
    tenant_id UUID,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_ab_experiments IS 'A/B testing experiments for model comparison';
COMMENT ON COLUMN federis_ab_experiments.traffic_allocation IS 'Traffic split configuration {"control": 0.5, "variant_a": 0.5}';
COMMENT ON COLUMN federis_ab_experiments.variants IS 'Experiment variants with model versions';

CREATE INDEX idx_ab_experiments_tenant ON federis_ab_experiments(tenant_id);
CREATE INDEX idx_ab_experiments_status ON federis_ab_experiments(status);
CREATE INDEX idx_ab_experiments_created ON federis_ab_experiments(created_at DESC);

-- ============================================================================
-- SECTION 6: Create experiment results table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_experiment_results (
    result_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id UUID NOT NULL,
    variant_name TEXT NOT NULL,
    metric_name TEXT NOT NULL,
    metric_value NUMERIC NOT NULL,
    sample_count INTEGER NOT NULL,
    recorded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    tenant_id UUID,

    CONSTRAINT fk_experiment_results_experiment
        FOREIGN KEY (experiment_id)
        REFERENCES federis_ab_experiments(experiment_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_experiment_results IS 'Time-series results for A/B experiments';

CREATE INDEX idx_experiment_results_experiment ON federis_experiment_results(experiment_id, recorded_at);
CREATE INDEX idx_experiment_results_variant ON federis_experiment_results(variant_name, metric_name);
CREATE INDEX idx_experiment_results_tenant ON federis_experiment_results(tenant_id);

-- ============================================================================
-- SECTION 7: Create update triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION update_mlops_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_model_versions_updated_at ON federis_model_versions;
CREATE TRIGGER trigger_model_versions_updated_at
    BEFORE UPDATE ON federis_model_versions
    FOR EACH ROW
    EXECUTE FUNCTION update_mlops_updated_at();

DROP TRIGGER IF EXISTS trigger_experiments_updated_at ON federis_model_experiments;
CREATE TRIGGER trigger_experiments_updated_at
    BEFORE UPDATE ON federis_model_experiments
    FOR EACH ROW
    EXECUTE FUNCTION update_mlops_updated_at();

DROP TRIGGER IF EXISTS trigger_deployments_updated_at ON federis_model_deployments;
CREATE TRIGGER trigger_deployments_updated_at
    BEFORE UPDATE ON federis_model_deployments
    FOR EACH ROW
    EXECUTE FUNCTION update_mlops_updated_at();

DROP TRIGGER IF EXISTS trigger_ab_experiments_updated_at ON federis_ab_experiments;
CREATE TRIGGER trigger_ab_experiments_updated_at
    BEFORE UPDATE ON federis_ab_experiments
    FOR EACH ROW
    EXECUTE FUNCTION update_mlops_updated_at();

-- ============================================================================
-- SECTION 8: Row Level Security (RLS) policies
-- ============================================================================

ALTER TABLE federis_model_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_model_rollbacks ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_ab_experiments ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_experiment_results ENABLE ROW LEVEL SECURITY;

-- Model versions policies
DROP POLICY IF EXISTS model_versions_tenant_isolation ON federis_model_versions;
CREATE POLICY model_versions_tenant_isolation ON federis_model_versions
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Experiments policies
DROP POLICY IF EXISTS experiments_tenant_isolation ON federis_model_experiments;
CREATE POLICY experiments_tenant_isolation ON federis_model_experiments
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Deployments policies
DROP POLICY IF EXISTS deployments_tenant_isolation ON federis_model_deployments;
CREATE POLICY deployments_tenant_isolation ON federis_model_deployments
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Rollbacks policies
DROP POLICY IF EXISTS rollbacks_tenant_isolation ON federis_model_rollbacks;
CREATE POLICY rollbacks_tenant_isolation ON federis_model_rollbacks
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- A/B experiments policies
DROP POLICY IF EXISTS ab_experiments_tenant_isolation ON federis_ab_experiments;
CREATE POLICY ab_experiments_tenant_isolation ON federis_ab_experiments
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Experiment results policies
DROP POLICY IF EXISTS experiment_results_tenant_isolation ON federis_experiment_results;
CREATE POLICY experiment_results_tenant_isolation ON federis_experiment_results
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- ============================================================================
-- Migration complete
-- ============================================================================
