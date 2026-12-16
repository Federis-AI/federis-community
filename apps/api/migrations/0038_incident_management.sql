-- Migration: 0038_incident_management.sql
-- Description: Incident tracking, correlation, and remediation system
-- Created: 2026-06-09

-- ============================================================================
-- EXTENSIONS
-- ============================================================================

-- Ensure required extensions are available
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- ============================================================================
-- ENUMS
-- ============================================================================

-- Incident severity levels
CREATE TYPE incident_severity AS ENUM (
    'critical',
    'high',
    'medium',
    'low',
    'informational'
);

-- Incident types
CREATE TYPE incident_type AS ENUM (
    'security_breach',
    'policy_violation',
    'performance_degradation',
    'service_outage',
    'data_integrity',
    'compliance_violation',
    'configuration_drift',
    'capacity_issue',
    'other'
);

-- Incident status
CREATE TYPE incident_status AS ENUM (
    'new',
    'investigating',
    'identified',
    'mitigating',
    'resolved',
    'closed',
    'false_positive'
);

-- Remediation task status
CREATE TYPE remediation_task_status AS ENUM (
    'pending',
    'in_progress',
    'blocked',
    'completed',
    'cancelled'
);

-- ============================================================================
-- TABLE: federis_incidents
-- ============================================================================

CREATE TABLE federis_incidents (
    incident_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    title TEXT NOT NULL,
    description TEXT,
    severity incident_severity NOT NULL DEFAULT 'medium',
    type incident_type NOT NULL,
    status incident_status NOT NULL DEFAULT 'new',
    owner TEXT,
    reporter TEXT,
    tenant_id TEXT,
    related_violation_id UUID,
    related_audit_event_id UUID,
    priority INTEGER DEFAULT 0,
    tags TEXT[] DEFAULT '{}',
    sla_deadline TIMESTAMP WITH TIME ZONE,
    acknowledged_at TIMESTAMP WITH TIME ZONE,
    acknowledged_by TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    resolved_at TIMESTAMP WITH TIME ZONE,
    resolved_by TEXT,
    closed_at TIMESTAMP WITH TIME ZONE,
    closed_by TEXT,
    resolution_notes TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,

    -- Constraints
    CONSTRAINT valid_timestamps CHECK (
        (resolved_at IS NULL OR resolved_at >= created_at) AND
        (closed_at IS NULL OR closed_at >= created_at) AND
        (acknowledged_at IS NULL OR acknowledged_at >= created_at)
    ),
    CONSTRAINT valid_priority CHECK (priority >= 0 AND priority <= 100)
);

-- Indexes for federis_incidents
CREATE INDEX idx_incidents_tenant_id ON federis_incidents(tenant_id);
CREATE INDEX idx_federis_incidents_status ON federis_incidents(status);
CREATE INDEX idx_federis_incidents_severity ON federis_incidents(severity);
CREATE INDEX idx_federis_incidents_type ON federis_incidents(type);
CREATE INDEX idx_federis_incidents_owner ON federis_incidents(owner);
CREATE INDEX idx_federis_incidents_created_at ON federis_incidents(created_at DESC);
CREATE INDEX idx_federis_incidents_resolved_at ON federis_incidents(resolved_at DESC) WHERE resolved_at IS NOT NULL;
CREATE INDEX idx_federis_incidents_priority ON federis_incidents(priority DESC);
CREATE INDEX idx_federis_incidents_tags ON federis_incidents USING GIN(tags);
CREATE INDEX idx_federis_incidents_metadata ON federis_incidents USING GIN(metadata);
CREATE INDEX idx_incidents_violation ON federis_incidents(related_violation_id) WHERE related_violation_id IS NOT NULL;
CREATE INDEX idx_incidents_audit_event ON federis_incidents(related_audit_event_id) WHERE related_audit_event_id IS NOT NULL;
CREATE INDEX idx_incidents_sla_deadline ON federis_incidents(sla_deadline) WHERE sla_deadline IS NOT NULL AND status NOT IN ('resolved', 'closed');

-- Composite indexes for common queries
CREATE INDEX idx_incidents_tenant_status_severity ON federis_incidents(tenant_id, status, severity);
CREATE INDEX idx_incidents_open ON federis_incidents(tenant_id, created_at DESC) WHERE status NOT IN ('resolved', 'closed', 'false_positive');

-- Full-text search index
CREATE INDEX idx_incidents_search ON federis_incidents USING GIN(to_tsvector('english', title || ' ' || COALESCE(description, '')));

-- ============================================================================
-- TABLE: federis_incident_impacts
-- ============================================================================

CREATE TABLE federis_incident_impacts (
    impact_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    incident_id UUID NOT NULL REFERENCES federis_incidents(incident_id) ON DELETE CASCADE,
    tenant_id TEXT NOT NULL,
    service_name TEXT,
    component_name TEXT,
    impact_type TEXT,
    estimated_impact TEXT,
    affected_users INTEGER,
    affected_resources INTEGER,
    downstream_services TEXT[] DEFAULT '{}',
    impact_start TIMESTAMP WITH TIME ZONE,
    impact_end TIMESTAMP WITH TIME ZONE,
    mitigation_status TEXT DEFAULT 'pending',
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

    -- Constraints
    CONSTRAINT valid_impact_timestamps CHECK (
        impact_end IS NULL OR impact_end >= impact_start
    ),
    CONSTRAINT valid_affected_counts CHECK (
        (affected_users IS NULL OR affected_users >= 0) AND
        (affected_resources IS NULL OR affected_resources >= 0)
    )
);

-- Indexes for federis_incident_impacts
CREATE INDEX idx_impacts_incident_id ON federis_incident_impacts(incident_id);
CREATE INDEX idx_impacts_tenant_id ON federis_incident_impacts(tenant_id);
CREATE INDEX idx_impacts_service ON federis_incident_impacts(service_name);
CREATE INDEX idx_impacts_component ON federis_incident_impacts(component_name);
CREATE INDEX idx_impacts_metadata ON federis_incident_impacts USING GIN(metadata);
CREATE INDEX idx_impacts_downstream ON federis_incident_impacts USING GIN(downstream_services);

-- ============================================================================
-- TABLE: federis_incident_audit_correlation
-- ============================================================================

CREATE TABLE federis_incident_audit_correlation (
    correlation_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    incident_id UUID NOT NULL REFERENCES federis_incidents(incident_id) ON DELETE CASCADE,
    audit_event_id UUID NOT NULL,
    correlation_score NUMERIC(5,4) NOT NULL DEFAULT 0.0,
    correlation_type TEXT,
    correlation_reason TEXT,
    temporal_distance_seconds INTEGER,
    entity_overlap TEXT[] DEFAULT '{}',
    is_root_cause BOOLEAN DEFAULT FALSE,
    verified_by TEXT,
    verified_at TIMESTAMP WITH TIME ZONE,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

    -- Constraints
    CONSTRAINT valid_correlation_score CHECK (correlation_score >= 0.0 AND correlation_score <= 1.0),
    CONSTRAINT valid_temporal_distance CHECK (temporal_distance_seconds IS NULL OR temporal_distance_seconds >= 0)
);

-- Indexes for federis_incident_audit_correlation
CREATE INDEX idx_correlation_incident_id ON federis_incident_audit_correlation(incident_id);
CREATE INDEX idx_correlation_audit_event_id ON federis_incident_audit_correlation(audit_event_id);
CREATE INDEX idx_correlation_score ON federis_incident_audit_correlation(correlation_score DESC);
CREATE INDEX idx_correlation_root_cause ON federis_incident_audit_correlation(incident_id, is_root_cause) WHERE is_root_cause = TRUE;
CREATE INDEX idx_correlation_entity_overlap ON federis_incident_audit_correlation USING GIN(entity_overlap);

-- Unique constraint: one correlation per incident-audit pair
CREATE UNIQUE INDEX idx_unique_incident_audit_correlation ON federis_incident_audit_correlation(incident_id, audit_event_id);

-- ============================================================================
-- TABLE: federis_remediation_tasks
-- ============================================================================

CREATE TABLE federis_remediation_tasks (
    task_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    incident_id UUID NOT NULL REFERENCES federis_incidents(incident_id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    assigned_to TEXT,
    assigned_by TEXT,
    status remediation_task_status NOT NULL DEFAULT 'pending',
    priority INTEGER DEFAULT 50,
    task_type TEXT,
    automation_script TEXT,
    automation_result JSONB,
    estimated_duration_minutes INTEGER,
    actual_duration_minutes INTEGER,
    dependencies UUID[] DEFAULT '{}',
    tags TEXT[] DEFAULT '{}',
    notes TEXT,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    assigned_at TIMESTAMP WITH TIME ZONE,
    started_at TIMESTAMP WITH TIME ZONE,
    completed_at TIMESTAMP WITH TIME ZONE,
    completed_by TEXT,
    cancelled_at TIMESTAMP WITH TIME ZONE,
    cancelled_by TEXT,
    cancellation_reason TEXT,

    -- Constraints
    CONSTRAINT valid_task_timestamps CHECK (
        (started_at IS NULL OR started_at >= created_at) AND
        (completed_at IS NULL OR completed_at >= created_at) AND
        (cancelled_at IS NULL OR cancelled_at >= created_at)
    ),
    CONSTRAINT valid_task_priority CHECK (priority >= 0 AND priority <= 100),
    CONSTRAINT valid_durations CHECK (
        (estimated_duration_minutes IS NULL OR estimated_duration_minutes > 0) AND
        (actual_duration_minutes IS NULL OR actual_duration_minutes > 0)
    )
);

-- Indexes for federis_remediation_tasks
CREATE INDEX idx_tasks_incident_id ON federis_remediation_tasks(incident_id);
CREATE INDEX idx_tasks_assigned_to ON federis_remediation_tasks(assigned_to);
CREATE INDEX idx_tasks_status ON federis_remediation_tasks(status);
CREATE INDEX idx_tasks_priority ON federis_remediation_tasks(priority DESC);
CREATE INDEX idx_tasks_created_at ON federis_remediation_tasks(created_at DESC);
CREATE INDEX idx_tasks_dependencies ON federis_remediation_tasks USING GIN(dependencies);
CREATE INDEX idx_tasks_tags ON federis_remediation_tasks USING GIN(tags);
CREATE INDEX idx_tasks_metadata ON federis_remediation_tasks USING GIN(metadata);

-- Composite indexes for task management
CREATE INDEX idx_tasks_assignee_status ON federis_remediation_tasks(assigned_to, status, priority DESC);
CREATE INDEX idx_tasks_incident_status ON federis_remediation_tasks(incident_id, status);

-- ============================================================================
-- TRIGGER FUNCTIONS
-- ============================================================================

-- Update updated_at timestamp
CREATE OR REPLACE FUNCTION update_incident_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trigger_incidents_updated_at
    BEFORE UPDATE ON federis_incidents
    FOR EACH ROW
    EXECUTE FUNCTION update_incident_updated_at();

CREATE TRIGGER trigger_impacts_updated_at
    BEFORE UPDATE ON federis_incident_impacts
    FOR EACH ROW
    EXECUTE FUNCTION update_incident_updated_at();

-- Auto-set resolved_at when status changes to resolved
CREATE OR REPLACE FUNCTION set_incident_resolved_timestamp()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status = 'resolved' AND OLD.status != 'resolved' AND NEW.resolved_at IS NULL THEN
        NEW.resolved_at = NOW();
    END IF;
    IF NEW.status = 'closed' AND OLD.status != 'closed' AND NEW.closed_at IS NULL THEN
        NEW.closed_at = NOW();
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trigger_incident_status_timestamps
    BEFORE UPDATE ON federis_incidents
    FOR EACH ROW
    EXECUTE FUNCTION set_incident_resolved_timestamp();

-- ============================================================================
-- FUNCTION: correlate_audit_events
-- ============================================================================

CREATE OR REPLACE FUNCTION correlate_audit_events(
    p_incident_id UUID,
    p_time_window INTERVAL DEFAULT INTERVAL '1 hour'
)
RETURNS JSONB AS $$
DECLARE
    v_incident RECORD;
    v_correlation RECORD;
    v_result JSONB;
    v_correlations JSONB[] := '{}';
    v_count INTEGER := 0;
BEGIN
    -- Get incident details
    SELECT * INTO v_incident
    FROM federis_incidents
    WHERE incident_id = p_incident_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Incident not found',
            'incident_id', p_incident_id
        );
    END IF;

    -- Correlate with audit events in the time window
    -- This assumes there's a federis_audit_events table with similar structure
    FOR v_correlation IN
        SELECT
            ae.event_id AS audit_event_id,
            ae.event_type,
            ae.actor,
            ae.resource,
            ae.timestamp,
            ae.tenant_id,
            EXTRACT(EPOCH FROM (v_incident.created_at - ae.timestamp)) AS time_diff_seconds,
            -- Calculate correlation score based on multiple factors
            (
                CASE
                    WHEN ae.tenant_id = v_incident.tenant_id THEN 0.3
                    ELSE 0.0
                END +
                CASE
                    WHEN EXTRACT(EPOCH FROM ABS(v_incident.created_at - ae.timestamp)) < 300 THEN 0.3
                    WHEN EXTRACT(EPOCH FROM ABS(v_incident.created_at - ae.timestamp)) < 1800 THEN 0.2
                    ELSE 0.1
                END +
                CASE
                    WHEN ae.severity IN ('high', 'critical') THEN 0.2
                    ELSE 0.1
                END +
                CASE
                    WHEN ae.outcome = 'failure' THEN 0.2
                    ELSE 0.0
                END
            ) AS correlation_score
        FROM federis_audit_events ae
        WHERE
            ae.timestamp BETWEEN (v_incident.created_at - p_time_window)
            AND (v_incident.created_at + p_time_window)
            AND (
                ae.tenant_id = v_incident.tenant_id
                OR ae.severity IN ('high', 'critical')
            )
        ORDER BY correlation_score DESC
        LIMIT 50
    LOOP
        -- Insert correlation if score is meaningful (> 0.3)
        IF v_correlation.correlation_score >= 0.3 THEN
            INSERT INTO federis_incident_audit_correlation (
                incident_id,
                audit_event_id,
                correlation_score,
                correlation_type,
                correlation_reason,
                temporal_distance_seconds,
                metadata
            ) VALUES (
                p_incident_id,
                v_correlation.audit_event_id,
                v_correlation.correlation_score,
                'automatic',
                'Temporal and contextual correlation',
                ABS(v_correlation.time_diff_seconds)::INTEGER,
                jsonb_build_object(
                    'event_type', v_correlation.event_type,
                    'actor', v_correlation.actor,
                    'resource', v_correlation.resource,
                    'timestamp', v_correlation.timestamp
                )
            )
            ON CONFLICT (incident_id, audit_event_id)
            DO UPDATE SET
                correlation_score = EXCLUDED.correlation_score,
                metadata = EXCLUDED.metadata;

            v_count := v_count + 1;

            v_correlations := v_correlations || jsonb_build_object(
                'audit_event_id', v_correlation.audit_event_id,
                'correlation_score', v_correlation.correlation_score,
                'event_type', v_correlation.event_type,
                'time_diff_seconds', v_correlation.time_diff_seconds
            );
        END IF;
    END LOOP;

    v_result := jsonb_build_object(
        'success', true,
        'incident_id', p_incident_id,
        'correlations_found', v_count,
        'time_window', p_time_window::TEXT,
        'correlations', v_correlations
    );

    RETURN v_result;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- FUNCTION: calculate_blast_radius
-- ============================================================================

CREATE OR REPLACE FUNCTION calculate_blast_radius(p_incident_id UUID)
RETURNS JSONB AS $$
DECLARE
    v_incident RECORD;
    v_result JSONB;
    v_affected_tenants TEXT[];
    v_affected_services TEXT[];
    v_tenant_count INTEGER;
    v_service_count INTEGER;
    v_total_impact_score NUMERIC;
BEGIN
    -- Get incident details
    SELECT * INTO v_incident
    FROM federis_incidents
    WHERE incident_id = p_incident_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Incident not found',
            'incident_id', p_incident_id
        );
    END IF;

    -- Calculate affected tenants and services from existing impacts
    SELECT
        array_agg(DISTINCT tenant_id),
        array_agg(DISTINCT service_name) FILTER (WHERE service_name IS NOT NULL),
        COUNT(DISTINCT tenant_id),
        COUNT(DISTINCT service_name) FILTER (WHERE service_name IS NOT NULL)
    INTO
        v_affected_tenants,
        v_affected_services,
        v_tenant_count,
        v_service_count
    FROM federis_incident_impacts
    WHERE incident_id = p_incident_id;

    -- If no impacts recorded yet, infer from incident data
    IF v_tenant_count = 0 OR v_tenant_count IS NULL THEN
        -- Try to find related tenants from audit correlations
        SELECT
            array_agg(DISTINCT ae.tenant_id),
            COUNT(DISTINCT ae.tenant_id)
        INTO
            v_affected_tenants,
            v_tenant_count
        FROM federis_incident_audit_correlation iac
        JOIN federis_audit_events ae ON ae.event_id = iac.audit_event_id
        WHERE iac.incident_id = p_incident_id;

        -- If still nothing, use incident's own tenant
        IF v_tenant_count = 0 OR v_tenant_count IS NULL THEN
            IF v_incident.tenant_id IS NOT NULL THEN
                v_affected_tenants := ARRAY[v_incident.tenant_id];
                v_tenant_count := 1;
            ELSE
                v_affected_tenants := '{}';
                v_tenant_count := 0;
            END IF;
        END IF;
    END IF;

    -- Calculate impact score based on severity and scope
    v_total_impact_score := (
        CASE v_incident.severity
            WHEN 'critical' THEN 100
            WHEN 'high' THEN 75
            WHEN 'medium' THEN 50
            WHEN 'low' THEN 25
            ELSE 10
        END *
        (1 + (COALESCE(v_tenant_count, 0) * 0.1)) *
        (1 + (COALESCE(v_service_count, 0) * 0.05))
    );

    -- Build result
    v_result := jsonb_build_object(
        'success', true,
        'incident_id', p_incident_id,
        'blast_radius', jsonb_build_object(
            'affected_tenants', COALESCE(v_affected_tenants, '{}'),
            'affected_services', COALESCE(v_affected_services, '{}'),
            'tenant_count', COALESCE(v_tenant_count, 0),
            'service_count', COALESCE(v_service_count, 0),
            'impact_score', ROUND(v_total_impact_score, 2),
            'severity', v_incident.severity,
            'incident_type', v_incident.type
        ),
        'calculated_at', NOW()
    );

    RETURN v_result;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- FUNCTION: create_incident_from_violation
-- ============================================================================

CREATE OR REPLACE FUNCTION create_incident_from_violation(p_violation_id UUID)
RETURNS UUID AS $$
DECLARE
    v_violation RECORD;
    v_incident_id UUID;
    v_severity incident_severity;
    v_type incident_type;
    v_title TEXT;
    v_description TEXT;
BEGIN
    -- Get violation details (assuming federis_violations table exists)
    SELECT * INTO v_violation
    FROM federis_violations
    WHERE violation_id = p_violation_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Violation not found: %', p_violation_id;
    END IF;

    -- Map violation severity to incident severity
    v_severity := CASE v_violation.severity
        WHEN 'critical' THEN 'critical'::incident_severity
        WHEN 'high' THEN 'high'::incident_severity
        WHEN 'medium' THEN 'medium'::incident_severity
        WHEN 'low' THEN 'low'::incident_severity
        ELSE 'medium'::incident_severity
    END;

    -- Determine incident type based on violation type
    v_type := CASE
        WHEN v_violation.policy_id LIKE '%security%' THEN 'security_breach'::incident_type
        WHEN v_violation.policy_id LIKE '%compliance%' THEN 'compliance_violation'::incident_type
        ELSE 'policy_violation'::incident_type
    END;

    -- Build title and description
    v_title := 'Policy Violation: ' || COALESCE(v_violation.policy_id, 'Unknown Policy');
    v_description := format(
        'Incident auto-generated from violation %s.%sPolicy: %s%sReason: %s%sAffected Resource: %s',
        p_violation_id,
        E'\n\n',
        COALESCE(v_violation.policy_id, 'Unknown'),
        E'\n',
        COALESCE(v_violation.reason, 'No reason provided'),
        E'\n',
        COALESCE(v_violation.resource, 'Unknown')
    );

    -- Create the incident
    INSERT INTO federis_incidents (
        title,
        description,
        severity,
        type,
        status,
        tenant_id,
        related_violation_id,
        reporter,
        tags,
        metadata
    ) VALUES (
        v_title,
        v_description,
        v_severity,
        v_type,
        'new'::incident_status,
        v_violation.tenant_id,
        p_violation_id,
        'system',
        ARRAY['auto-generated', 'violation'],
        jsonb_build_object(
            'source', 'violation',
            'violation_id', p_violation_id,
            'policy_id', v_violation.policy_id,
            'created_from', 'create_incident_from_violation'
        )
    )
    RETURNING incident_id INTO v_incident_id;

    -- Create initial impact record
    INSERT INTO federis_incident_impacts (
        incident_id,
        tenant_id,
        service_name,
        impact_type,
        estimated_impact,
        impact_start,
        metadata
    ) VALUES (
        v_incident_id,
        v_violation.tenant_id,
        v_violation.service,
        'policy_violation',
        format('Violation of policy %s', v_violation.policy_id),
        v_violation.detected_at,
        jsonb_build_object(
            'violation_id', p_violation_id,
            'resource', v_violation.resource
        )
    );

    -- Auto-correlate audit events within 1 hour window
    PERFORM correlate_audit_events(v_incident_id, INTERVAL '1 hour');

    RETURN v_incident_id;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- ROW LEVEL SECURITY (RLS) POLICIES
-- ============================================================================

-- Enable RLS on all tables
ALTER TABLE federis_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_incident_impacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_incident_audit_correlation ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_remediation_tasks ENABLE ROW LEVEL SECURITY;

-- Policy: Admin users can see all incidents
CREATE POLICY incidents_admin_all ON federis_incidents
    FOR ALL
    TO authenticated
    USING (
        current_setting('app.user_role', true) = 'admin'
    );

-- Policy: Users can see incidents for their tenant
CREATE POLICY incidents_tenant_isolation ON federis_incidents
    FOR SELECT
    TO authenticated
    USING (
        tenant_id = current_setting('app.tenant_id', true)
        OR current_setting('app.user_role', true) = 'admin'
    );

-- Policy: Users can create incidents for their tenant
CREATE POLICY incidents_tenant_create ON federis_incidents
    FOR INSERT
    TO authenticated
    WITH CHECK (
        tenant_id = current_setting('app.tenant_id', true)
        OR current_setting('app.user_role', true) = 'admin'
    );

-- Policy: Users can update incidents they own or for their tenant
CREATE POLICY incidents_tenant_update ON federis_incidents
    FOR UPDATE
    TO authenticated
    USING (
        tenant_id = current_setting('app.tenant_id', true)
        OR owner = current_setting('app.user_id', true)
        OR current_setting('app.user_role', true) = 'admin'
    );

-- Policy: Incident impacts follow incident tenant isolation
CREATE POLICY impacts_tenant_isolation ON federis_incident_impacts
    FOR ALL
    TO authenticated
    USING (
        tenant_id = current_setting('app.tenant_id', true)
        OR current_setting('app.user_role', true) = 'admin'
        OR EXISTS (
            SELECT 1 FROM federis_incidents i
            WHERE i.incident_id = federis_incident_impacts.incident_id
            AND (i.tenant_id = current_setting('app.tenant_id', true) OR current_setting('app.user_role', true) = 'admin')
        )
    );

-- Policy: Correlations follow incident tenant isolation
CREATE POLICY correlations_tenant_isolation ON federis_incident_audit_correlation
    FOR ALL
    TO authenticated
    USING (
        current_setting('app.user_role', true) = 'admin'
        OR EXISTS (
            SELECT 1 FROM federis_incidents i
            WHERE i.incident_id = federis_incident_audit_correlation.incident_id
            AND i.tenant_id = current_setting('app.tenant_id', true)
        )
    );

-- Policy: Remediation tasks follow incident tenant isolation
CREATE POLICY tasks_tenant_isolation ON federis_remediation_tasks
    FOR SELECT
    TO authenticated
    USING (
        assigned_to = current_setting('app.user_id', true)
        OR current_setting('app.user_role', true) = 'admin'
        OR EXISTS (
            SELECT 1 FROM federis_incidents i
            WHERE i.incident_id = federis_remediation_tasks.incident_id
            AND i.tenant_id = current_setting('app.tenant_id', true)
        )
    );

-- Policy: Users can update tasks assigned to them
CREATE POLICY tasks_assignee_update ON federis_remediation_tasks
    FOR UPDATE
    TO authenticated
    USING (
        assigned_to = current_setting('app.user_id', true)
        OR current_setting('app.user_role', true) = 'admin'
    );

-- Policy: Users can create tasks for incidents they can access
CREATE POLICY tasks_incident_create ON federis_remediation_tasks
    FOR INSERT
    TO authenticated
    WITH CHECK (
        current_setting('app.user_role', true) = 'admin'
        OR EXISTS (
            SELECT 1 FROM federis_incidents i
            WHERE i.incident_id = federis_remediation_tasks.incident_id
            AND (i.tenant_id = current_setting('app.tenant_id', true) OR i.owner = current_setting('app.user_id', true))
        )
    );

-- ============================================================================
-- COMMENTS
-- ============================================================================

COMMENT ON TABLE federis_incidents IS 'Master incident tracking table for security, operational, and compliance incidents';
COMMENT ON TABLE federis_incident_impacts IS 'Tracks the blast radius and impact of incidents across tenants and services';
COMMENT ON TABLE federis_incident_audit_correlation IS 'Correlates incidents with audit events for root cause analysis';
COMMENT ON TABLE federis_remediation_tasks IS 'Tracks remediation tasks and action items for incident resolution';

COMMENT ON FUNCTION correlate_audit_events IS 'Automatically correlates audit events with an incident based on temporal and contextual proximity';
COMMENT ON FUNCTION calculate_blast_radius IS 'Calculates the scope of impact for an incident across tenants and services';
COMMENT ON FUNCTION create_incident_from_violation IS 'Creates a new incident from a policy violation with automatic correlation';

-- ============================================================================
-- END OF MIGRATION
-- ============================================================================
