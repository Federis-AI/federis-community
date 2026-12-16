-- Align the Phase 7 lifecycle API contract with the original lifecycle schema.
-- Compatibility columns are retained so existing installations can upgrade
-- without destructive table replacement.

ALTER TABLE federis_model_versions
    ADD COLUMN IF NOT EXISTS model_name TEXT,
    ADD COLUMN IF NOT EXISTS version TEXT,
    ADD COLUMN IF NOT EXISTS environment TEXT,
    ADD COLUMN IF NOT EXISTS artifact_uri TEXT,
    ADD COLUMN IF NOT EXISTS artifact_digest TEXT,
    ADD COLUMN IF NOT EXISTS framework TEXT,
    ADD COLUMN IF NOT EXISTS metrics JSONB DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS tags JSONB DEFAULT '{}'::jsonb;

UPDATE federis_model_versions v
SET model_name = COALESCE(v.model_name, c.model_name),
    version = COALESCE(v.version, v.version_number),
    environment = COALESCE(
      v.environment,
      CASE v.status
        WHEN 'DEVELOPMENT' THEN 'DEV'
        WHEN 'PRODUCTION' THEN 'PROD'
        ELSE 'STAGING'
      END
    ),
    artifact_uri = COALESCE(v.artifact_uri, v.model_uri),
    framework = COALESCE(v.framework, v.model_format),
    metrics = COALESCE(v.metrics, v.validation_metrics, '{}'::jsonb),
    tags = COALESCE(v.tags, v.metadata, '{}'::jsonb)
FROM federis_model_catalog c
WHERE c.model_id = v.model_id;

ALTER TABLE federis_model_versions ALTER COLUMN model_id DROP NOT NULL;
ALTER TABLE federis_model_versions ALTER COLUMN model_uri SET DEFAULT '';
ALTER TABLE federis_model_versions ALTER COLUMN model_format SET DEFAULT 'CUSTOM';
ALTER TABLE federis_model_versions ALTER COLUMN status SET DEFAULT 'DRAFT';
ALTER TABLE federis_model_versions DROP CONSTRAINT IF EXISTS federis_model_versions_status_check;
ALTER TABLE federis_model_versions ADD CONSTRAINT federis_model_versions_status_check
    CHECK (status IN ('DRAFT','ACTIVE','DEVELOPMENT','STAGING','PRODUCTION','ARCHIVED','DEPRECATED'));
CREATE UNIQUE INDEX IF NOT EXISTS idx_model_versions_api_unique
    ON federis_model_versions (tenant_id, model_name, version, environment);

ALTER TABLE federis_model_experiments
    ADD COLUMN IF NOT EXISTS experiment_name TEXT,
    ADD COLUMN IF NOT EXISTS model_name TEXT,
    ADD COLUMN IF NOT EXISTS parameters JSONB DEFAULT '{}'::jsonb;
UPDATE federis_model_experiments
SET experiment_name=COALESCE(experiment_name, name),
    model_name=COALESCE(model_name, model_type),
    parameters=COALESCE(parameters, hyperparameters);
ALTER TABLE federis_model_experiments ALTER COLUMN name SET DEFAULT '';
ALTER TABLE federis_model_experiments DROP CONSTRAINT IF EXISTS federis_model_experiments_status_check;
ALTER TABLE federis_model_experiments ADD CONSTRAINT federis_model_experiments_status_check
    CHECK (status IN ('DRAFT','QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED'));

CREATE TABLE IF NOT EXISTS federis_model_experiment_runs (
    run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id UUID NOT NULL REFERENCES federis_model_experiments(experiment_id) ON DELETE CASCADE,
    run_name TEXT NOT NULL,
    parameters JSONB NOT NULL DEFAULT '{}'::jsonb,
    metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
    artifacts JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('RUNNING','COMPLETED','FAILED')),
    duration_seconds NUMERIC,
    tenant_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

ALTER TABLE federis_model_deployments
    ADD COLUMN IF NOT EXISTS model_name TEXT,
    ADD COLUMN IF NOT EXISTS strategy TEXT,
    ADD COLUMN IF NOT EXISTS traffic_percent NUMERIC DEFAULT 100,
    ADD COLUMN IF NOT EXISTS created_by TEXT,
    ADD COLUMN IF NOT EXISTS rollback_version_id UUID REFERENCES federis_model_versions(version_id);
UPDATE federis_model_deployments d
SET model_name=COALESCE(d.model_name, c.model_name),
    strategy=COALESCE(d.strategy, d.deployment_strategy),
    traffic_percent=COALESCE(d.traffic_percent, d.traffic_percentage),
    created_by=COALESCE(d.created_by, d.deployed_by::text)
FROM federis_model_versions v
JOIN federis_model_catalog c ON c.model_id=v.model_id
WHERE v.version_id=d.version_id;
ALTER TABLE federis_model_deployments ALTER COLUMN deployment_name SET DEFAULT 'federis-deployment';
ALTER TABLE federis_model_deployments ALTER COLUMN deployment_strategy SET DEFAULT 'CANARY';
ALTER TABLE federis_model_deployments DROP CONSTRAINT IF EXISTS federis_model_deployments_environment_check;
ALTER TABLE federis_model_deployments ADD CONSTRAINT federis_model_deployments_environment_check
    CHECK (environment IN ('DEV','STAGING','PROD','DEVELOPMENT','PRODUCTION','QA','CANARY'));
ALTER TABLE federis_model_deployments DROP CONSTRAINT IF EXISTS federis_model_deployments_deployment_strategy_check;
ALTER TABLE federis_model_deployments ADD CONSTRAINT federis_model_deployments_deployment_strategy_check
    CHECK (deployment_strategy IN ('BLUE_GREEN','CANARY','ROLLING','RECREATE','IMMEDIATE','SHADOW'));
ALTER TABLE federis_model_deployments DROP CONSTRAINT IF EXISTS federis_model_deployments_status_check;
ALTER TABLE federis_model_deployments ADD CONSTRAINT federis_model_deployments_status_check
    CHECK (status IN ('PENDING','DEPLOYING','ACTIVE','HEALTHY','DEGRADED','FAILED','TERMINATED'));

ALTER TABLE federis_model_rollbacks
    ADD COLUMN IF NOT EXISTS reason TEXT,
    ADD COLUMN IF NOT EXISTS reason_details TEXT;
UPDATE federis_model_rollbacks
SET reason=COALESCE(reason, rollback_reason);
ALTER TABLE federis_model_rollbacks ALTER COLUMN rollback_trigger SET DEFAULT 'MANUAL';

ALTER TABLE federis_ab_experiments
    ADD COLUMN IF NOT EXISTS ab_test_id UUID DEFAULT gen_random_uuid(),
    ADD COLUMN IF NOT EXISTS test_name TEXT,
    ADD COLUMN IF NOT EXISTS model_name TEXT,
    ADD COLUMN IF NOT EXISTS control_version_id UUID REFERENCES federis_model_versions(version_id),
    ADD COLUMN IF NOT EXISTS treatment_version_id UUID REFERENCES federis_model_versions(version_id),
    ADD COLUMN IF NOT EXISTS traffic_split NUMERIC DEFAULT 50,
    ADD COLUMN IF NOT EXISTS success_metric TEXT,
    ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ;
UPDATE federis_ab_experiments
SET ab_test_id=COALESCE(ab_test_id, experiment_id),
    test_name=COALESCE(test_name, name),
    success_metric=COALESCE(success_metric, primary_metric),
    stopped_at=COALESCE(stopped_at, ended_at);
ALTER TABLE federis_ab_experiments ALTER COLUMN name SET DEFAULT '';
ALTER TABLE federis_ab_experiments ALTER COLUMN traffic_allocation SET DEFAULT '{}'::jsonb;
ALTER TABLE federis_ab_experiments ALTER COLUMN success_metrics SET DEFAULT ARRAY[]::TEXT[];
ALTER TABLE federis_ab_experiments ALTER COLUMN primary_metric SET DEFAULT '';
ALTER TABLE federis_ab_experiments ALTER COLUMN variants SET DEFAULT '{}'::jsonb;
ALTER TABLE federis_ab_experiments DROP CONSTRAINT IF EXISTS federis_ab_experiments_status_check;
ALTER TABLE federis_ab_experiments ADD CONSTRAINT federis_ab_experiments_status_check
    CHECK (status IN ('DRAFT','RUNNING','PAUSED','COMPLETED','CANCELLED','STOPPED'));
CREATE UNIQUE INDEX IF NOT EXISTS idx_ab_experiments_api_id
    ON federis_ab_experiments (ab_test_id);

ALTER TABLE federis_model_experiment_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS model_experiment_runs_tenant_isolation ON federis_model_experiment_runs;
CREATE POLICY model_experiment_runs_tenant_isolation ON federis_model_experiment_runs
    FOR ALL USING (
      tenant_id IS NULL OR tenant_id::text = current_setting('app.current_tenant_id', true)::text
    )
    WITH CHECK (
      tenant_id IS NULL OR tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );
