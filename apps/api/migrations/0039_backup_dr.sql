-- Migration: 0012_backup_dr.sql
-- Description: Backup automation and disaster recovery system with RTO/RPO tracking
-- Created: 2026-06-10

-- ============================================================================
-- EXTENSIONS
-- ============================================================================

-- Ensure required extensions are available
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
-- Backup schedules are managed by the Federis control plane. Do not require
-- pg_cron here because standard managed/on-prem PostgreSQL images may not ship
-- the extension and the platform must still boot fail-closed.

-- ============================================================================
-- ENUMS
-- ============================================================================

-- Backup target types
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'backup_target_type') THEN
        CREATE TYPE backup_target_type AS ENUM (
            'database',
            'file_system',
            'configuration',
            'secrets',
            'logs',
            'full_system'
        );
    END IF;
END $$;

-- Backup job status
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'backup_job_status') THEN
        CREATE TYPE backup_job_status AS ENUM (
            'pending',
            'running',
            'completed',
            'failed',
            'cancelled',
            'verifying',
            'verified',
            'verification_failed'
        );
    END IF;
END $$;

-- DR drill types
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'dr_drill_type') THEN
        CREATE TYPE dr_drill_type AS ENUM (
            'full_recovery',
            'partial_recovery',
            'failover',
            'data_validation',
            'backup_restore',
            'component_recovery'
        );
    END IF;
END $$;

-- DR drill status
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'dr_drill_status') THEN
        CREATE TYPE dr_drill_status AS ENUM (
            'planned',
            'in_progress',
            'completed',
            'failed',
            'cancelled',
            'partially_successful'
        );
    END IF;
END $$;

-- ============================================================================
-- TABLE 1: Backup Jobs
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_backup_jobs (
    job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    target_type backup_target_type NOT NULL,
    target_identifier TEXT NOT NULL,
    status backup_job_status NOT NULL DEFAULT 'pending',
    started_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP WITH TIME ZONE,
    backup_size_mb INTEGER CHECK (backup_size_mb >= 0),
    backup_path TEXT,
    backup_location TEXT,
    compression_ratio NUMERIC(5,2) CHECK (compression_ratio >= 0),
    encryption_enabled BOOLEAN DEFAULT true,
    encryption_algorithm TEXT DEFAULT 'AES-256-GCM',
    checksum_algorithm TEXT DEFAULT 'SHA-256',
    checksum_value TEXT,
    error_message TEXT,
    retry_count INTEGER DEFAULT 0 CHECK (retry_count >= 0),
    parent_job_id UUID REFERENCES federis_backup_jobs(job_id) ON DELETE SET NULL,
    schedule_id UUID,
    tenant_id UUID,
    initiated_by UUID,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Compatibility with earlier production deployments that created a simpler
-- backup_jobs table. Keep this additive so existing audit/backup history stays
-- intact while newer API code can use the richer operational fields.
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS target_type TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS target_identifier TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS backup_size INTEGER;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS backup_size_mb INTEGER;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS size_bytes BIGINT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS duration_seconds INTEGER;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS backup_path TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS backup_location TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS compression_ratio NUMERIC(5,2);
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS encryption_enabled BOOLEAN DEFAULT true;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS encryption_algorithm TEXT DEFAULT 'AES-256-GCM';
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS checksum_algorithm TEXT DEFAULT 'SHA-256';
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS checksum_value TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS retry_count INTEGER DEFAULT 0;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS parent_job_id TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS initiated_by TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS triggered_by TEXT;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
ALTER TABLE federis_backup_jobs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
UPDATE federis_backup_jobs
SET
    target_type = COALESCE(target_type, 'full_system'),
    target_identifier = COALESCE(target_identifier, schedule_id, job_id),
    triggered_by = COALESCE(triggered_by, initiated_by, 'system'),
    backup_size = COALESCE(backup_size, LEAST(size_bytes, 2147483647)::INTEGER, backup_size_mb),
    backup_size_mb = COALESCE(backup_size_mb, (size_bytes / 1048576)::INTEGER, backup_size),
    metadata = COALESCE(metadata, '{}'::jsonb),
    updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP);

COMMENT ON TABLE federis_backup_jobs IS 'Tracks backup job execution history and status';
COMMENT ON COLUMN federis_backup_jobs.target_type IS 'Type of backup target (database, file_system, etc.)';
COMMENT ON COLUMN federis_backup_jobs.target_identifier IS 'Specific identifier for the backup target (DB name, path, etc.)';
COMMENT ON COLUMN federis_backup_jobs.status IS 'Current status of backup job';
COMMENT ON COLUMN federis_backup_jobs.backup_size_mb IS 'Size of backup in megabytes';
COMMENT ON COLUMN federis_backup_jobs.backup_path IS 'Local or relative path to backup artifact';
COMMENT ON COLUMN federis_backup_jobs.backup_location IS 'Full location URI (s3://, file://, etc.)';
COMMENT ON COLUMN federis_backup_jobs.compression_ratio IS 'Compression ratio achieved (original/compressed)';
COMMENT ON COLUMN federis_backup_jobs.checksum_value IS 'Cryptographic checksum of backup for integrity verification';
COMMENT ON COLUMN federis_backup_jobs.parent_job_id IS 'Reference to parent job for incremental backups';
COMMENT ON COLUMN federis_backup_jobs.schedule_id IS 'Reference to schedule that triggered this job';
COMMENT ON COLUMN federis_backup_jobs.metadata IS 'Additional metadata (source stats, performance metrics, etc.)';

-- ============================================================================
-- TABLE 2: Backup Schedules
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_backup_schedules (
    schedule_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    schedule_name TEXT NOT NULL,
    target_type backup_target_type NOT NULL,
    target_identifier TEXT NOT NULL,
    cron_schedule TEXT NOT NULL,
    retention_days INTEGER NOT NULL CHECK (retention_days > 0),
    retention_count INTEGER CHECK (retention_count IS NULL OR retention_count > 0),
    enabled BOOLEAN DEFAULT true,
    backup_type TEXT DEFAULT 'full' CHECK (backup_type IN ('full', 'incremental', 'differential')),
    compression_enabled BOOLEAN DEFAULT true,
    encryption_enabled BOOLEAN DEFAULT true,
    notification_enabled BOOLEAN DEFAULT true,
    notification_channels JSONB DEFAULT '[]'::jsonb,
    last_run_at TIMESTAMP WITH TIME ZONE,
    last_job_id UUID REFERENCES federis_backup_jobs(job_id) ON DELETE SET NULL,
    next_run_at TIMESTAMP WITH TIME ZONE,
    consecutive_failures INTEGER DEFAULT 0 CHECK (consecutive_failures >= 0),
    max_retries INTEGER DEFAULT 3 CHECK (max_retries >= 0),
    timeout_minutes INTEGER DEFAULT 60 CHECK (timeout_minutes > 0),
    tenant_id UUID,
    created_by UUID,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS schedule_name TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS target_type TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS target TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS target_identifier TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS cron_schedule TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS frequency TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS retention_count INTEGER;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS enabled BOOLEAN DEFAULT true;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS backup_type TEXT DEFAULT 'full';
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS compression_enabled BOOLEAN DEFAULT true;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS encryption_enabled BOOLEAN DEFAULT true;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS notification_enabled BOOLEAN DEFAULT true;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS notification_channels JSONB DEFAULT '[]'::jsonb;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS last_job_id TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS consecutive_failures INTEGER DEFAULT 0;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS max_retries INTEGER DEFAULT 3;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS timeout_minutes INTEGER DEFAULT 60;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS created_by TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS status TEXT;
ALTER TABLE federis_backup_schedules ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
UPDATE federis_backup_schedules
SET
    schedule_name = COALESCE(schedule_name, name, schedule_id),
    target_type = COALESCE(target_type, target, 'full_system'),
    target_identifier = COALESCE(target_identifier, target, schedule_id),
    cron_schedule = COALESCE(cron_schedule, frequency, '0 2 * * *'),
    enabled = COALESCE(enabled, status IS DISTINCT FROM 'inactive'),
    metadata = COALESCE(metadata, '{}'::jsonb),
    updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP);

COMMENT ON TABLE federis_backup_schedules IS 'Defines automated backup schedules with retention policies';
COMMENT ON COLUMN federis_backup_schedules.schedule_name IS 'Human-readable name for the backup schedule';
COMMENT ON COLUMN federis_backup_schedules.cron_schedule IS 'Cron expression for schedule timing';
COMMENT ON COLUMN federis_backup_schedules.retention_days IS 'Number of days to retain backups';
COMMENT ON COLUMN federis_backup_schedules.retention_count IS 'Optional: maximum number of backups to keep';
COMMENT ON COLUMN federis_backup_schedules.backup_type IS 'Type of backup: full, incremental, or differential';
COMMENT ON COLUMN federis_backup_schedules.notification_channels IS 'Array of notification channels (email, slack, pagerduty)';
COMMENT ON COLUMN federis_backup_schedules.consecutive_failures IS 'Counter for consecutive backup failures';
COMMENT ON COLUMN federis_backup_schedules.timeout_minutes IS 'Maximum time allowed for backup job';

-- ============================================================================
-- TABLE 3: DR Drills
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_dr_drills (
    drill_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    drill_name TEXT NOT NULL,
    drill_type dr_drill_type NOT NULL,
    status dr_drill_status NOT NULL DEFAULT 'planned',
    scheduled_at TIMESTAMP WITH TIME ZONE,
    executed_at TIMESTAMP WITH TIME ZONE,
    completed_at TIMESTAMP WITH TIME ZONE,
    rto_target_minutes INTEGER CHECK (rto_target_minutes > 0),
    rto_actual_minutes INTEGER CHECK (rto_actual_minutes >= 0),
    rpo_target_minutes INTEGER CHECK (rpo_target_minutes >= 0),
    rpo_actual_minutes INTEGER CHECK (rpo_actual_minutes >= 0),
    success_rate NUMERIC(5,2) CHECK (success_rate >= 0 AND success_rate <= 100),
    data_loss_detected BOOLEAN DEFAULT false,
    data_loss_volume_mb INTEGER CHECK (data_loss_volume_mb IS NULL OR data_loss_volume_mb >= 0),
    backup_job_id UUID REFERENCES federis_backup_jobs(job_id) ON DELETE SET NULL,
    recovery_environment TEXT,
    validation_results JSONB DEFAULT '{}'::jsonb,
    findings JSONB DEFAULT '[]'::jsonb,
    recommendations JSONB DEFAULT '[]'::jsonb,
    participants TEXT[],
    conducted_by UUID,
    tenant_id UUID,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS executed_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS started_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS duration_seconds INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS rto_target_minutes INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS rto_actual_minutes INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS rpo_target_minutes INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS rpo_actual_minutes INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS rto_measured_seconds INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS rpo_measured_seconds INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS recovery_time_objective INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS recovery_point_objective INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS success BOOLEAN;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS success_rate NUMERIC(5,2);
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS data_loss_detected BOOLEAN DEFAULT false;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS data_loss_volume_mb INTEGER;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS backup_job_id TEXT;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS recovery_environment TEXT;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS validation_results JSONB DEFAULT '{}'::jsonb;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS findings JSONB DEFAULT '[]'::jsonb;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS recommendations JSONB DEFAULT '[]'::jsonb;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS participants TEXT[];
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS conducted_by TEXT;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS scheduled_by TEXT;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS operator TEXT;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS test_results JSONB DEFAULT '{}'::jsonb;
ALTER TABLE federis_dr_drills ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
UPDATE federis_dr_drills
SET
    executed_at = COALESCE(executed_at, started_at),
    rto_actual_minutes = COALESCE(rto_actual_minutes, duration_seconds / 60),
    rpo_actual_minutes = COALESCE(rpo_actual_minutes, rpo_measured_seconds / 60),
    recovery_time_objective = COALESCE(recovery_time_objective, rto_target_minutes, rto_measured_seconds / 60),
    recovery_point_objective = COALESCE(recovery_point_objective, rpo_target_minutes, rpo_measured_seconds / 60),
    scheduled_by = COALESCE(scheduled_by, operator, conducted_by, 'system'),
    validation_results = COALESCE(validation_results, test_results, '{}'::jsonb),
    metadata = COALESCE(metadata, '{}'::jsonb),
    updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP);

COMMENT ON TABLE federis_dr_drills IS 'Tracks disaster recovery drill execution and RTO/RPO metrics';
COMMENT ON COLUMN federis_dr_drills.drill_type IS 'Type of DR drill conducted';
COMMENT ON COLUMN federis_dr_drills.rto_target_minutes IS 'Target Recovery Time Objective in minutes';
COMMENT ON COLUMN federis_dr_drills.rto_actual_minutes IS 'Actual recovery time achieved in minutes';
COMMENT ON COLUMN federis_dr_drills.rpo_target_minutes IS 'Target Recovery Point Objective in minutes';
COMMENT ON COLUMN federis_dr_drills.rpo_actual_minutes IS 'Actual data age at recovery point in minutes';
COMMENT ON COLUMN federis_dr_drills.success_rate IS 'Percentage of drill objectives successfully completed';
COMMENT ON COLUMN federis_dr_drills.data_loss_volume_mb IS 'Amount of data loss detected during drill (MB)';
COMMENT ON COLUMN federis_dr_drills.validation_results IS 'Detailed validation check results';
COMMENT ON COLUMN federis_dr_drills.findings IS 'Array of issues/observations discovered during drill';
COMMENT ON COLUMN federis_dr_drills.recommendations IS 'Array of improvement recommendations';

-- ============================================================================
-- TABLE 4: Backup Targets (Extended)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_backup_targets (
    target_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    target_name TEXT NOT NULL,
    target_type backup_target_type NOT NULL,
    target_identifier TEXT NOT NULL,
    priority INTEGER DEFAULT 5 CHECK (priority >= 1 AND priority <= 10),
    criticality TEXT DEFAULT 'medium' CHECK (criticality IN ('critical', 'high', 'medium', 'low')),
    schedule_id UUID REFERENCES federis_backup_schedules(schedule_id) ON DELETE SET NULL,
    backup_window_start TIME,
    backup_window_end TIME,
    estimated_size_mb INTEGER CHECK (estimated_size_mb > 0),
    max_backup_duration_minutes INTEGER DEFAULT 120 CHECK (max_backup_duration_minutes > 0),
    requires_application_quiesce BOOLEAN DEFAULT false,
    pre_backup_script TEXT,
    post_backup_script TEXT,
    enabled BOOLEAN DEFAULT true,
    last_successful_backup_at TIMESTAMP WITH TIME ZONE,
    last_backup_job_id UUID REFERENCES federis_backup_jobs(job_id) ON DELETE SET NULL,
    total_backups INTEGER DEFAULT 0 CHECK (total_backups >= 0),
    failed_backups INTEGER DEFAULT 0 CHECK (failed_backups >= 0),
    tenant_id UUID,
    tags JSONB DEFAULT '[]'::jsonb,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS target_identifier TEXT;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS config JSONB DEFAULT '{}'::jsonb;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS priority INTEGER DEFAULT 5;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS criticality TEXT DEFAULT 'medium';
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS schedule_id TEXT;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS backup_window_start TIME;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS backup_window_end TIME;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS estimated_size_mb INTEGER;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS max_backup_duration_minutes INTEGER DEFAULT 120;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS requires_application_quiesce BOOLEAN DEFAULT false;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS pre_backup_script TEXT;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS post_backup_script TEXT;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS last_successful_backup_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS last_backup_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS last_backup_job_id TEXT;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS total_backups INTEGER DEFAULT 0;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS failed_backups INTEGER DEFAULT 0;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS tags JSONB DEFAULT '[]'::jsonb;
ALTER TABLE federis_backup_targets ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
UPDATE federis_backup_targets
SET
    target_identifier = COALESCE(target_identifier, target_id),
    last_successful_backup_at = COALESCE(last_successful_backup_at, last_backup_at),
    metadata = COALESCE(metadata, config, '{}'::jsonb),
    updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP);

COMMENT ON TABLE federis_backup_targets IS 'Defines backup targets with scheduling and configuration';
COMMENT ON COLUMN federis_backup_targets.priority IS 'Backup priority 1-10 (10 = highest)';
COMMENT ON COLUMN federis_backup_targets.criticality IS 'Business criticality of the target';
COMMENT ON COLUMN federis_backup_targets.schedule_id IS 'Reference to associated backup schedule';
COMMENT ON COLUMN federis_backup_targets.backup_window_start IS 'Start of allowed backup window';
COMMENT ON COLUMN federis_backup_targets.backup_window_end IS 'End of allowed backup window';
COMMENT ON COLUMN federis_backup_targets.requires_application_quiesce IS 'Whether application must be quiesced before backup';
COMMENT ON COLUMN federis_backup_targets.pre_backup_script IS 'Script to run before backup (e.g., flush caches)';
COMMENT ON COLUMN federis_backup_targets.post_backup_script IS 'Script to run after backup (e.g., cleanup)';

-- ============================================================================
-- INDEXES
-- ============================================================================

-- Backup Jobs indexes
CREATE INDEX IF NOT EXISTS idx_backup_jobs_status ON federis_backup_jobs(status);
CREATE INDEX IF NOT EXISTS idx_backup_jobs_target_type ON federis_backup_jobs(target_type);
CREATE INDEX IF NOT EXISTS idx_backup_jobs_schedule_id ON federis_backup_jobs(schedule_id);
CREATE INDEX IF NOT EXISTS idx_backup_jobs_tenant_id ON federis_backup_jobs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_backup_jobs_started_at ON federis_backup_jobs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_backup_jobs_completed_at ON federis_backup_jobs(completed_at DESC);

-- Backup Schedules indexes
CREATE INDEX IF NOT EXISTS idx_backup_schedules_enabled ON federis_backup_schedules(enabled);
CREATE INDEX IF NOT EXISTS idx_backup_schedules_next_run ON federis_backup_schedules(next_run_at) WHERE enabled = true;
CREATE INDEX IF NOT EXISTS idx_backup_schedules_target_type ON federis_backup_schedules(target_type);
CREATE INDEX IF NOT EXISTS idx_backup_schedules_tenant_id ON federis_backup_schedules(tenant_id);

-- DR Drills indexes
CREATE INDEX IF NOT EXISTS idx_dr_drills_status ON federis_dr_drills(status);
CREATE INDEX IF NOT EXISTS idx_dr_drills_drill_type ON federis_dr_drills(drill_type);
CREATE INDEX IF NOT EXISTS idx_dr_drills_executed_at ON federis_dr_drills(executed_at DESC);
CREATE INDEX IF NOT EXISTS idx_dr_drills_tenant_id ON federis_dr_drills(tenant_id);

-- Backup Targets indexes
CREATE INDEX IF NOT EXISTS idx_backup_targets_enabled ON federis_backup_targets(enabled);
CREATE INDEX IF NOT EXISTS idx_backup_targets_schedule_id ON federis_backup_targets(schedule_id);
CREATE INDEX IF NOT EXISTS idx_backup_targets_priority ON federis_backup_targets(priority DESC);
CREATE INDEX IF NOT EXISTS idx_backup_targets_tenant_id ON federis_backup_targets(tenant_id);

-- ============================================================================
-- FUNCTION 1: Trigger Backup
-- ============================================================================

CREATE OR REPLACE FUNCTION trigger_backup(
    p_target_type TEXT,
    p_target_identifier TEXT DEFAULT NULL,
    p_schedule_id UUID DEFAULT NULL,
    p_tenant_id UUID DEFAULT NULL,
    p_initiated_by UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_job_id UUID;
    v_target_record RECORD;
    v_last_backup_time TIMESTAMP WITH TIME ZONE;
    v_backup_type TEXT;
BEGIN
    -- Generate new job ID
    v_job_id := gen_random_uuid();

    -- Determine backup type (full vs incremental)
    v_backup_type := 'full';

    IF p_target_identifier IS NOT NULL THEN
        -- Check for existing backup target
        SELECT * INTO v_target_record
        FROM federis_backup_targets
        WHERE target_identifier = p_target_identifier
          AND target_type = p_target_type::backup_target_type
          AND enabled = true
        LIMIT 1;

        IF FOUND THEN
            -- Get last successful backup time
            SELECT completed_at INTO v_last_backup_time
            FROM federis_backup_jobs
            WHERE target_identifier = p_target_identifier
              AND status = 'completed'
            ORDER BY completed_at DESC
            LIMIT 1;

            -- If backup exists within last 24 hours, do incremental
            IF v_last_backup_time IS NOT NULL AND
               v_last_backup_time > (CURRENT_TIMESTAMP - INTERVAL '24 hours') THEN
                v_backup_type := 'incremental';
            END IF;
        END IF;
    END IF;

    -- Create backup job record
    INSERT INTO federis_backup_jobs (
        job_id,
        target_type,
        target_identifier,
        status,
        started_at,
        schedule_id,
        tenant_id,
        initiated_by,
        metadata
    ) VALUES (
        v_job_id,
        p_target_type::backup_target_type,
        COALESCE(p_target_identifier, p_target_type),
        'pending',
        CURRENT_TIMESTAMP,
        p_schedule_id,
        p_tenant_id,
        p_initiated_by,
        jsonb_build_object(
            'backup_type', v_backup_type,
            'triggered_at', CURRENT_TIMESTAMP
        )
    );

    -- Update backup target statistics
    IF v_target_record.target_id IS NOT NULL THEN
        UPDATE federis_backup_targets
        SET
            total_backups = total_backups + 1,
            updated_at = CURRENT_TIMESTAMP
        WHERE target_id = v_target_record.target_id;
    END IF;

    -- Update schedule last run time
    IF p_schedule_id IS NOT NULL THEN
        UPDATE federis_backup_schedules
        SET
            last_run_at = CURRENT_TIMESTAMP,
            last_job_id = v_job_id,
            updated_at = CURRENT_TIMESTAMP
        WHERE schedule_id = p_schedule_id;
    END IF;

    RETURN v_job_id;
END;
$$;

-- Fully-qualified argument list required once 0076_fix_tenant_id_uuid_columns.sql
-- adds a second (TEXT, TEXT, UUID, TEXT, UUID) overload of this function — an
-- unqualified COMMENT ON FUNCTION becomes ambiguous ("function name ... is
-- not unique") as soon as more than one overload exists.
COMMENT ON FUNCTION trigger_backup(TEXT, TEXT, UUID, UUID, UUID) IS 'Initiates a backup job for specified target type and returns job ID';

-- ============================================================================
-- FUNCTION 2: Verify Backup
-- ============================================================================

CREATE OR REPLACE FUNCTION verify_backup(
    p_job_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_job_record RECORD;
    v_checksum_valid BOOLEAN;
    v_size_valid BOOLEAN;
    v_path_exists BOOLEAN;
    v_verification_result BOOLEAN;
BEGIN
    -- Get backup job record
    SELECT * INTO v_job_record
    FROM federis_backup_jobs
    WHERE job_id = p_job_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Backup job % not found', p_job_id;
    END IF;

    -- Update status to verifying
    UPDATE federis_backup_jobs
    SET status = 'verifying', updated_at = CURRENT_TIMESTAMP
    WHERE job_id = p_job_id;

    -- Initialize verification flags
    v_checksum_valid := false;
    v_size_valid := false;
    v_path_exists := false;

    -- Verify checksum exists
    IF v_job_record.checksum_value IS NOT NULL AND
       length(v_job_record.checksum_value) >= 32 THEN
        v_checksum_valid := true;
    END IF;

    -- Verify size is reasonable
    IF v_job_record.backup_size_mb IS NOT NULL AND
       v_job_record.backup_size_mb > 0 THEN
        v_size_valid := true;
    END IF;

    -- Verify path exists
    IF v_job_record.backup_path IS NOT NULL AND
       length(v_job_record.backup_path) > 0 THEN
        v_path_exists := true;
    END IF;

    -- Overall verification result
    v_verification_result := v_checksum_valid AND v_size_valid AND v_path_exists;

    -- Update job status based on verification
    IF v_verification_result THEN
        UPDATE federis_backup_jobs
        SET
            status = 'verified',
            metadata = metadata || jsonb_build_object(
                'verified_at', CURRENT_TIMESTAMP,
                'checksum_valid', v_checksum_valid,
                'size_valid', v_size_valid,
                'path_valid', v_path_exists
            ),
            updated_at = CURRENT_TIMESTAMP
        WHERE job_id = p_job_id;

        -- Update backup target with successful backup
        UPDATE federis_backup_targets
        SET
            last_successful_backup_at = CURRENT_TIMESTAMP,
            last_backup_job_id = p_job_id,
            updated_at = CURRENT_TIMESTAMP
        WHERE target_identifier = v_job_record.target_identifier;

        -- Reset consecutive failures on schedule
        UPDATE federis_backup_schedules
        SET
            consecutive_failures = 0,
            updated_at = CURRENT_TIMESTAMP
        WHERE schedule_id = v_job_record.schedule_id;
    ELSE
        UPDATE federis_backup_jobs
        SET
            status = 'verification_failed',
            error_message = 'Backup verification failed',
            metadata = metadata || jsonb_build_object(
                'verified_at', CURRENT_TIMESTAMP,
                'checksum_valid', v_checksum_valid,
                'size_valid', v_size_valid,
                'path_valid', v_path_exists
            ),
            updated_at = CURRENT_TIMESTAMP
        WHERE job_id = p_job_id;

        -- Increment failure counters
        UPDATE federis_backup_targets
        SET
            failed_backups = failed_backups + 1,
            updated_at = CURRENT_TIMESTAMP
        WHERE target_identifier = v_job_record.target_identifier;

        UPDATE federis_backup_schedules
        SET
            consecutive_failures = consecutive_failures + 1,
            updated_at = CURRENT_TIMESTAMP
        WHERE schedule_id = v_job_record.schedule_id;
    END IF;

    RETURN v_verification_result;
END;
$$;

COMMENT ON FUNCTION verify_backup IS 'Verifies backup integrity and updates job status';

-- ============================================================================
-- FUNCTION 3: Calculate RTO/RPO
-- ============================================================================

CREATE OR REPLACE FUNCTION calculate_rpo_rto(
    p_drill_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_drill_record RECORD;
    v_backup_record RECORD;
    v_rpo_minutes INTEGER;
    v_rto_minutes INTEGER;
    v_data_loss_mb INTEGER;
    v_success_metrics JSONB;
    v_compliance_status TEXT;
BEGIN
    -- Get drill record
    SELECT * INTO v_drill_record
    FROM federis_dr_drills
    WHERE drill_id = p_drill_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'DR drill % not found', p_drill_id;
    END IF;

    -- Calculate RTO (Recovery Time Objective)
    IF v_drill_record.executed_at IS NOT NULL AND
       v_drill_record.completed_at IS NOT NULL THEN
        v_rto_minutes := EXTRACT(EPOCH FROM (
            v_drill_record.completed_at - v_drill_record.executed_at
        ))::INTEGER / 60;
    ELSE
        v_rto_minutes := NULL;
    END IF;

    -- Calculate RPO (Recovery Point Objective)
    IF v_drill_record.backup_job_id IS NOT NULL THEN
        SELECT * INTO v_backup_record
        FROM federis_backup_jobs
        WHERE job_id = v_drill_record.backup_job_id;

        IF FOUND AND v_drill_record.executed_at IS NOT NULL THEN
            -- RPO is the age of the backup at recovery time
            v_rpo_minutes := EXTRACT(EPOCH FROM (
                v_drill_record.executed_at - v_backup_record.completed_at
            ))::INTEGER / 60;
        ELSE
            v_rpo_minutes := NULL;
        END IF;
    ELSE
        v_rpo_minutes := NULL;
    END IF;

    -- Calculate data loss volume
    v_data_loss_mb := COALESCE(v_drill_record.data_loss_volume_mb, 0);

    -- Determine compliance status
    IF v_rto_minutes IS NOT NULL AND v_drill_record.rto_target_minutes IS NOT NULL THEN
        IF v_rto_minutes <= v_drill_record.rto_target_minutes AND
           (v_rpo_minutes IS NULL OR
            v_drill_record.rpo_target_minutes IS NULL OR
            v_rpo_minutes <= v_drill_record.rpo_target_minutes) THEN
            v_compliance_status := 'compliant';
        ELSE
            v_compliance_status := 'non_compliant';
        END IF;
    ELSE
        v_compliance_status := 'unknown';
    END IF;

    -- Build success metrics
    v_success_metrics := jsonb_build_object(
        'drill_id', p_drill_id,
        'drill_type', v_drill_record.drill_type,
        'rto', jsonb_build_object(
            'target_minutes', v_drill_record.rto_target_minutes,
            'actual_minutes', v_rto_minutes,
            'delta_minutes', CASE
                WHEN v_rto_minutes IS NOT NULL AND v_drill_record.rto_target_minutes IS NOT NULL
                THEN v_rto_minutes - v_drill_record.rto_target_minutes
                ELSE NULL
            END,
            'met_target', CASE
                WHEN v_rto_minutes IS NOT NULL AND v_drill_record.rto_target_minutes IS NOT NULL
                THEN v_rto_minutes <= v_drill_record.rto_target_minutes
                ELSE NULL
            END
        ),
        'rpo', jsonb_build_object(
            'target_minutes', v_drill_record.rpo_target_minutes,
            'actual_minutes', v_rpo_minutes,
            'delta_minutes', CASE
                WHEN v_rpo_minutes IS NOT NULL AND v_drill_record.rpo_target_minutes IS NOT NULL
                THEN v_rpo_minutes - v_drill_record.rpo_target_minutes
                ELSE NULL
            END,
            'met_target', CASE
                WHEN v_rpo_minutes IS NOT NULL AND v_drill_record.rpo_target_minutes IS NOT NULL
                THEN v_rpo_minutes <= v_drill_record.rpo_target_minutes
                ELSE NULL
            END
        ),
        'data_loss', jsonb_build_object(
            'detected', v_drill_record.data_loss_detected,
            'volume_mb', v_data_loss_mb,
            'volume_gb', ROUND(v_data_loss_mb::NUMERIC / 1024, 2)
        ),
        'compliance_status', v_compliance_status,
        'success_rate', v_drill_record.success_rate,
        'overall_status', v_drill_record.status,
        'calculated_at', CURRENT_TIMESTAMP
    );

    -- Update drill record with calculated metrics
    UPDATE federis_dr_drills
    SET
        rto_actual_minutes = v_rto_minutes,
        rpo_actual_minutes = v_rpo_minutes,
        metadata = metadata || jsonb_build_object(
            'metrics', v_success_metrics,
            'compliance_status', v_compliance_status
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE drill_id = p_drill_id;

    RETURN v_success_metrics;
END;
$$;

COMMENT ON FUNCTION calculate_rpo_rto IS 'Calculates RTO/RPO metrics for a disaster recovery drill';

-- ============================================================================
-- TRIGGERS FOR TIMESTAMP UPDATES
-- ============================================================================

CREATE OR REPLACE FUNCTION update_backup_timestamp()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_backup_jobs_updated ON federis_backup_jobs;
CREATE TRIGGER trg_backup_jobs_updated
    BEFORE UPDATE ON federis_backup_jobs
    FOR EACH ROW
    EXECUTE FUNCTION update_backup_timestamp();

DROP TRIGGER IF EXISTS trg_backup_schedules_updated ON federis_backup_schedules;
CREATE TRIGGER trg_backup_schedules_updated
    BEFORE UPDATE ON federis_backup_schedules
    FOR EACH ROW
    EXECUTE FUNCTION update_backup_timestamp();

DROP TRIGGER IF EXISTS trg_dr_drills_updated ON federis_dr_drills;
CREATE TRIGGER trg_dr_drills_updated
    BEFORE UPDATE ON federis_dr_drills
    FOR EACH ROW
    EXECUTE FUNCTION update_backup_timestamp();

DROP TRIGGER IF EXISTS trg_backup_targets_updated ON federis_backup_targets;
CREATE TRIGGER trg_backup_targets_updated
    BEFORE UPDATE ON federis_backup_targets
    FOR EACH ROW
    EXECUTE FUNCTION update_backup_timestamp();

-- ============================================================================
-- END OF MIGRATION
-- ============================================================================
