-- Migration 0012: Incident Management Center
-- Incident tracking for operational issues with tenant/service impact correlation
-- Created: 2026-06-11
-- Dependencies: Requires 0011_audit_verification.sql (audit tables for correlation)

-- ====================================================================
-- 1. Create Incidents Table
-- ====================================================================

CREATE TABLE IF NOT EXISTS incidents (
  incident_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  description TEXT,
  severity TEXT NOT NULL CHECK (
    severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFORMATIONAL')
  ),
  type TEXT NOT NULL CHECK (
    type IN (
      'SECURITY_BREACH',
      'DATA_LOSS',
      'SERVICE_OUTAGE',
      'PERFORMANCE_DEGRADATION',
      'AUDIT_VIOLATION',
      'COMPLIANCE_ISSUE',
      'CONFIGURATION_ERROR',
      'INTEGRATION_FAILURE',
      'RESOURCE_EXHAUSTION',
      'ANOMALY_DETECTED',
      'OTHER'
    )
  ),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (
    status IN ('OPEN', 'INVESTIGATING', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'REOPENED')
  ),
  priority INTEGER NOT NULL DEFAULT 3 CHECK (
    priority >= 1 AND priority <= 5
  ),
  impacted_tenants JSONB DEFAULT '[]'::jsonb,
  impacted_services JSONB DEFAULT '[]'::jsonb,
  correlated_audit_events JSONB DEFAULT '[]'::jsonb,
  remediation_tasks JSONB DEFAULT '[]'::jsonb,
  owner TEXT,
  assigned_to TEXT,
  detected_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  acknowledged_at TIMESTAMP WITH TIME ZONE,
  resolved_at TIMESTAMP WITH TIME ZONE,
  closed_at TIMESTAMP WITH TIME ZONE,
  resolution_notes TEXT,
  root_cause TEXT,
  prevention_steps TEXT,
  impact_scope TEXT,
  business_impact TEXT,
  technical_details JSONB DEFAULT '{}'::jsonb,
  external_ticket_id TEXT,
  escalation_level INTEGER DEFAULT 0 CHECK (escalation_level >= 0),
  escalated_at TIMESTAMP WITH TIME ZONE,
  tags JSONB DEFAULT '[]'::jsonb,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE incidents IS 'Incident tracking for operational issues with tenant and service impact correlation';
COMMENT ON COLUMN incidents.incident_id IS 'Unique incident identifier';
COMMENT ON COLUMN incidents.title IS 'Short incident title/summary';
COMMENT ON COLUMN incidents.severity IS 'Incident severity: CRITICAL, HIGH, MEDIUM, LOW, INFORMATIONAL';
COMMENT ON COLUMN incidents.type IS 'Incident category: SECURITY_BREACH, DATA_LOSS, SERVICE_OUTAGE, etc.';
COMMENT ON COLUMN incidents.status IS 'Incident lifecycle status: OPEN, INVESTIGATING, IN_PROGRESS, RESOLVED, CLOSED, REOPENED';
COMMENT ON COLUMN incidents.priority IS 'Priority level 1-5 (1=highest, 5=lowest)';
COMMENT ON COLUMN incidents.impacted_tenants IS 'Array of tenant IDs affected by this incident: [{"tenant_id": "uuid", "tenant_name": "string", "impact": "string"}]';
COMMENT ON COLUMN incidents.impacted_services IS 'Array of services affected: [{"service": "string", "region": "string", "impact": "string"}]';
COMMENT ON COLUMN incidents.correlated_audit_events IS 'Array of related audit event IDs: [{"event_id": "uuid", "event_type": "string", "timestamp": "iso8601"}]';
COMMENT ON COLUMN incidents.remediation_tasks IS 'Array of remediation tasks: [{"task_id": "string", "description": "string", "status": "string", "assigned_to": "string", "completed_at": "iso8601"}]';
COMMENT ON COLUMN incidents.owner IS 'Primary owner/responsible party for incident';
COMMENT ON COLUMN incidents.assigned_to IS 'Currently assigned engineer/team';
COMMENT ON COLUMN incidents.detected_at IS 'When the incident was first detected';
COMMENT ON COLUMN incidents.acknowledged_at IS 'When someone acknowledged the incident';
COMMENT ON COLUMN incidents.resolved_at IS 'When the incident was resolved (fix applied)';
COMMENT ON COLUMN incidents.closed_at IS 'When the incident was closed (verification complete)';
COMMENT ON COLUMN incidents.resolution_notes IS 'Description of how the incident was resolved';
COMMENT ON COLUMN incidents.root_cause IS 'Identified root cause analysis';
COMMENT ON COLUMN incidents.prevention_steps IS 'Steps taken to prevent recurrence';
COMMENT ON COLUMN incidents.impact_scope IS 'Description of impact scope (users, data, services)';
COMMENT ON COLUMN incidents.business_impact IS 'Business impact assessment';
COMMENT ON COLUMN incidents.technical_details IS 'Extended technical details as JSON';
COMMENT ON COLUMN incidents.external_ticket_id IS 'Reference to external ticketing system (Jira, ServiceNow, etc.)';
COMMENT ON COLUMN incidents.escalation_level IS 'Number of times incident has been escalated';
COMMENT ON COLUMN incidents.escalated_at IS 'Most recent escalation timestamp';
COMMENT ON COLUMN incidents.tags IS 'Array of tags for categorization: ["tag1", "tag2"]';

-- ====================================================================
-- 2. Create Incident Timeline Table
-- ====================================================================

CREATE TABLE IF NOT EXISTS incident_timeline (
  timeline_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(incident_id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'CREATED',
      'STATUS_CHANGE',
      'ASSIGNMENT_CHANGE',
      'SEVERITY_CHANGE',
      'COMMENT_ADDED',
      'TASK_COMPLETED',
      'ESCALATED',
      'TENANT_ADDED',
      'SERVICE_ADDED',
      'RESOLVED',
      'CLOSED',
      'REOPENED',
      'LINKED_TO_AUDIT',
      'EXTERNAL_REFERENCE_ADDED'
    )
  ),
  description TEXT NOT NULL,
  actor TEXT,
  previous_value TEXT,
  new_value TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE incident_timeline IS 'Audit trail of all changes and events for each incident';
COMMENT ON COLUMN incident_timeline.event_type IS 'Type of timeline event';
COMMENT ON COLUMN incident_timeline.description IS 'Human-readable description of the event';
COMMENT ON COLUMN incident_timeline.actor IS 'User or system that triggered the event';
COMMENT ON COLUMN incident_timeline.previous_value IS 'Previous value before change (for change events)';
COMMENT ON COLUMN incident_timeline.new_value IS 'New value after change (for change events)';

-- ====================================================================
-- 3. Create Incident Metrics Table
-- ====================================================================

CREATE TABLE IF NOT EXISTS incident_metrics (
  metric_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID NOT NULL REFERENCES incidents(incident_id) ON DELETE CASCADE,
  metric_name TEXT NOT NULL,
  metric_value NUMERIC NOT NULL,
  metric_unit TEXT,
  recorded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  metadata JSONB DEFAULT '{}'::jsonb
);

COMMENT ON TABLE incident_metrics IS 'Time-series metrics collected during incident lifecycle';
COMMENT ON COLUMN incident_metrics.metric_name IS 'Name of metric (e.g., "error_rate", "response_time", "affected_users")';
COMMENT ON COLUMN incident_metrics.metric_value IS 'Numeric value of the metric';
COMMENT ON COLUMN incident_metrics.metric_unit IS 'Unit of measurement (e.g., "ms", "count", "percent")';

-- ====================================================================
-- 4. Create Indexes for Performance
-- ====================================================================

-- Indexes on incidents table
CREATE INDEX IF NOT EXISTS idx_incidents_status
  ON incidents(status, detected_at DESC)
  WHERE status IN ('OPEN', 'INVESTIGATING', 'IN_PROGRESS', 'REOPENED');

CREATE INDEX IF NOT EXISTS idx_incidents_severity
  ON incidents(severity, detected_at DESC)
  WHERE severity IN ('CRITICAL', 'HIGH');

CREATE INDEX IF NOT EXISTS idx_incidents_created_at
  ON incidents(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_detected_at
  ON incidents(detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_resolved_at
  ON incidents(resolved_at DESC)
  WHERE resolved_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_incidents_type
  ON incidents(type, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_owner
  ON incidents(owner, status)
  WHERE owner IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_incidents_assigned_to
  ON incidents(assigned_to, status)
  WHERE assigned_to IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_incidents_priority
  ON incidents(priority, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_escalation
  ON incidents(escalation_level DESC, escalated_at DESC)
  WHERE escalation_level > 0;

-- GIN indexes for JSONB columns
CREATE INDEX IF NOT EXISTS idx_incidents_impacted_tenants
  ON incidents USING GIN(impacted_tenants);

CREATE INDEX IF NOT EXISTS idx_incidents_impacted_services
  ON incidents USING GIN(impacted_services);

CREATE INDEX IF NOT EXISTS idx_incidents_correlated_audit_events
  ON incidents USING GIN(correlated_audit_events);

CREATE INDEX IF NOT EXISTS idx_incidents_remediation_tasks
  ON incidents USING GIN(remediation_tasks);

CREATE INDEX IF NOT EXISTS idx_incidents_tags
  ON incidents USING GIN(tags);

CREATE INDEX IF NOT EXISTS idx_incidents_metadata
  ON incidents USING GIN(metadata);

CREATE INDEX IF NOT EXISTS idx_incidents_technical_details
  ON incidents USING GIN(technical_details);

-- Indexes on incident_timeline table
CREATE INDEX IF NOT EXISTS idx_incident_timeline_incident_id
  ON incident_timeline(incident_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_incident_timeline_event_type
  ON incident_timeline(event_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_incident_timeline_actor
  ON incident_timeline(actor, created_at DESC)
  WHERE actor IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_incident_timeline_created_at
  ON incident_timeline(created_at DESC);

-- Indexes on incident_metrics table
CREATE INDEX IF NOT EXISTS idx_incident_metrics_incident_id
  ON incident_metrics(incident_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_incident_metrics_metric_name
  ON incident_metrics(metric_name, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_incident_metrics_recorded_at
  ON incident_metrics(recorded_at DESC);

-- ====================================================================
-- 5. Create Trigger Functions
-- ====================================================================

-- Trigger function: Update updated_at timestamp
CREATE OR REPLACE FUNCTION update_incident_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply trigger to incidents table
DROP TRIGGER IF EXISTS trigger_incidents_updated_at ON incidents;
CREATE TRIGGER trigger_incidents_updated_at
  BEFORE UPDATE ON incidents
  FOR EACH ROW
  EXECUTE FUNCTION update_incident_timestamp();

-- Trigger function: Auto-create timeline entry on incident changes
CREATE OR REPLACE FUNCTION log_incident_change()
RETURNS TRIGGER AS $$
BEGIN
  -- Log status changes
  IF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO incident_timeline (
      incident_id,
      event_type,
      description,
      actor,
      previous_value,
      new_value
    ) VALUES (
      NEW.incident_id,
      'STATUS_CHANGE',
      'Status changed from ' || OLD.status || ' to ' || NEW.status,
      current_setting('app.current_user', true),
      OLD.status,
      NEW.status
    );
  END IF;

  -- Log severity changes
  IF TG_OP = 'UPDATE' AND OLD.severity IS DISTINCT FROM NEW.severity THEN
    INSERT INTO incident_timeline (
      incident_id,
      event_type,
      description,
      actor,
      previous_value,
      new_value
    ) VALUES (
      NEW.incident_id,
      'SEVERITY_CHANGE',
      'Severity changed from ' || OLD.severity || ' to ' || NEW.severity,
      current_setting('app.current_user', true),
      OLD.severity,
      NEW.severity
    );
  END IF;

  -- Log assignment changes
  IF TG_OP = 'UPDATE' AND OLD.assigned_to IS DISTINCT FROM NEW.assigned_to THEN
    INSERT INTO incident_timeline (
      incident_id,
      event_type,
      description,
      actor,
      previous_value,
      new_value
    ) VALUES (
      NEW.incident_id,
      'ASSIGNMENT_CHANGE',
      'Assigned to ' || COALESCE(NEW.assigned_to, 'unassigned'),
      current_setting('app.current_user', true),
      OLD.assigned_to,
      NEW.assigned_to
    );
  END IF;

  -- Log incident creation
  IF TG_OP = 'INSERT' THEN
    INSERT INTO incident_timeline (
      incident_id,
      event_type,
      description,
      actor
    ) VALUES (
      NEW.incident_id,
      'CREATED',
      'Incident created: ' || NEW.title,
      current_setting('app.current_user', true)
    );
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply timeline logging trigger
DROP TRIGGER IF EXISTS trigger_incidents_timeline ON incidents;
CREATE TRIGGER trigger_incidents_timeline
  AFTER INSERT OR UPDATE ON incidents
  FOR EACH ROW
  EXECUTE FUNCTION log_incident_change();

-- ====================================================================
-- 6. Create Helper Functions
-- ====================================================================

-- Function: Create new incident
CREATE OR REPLACE FUNCTION create_incident(
  p_title TEXT,
  p_description TEXT,
  p_severity TEXT,
  p_type TEXT,
  p_impacted_tenants JSONB DEFAULT '[]'::jsonb,
  p_impacted_services JSONB DEFAULT '[]'::jsonb,
  p_owner TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS UUID AS $$
DECLARE
  v_incident_id UUID;
  v_priority INTEGER;
BEGIN
  -- Auto-assign priority based on severity
  v_priority := CASE p_severity
    WHEN 'CRITICAL' THEN 1
    WHEN 'HIGH' THEN 2
    WHEN 'MEDIUM' THEN 3
    WHEN 'LOW' THEN 4
    ELSE 5
  END;

  INSERT INTO incidents (
    title,
    description,
    severity,
    type,
    priority,
    impacted_tenants,
    impacted_services,
    owner,
    metadata
  ) VALUES (
    p_title,
    p_description,
    p_severity,
    p_type,
    v_priority,
    p_impacted_tenants,
    p_impacted_services,
    COALESCE(p_owner, current_setting('app.current_user', true)),
    p_metadata
  )
  RETURNING incident_id INTO v_incident_id;

  RETURN v_incident_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION create_incident IS 'Creates a new incident with auto-assigned priority';

-- Function: Update incident status
CREATE OR REPLACE FUNCTION update_incident_status(
  p_incident_id UUID,
  p_status TEXT,
  p_resolution_notes TEXT DEFAULT NULL
)
RETURNS VOID AS $$
BEGIN
  UPDATE incidents
  SET
    status = p_status,
    acknowledged_at = CASE
      WHEN p_status IN ('INVESTIGATING', 'IN_PROGRESS') AND acknowledged_at IS NULL
      THEN CURRENT_TIMESTAMP
      ELSE acknowledged_at
    END,
    resolved_at = CASE
      WHEN p_status = 'RESOLVED' AND resolved_at IS NULL
      THEN CURRENT_TIMESTAMP
      ELSE resolved_at
    END,
    closed_at = CASE
      WHEN p_status = 'CLOSED' AND closed_at IS NULL
      THEN CURRENT_TIMESTAMP
      ELSE closed_at
    END,
    resolution_notes = COALESCE(p_resolution_notes, resolution_notes),
    updated_at = CURRENT_TIMESTAMP
  WHERE incident_id = p_incident_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Incident % not found', p_incident_id;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION update_incident_status IS 'Updates incident status and auto-sets timestamps';

-- Function: Escalate incident
CREATE OR REPLACE FUNCTION escalate_incident(
  p_incident_id UUID,
  p_reason TEXT DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
  v_new_severity TEXT;
  v_current_severity TEXT;
BEGIN
  -- Get current severity
  SELECT severity INTO v_current_severity
  FROM incidents
  WHERE incident_id = p_incident_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Incident % not found', p_incident_id;
  END IF;

  -- Escalate severity if possible
  v_new_severity := CASE v_current_severity
    WHEN 'LOW' THEN 'MEDIUM'
    WHEN 'MEDIUM' THEN 'HIGH'
    WHEN 'HIGH' THEN 'CRITICAL'
    ELSE v_current_severity
  END;

  -- Update incident
  UPDATE incidents
  SET
    escalation_level = escalation_level + 1,
    escalated_at = CURRENT_TIMESTAMP,
    severity = v_new_severity,
    priority = CASE v_new_severity
      WHEN 'CRITICAL' THEN 1
      WHEN 'HIGH' THEN 2
      WHEN 'MEDIUM' THEN 3
      ELSE priority
    END,
    updated_at = CURRENT_TIMESTAMP
  WHERE incident_id = p_incident_id;

  -- Log escalation
  INSERT INTO incident_timeline (
    incident_id,
    event_type,
    description,
    actor,
    previous_value,
    new_value,
    metadata
  ) VALUES (
    p_incident_id,
    'ESCALATED',
    COALESCE(p_reason, 'Incident escalated'),
    current_setting('app.current_user', true),
    v_current_severity,
    v_new_severity,
    jsonb_build_object('reason', p_reason)
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION escalate_incident IS 'Escalates incident severity and logs escalation';

-- Function: Add remediation task
CREATE OR REPLACE FUNCTION add_remediation_task(
  p_incident_id UUID,
  p_task_description TEXT,
  p_assigned_to TEXT DEFAULT NULL
)
RETURNS UUID AS $$
DECLARE
  v_task_id UUID;
  v_tasks JSONB;
  v_new_task JSONB;
BEGIN
  v_task_id := gen_random_uuid();

  v_new_task := jsonb_build_object(
    'task_id', v_task_id,
    'description', p_task_description,
    'status', 'PENDING',
    'assigned_to', p_assigned_to,
    'created_at', CURRENT_TIMESTAMP
  );

  -- Get existing tasks
  SELECT remediation_tasks INTO v_tasks
  FROM incidents
  WHERE incident_id = p_incident_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Incident % not found', p_incident_id;
  END IF;

  -- Append new task
  v_tasks := COALESCE(v_tasks, '[]'::jsonb) || jsonb_build_array(v_new_task);

  -- Update incident
  UPDATE incidents
  SET
    remediation_tasks = v_tasks,
    updated_at = CURRENT_TIMESTAMP
  WHERE incident_id = p_incident_id;

  RETURN v_task_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION add_remediation_task IS 'Adds a new remediation task to an incident';

-- Function: Link audit event to incident
CREATE OR REPLACE FUNCTION link_audit_event_to_incident(
  p_incident_id UUID,
  p_event_id UUID,
  p_event_type TEXT DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
  v_events JSONB;
  v_new_event JSONB;
BEGIN
  v_new_event := jsonb_build_object(
    'event_id', p_event_id,
    'event_type', p_event_type,
    'linked_at', CURRENT_TIMESTAMP
  );

  -- Get existing events
  SELECT correlated_audit_events INTO v_events
  FROM incidents
  WHERE incident_id = p_incident_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Incident % not found', p_incident_id;
  END IF;

  -- Append new event
  v_events := COALESCE(v_events, '[]'::jsonb) || jsonb_build_array(v_new_event);

  -- Update incident
  UPDATE incidents
  SET
    correlated_audit_events = v_events,
    updated_at = CURRENT_TIMESTAMP
  WHERE incident_id = p_incident_id;

  -- Log timeline entry
  INSERT INTO incident_timeline (
    incident_id,
    event_type,
    description,
    actor,
    metadata
  ) VALUES (
    p_incident_id,
    'LINKED_TO_AUDIT',
    'Linked to audit event: ' || p_event_id::text,
    current_setting('app.current_user', true),
    jsonb_build_object('event_id', p_event_id, 'event_type', p_event_type)
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

COMMENT ON FUNCTION link_audit_event_to_incident IS 'Links an audit event to an incident for correlation';

-- ====================================================================
-- 7. Create Views for Dashboard
-- ====================================================================

-- View: Active incidents dashboard
CREATE OR REPLACE VIEW v_active_incidents AS
SELECT
  incident_id,
  title,
  severity,
  type,
  status,
  priority,
  owner,
  assigned_to,
  detected_at,
  acknowledged_at,
  jsonb_array_length(COALESCE(impacted_tenants, '[]'::jsonb)) AS impacted_tenant_count,
  jsonb_array_length(COALESCE(impacted_services, '[]'::jsonb)) AS impacted_service_count,
  jsonb_array_length(COALESCE(correlated_audit_events, '[]'::jsonb)) AS correlated_event_count,
  EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - detected_at)) AS age_seconds,
  escalation_level,
  tags,
  created_at,
  updated_at
FROM incidents
WHERE status IN ('OPEN', 'INVESTIGATING', 'IN_PROGRESS', 'REOPENED')
ORDER BY
  CASE severity
    WHEN 'CRITICAL' THEN 1
    WHEN 'HIGH' THEN 2
    WHEN 'MEDIUM' THEN 3
    WHEN 'LOW' THEN 4
    ELSE 5
  END,
  priority ASC,
  detected_at ASC;

COMMENT ON VIEW v_active_incidents IS 'Currently active incidents ordered by severity and priority';

-- View: Critical incidents requiring immediate attention
CREATE OR REPLACE VIEW v_critical_incidents AS
SELECT
  incident_id,
  title,
  severity,
  type,
  status,
  priority,
  owner,
  assigned_to,
  detected_at,
  acknowledged_at,
  impacted_tenants,
  impacted_services,
  escalation_level,
  EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - detected_at)) / 60 AS minutes_since_detection,
  CASE
    WHEN acknowledged_at IS NULL THEN 'UNACKNOWLEDGED'
    WHEN assigned_to IS NULL THEN 'UNASSIGNED'
    WHEN escalation_level > 0 THEN 'ESCALATED'
    ELSE 'NORMAL'
  END AS attention_flag
FROM incidents
WHERE severity IN ('CRITICAL', 'HIGH')
  AND status IN ('OPEN', 'INVESTIGATING', 'IN_PROGRESS', 'REOPENED')
ORDER BY
  CASE severity WHEN 'CRITICAL' THEN 1 ELSE 2 END,
  detected_at ASC;

COMMENT ON VIEW v_critical_incidents IS 'Critical and high-severity incidents requiring immediate attention';

-- View: Incident statistics by type and severity
CREATE OR REPLACE VIEW v_incident_stats AS
SELECT
  type AS incident_type,
  severity,
  status,
  COUNT(*) AS incident_count,
  COUNT(*) FILTER (WHERE detected_at > CURRENT_TIMESTAMP - INTERVAL '24 hours') AS last_24h_count,
  COUNT(*) FILTER (WHERE detected_at > CURRENT_TIMESTAMP - INTERVAL '7 days') AS last_7d_count,
  AVG(EXTRACT(EPOCH FROM (COALESCE(resolved_at, CURRENT_TIMESTAMP) - detected_at))) AS avg_resolution_time_seconds,
  MAX(detected_at) AS last_incident_at
FROM incidents
GROUP BY type, severity, status
ORDER BY incident_count DESC;

COMMENT ON VIEW v_incident_stats IS 'Incident statistics aggregated by type, severity, and status';

-- View: Mean time to resolution (MTTR) metrics
CREATE OR REPLACE VIEW v_incident_mttr AS
SELECT
  DATE_TRUNC('day', detected_at) AS incident_date,
  severity,
  type,
  COUNT(*) AS total_incidents,
  COUNT(*) FILTER (WHERE resolved_at IS NOT NULL) AS resolved_incidents,
  AVG(EXTRACT(EPOCH FROM (resolved_at - detected_at)) / 60) FILTER (WHERE resolved_at IS NOT NULL) AS avg_mttr_minutes,
  AVG(EXTRACT(EPOCH FROM (acknowledged_at - detected_at)) / 60) FILTER (WHERE acknowledged_at IS NOT NULL) AS avg_acknowledge_time_minutes,
  MAX(EXTRACT(EPOCH FROM (resolved_at - detected_at)) / 60) FILTER (WHERE resolved_at IS NOT NULL) AS max_resolution_time_minutes,
  MIN(EXTRACT(EPOCH FROM (resolved_at - detected_at)) / 60) FILTER (WHERE resolved_at IS NOT NULL) AS min_resolution_time_minutes
FROM incidents
WHERE detected_at > CURRENT_TIMESTAMP - INTERVAL '90 days'
GROUP BY DATE_TRUNC('day', detected_at), severity, type
ORDER BY incident_date DESC;

COMMENT ON VIEW v_incident_mttr IS 'Mean Time To Resolution (MTTR) metrics for incidents';

-- View: Tenant impact summary
CREATE OR REPLACE VIEW v_tenant_impact_summary AS
SELECT
  t.tenant_data->>'tenant_id' AS tenant_id,
  t.tenant_data->>'tenant_name' AS tenant_name,
  COUNT(DISTINCT i.incident_id) AS total_incidents,
  COUNT(DISTINCT i.incident_id) FILTER (WHERE i.status IN ('OPEN', 'INVESTIGATING', 'IN_PROGRESS')) AS active_incidents,
  COUNT(DISTINCT i.incident_id) FILTER (WHERE i.severity = 'CRITICAL') AS critical_incidents,
  MAX(i.detected_at) AS last_incident_at
FROM incidents i
CROSS JOIN LATERAL jsonb_array_elements(i.impacted_tenants) AS t(tenant_data)
WHERE i.detected_at > CURRENT_TIMESTAMP - INTERVAL '30 days'
GROUP BY t.tenant_data->>'tenant_id', t.tenant_data->>'tenant_name'
ORDER BY total_incidents DESC;

COMMENT ON VIEW v_tenant_impact_summary IS 'Summary of incidents grouped by impacted tenant';

-- ====================================================================
-- 8. Row Level Security (RLS) Policies
-- ====================================================================

-- Enable RLS on incidents tables
ALTER TABLE incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_timeline ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_metrics ENABLE ROW LEVEL SECURITY;

-- Policy: Admin users can see all incidents
CREATE POLICY incidents_admin_all ON incidents
  FOR ALL
  USING (current_setting('app.user_role', true) = 'admin');

CREATE POLICY incident_timeline_admin_all ON incident_timeline
  FOR ALL
  USING (current_setting('app.user_role', true) = 'admin');

CREATE POLICY incident_metrics_admin_all ON incident_metrics
  FOR ALL
  USING (current_setting('app.user_role', true) = 'admin');

-- Policy: Users can see incidents they own or are assigned to
CREATE POLICY incidents_owner_assigned_select ON incidents
  FOR SELECT
  USING (
    owner = current_setting('app.current_user', true) OR
    assigned_to = current_setting('app.current_user', true)
  );

-- Policy: Users can view timeline for incidents they can see
CREATE POLICY incident_timeline_select ON incident_timeline
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM incidents
      WHERE incidents.incident_id = incident_timeline.incident_id
        AND (
          owner = current_setting('app.current_user', true) OR
          assigned_to = current_setting('app.current_user', true) OR
          current_setting('app.user_role', true) = 'admin'
        )
    )
  );

-- Policy: Users can view metrics for incidents they can see
CREATE POLICY incident_metrics_select ON incident_metrics
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM incidents
      WHERE incidents.incident_id = incident_metrics.incident_id
        AND (
          owner = current_setting('app.current_user', true) OR
          assigned_to = current_setting('app.current_user', true) OR
          current_setting('app.user_role', true) = 'admin'
        )
    )
  );

-- ====================================================================
-- 9. Grant Permissions
-- ====================================================================

-- Grant execute on functions to authenticated users
GRANT EXECUTE ON FUNCTION create_incident(TEXT, TEXT, TEXT, TEXT, JSONB, JSONB, TEXT, JSONB) TO PUBLIC;
GRANT EXECUTE ON FUNCTION update_incident_status(UUID, TEXT, TEXT) TO PUBLIC;
GRANT EXECUTE ON FUNCTION escalate_incident(UUID, TEXT) TO PUBLIC;
GRANT EXECUTE ON FUNCTION add_remediation_task(UUID, TEXT, TEXT) TO PUBLIC;
GRANT EXECUTE ON FUNCTION link_audit_event_to_incident(UUID, UUID, TEXT) TO PUBLIC;

-- Grant select on views to authenticated users
GRANT SELECT ON v_active_incidents TO PUBLIC;
GRANT SELECT ON v_critical_incidents TO PUBLIC;
GRANT SELECT ON v_incident_stats TO PUBLIC;
GRANT SELECT ON v_incident_mttr TO PUBLIC;
GRANT SELECT ON v_tenant_impact_summary TO PUBLIC;

-- ====================================================================
-- Migration Complete
-- ====================================================================
