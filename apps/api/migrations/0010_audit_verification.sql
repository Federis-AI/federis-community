-- Migration: 0010_audit_verification.sql
-- Description: Add audit integrity tracking with hash chain verification, WORM archive status, and violation detection
-- Created: 2026-06-10
-- Dependencies: Requires audit logging tables (assumes federis_audit_log or similar exists)

-- ============================================================================
-- SECTION 1: Create audit verification jobs table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_audit_verification_jobs (
    job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')
    ),
    started_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP WITH TIME ZONE,
    events_verified INTEGER DEFAULT 0 CHECK (events_verified >= 0),
    violations_found INTEGER DEFAULT 0 CHECK (violations_found >= 0),
    chain_health_score INTEGER CHECK (
        chain_health_score IS NULL OR (chain_health_score >= 0 AND chain_health_score <= 100)
    ),
    verification_type TEXT DEFAULT 'FULL' CHECK (
        verification_type IN ('FULL', 'INCREMENTAL', 'SEGMENT', 'SPOT_CHECK')
    ),
    start_event_id UUID,
    end_event_id UUID,
    tenant_id UUID,
    initiated_by UUID,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_audit_verification_jobs IS 'Tracks audit log verification jobs for integrity checking';
COMMENT ON COLUMN federis_audit_verification_jobs.status IS 'Current status of verification job';
COMMENT ON COLUMN federis_audit_verification_jobs.events_verified IS 'Total number of audit events verified in this job';
COMMENT ON COLUMN federis_audit_verification_jobs.violations_found IS 'Number of integrity violations detected';
COMMENT ON COLUMN federis_audit_verification_jobs.chain_health_score IS 'Overall health score 0-100 based on chain integrity';
COMMENT ON COLUMN federis_audit_verification_jobs.verification_type IS 'Type of verification: FULL (all events), INCREMENTAL (new events), SEGMENT (range), SPOT_CHECK (random sample)';
COMMENT ON COLUMN federis_audit_verification_jobs.start_event_id IS 'Starting event ID for segment verification';
COMMENT ON COLUMN federis_audit_verification_jobs.end_event_id IS 'Ending event ID for segment verification';
COMMENT ON COLUMN federis_audit_verification_jobs.metadata IS 'Additional job metadata (parameters, configuration, results summary)';

-- ============================================================================
-- SECTION 2: Create audit integrity violations table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_audit_integrity_violations (
    violation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL,
    violation_type TEXT NOT NULL CHECK (
        violation_type IN (
            'HASH_MISMATCH',
            'MISSING_PREVIOUS_HASH',
            'BROKEN_CHAIN',
            'TIMESTAMP_ANOMALY',
            'MISSING_EVENT',
            'DUPLICATE_EVENT',
            'WORM_LOCK_MISSING',
            'WORM_LOCK_EXPIRED',
            'SIGNATURE_INVALID',
            'TENANT_ISOLATION_BREACH',
            'UNAUTHORIZED_MODIFICATION',
            'CHECKSUM_FAILURE'
        )
    ),
    event_id UUID,
    detected_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    severity TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (
        severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
    ),
    description TEXT NOT NULL,
    evidence JSONB DEFAULT '{}'::jsonb,
    resolution_status TEXT DEFAULT 'OPEN' CHECK (
        resolution_status IN ('OPEN', 'INVESTIGATING', 'RESOLVED', 'FALSE_POSITIVE', 'ACCEPTED_RISK')
    ),
    resolved_at TIMESTAMP WITH TIME ZONE,
    resolved_by UUID,
    resolution_notes TEXT,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_violations_job
        FOREIGN KEY (job_id)
        REFERENCES federis_audit_verification_jobs(job_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_audit_integrity_violations IS 'Records integrity violations detected during audit verification';
COMMENT ON COLUMN federis_audit_integrity_violations.violation_type IS 'Type of integrity violation detected';
COMMENT ON COLUMN federis_audit_integrity_violations.event_id IS 'Audit event ID where violation was detected (if applicable)';
COMMENT ON COLUMN federis_audit_integrity_violations.severity IS 'Severity level: LOW (informational), MEDIUM (investigate), HIGH (urgent), CRITICAL (immediate action)';
COMMENT ON COLUMN federis_audit_integrity_violations.evidence IS 'Evidence data supporting the violation (expected vs actual values, context)';
COMMENT ON COLUMN federis_audit_integrity_violations.resolution_status IS 'Current status of violation resolution';

-- ============================================================================
-- SECTION 3: Create audit chain state table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_audit_chain_state (
    event_id UUID PRIMARY KEY,
    previous_hash TEXT,
    current_hash TEXT NOT NULL,
    hash_algorithm TEXT DEFAULT 'SHA256' CHECK (
        hash_algorithm IN ('SHA256', 'SHA512', 'SHA3-256', 'SHA3-512', 'BLAKE3')
    ),
    verified_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    chain_position INTEGER NOT NULL CHECK (chain_position > 0),
    is_genesis BOOLEAN DEFAULT false,
    tenant_id UUID NOT NULL,
    s3_object_key TEXT,
    worm_lock_enabled BOOLEAN DEFAULT false,
    worm_lock_expires_at TIMESTAMP WITH TIME ZONE,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_audit_chain_state IS 'Maintains cryptographic hash chain state for audit log integrity';
COMMENT ON COLUMN federis_audit_chain_state.previous_hash IS 'Hash of previous event in chain (NULL for genesis event)';
COMMENT ON COLUMN federis_audit_chain_state.current_hash IS 'Hash of current event computed from event data + previous_hash';
COMMENT ON COLUMN federis_audit_chain_state.hash_algorithm IS 'Cryptographic hash algorithm used';
COMMENT ON COLUMN federis_audit_chain_state.chain_position IS 'Sequential position in the audit chain (1-based)';
COMMENT ON COLUMN federis_audit_chain_state.is_genesis IS 'TRUE if this is the first event in the chain';
COMMENT ON COLUMN federis_audit_chain_state.s3_object_key IS 'S3 key for archived audit event (WORM storage)';
COMMENT ON COLUMN federis_audit_chain_state.worm_lock_enabled IS 'TRUE if event is stored with WORM (Write Once Read Many) protection';
COMMENT ON COLUMN federis_audit_chain_state.worm_lock_expires_at IS 'Expiration timestamp for WORM object lock (compliance mode)';

-- ============================================================================
-- SECTION 4: Create indexes for performance
-- ============================================================================

-- Indexes on federis_audit_verification_jobs
CREATE INDEX IF NOT EXISTS idx_audit_jobs_status
    ON federis_audit_verification_jobs(status, started_at DESC)
    WHERE status IN ('PENDING', 'RUNNING');

CREATE INDEX IF NOT EXISTS idx_audit_jobs_completed
    ON federis_audit_verification_jobs(completed_at DESC)
    WHERE status = 'COMPLETED';

CREATE INDEX IF NOT EXISTS idx_audit_jobs_tenant
    ON federis_audit_verification_jobs(tenant_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_jobs_initiated_by
    ON federis_audit_verification_jobs(initiated_by, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_jobs_chain_health
    ON federis_audit_verification_jobs(chain_health_score)
    WHERE chain_health_score < 100;

-- GIN index for metadata search
CREATE INDEX IF NOT EXISTS idx_audit_jobs_metadata
    ON federis_audit_verification_jobs USING GIN(metadata);

-- Indexes on federis_audit_integrity_violations
CREATE INDEX IF NOT EXISTS idx_violations_job_id
    ON federis_audit_integrity_violations(job_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_violations_type
    ON federis_audit_integrity_violations(violation_type, severity, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_violations_severity
    ON federis_audit_integrity_violations(severity, resolution_status, detected_at DESC)
    WHERE severity IN ('HIGH', 'CRITICAL');

CREATE INDEX IF NOT EXISTS idx_violations_event_id
    ON federis_audit_integrity_violations(event_id)
    WHERE event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_violations_tenant
    ON federis_audit_integrity_violations(tenant_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_violations_resolution_status
    ON federis_audit_integrity_violations(resolution_status, detected_at DESC)
    WHERE resolution_status IN ('OPEN', 'INVESTIGATING');

-- GIN index for evidence search
CREATE INDEX IF NOT EXISTS idx_violations_evidence
    ON federis_audit_integrity_violations USING GIN(evidence);

-- Indexes on federis_audit_chain_state
CREATE INDEX IF NOT EXISTS idx_chain_state_position
    ON federis_audit_chain_state(chain_position ASC);

CREATE INDEX IF NOT EXISTS idx_chain_state_verified_at
    ON federis_audit_chain_state(verified_at DESC);

CREATE INDEX IF NOT EXISTS idx_chain_state_tenant
    ON federis_audit_chain_state(tenant_id, chain_position ASC);

CREATE INDEX IF NOT EXISTS idx_chain_state_previous_hash
    ON federis_audit_chain_state(previous_hash)
    WHERE previous_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chain_state_worm_lock
    ON federis_audit_chain_state(worm_lock_enabled, worm_lock_expires_at)
    WHERE worm_lock_enabled = true;

CREATE INDEX IF NOT EXISTS idx_chain_state_s3_key
    ON federis_audit_chain_state(s3_object_key)
    WHERE s3_object_key IS NOT NULL;

-- GIN index for metadata search
CREATE INDEX IF NOT EXISTS idx_chain_state_metadata
    ON federis_audit_chain_state USING GIN(metadata);

-- ============================================================================
-- SECTION 5: Create verification functions
-- ============================================================================

-- Function: verify_audit_chain_segment
-- Purpose: Verifies hash chain continuity between start and end event IDs
CREATE OR REPLACE FUNCTION verify_audit_chain_segment(
    p_start_id UUID,
    p_end_id UUID
)
RETURNS JSONB AS $$
DECLARE
    v_result JSONB;
    v_chain_valid BOOLEAN := true;
    v_events_checked INTEGER := 0;
    v_violations INTEGER := 0;
    v_start_position INTEGER;
    v_end_position INTEGER;
    v_current_record RECORD;
    v_expected_previous_hash TEXT;
    v_violation_details JSONB[] := ARRAY[]::JSONB[];
BEGIN
    -- Get chain positions for start and end events
    SELECT chain_position INTO v_start_position
    FROM federis_audit_chain_state
    WHERE event_id = p_start_id;

    SELECT chain_position INTO v_end_position
    FROM federis_audit_chain_state
    WHERE event_id = p_end_id;

    -- Validate input
    IF v_start_position IS NULL OR v_end_position IS NULL THEN
        RETURN jsonb_build_object(
            'valid', false,
            'error', 'Start or end event not found in chain',
            'start_position', v_start_position,
            'end_position', v_end_position
        );
    END IF;

    IF v_start_position >= v_end_position THEN
        RETURN jsonb_build_object(
            'valid', false,
            'error', 'Start position must be before end position',
            'start_position', v_start_position,
            'end_position', v_end_position
        );
    END IF;

    -- Iterate through chain segment
    FOR v_current_record IN
        SELECT
            event_id,
            previous_hash,
            current_hash,
            chain_position,
            is_genesis
        FROM federis_audit_chain_state
        WHERE chain_position >= v_start_position
          AND chain_position <= v_end_position
        ORDER BY chain_position ASC
    LOOP
        v_events_checked := v_events_checked + 1;

        -- Skip genesis block validation
        IF v_current_record.is_genesis THEN
            v_expected_previous_hash := NULL;
            CONTINUE;
        END IF;

        -- Check if previous_hash matches expected value
        IF v_expected_previous_hash IS NOT NULL AND
           v_current_record.previous_hash != v_expected_previous_hash THEN
            v_chain_valid := false;
            v_violations := v_violations + 1;
            v_violation_details := array_append(
                v_violation_details,
                jsonb_build_object(
                    'event_id', v_current_record.event_id,
                    'position', v_current_record.chain_position,
                    'violation_type', 'HASH_MISMATCH',
                    'expected_previous_hash', v_expected_previous_hash,
                    'actual_previous_hash', v_current_record.previous_hash
                )
            );
        END IF;

        -- Update expected hash for next iteration
        v_expected_previous_hash := v_current_record.current_hash;
    END LOOP;

    -- Build result
    v_result := jsonb_build_object(
        'valid', v_chain_valid,
        'events_checked', v_events_checked,
        'violations_found', v_violations,
        'start_position', v_start_position,
        'end_position', v_end_position,
        'segment_length', v_end_position - v_start_position + 1
    );

    IF v_violations > 0 THEN
        v_result := v_result || jsonb_build_object('violations', v_violation_details);
    END IF;

    RETURN v_result;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION verify_audit_chain_segment IS 'Verifies cryptographic hash chain continuity between start and end event IDs';

-- Function: check_worm_archive_status
-- Purpose: Checks S3 object lock status for WORM archives
CREATE OR REPLACE FUNCTION check_worm_archive_status()
RETURNS JSONB AS $$
DECLARE
    v_result JSONB;
    v_total_events INTEGER;
    v_worm_enabled_count INTEGER;
    v_worm_expired_count INTEGER;
    v_worm_missing_count INTEGER;
    v_compliance_score INTEGER;
    v_expired_events JSONB[] := ARRAY[]::JSONB[];
    v_missing_locks JSONB[] := ARRAY[]::JSONB[];
BEGIN
    -- Count total events in chain
    SELECT COUNT(*) INTO v_total_events
    FROM federis_audit_chain_state;

    -- Count events with WORM enabled
    SELECT COUNT(*) INTO v_worm_enabled_count
    FROM federis_audit_chain_state
    WHERE worm_lock_enabled = true;

    -- Count expired WORM locks
    SELECT COUNT(*) INTO v_worm_expired_count
    FROM federis_audit_chain_state
    WHERE worm_lock_enabled = true
      AND worm_lock_expires_at IS NOT NULL
      AND worm_lock_expires_at < CURRENT_TIMESTAMP;

    -- Count events with S3 key but no WORM lock
    SELECT COUNT(*) INTO v_worm_missing_count
    FROM federis_audit_chain_state
    WHERE s3_object_key IS NOT NULL
      AND worm_lock_enabled = false;

    -- Calculate compliance score (0-100)
    IF v_total_events > 0 THEN
        v_compliance_score := FLOOR(
            ((v_worm_enabled_count - v_worm_expired_count)::NUMERIC / v_total_events::NUMERIC) * 100
        );
    ELSE
        v_compliance_score := 100;
    END IF;

    -- Collect expired events (limit to 10 for performance)
    SELECT array_agg(
        jsonb_build_object(
            'event_id', event_id,
            'chain_position', chain_position,
            'expired_at', worm_lock_expires_at,
            's3_key', s3_object_key
        )
    ) INTO v_expired_events
    FROM (
        SELECT event_id, chain_position, worm_lock_expires_at, s3_object_key
        FROM federis_audit_chain_state
        WHERE worm_lock_enabled = true
          AND worm_lock_expires_at < CURRENT_TIMESTAMP
        ORDER BY worm_lock_expires_at ASC
        LIMIT 10
    ) expired;

    -- Collect missing locks (limit to 10)
    SELECT array_agg(
        jsonb_build_object(
            'event_id', event_id,
            'chain_position', chain_position,
            's3_key', s3_object_key
        )
    ) INTO v_missing_locks
    FROM (
        SELECT event_id, chain_position, s3_object_key
        FROM federis_audit_chain_state
        WHERE s3_object_key IS NOT NULL
          AND worm_lock_enabled = false
        ORDER BY chain_position DESC
        LIMIT 10
    ) missing;

    -- Build result
    v_result := jsonb_build_object(
        'total_events', v_total_events,
        'worm_enabled_count', v_worm_enabled_count,
        'worm_expired_count', v_worm_expired_count,
        'worm_missing_count', v_worm_missing_count,
        'compliance_score', v_compliance_score,
        'compliance_percentage', v_compliance_score || '%',
        'status', CASE
            WHEN v_compliance_score >= 95 THEN 'EXCELLENT'
            WHEN v_compliance_score >= 80 THEN 'GOOD'
            WHEN v_compliance_score >= 60 THEN 'FAIR'
            ELSE 'POOR'
        END
    );

    IF v_worm_expired_count > 0 THEN
        v_result := v_result || jsonb_build_object('expired_events', v_expired_events);
    END IF;

    IF v_worm_missing_count > 0 THEN
        v_result := v_result || jsonb_build_object('missing_locks', v_missing_locks);
    END IF;

    RETURN v_result;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION check_worm_archive_status IS 'Checks S3 object lock status for WORM archives and calculates compliance score';

-- Function: calculate_chain_health
-- Purpose: Calculates 0-100 health score for a verification job
CREATE OR REPLACE FUNCTION calculate_chain_health(p_job_id UUID)
RETURNS INTEGER AS $$
DECLARE
    v_events_verified INTEGER;
    v_violations_found INTEGER;
    v_critical_violations INTEGER;
    v_high_violations INTEGER;
    v_health_score INTEGER;
    v_violation_penalty NUMERIC := 0;
BEGIN
    -- Get job metrics
    SELECT
        events_verified,
        violations_found
    INTO
        v_events_verified,
        v_violations_found
    FROM federis_audit_verification_jobs
    WHERE job_id = p_job_id;

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    -- Start with perfect score
    v_health_score := 100;

    -- No events verified = no score
    IF v_events_verified = 0 THEN
        RETURN 0;
    END IF;

    -- Count violations by severity
    SELECT
        COUNT(*) FILTER (WHERE severity = 'CRITICAL'),
        COUNT(*) FILTER (WHERE severity = 'HIGH')
    INTO
        v_critical_violations,
        v_high_violations
    FROM federis_audit_integrity_violations
    WHERE job_id = p_job_id
      AND resolution_status IN ('OPEN', 'INVESTIGATING');

    -- Calculate penalty based on violations
    -- CRITICAL: -20 points per violation (up to -80)
    -- HIGH: -10 points per violation (up to -40)
    -- Other: -5 points per violation (up to -20)
    v_violation_penalty := LEAST(v_critical_violations * 20, 80)
                         + LEAST(v_high_violations * 10, 40)
                         + LEAST((v_violations_found - v_critical_violations - v_high_violations) * 5, 20);

    v_health_score := v_health_score - v_violation_penalty::INTEGER;

    -- Ensure score stays in 0-100 range
    v_health_score := GREATEST(0, LEAST(100, v_health_score));

    -- Update the job record
    UPDATE federis_audit_verification_jobs
    SET
        chain_health_score = v_health_score,
        updated_at = CURRENT_TIMESTAMP
    WHERE job_id = p_job_id;

    RETURN v_health_score;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION calculate_chain_health IS 'Calculates 0-100 health score based on violations found during verification';

-- Function: record_violation
-- Purpose: Records an integrity violation during verification
CREATE OR REPLACE FUNCTION record_violation(
    p_job_id UUID,
    p_violation_type TEXT,
    p_event_id UUID,
    p_description TEXT,
    p_severity TEXT DEFAULT 'MEDIUM',
    p_evidence JSONB DEFAULT '{}'::jsonb
)
RETURNS UUID AS $$
DECLARE
    v_violation_id UUID;
    v_tenant_id UUID;
BEGIN
    -- Get tenant_id from job
    SELECT tenant_id INTO v_tenant_id
    FROM federis_audit_verification_jobs
    WHERE job_id = p_job_id;

    -- Insert violation
    INSERT INTO federis_audit_integrity_violations (
        job_id,
        violation_type,
        event_id,
        description,
        severity,
        evidence,
        tenant_id
    ) VALUES (
        p_job_id,
        p_violation_type,
        p_event_id,
        p_description,
        p_severity,
        p_evidence,
        v_tenant_id
    )
    RETURNING violation_id INTO v_violation_id;

    -- Increment violations counter in job
    UPDATE federis_audit_verification_jobs
    SET
        violations_found = violations_found + 1,
        updated_at = CURRENT_TIMESTAMP
    WHERE job_id = p_job_id;

    RETURN v_violation_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION record_violation IS 'Records an integrity violation and updates job violations counter';

-- ============================================================================
-- SECTION 6: Create trigger functions for automatic updates
-- ============================================================================

-- Trigger function: Update updated_at timestamp
CREATE OR REPLACE FUNCTION update_audit_verification_timestamp()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_audit_jobs_updated_at ON federis_audit_verification_jobs;
CREATE TRIGGER trigger_audit_jobs_updated_at
    BEFORE UPDATE ON federis_audit_verification_jobs
    FOR EACH ROW
    EXECUTE FUNCTION update_audit_verification_timestamp();

DROP TRIGGER IF EXISTS trigger_violations_updated_at ON federis_audit_integrity_violations;
CREATE TRIGGER trigger_violations_updated_at
    BEFORE UPDATE ON federis_audit_integrity_violations
    FOR EACH ROW
    EXECUTE FUNCTION update_audit_verification_timestamp();

DROP TRIGGER IF EXISTS trigger_chain_state_updated_at ON federis_audit_chain_state;
CREATE TRIGGER trigger_chain_state_updated_at
    BEFORE UPDATE ON federis_audit_chain_state
    FOR EACH ROW
    EXECUTE FUNCTION update_audit_verification_timestamp();

-- ============================================================================
-- SECTION 7: Row Level Security (RLS) Policies
-- ============================================================================

-- Enable RLS on tables
ALTER TABLE federis_audit_verification_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_audit_integrity_violations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_audit_chain_state ENABLE ROW LEVEL SECURITY;

-- Policy: Users can view verification jobs for their tenant
CREATE POLICY audit_jobs_tenant_select ON federis_audit_verification_jobs
    FOR SELECT
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Policy: Users can create verification jobs for their tenant
CREATE POLICY audit_jobs_tenant_insert ON federis_audit_verification_jobs
    FOR INSERT
    WITH CHECK (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Policy: Users can update their own verification jobs
CREATE POLICY audit_jobs_tenant_update ON federis_audit_verification_jobs
    FOR UPDATE
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Policy: Users can view violations for their tenant
CREATE POLICY violations_tenant_select ON federis_audit_integrity_violations
    FOR SELECT
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Policy: Users can insert violations for their tenant
CREATE POLICY violations_tenant_insert ON federis_audit_integrity_violations
    FOR INSERT
    WITH CHECK (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Policy: Users can update violations for their tenant
CREATE POLICY violations_tenant_update ON federis_audit_integrity_violations
    FOR UPDATE
    USING (
        tenant_id IS NULL OR
        tenant_id::text = current_setting('app.current_tenant_id', true)::text
    );

-- Policy: Users can view chain state for their tenant
CREATE POLICY chain_state_tenant_select ON federis_audit_chain_state
    FOR SELECT
    USING (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Policy: Users can insert chain state for their tenant
CREATE POLICY chain_state_tenant_insert ON federis_audit_chain_state
    FOR INSERT
    WITH CHECK (tenant_id::text = current_setting('app.current_tenant_id', true)::text);

-- Policy: Prevent updates to chain state (immutable after creation)
CREATE POLICY chain_state_immutable ON federis_audit_chain_state
    FOR UPDATE
    USING (false);

-- Policy: Admin users can see all (requires role check in application layer)
CREATE POLICY audit_jobs_admin_all ON federis_audit_verification_jobs
    FOR ALL
    USING (current_setting('app.user_role', true) = 'admin');

CREATE POLICY violations_admin_all ON federis_audit_integrity_violations
    FOR ALL
    USING (current_setting('app.user_role', true) = 'admin');

CREATE POLICY chain_state_admin_all ON federis_audit_chain_state
    FOR ALL
    USING (current_setting('app.user_role', true) = 'admin');

-- ============================================================================
-- SECTION 8: Helper views for common queries
-- ============================================================================

-- View: Recent verification jobs with violations
CREATE OR REPLACE VIEW v_recent_verification_jobs AS
SELECT
    job_id,
    status,
    verification_type,
    started_at,
    completed_at,
    events_verified,
    violations_found,
    chain_health_score,
    CASE
        WHEN chain_health_score >= 95 THEN 'EXCELLENT'
        WHEN chain_health_score >= 80 THEN 'GOOD'
        WHEN chain_health_score >= 60 THEN 'FAIR'
        WHEN chain_health_score < 60 THEN 'POOR'
        ELSE 'UNKNOWN'
    END AS health_status,
    tenant_id,
    initiated_by,
    EXTRACT(EPOCH FROM (completed_at - started_at)) AS duration_seconds
FROM federis_audit_verification_jobs
WHERE started_at > CURRENT_TIMESTAMP - INTERVAL '30 days'
ORDER BY started_at DESC;

COMMENT ON VIEW v_recent_verification_jobs IS 'Recent verification jobs (last 30 days) with health status';

-- View: Critical violations requiring attention
CREATE OR REPLACE VIEW v_critical_violations AS
SELECT
    v.violation_id,
    v.job_id,
    v.violation_type,
    v.event_id,
    v.detected_at,
    v.severity,
    v.description,
    v.resolution_status,
    v.tenant_id,
    j.started_at AS job_started_at,
    j.chain_health_score AS job_health_score
FROM federis_audit_integrity_violations v
JOIN federis_audit_verification_jobs j ON v.job_id = j.job_id
WHERE v.severity IN ('HIGH', 'CRITICAL')
  AND v.resolution_status IN ('OPEN', 'INVESTIGATING')
ORDER BY
    CASE v.severity
        WHEN 'CRITICAL' THEN 1
        WHEN 'HIGH' THEN 2
        ELSE 3
    END,
    v.detected_at DESC;

COMMENT ON VIEW v_critical_violations IS 'High and critical severity violations that are open or under investigation';

-- View: Chain health summary by tenant
CREATE OR REPLACE VIEW v_chain_health_by_tenant AS
SELECT
    tenant_id,
    COUNT(*) AS total_events,
    COUNT(*) FILTER (WHERE worm_lock_enabled = true) AS worm_enabled_count,
    COUNT(*) FILTER (
        WHERE worm_lock_enabled = true
          AND worm_lock_expires_at > CURRENT_TIMESTAMP
    ) AS worm_active_count,
    MIN(chain_position) AS min_position,
    MAX(chain_position) AS max_position,
    MAX(verified_at) AS last_verified_at,
    FLOOR(
        (COUNT(*) FILTER (WHERE worm_lock_enabled = true)::NUMERIC / NULLIF(COUNT(*), 0)::NUMERIC) * 100
    ) AS worm_coverage_percentage
FROM federis_audit_chain_state
GROUP BY tenant_id;

COMMENT ON VIEW v_chain_health_by_tenant IS 'Chain health metrics aggregated by tenant';

-- ============================================================================
-- SECTION 9: Grant permissions (adjust roles as needed)
-- ============================================================================

-- Grant execute on functions to all users
GRANT EXECUTE ON FUNCTION verify_audit_chain_segment(UUID, UUID) TO PUBLIC;
GRANT EXECUTE ON FUNCTION check_worm_archive_status() TO PUBLIC;
GRANT EXECUTE ON FUNCTION calculate_chain_health(UUID) TO PUBLIC;
GRANT EXECUTE ON FUNCTION record_violation(UUID, TEXT, UUID, TEXT, TEXT, JSONB) TO PUBLIC;

-- Grant select on views to all users
GRANT SELECT ON v_recent_verification_jobs TO PUBLIC;
GRANT SELECT ON v_critical_violations TO PUBLIC;
GRANT SELECT ON v_chain_health_by_tenant TO PUBLIC;

-- ============================================================================
-- Migration complete
-- ============================================================================
