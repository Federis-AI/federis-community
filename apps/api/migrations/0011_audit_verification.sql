-- Migration 0011: Audit Verification and Integrity Status
-- Simplified audit verification jobs and component-level integrity tracking
-- Created: 2026-06-11
-- Dependencies: Requires 0010_audit_verification.sql (audit chain state tables)
-- NOTE: This migration uses table names WITHOUT 'federis_' prefix (audit_verification_jobs, audit_integrity_status)
-- This is intentional and separate from 0010's federis_* tables

-- ====================================================================
-- 1. Create Audit Verification Jobs Table
-- ====================================================================

CREATE TABLE IF NOT EXISTS audit_verification_jobs (
  job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')
  ),
  result TEXT CHECK (
    result IS NULL OR result IN ('PASS', 'FAIL', 'PARTIAL', 'ERROR')
  ),
  events_verified INTEGER NOT NULL DEFAULT 0 CHECK (events_verified >= 0),
  started_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  completed_at TIMESTAMP WITH TIME ZONE,
  duration_ms BIGINT CHECK (duration_ms IS NULL OR duration_ms >= 0),
  error_message TEXT,
  verification_type TEXT DEFAULT 'FULL' CHECK (
    verification_type IN ('FULL', 'INCREMENTAL', 'SEGMENT', 'SPOT_CHECK')
  ),
  tenant_id UUID,
  initiated_by TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE audit_verification_jobs IS 'Simplified audit verification job tracking with duration and result status';
COMMENT ON COLUMN audit_verification_jobs.status IS 'Job execution status: PENDING, RUNNING, COMPLETED, FAILED, CANCELLED';
COMMENT ON COLUMN audit_verification_jobs.result IS 'Verification result: PASS (all checks passed), FAIL (violations found), PARTIAL (incomplete), ERROR (job error)';
COMMENT ON COLUMN audit_verification_jobs.events_verified IS 'Total number of audit events successfully verified';
COMMENT ON COLUMN audit_verification_jobs.duration_ms IS 'Total job duration in milliseconds (completed_at - started_at)';
COMMENT ON COLUMN audit_verification_jobs.error_message IS 'Error message if job failed or encountered issues';
COMMENT ON COLUMN audit_verification_jobs.verification_type IS 'FULL (all events), INCREMENTAL (new since last), SEGMENT (date range), SPOT_CHECK (random sample)';

-- ====================================================================
-- 2. Create Audit Integrity Status Table
-- ====================================================================

CREATE TABLE IF NOT EXISTS audit_integrity_status (
  component_id TEXT PRIMARY KEY,
  component_type TEXT NOT NULL CHECK (
    component_type IN ('AUDIT_LOG', 'HASH_CHAIN', 'WORM_ARCHIVE', 'VERIFICATION_JOB', 'SIGNATURE_SERVICE')
  ),
  chain_health INTEGER NOT NULL DEFAULT 100 CHECK (
    chain_health >= 0 AND chain_health <= 100
  ),
  archive_status TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (
    archive_status IN ('UNKNOWN', 'HEALTHY', 'DEGRADED', 'FAILED', 'MISSING')
  ),
  signature_mode TEXT NOT NULL DEFAULT 'NONE' CHECK (
    signature_mode IN ('NONE', 'INTERNAL', 'KMS', 'HSM', 'EXTERNAL')
  ),
  last_verification_at TIMESTAMP WITH TIME ZONE,
  worm_enabled BOOLEAN NOT NULL DEFAULT false,
  retention_days INTEGER NOT NULL DEFAULT 365 CHECK (retention_days > 0),
  total_events BIGINT NOT NULL DEFAULT 0 CHECK (total_events >= 0),
  verified_events BIGINT NOT NULL DEFAULT 0 CHECK (verified_events >= 0),
  violations_count INTEGER NOT NULL DEFAULT 0 CHECK (violations_count >= 0),
  last_violation_at TIMESTAMP WITH TIME ZONE,
  tenant_id UUID,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE audit_integrity_status IS 'Component-level integrity status tracking for audit infrastructure';
COMMENT ON COLUMN audit_integrity_status.component_id IS 'Unique component identifier (e.g., tenant_id, region, service name)';
COMMENT ON COLUMN audit_integrity_status.component_type IS 'Type of audit component being tracked';
COMMENT ON COLUMN audit_integrity_status.chain_health IS 'Hash chain health score 0-100 (100=perfect integrity)';
COMMENT ON COLUMN audit_integrity_status.archive_status IS 'Status of WORM archive: HEALTHY, DEGRADED, FAILED, MISSING, UNKNOWN';
COMMENT ON COLUMN audit_integrity_status.signature_mode IS 'Cryptographic signature method: NONE, INTERNAL, KMS (AWS KMS), HSM (Hardware), EXTERNAL';
COMMENT ON COLUMN audit_integrity_status.last_verification_at IS 'Timestamp of last successful verification check';
COMMENT ON COLUMN audit_integrity_status.worm_enabled IS 'TRUE if Write-Once-Read-Many storage is enabled for this component';
COMMENT ON COLUMN audit_integrity_status.retention_days IS 'Audit retention period in days (default 365)';
COMMENT ON COLUMN audit_integrity_status.total_events IS 'Total number of audit events for this component';
COMMENT ON COLUMN audit_integrity_status.verified_events IS 'Number of events successfully verified';
COMMENT ON COLUMN audit_integrity_status.violations_count IS 'Total number of integrity violations detected';
COMMENT ON COLUMN audit_integrity_status.last_violation_at IS 'Timestamp of most recent integrity violation';

-- ====================================================================
-- 3. Create Indexes for Performance
-- ====================================================================

-- Indexes on audit_verification_jobs
CREATE INDEX IF NOT EXISTS idx_verification_jobs_status
  ON audit_verification_jobs(status, started_at DESC)
  WHERE status IN ('PENDING', 'RUNNING');

CREATE INDEX IF NOT EXISTS idx_verification_jobs_result
  ON audit_verification_jobs(result, completed_at DESC)
  WHERE result IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_verification_jobs_tenant
  ON audit_verification_jobs(tenant_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_verification_jobs_completed
  ON audit_verification_jobs(completed_at DESC)
  WHERE status = 'COMPLETED';

CREATE INDEX IF NOT EXISTS idx_verification_jobs_failed
  ON audit_verification_jobs(status, completed_at DESC)
  WHERE status IN ('FAILED', 'CANCELLED');

CREATE INDEX IF NOT EXISTS idx_verification_jobs_duration
  ON audit_verification_jobs(duration_ms DESC)
  WHERE duration_ms IS NOT NULL;

-- GIN index for metadata search
CREATE INDEX IF NOT EXISTS idx_verification_jobs_metadata
  ON audit_verification_jobs USING GIN(metadata);

-- Indexes on audit_integrity_status
CREATE INDEX IF NOT EXISTS idx_integrity_status_health
  ON audit_integrity_status(chain_health ASC, last_verification_at DESC)
  WHERE chain_health < 100;

CREATE INDEX IF NOT EXISTS idx_integrity_status_archive
  ON audit_integrity_status(archive_status, last_verification_at DESC)
  WHERE archive_status IN ('DEGRADED', 'FAILED', 'MISSING');

CREATE INDEX IF NOT EXISTS idx_integrity_status_violations
  ON audit_integrity_status(violations_count DESC, last_violation_at DESC)
  WHERE violations_count > 0;

CREATE INDEX IF NOT EXISTS idx_integrity_status_tenant
  ON audit_integrity_status(tenant_id, chain_health ASC);

CREATE INDEX IF NOT EXISTS idx_integrity_status_component_type
  ON audit_integrity_status(component_type, chain_health ASC);

CREATE INDEX IF NOT EXISTS idx_integrity_status_worm
  ON audit_integrity_status(worm_enabled, archive_status)
  WHERE worm_enabled = true;

CREATE INDEX IF NOT EXISTS idx_integrity_status_verification
  ON audit_integrity_status(last_verification_at DESC NULLS LAST);

-- GIN index for metadata search
CREATE INDEX IF NOT EXISTS idx_integrity_status_metadata
  ON audit_integrity_status USING GIN(metadata);

-- ====================================================================
-- 4. Create Functions for Job Management
-- ====================================================================

-- Function: Start verification job
CREATE OR REPLACE FUNCTION start_verification_job(
  p_job_id UUID,
  p_verification_type TEXT DEFAULT 'FULL',
  p_tenant_id UUID DEFAULT NULL
)
RETURNS VOID AS $$
BEGIN
  UPDATE audit_verification_jobs
  SET
    status = 'RUNNING',
    started_at = CURRENT_TIMESTAMP,
    verification_type = p_verification_type,
    tenant_id = COALESCE(tenant_id, p_tenant_id),
    updated_at = CURRENT_TIMESTAMP
  WHERE job_id = p_job_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Verification job % not found', p_job_id;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Fully-qualified argument list required once 0076_fix_tenant_id_uuid_columns.sql
-- adds a second (UUID, TEXT, TEXT) overload of this function — an unqualified
-- COMMENT ON FUNCTION becomes ambiguous ("function name ... is not unique")
-- as soon as more than one overload exists.
COMMENT ON FUNCTION start_verification_job(UUID, TEXT, UUID) IS 'Marks a verification job as RUNNING and records start timestamp';

-- Function: Complete verification job
CREATE OR REPLACE FUNCTION complete_verification_job(
  p_job_id UUID,
  p_result TEXT,
  p_events_verified INTEGER,
  p_error_message TEXT DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
  v_started_at TIMESTAMP WITH TIME ZONE;
  v_duration_ms BIGINT;
  v_final_status TEXT;
BEGIN
  -- Get started_at timestamp
  SELECT started_at INTO v_started_at
  FROM audit_verification_jobs
  WHERE job_id = p_job_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Verification job % not found', p_job_id;
  END IF;

  -- Calculate duration
  IF v_started_at IS NOT NULL THEN
    v_duration_ms := EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - v_started_at)) * 1000;
  END IF;

  -- Determine final status
  v_final_status := CASE
    WHEN p_result = 'ERROR' THEN 'FAILED'
    ELSE 'COMPLETED'
  END;

  -- Update job
  UPDATE audit_verification_jobs
  SET
    status = v_final_status,
    result = p_result,
    events_verified = p_events_verified,
    completed_at = CURRENT_TIMESTAMP,
    duration_ms = v_duration_ms,
    error_message = p_error_message,
    updated_at = CURRENT_TIMESTAMP
  WHERE job_id = p_job_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION complete_verification_job IS 'Completes a verification job with result, duration, and error information';

-- Function: Update integrity status
CREATE OR REPLACE FUNCTION update_integrity_status(
  p_component_id TEXT,
  p_component_type TEXT,
  p_chain_health INTEGER,
  p_archive_status TEXT,
  p_total_events BIGINT DEFAULT NULL,
  p_verified_events BIGINT DEFAULT NULL,
  p_violations_count INTEGER DEFAULT NULL
)
RETURNS VOID AS $$
BEGIN
  INSERT INTO audit_integrity_status (
    component_id,
    component_type,
    chain_health,
    archive_status,
    last_verification_at,
    total_events,
    verified_events,
    violations_count,
    updated_at
  )
  VALUES (
    p_component_id,
    p_component_type,
    p_chain_health,
    p_archive_status,
    CURRENT_TIMESTAMP,
    COALESCE(p_total_events, 0),
    COALESCE(p_verified_events, 0),
    COALESCE(p_violations_count, 0),
    CURRENT_TIMESTAMP
  )
  ON CONFLICT (component_id) DO UPDATE SET
    chain_health = EXCLUDED.chain_health,
    archive_status = EXCLUDED.archive_status,
    last_verification_at = CURRENT_TIMESTAMP,
    total_events = COALESCE(EXCLUDED.total_events, audit_integrity_status.total_events),
    verified_events = COALESCE(EXCLUDED.verified_events, audit_integrity_status.verified_events),
    violations_count = COALESCE(EXCLUDED.violations_count, audit_integrity_status.violations_count),
    updated_at = CURRENT_TIMESTAMP;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION update_integrity_status IS 'Upserts component integrity status with verification results';

-- Function: Record integrity violation
CREATE OR REPLACE FUNCTION record_integrity_violation(
  p_component_id TEXT
)
RETURNS VOID AS $$
BEGIN
  UPDATE audit_integrity_status
  SET
    violations_count = violations_count + 1,
    last_violation_at = CURRENT_TIMESTAMP,
    chain_health = GREATEST(0, chain_health - 5),
    updated_at = CURRENT_TIMESTAMP
  WHERE component_id = p_component_id;

  IF NOT FOUND THEN
    -- Component doesn't exist, create with violation
    INSERT INTO audit_integrity_status (
      component_id,
      component_type,
      chain_health,
      archive_status,
      violations_count,
      last_violation_at
    ) VALUES (
      p_component_id,
      'AUDIT_LOG',
      95,
      'UNKNOWN',
      1,
      CURRENT_TIMESTAMP
    );
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION record_integrity_violation IS 'Records an integrity violation and reduces chain health score';

-- ====================================================================
-- 5. Create Trigger Functions
-- ====================================================================

-- Trigger function: Update updated_at timestamp
CREATE OR REPLACE FUNCTION update_verification_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply triggers
DROP TRIGGER IF EXISTS trigger_verification_jobs_updated_at ON audit_verification_jobs;
CREATE TRIGGER trigger_verification_jobs_updated_at
  BEFORE UPDATE ON audit_verification_jobs
  FOR EACH ROW
  EXECUTE FUNCTION update_verification_timestamp();

DROP TRIGGER IF EXISTS trigger_integrity_status_updated_at ON audit_integrity_status;
CREATE TRIGGER trigger_integrity_status_updated_at
  BEFORE UPDATE ON audit_integrity_status
  FOR EACH ROW
  EXECUTE FUNCTION update_verification_timestamp();

-- Trigger function: Auto-calculate duration on completion
CREATE OR REPLACE FUNCTION calculate_job_duration()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.completed_at IS NOT NULL AND NEW.started_at IS NOT NULL THEN
    NEW.duration_ms := EXTRACT(EPOCH FROM (NEW.completed_at - NEW.started_at)) * 1000;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_verification_jobs_duration ON audit_verification_jobs;
CREATE TRIGGER trigger_verification_jobs_duration
  BEFORE INSERT OR UPDATE ON audit_verification_jobs
  FOR EACH ROW
  WHEN (NEW.completed_at IS NOT NULL)
  EXECUTE FUNCTION calculate_job_duration();

-- ====================================================================
-- 6. Create Views for Monitoring
-- ====================================================================

-- View: Active verification jobs
CREATE OR REPLACE VIEW v_active_verification_jobs AS
SELECT
  job_id,
  status,
  verification_type,
  events_verified,
  started_at,
  EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - started_at)) AS running_seconds,
  tenant_id,
  initiated_by
FROM audit_verification_jobs
WHERE status IN ('PENDING', 'RUNNING')
ORDER BY started_at ASC;

COMMENT ON VIEW v_active_verification_jobs IS 'Currently running or pending verification jobs with runtime';

-- View: Failed verification jobs (last 7 days)
CREATE OR REPLACE VIEW v_failed_verification_jobs AS
SELECT
  job_id,
  status,
  result,
  verification_type,
  events_verified,
  started_at,
  completed_at,
  duration_ms,
  error_message,
  tenant_id
FROM audit_verification_jobs
WHERE (status = 'FAILED' OR result = 'FAIL')
  AND started_at > CURRENT_TIMESTAMP - INTERVAL '7 days'
ORDER BY started_at DESC;

COMMENT ON VIEW v_failed_verification_jobs IS 'Failed verification jobs from the last 7 days';

-- View: Integrity status dashboard
CREATE OR REPLACE VIEW v_integrity_status_dashboard AS
SELECT
  component_id,
  component_type,
  chain_health,
  archive_status,
  signature_mode,
  worm_enabled,
  retention_days,
  total_events,
  verified_events,
  CASE
    WHEN total_events > 0 THEN ROUND((verified_events::NUMERIC / total_events::NUMERIC) * 100, 2)
    ELSE 0
  END AS verification_coverage_pct,
  violations_count,
  last_verification_at,
  last_violation_at,
  CASE
    WHEN chain_health >= 95 THEN 'EXCELLENT'
    WHEN chain_health >= 80 THEN 'GOOD'
    WHEN chain_health >= 60 THEN 'FAIR'
    WHEN chain_health >= 40 THEN 'POOR'
    ELSE 'CRITICAL'
  END AS health_status,
  tenant_id
FROM audit_integrity_status
ORDER BY
  chain_health ASC,
  violations_count DESC;

COMMENT ON VIEW v_integrity_status_dashboard IS 'Comprehensive integrity dashboard with health grades and coverage';

-- View: Components requiring attention
CREATE OR REPLACE VIEW v_integrity_alerts AS
SELECT
  component_id,
  component_type,
  chain_health,
  archive_status,
  violations_count,
  last_verification_at,
  last_violation_at,
  CASE
    WHEN chain_health < 60 THEN 'CRITICAL'
    WHEN chain_health < 80 THEN 'HIGH'
    WHEN violations_count > 10 THEN 'MEDIUM'
    WHEN last_verification_at < CURRENT_TIMESTAMP - INTERVAL '7 days' THEN 'MEDIUM'
    ELSE 'LOW'
  END AS alert_severity,
  CASE
    WHEN chain_health < 60 THEN 'Chain health below 60%'
    WHEN chain_health < 80 THEN 'Chain health degraded'
    WHEN violations_count > 10 THEN 'Multiple violations detected'
    WHEN last_verification_at < CURRENT_TIMESTAMP - INTERVAL '7 days' THEN 'Verification overdue'
    ELSE 'Monitoring'
  END AS alert_reason
FROM audit_integrity_status
WHERE chain_health < 80
   OR violations_count > 0
   OR archive_status IN ('DEGRADED', 'FAILED', 'MISSING')
   OR last_verification_at < CURRENT_TIMESTAMP - INTERVAL '7 days'
   OR last_verification_at IS NULL
ORDER BY
  CASE
    WHEN chain_health < 60 THEN 1
    WHEN chain_health < 80 THEN 2
    WHEN violations_count > 10 THEN 3
    ELSE 4
  END,
  chain_health ASC;

COMMENT ON VIEW v_integrity_alerts IS 'Components requiring attention due to health issues, violations, or stale verification';

-- View: Verification job statistics
CREATE OR REPLACE VIEW v_verification_job_stats AS
SELECT
  DATE_TRUNC('day', started_at) AS job_date,
  verification_type,
  COUNT(*) AS total_jobs,
  COUNT(*) FILTER (WHERE status = 'COMPLETED' AND result = 'PASS') AS passed_jobs,
  COUNT(*) FILTER (WHERE result = 'FAIL') AS failed_jobs,
  COUNT(*) FILTER (WHERE status = 'FAILED') AS errored_jobs,
  SUM(events_verified) AS total_events_verified,
  AVG(duration_ms) AS avg_duration_ms,
  MAX(duration_ms) AS max_duration_ms,
  MIN(duration_ms) FILTER (WHERE duration_ms IS NOT NULL) AS min_duration_ms
FROM audit_verification_jobs
WHERE started_at > CURRENT_TIMESTAMP - INTERVAL '30 days'
GROUP BY DATE_TRUNC('day', started_at), verification_type
ORDER BY job_date DESC, verification_type;

COMMENT ON VIEW v_verification_job_stats IS 'Daily verification job statistics for the last 30 days';

-- ====================================================================
-- 7. Row Level Security (RLS) Policies
-- ====================================================================

-- Enable RLS on tables
ALTER TABLE audit_verification_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_integrity_status ENABLE ROW LEVEL SECURITY;

-- Policy: Users can view jobs for their tenant
DROP POLICY IF EXISTS verification_jobs_tenant_select ON audit_verification_jobs;
CREATE POLICY verification_jobs_tenant_select ON audit_verification_jobs
  FOR SELECT
  USING (
    tenant_id IS NULL OR
    tenant_id::text = current_setting('app.current_tenant_id', true)::text
  );

-- Policy: Users can create jobs for their tenant
DROP POLICY IF EXISTS verification_jobs_tenant_insert ON audit_verification_jobs;
CREATE POLICY verification_jobs_tenant_insert ON audit_verification_jobs
  FOR INSERT
  WITH CHECK (
    tenant_id IS NULL OR
    tenant_id::text = current_setting('app.current_tenant_id', true)::text
  );

-- Policy: Users can update their tenant's jobs
DROP POLICY IF EXISTS verification_jobs_tenant_update ON audit_verification_jobs;
CREATE POLICY verification_jobs_tenant_update ON audit_verification_jobs
  FOR UPDATE
  USING (
    tenant_id IS NULL OR
    tenant_id::text = current_setting('app.current_tenant_id', true)::text
  );

-- Policy: Users can view integrity status for their tenant
DROP POLICY IF EXISTS integrity_status_tenant_select ON audit_integrity_status;
CREATE POLICY integrity_status_tenant_select ON audit_integrity_status
  FOR SELECT
  USING (
    tenant_id IS NULL OR
    tenant_id::text = current_setting('app.current_tenant_id', true)::text
  );

-- Policy: Users can insert/update integrity status for their tenant
DROP POLICY IF EXISTS integrity_status_tenant_write ON audit_integrity_status;
CREATE POLICY integrity_status_tenant_write ON audit_integrity_status
  FOR ALL
  USING (
    tenant_id IS NULL OR
    tenant_id::text = current_setting('app.current_tenant_id', true)::text
  )
  WITH CHECK (
    tenant_id IS NULL OR
    tenant_id::text = current_setting('app.current_tenant_id', true)::text
  );

-- Policy: Admin users can see all records
DROP POLICY IF EXISTS verification_jobs_admin_all ON audit_verification_jobs;
CREATE POLICY verification_jobs_admin_all ON audit_verification_jobs
  FOR ALL
  USING (current_setting('app.user_role', true) = 'admin');

DROP POLICY IF EXISTS integrity_status_admin_all ON audit_integrity_status;
CREATE POLICY integrity_status_admin_all ON audit_integrity_status
  FOR ALL
  USING (current_setting('app.user_role', true) = 'admin');

-- ====================================================================
-- 8. Grant Permissions
-- ====================================================================

-- Grant execute on functions to PUBLIC
-- Note: RLS policies on underlying tables provide tenant isolation
GRANT EXECUTE ON FUNCTION start_verification_job(UUID, TEXT, UUID) TO PUBLIC;
GRANT EXECUTE ON FUNCTION complete_verification_job(UUID, TEXT, INTEGER, TEXT) TO PUBLIC;
GRANT EXECUTE ON FUNCTION update_integrity_status(TEXT, TEXT, INTEGER, TEXT, BIGINT, BIGINT, INTEGER) TO PUBLIC;
GRANT EXECUTE ON FUNCTION record_integrity_violation(TEXT) TO PUBLIC;

-- Grant select on views to PUBLIC
-- Note: RLS policies on underlying tables provide tenant isolation
GRANT SELECT ON v_active_verification_jobs TO PUBLIC;
GRANT SELECT ON v_failed_verification_jobs TO PUBLIC;
GRANT SELECT ON v_integrity_status_dashboard TO PUBLIC;
GRANT SELECT ON v_integrity_alerts TO PUBLIC;
GRANT SELECT ON v_verification_job_stats TO PUBLIC;

-- ====================================================================
-- Migration Complete
-- ====================================================================
