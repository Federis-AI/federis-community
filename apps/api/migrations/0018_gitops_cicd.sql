-- Migration: 0018_gitops_cicd.sql
-- Description: Add GitOps workflows and CI/CD pipeline management with deployment tracking
-- Created: 2026-06-12
-- Dependencies: Requires tenant isolation (0005)

-- ============================================================================
-- SECTION 1: Create GitOps repositories table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_gitops_repositories (
    repo_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    git_url TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT 'main',
    path TEXT DEFAULT '/',
    provider TEXT NOT NULL CHECK (
        provider IN ('GITHUB', 'GITLAB', 'BITBUCKET', 'AZURE_DEVOPS', 'GENERIC_GIT')
    ),
    gitops_tool TEXT NOT NULL CHECK (
        gitops_tool IN ('ARGOCD', 'FLUX', 'JENKINS_X', 'SPINNAKER', 'MANUAL')
    ),
    auto_sync_enabled BOOLEAN NOT NULL DEFAULT true,
    prune_enabled BOOLEAN NOT NULL DEFAULT false,
    self_heal_enabled BOOLEAN NOT NULL DEFAULT true,
    sync_policy JSONB DEFAULT '{
        "automated": true,
        "selfHeal": true,
        "prune": false,
        "syncTimeout": 300
    }'::jsonb,
    credentials_ref TEXT,
    webhook_secret_ref TEXT,
    last_synced_commit TEXT,
    last_synced_at TIMESTAMP WITH TIME ZONE,
    sync_status TEXT CHECK (
        sync_status IS NULL OR sync_status IN ('SYNCED', 'OUT_OF_SYNC', 'SYNCING', 'FAILED', 'UNKNOWN')
    ),
    health_status TEXT CHECK (
        health_status IS NULL OR health_status IN ('HEALTHY', 'PROGRESSING', 'DEGRADED', 'SUSPENDED', 'MISSING')
    ),
    tenant_id UUID,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_gitops_repositories IS 'GitOps repository configurations for declarative deployments';
COMMENT ON COLUMN federis_gitops_repositories.path IS 'Path within repository containing manifests';
COMMENT ON COLUMN federis_gitops_repositories.auto_sync_enabled IS 'Automatically sync when Git changes detected';
COMMENT ON COLUMN federis_gitops_repositories.prune_enabled IS 'Delete resources not present in Git';
COMMENT ON COLUMN federis_gitops_repositories.self_heal_enabled IS 'Automatically correct drift from desired state';

-- ============================================================================
-- SECTION 2: Create GitOps applications table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_gitops_applications (
    application_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    repo_id UUID NOT NULL,
    name TEXT NOT NULL,
    namespace TEXT NOT NULL,
    cluster_name TEXT NOT NULL DEFAULT 'default',
    app_path TEXT,
    sync_status TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (
        sync_status IN ('SYNCED', 'OUT_OF_SYNC', 'SYNCING', 'FAILED', 'UNKNOWN')
    ),
    health_status TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (
        health_status IN ('HEALTHY', 'PROGRESSING', 'DEGRADED', 'SUSPENDED', 'MISSING', 'UNKNOWN')
    ),
    desired_revision TEXT,
    current_revision TEXT,
    resources_count INTEGER DEFAULT 0,
    resources_healthy INTEGER DEFAULT 0,
    resources_progressing INTEGER DEFAULT 0,
    resources_degraded INTEGER DEFAULT 0,
    last_sync_started_at TIMESTAMP WITH TIME ZONE,
    last_sync_finished_at TIMESTAMP WITH TIME ZONE,
    last_sync_duration_seconds INTEGER,
    sync_error TEXT,
    auto_sync_enabled BOOLEAN NOT NULL DEFAULT true,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_gitops_apps_repo
        FOREIGN KEY (repo_id)
        REFERENCES federis_gitops_repositories(repo_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_gitops_applications IS 'GitOps application deployments tracked by ArgoCD/Flux';
COMMENT ON COLUMN federis_gitops_applications.namespace IS 'Kubernetes namespace for deployment';
COMMENT ON COLUMN federis_gitops_applications.desired_revision IS 'Git commit/tag/branch that should be deployed';
COMMENT ON COLUMN federis_gitops_applications.current_revision IS 'Git commit currently deployed';

-- ============================================================================
-- SECTION 3: Create GitOps sync history table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_gitops_sync_history (
    sync_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    application_id UUID NOT NULL,
    revision TEXT NOT NULL,
    sync_type TEXT NOT NULL CHECK (
        sync_type IN ('MANUAL', 'AUTOMATED', 'WEBHOOK', 'SCHEDULED', 'ROLLBACK')
    ),
    status TEXT NOT NULL CHECK (
        status IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'TERMINATED')
    ),
    phase TEXT CHECK (
        phase IN ('PRE_SYNC', 'SYNC', 'POST_SYNC', 'SYNC_FAILED', 'TERMINATED')
    ),
    message TEXT,
    resources_synced INTEGER DEFAULT 0,
    resources_failed INTEGER DEFAULT 0,
    started_by UUID,
    started_by_name TEXT,
    started_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMP WITH TIME ZONE,
    duration_seconds INTEGER,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_sync_history_app
        FOREIGN KEY (application_id)
        REFERENCES federis_gitops_applications(application_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_gitops_sync_history IS 'History of GitOps synchronization operations';
COMMENT ON COLUMN federis_gitops_sync_history.sync_type IS 'How sync was triggered';

-- ============================================================================
-- SECTION 4: Create CI/CD pipelines table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_cicd_pipelines (
    pipeline_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT,
    provider TEXT NOT NULL CHECK (
        provider IN ('GITHUB_ACTIONS', 'GITLAB_CI', 'CIRCLECI', 'JENKINS', 'AZURE_PIPELINES', 'TEKTON', 'ARGO_WORKFLOWS')
    ),
    repository_url TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT 'main',
    config_file_path TEXT,
    trigger_type TEXT NOT NULL DEFAULT 'PUSH' CHECK (
        trigger_type IN ('PUSH', 'PR', 'TAG', 'SCHEDULE', 'MANUAL', 'WEBHOOK')
    ),
    enabled BOOLEAN NOT NULL DEFAULT true,
    stages JSONB DEFAULT '[]'::jsonb,
    environment_variables JSONB DEFAULT '{}'::jsonb,
    secrets_refs JSONB DEFAULT '{}'::jsonb,
    last_run_id UUID,
    last_run_status TEXT CHECK (
        last_run_status IS NULL OR last_run_status IN ('SUCCESS', 'FAILURE', 'CANCELLED', 'SKIPPED', 'RUNNING')
    ),
    last_run_at TIMESTAMP WITH TIME ZONE,
    success_count INTEGER DEFAULT 0,
    failure_count INTEGER DEFAULT 0,
    avg_duration_seconds INTEGER,
    tenant_id UUID,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_cicd_pipelines IS 'CI/CD pipeline configurations';
COMMENT ON COLUMN federis_cicd_pipelines.stages IS 'JSON array of pipeline stages (build, test, deploy, etc.)';
COMMENT ON COLUMN federis_cicd_pipelines.secrets_refs IS 'References to secrets in secret manager';

-- ============================================================================
-- SECTION 5: Create pipeline runs table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_cicd_pipeline_runs (
    run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    pipeline_id UUID NOT NULL,
    run_number INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (
        status IN ('QUEUED', 'RUNNING', 'SUCCESS', 'FAILURE', 'CANCELLED', 'SKIPPED')
    ),
    trigger_type TEXT NOT NULL CHECK (
        trigger_type IN ('PUSH', 'PR', 'TAG', 'SCHEDULE', 'MANUAL', 'WEBHOOK', 'API')
    ),
    triggered_by UUID,
    triggered_by_name TEXT,
    commit_sha TEXT,
    commit_message TEXT,
    branch TEXT,
    tag TEXT,
    stages_total INTEGER DEFAULT 0,
    stages_completed INTEGER DEFAULT 0,
    stages_failed INTEGER DEFAULT 0,
    stages_skipped INTEGER DEFAULT 0,
    artifacts JSONB DEFAULT '[]'::jsonb,
    test_results JSONB DEFAULT '{
        "total": 0,
        "passed": 0,
        "failed": 0,
        "skipped": 0
    }'::jsonb,
    build_logs_url TEXT,
    artifacts_url TEXT,
    started_at TIMESTAMP WITH TIME ZONE,
    finished_at TIMESTAMP WITH TIME ZONE,
    duration_seconds INTEGER,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_pipeline_runs_pipeline
        FOREIGN KEY (pipeline_id)
        REFERENCES federis_cicd_pipelines(pipeline_id)
        ON DELETE CASCADE,
    CONSTRAINT unique_run_number_per_pipeline
        UNIQUE (pipeline_id, run_number)
);

COMMENT ON TABLE federis_cicd_pipeline_runs IS 'Individual CI/CD pipeline execution runs';
COMMENT ON COLUMN federis_cicd_pipeline_runs.artifacts IS 'JSON array of build artifacts produced';
COMMENT ON COLUMN federis_cicd_pipeline_runs.test_results IS 'Aggregated test results from all stages';

-- ============================================================================
-- SECTION 6: Create pipeline stage runs table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_cicd_stage_runs (
    stage_run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id UUID NOT NULL,
    stage_name TEXT NOT NULL,
    stage_order INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'RUNNING', 'SUCCESS', 'FAILURE', 'CANCELLED', 'SKIPPED')
    ),
    stage_type TEXT CHECK (
        stage_type IN ('BUILD', 'TEST', 'LINT', 'SECURITY_SCAN', 'DEPLOY', 'APPROVAL', 'CUSTOM')
    ),
    commands TEXT[],
    environment JSONB DEFAULT '{}'::jsonb,
    outputs JSONB DEFAULT '{}'::jsonb,
    logs_url TEXT,
    error_message TEXT,
    started_at TIMESTAMP WITH TIME ZONE,
    finished_at TIMESTAMP WITH TIME ZONE,
    duration_seconds INTEGER,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_stage_runs_run
        FOREIGN KEY (run_id)
        REFERENCES federis_cicd_pipeline_runs(run_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_cicd_stage_runs IS 'Individual stage executions within pipeline runs';
COMMENT ON COLUMN federis_cicd_stage_runs.outputs IS 'Stage outputs (artifacts, variables, etc.)';

-- ============================================================================
-- SECTION 7: Create deployment history table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_deployment_history (
    deployment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    application_name TEXT NOT NULL,
    environment TEXT NOT NULL CHECK (
        environment IN ('DEVELOPMENT', 'STAGING', 'PRODUCTION', 'QA', 'UAT', 'DEMO')
    ),
    version TEXT NOT NULL,
    commit_sha TEXT,
    deployment_type TEXT NOT NULL CHECK (
        deployment_type IN ('DEPLOY', 'ROLLBACK', 'CANARY', 'BLUE_GREEN', 'RECREATE')
    ),
    deployment_strategy JSONB DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'IN_PROGRESS', 'DEPLOYED', 'FAILED', 'ROLLED_BACK')
    ),
    pipeline_run_id UUID,
    gitops_sync_id UUID,
    deployed_by UUID,
    deployed_by_name TEXT,
    deployed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP WITH TIME ZONE,
    duration_seconds INTEGER,
    health_checks JSONB DEFAULT '{}'::jsonb,
    rollback_target_deployment_id UUID,
    notes TEXT,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_deployment_pipeline_run
        FOREIGN KEY (pipeline_run_id)
        REFERENCES federis_cicd_pipeline_runs(run_id)
        ON DELETE SET NULL,
    CONSTRAINT fk_deployment_gitops_sync
        FOREIGN KEY (gitops_sync_id)
        REFERENCES federis_gitops_sync_history(sync_id)
        ON DELETE SET NULL,
    CONSTRAINT fk_deployment_rollback_target
        FOREIGN KEY (rollback_target_deployment_id)
        REFERENCES federis_deployment_history(deployment_id)
        ON DELETE SET NULL
);

COMMENT ON TABLE federis_deployment_history IS 'History of application deployments across environments';
COMMENT ON COLUMN federis_deployment_history.deployment_strategy IS 'Deployment strategy details (canary percentage, blue/green config, etc.)';
COMMENT ON COLUMN federis_deployment_history.health_checks IS 'Health check results post-deployment';

-- ============================================================================
-- SECTION 8: Create indexes for performance
-- ============================================================================

-- GitOps repositories indexes
CREATE INDEX IF NOT EXISTS idx_gitops_repos_tenant ON federis_gitops_repositories(tenant_id);
CREATE INDEX IF NOT EXISTS idx_gitops_repos_gitops_tool ON federis_gitops_repositories(gitops_tool);
CREATE INDEX IF NOT EXISTS idx_gitops_repos_sync_status ON federis_gitops_repositories(sync_status);

-- GitOps applications indexes
CREATE INDEX IF NOT EXISTS idx_gitops_apps_repo ON federis_gitops_applications(repo_id);
CREATE INDEX IF NOT EXISTS idx_gitops_apps_tenant ON federis_gitops_applications(tenant_id);
CREATE INDEX IF NOT EXISTS idx_gitops_apps_sync_status ON federis_gitops_applications(sync_status);
CREATE INDEX IF NOT EXISTS idx_gitops_apps_health_status ON federis_gitops_applications(health_status);
CREATE INDEX IF NOT EXISTS idx_gitops_apps_cluster ON federis_gitops_applications(cluster_name, namespace);

-- GitOps sync history indexes
CREATE INDEX IF NOT EXISTS idx_gitops_sync_app ON federis_gitops_sync_history(application_id);
CREATE INDEX IF NOT EXISTS idx_gitops_sync_tenant ON federis_gitops_sync_history(tenant_id);
CREATE INDEX IF NOT EXISTS idx_gitops_sync_started ON federis_gitops_sync_history(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_gitops_sync_status ON federis_gitops_sync_history(status);

-- CI/CD pipelines indexes
CREATE INDEX IF NOT EXISTS idx_cicd_pipelines_tenant ON federis_cicd_pipelines(tenant_id);
CREATE INDEX IF NOT EXISTS idx_cicd_pipelines_provider ON federis_cicd_pipelines(provider);
CREATE INDEX IF NOT EXISTS idx_cicd_pipelines_enabled ON federis_cicd_pipelines(enabled) WHERE enabled = true;

-- Pipeline runs indexes
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_pipeline ON federis_cicd_pipeline_runs(pipeline_id);
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_tenant ON federis_cicd_pipeline_runs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_status ON federis_cicd_pipeline_runs(status);
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started ON federis_cicd_pipeline_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_pipeline_runs_commit ON federis_cicd_pipeline_runs(commit_sha);

-- Stage runs indexes
CREATE INDEX IF NOT EXISTS idx_stage_runs_run ON federis_cicd_stage_runs(run_id);
CREATE INDEX IF NOT EXISTS idx_stage_runs_status ON federis_cicd_stage_runs(status);
CREATE INDEX IF NOT EXISTS idx_stage_runs_order ON federis_cicd_stage_runs(run_id, stage_order);

-- Deployment history indexes
CREATE INDEX IF NOT EXISTS idx_deployments_tenant ON federis_deployment_history(tenant_id);
CREATE INDEX IF NOT EXISTS idx_deployments_app_env ON federis_deployment_history(application_name, environment);
CREATE INDEX IF NOT EXISTS idx_deployments_environment ON federis_deployment_history(environment);
CREATE INDEX IF NOT EXISTS idx_deployments_deployed ON federis_deployment_history(deployed_at DESC);
CREATE INDEX IF NOT EXISTS idx_deployments_status ON federis_deployment_history(status);
CREATE INDEX IF NOT EXISTS idx_deployments_pipeline_run ON federis_deployment_history(pipeline_run_id);

-- ============================================================================
-- SECTION 9: Create aggregation views
-- ============================================================================

-- Pipeline success rate view
CREATE OR REPLACE VIEW federis_pipeline_success_rates AS
SELECT
    pipeline_id,
    COUNT(*) AS total_runs,
    SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END) AS successful_runs,
    SUM(CASE WHEN status = 'FAILURE' THEN 1 ELSE 0 END) AS failed_runs,
    ROUND(100.0 * SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END) / COUNT(*), 2) AS success_rate,
    AVG(duration_seconds) AS avg_duration_seconds,
    MAX(started_at) AS last_run_at
FROM federis_cicd_pipeline_runs
WHERE started_at >= CURRENT_DATE - INTERVAL '30 days'
GROUP BY pipeline_id;

COMMENT ON VIEW federis_pipeline_success_rates IS 'Pipeline success rates over last 30 days';

-- Deployment frequency view
CREATE OR REPLACE VIEW federis_deployment_frequency AS
SELECT
    application_name,
    environment,
    COUNT(*) AS deployments_count,
    COUNT(*) FILTER (WHERE status = 'DEPLOYED') AS successful_deployments,
    COUNT(*) FILTER (WHERE status = 'FAILED') AS failed_deployments,
    COUNT(*) FILTER (WHERE deployment_type = 'ROLLBACK') AS rollbacks_count,
    AVG(duration_seconds) AS avg_deployment_duration,
    MAX(deployed_at) AS last_deployed_at
FROM federis_deployment_history
WHERE deployed_at >= CURRENT_DATE - INTERVAL '30 days'
GROUP BY application_name, environment;

COMMENT ON VIEW federis_deployment_frequency IS 'Deployment frequency and success metrics by app and environment';

-- ============================================================================
-- SECTION 10: Create update triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION update_gitops_cicd_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_gitops_repos_updated_at ON federis_gitops_repositories;
CREATE TRIGGER trigger_gitops_repos_updated_at
    BEFORE UPDATE ON federis_gitops_repositories
    FOR EACH ROW
    EXECUTE FUNCTION update_gitops_cicd_updated_at();

DROP TRIGGER IF EXISTS trigger_gitops_apps_updated_at ON federis_gitops_applications;
CREATE TRIGGER trigger_gitops_apps_updated_at
    BEFORE UPDATE ON federis_gitops_applications
    FOR EACH ROW
    EXECUTE FUNCTION update_gitops_cicd_updated_at();

DROP TRIGGER IF EXISTS trigger_cicd_pipelines_updated_at ON federis_cicd_pipelines;
CREATE TRIGGER trigger_cicd_pipelines_updated_at
    BEFORE UPDATE ON federis_cicd_pipelines
    FOR EACH ROW
    EXECUTE FUNCTION update_gitops_cicd_updated_at();

DROP TRIGGER IF EXISTS trigger_pipeline_runs_updated_at ON federis_cicd_pipeline_runs;
CREATE TRIGGER trigger_pipeline_runs_updated_at
    BEFORE UPDATE ON federis_cicd_pipeline_runs
    FOR EACH ROW
    EXECUTE FUNCTION update_gitops_cicd_updated_at();

-- Trigger to update last_run info on pipeline
CREATE OR REPLACE FUNCTION update_pipeline_last_run()
RETURNS TRIGGER AS $$
BEGIN
    IF (TG_OP = 'INSERT' OR NEW.status != OLD.status) AND NEW.status IN ('SUCCESS', 'FAILURE', 'CANCELLED') THEN
        UPDATE federis_cicd_pipelines
        SET
            last_run_id = NEW.run_id,
            last_run_status = NEW.status,
            last_run_at = NEW.finished_at,
            success_count = success_count + CASE WHEN NEW.status = 'SUCCESS' THEN 1 ELSE 0 END,
            failure_count = failure_count + CASE WHEN NEW.status = 'FAILURE' THEN 1 ELSE 0 END
        WHERE pipeline_id = NEW.pipeline_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_update_pipeline_last_run ON federis_cicd_pipeline_runs;
CREATE TRIGGER trigger_update_pipeline_last_run
    AFTER UPDATE ON federis_cicd_pipeline_runs
    FOR EACH ROW
    EXECUTE FUNCTION update_pipeline_last_run();

-- ============================================================================
-- SECTION 11: Row Level Security (RLS) policies
-- ============================================================================

-- Enable RLS on all tables
ALTER TABLE federis_gitops_repositories ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_gitops_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_gitops_sync_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_cicd_pipelines ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_cicd_pipeline_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_cicd_stage_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_deployment_history ENABLE ROW LEVEL SECURITY;

-- GitOps repositories policies
DROP POLICY IF EXISTS gitops_repos_access ON federis_gitops_repositories;
CREATE POLICY gitops_repos_access ON federis_gitops_repositories
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- GitOps applications policies
DROP POLICY IF EXISTS gitops_apps_tenant_isolation ON federis_gitops_applications;
CREATE POLICY gitops_apps_tenant_isolation ON federis_gitops_applications
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- GitOps sync history policies
DROP POLICY IF EXISTS gitops_sync_tenant_isolation ON federis_gitops_sync_history;
CREATE POLICY gitops_sync_tenant_isolation ON federis_gitops_sync_history
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- CI/CD pipelines policies
DROP POLICY IF EXISTS cicd_pipelines_tenant_isolation ON federis_cicd_pipelines;
CREATE POLICY cicd_pipelines_tenant_isolation ON federis_cicd_pipelines
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Pipeline runs policies
DROP POLICY IF EXISTS pipeline_runs_tenant_isolation ON federis_cicd_pipeline_runs;
CREATE POLICY pipeline_runs_tenant_isolation ON federis_cicd_pipeline_runs
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Stage runs policies (inherit from pipeline run)
DROP POLICY IF EXISTS stage_runs_access ON federis_cicd_stage_runs;
CREATE POLICY stage_runs_access ON federis_cicd_stage_runs
    FOR ALL
    USING (
        run_id IN (
            SELECT run_id FROM federis_cicd_pipeline_runs
            WHERE tenant_id IS NULL OR tenant_id::text = current_setting('app.current_tenant_id', true)::text
        )
    );

-- Deployment history policies
DROP POLICY IF EXISTS deployments_tenant_isolation ON federis_deployment_history;
CREATE POLICY deployments_tenant_isolation ON federis_deployment_history
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- ============================================================================
-- Migration complete
-- ============================================================================
