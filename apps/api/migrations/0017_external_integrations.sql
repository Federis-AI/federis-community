-- Migration: 0017_external_integrations.sql
-- Description: Add external system integrations (SSO, Ticketing, SIEM, Data Warehouses)
-- Created: 2026-06-12
-- Dependencies: Requires tenant isolation (0005)

-- ============================================================================
-- SECTION 1: Create SSO configurations table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_sso_configurations (
    config_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (
        provider IN ('OKTA', 'AUTH0', 'AZURE_AD', 'GOOGLE_WORKSPACE', 'KEYCLOAK', 'PING_IDENTITY', 'GENERIC_SAML', 'GENERIC_OIDC')
    ),
    enabled BOOLEAN NOT NULL DEFAULT true,
    protocol TEXT NOT NULL CHECK (
        protocol IN ('SAML2', 'OIDC', 'OAUTH2')
    ),
    tenant_id UUID,
    configuration JSONB NOT NULL DEFAULT '{}'::jsonb,
    metadata_url TEXT,
    entity_id TEXT,
    sso_url TEXT,
    slo_url TEXT,
    certificate TEXT,
    client_id TEXT,
    client_secret_ref TEXT,
    scopes TEXT[] DEFAULT ARRAY['openid', 'profile', 'email']::TEXT[],
    attribute_mapping JSONB DEFAULT '{
        "email": "email",
        "name": "name",
        "groups": "groups"
    }'::jsonb,
    provisioning_enabled BOOLEAN NOT NULL DEFAULT false,
    deprovisioning_enabled BOOLEAN NOT NULL DEFAULT false,
    jit_provisioning BOOLEAN NOT NULL DEFAULT true,
    default_role TEXT,
    last_sync_at TIMESTAMP WITH TIME ZONE,
    sync_status TEXT CHECK (
        sync_status IS NULL OR sync_status IN ('SUCCESS', 'FAILED', 'IN_PROGRESS')
    ),
    sync_error TEXT,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_sso_configurations IS 'SSO/SAML/OIDC identity provider configurations';
COMMENT ON COLUMN federis_sso_configurations.tenant_id IS 'Tenant-specific SSO config (NULL for platform-wide)';
COMMENT ON COLUMN federis_sso_configurations.client_secret_ref IS 'Reference to secret in secrets manager (not plaintext)';
COMMENT ON COLUMN federis_sso_configurations.attribute_mapping IS 'Map SSO attributes to platform user attributes';
COMMENT ON COLUMN federis_sso_configurations.jit_provisioning IS 'Just-in-time user provisioning on first login';

-- ============================================================================
-- SECTION 2: Create SSO sync logs table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_sso_sync_logs (
    log_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    config_id UUID NOT NULL,
    sync_type TEXT NOT NULL CHECK (
        sync_type IN ('USER_SYNC', 'GROUP_SYNC', 'PROVISIONING', 'DEPROVISIONING')
    ),
    status TEXT NOT NULL CHECK (
        status IN ('SUCCESS', 'PARTIAL', 'FAILED')
    ),
    users_added INTEGER DEFAULT 0,
    users_updated INTEGER DEFAULT 0,
    users_removed INTEGER DEFAULT 0,
    groups_synced INTEGER DEFAULT 0,
    duration_seconds INTEGER,
    error_message TEXT,
    details JSONB DEFAULT '{}'::jsonb,
    started_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_sso_sync_config
        FOREIGN KEY (config_id)
        REFERENCES federis_sso_configurations(config_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_sso_sync_logs IS 'SSO user/group synchronization audit logs';

-- ============================================================================
-- SECTION 3: Create ticketing integrations table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_ticketing_integrations (
    integration_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (
        provider IN ('JIRA', 'SERVICENOW', 'ZENDESK', 'LINEAR', 'GITHUB_ISSUES', 'PAGERDUTY', 'FRESHDESK')
    ),
    enabled BOOLEAN NOT NULL DEFAULT true,
    tenant_id UUID,
    base_url TEXT NOT NULL,
    api_key_ref TEXT,
    username TEXT,
    project_key TEXT,
    default_issue_type TEXT,
    default_priority TEXT,
    default_assignee TEXT,
    field_mapping JSONB DEFAULT '{}'::jsonb,
    auto_create_incidents BOOLEAN NOT NULL DEFAULT false,
    auto_create_alerts BOOLEAN NOT NULL DEFAULT false,
    auto_update_status BOOLEAN NOT NULL DEFAULT false,
    bidirectional_sync BOOLEAN NOT NULL DEFAULT false,
    sync_interval_minutes INTEGER DEFAULT 15,
    last_sync_at TIMESTAMP WITH TIME ZONE,
    sync_status TEXT CHECK (
        sync_status IS NULL OR sync_status IN ('SUCCESS', 'FAILED', 'IN_PROGRESS')
    ),
    sync_error TEXT,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_ticketing_integrations IS 'Ticketing system integrations (Jira, ServiceNow, etc.)';
COMMENT ON COLUMN federis_ticketing_integrations.field_mapping IS 'Map platform fields to ticketing system fields';
COMMENT ON COLUMN federis_ticketing_integrations.auto_create_incidents IS 'Automatically create tickets for incidents';
COMMENT ON COLUMN federis_ticketing_integrations.bidirectional_sync IS 'Sync status updates from ticketing system back to platform';

-- ============================================================================
-- SECTION 4: Create ticketing sync records table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_ticketing_sync_records (
    sync_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    integration_id UUID NOT NULL,
    platform_entity_type TEXT NOT NULL CHECK (
        platform_entity_type IN ('INCIDENT', 'ALERT', 'VIOLATION', 'AUDIT_ISSUE', 'POLICY_CONFLICT')
    ),
    platform_entity_id UUID NOT NULL,
    external_ticket_id TEXT NOT NULL,
    external_ticket_key TEXT,
    external_ticket_url TEXT,
    sync_direction TEXT NOT NULL CHECK (
        sync_direction IN ('PLATFORM_TO_EXTERNAL', 'EXTERNAL_TO_PLATFORM', 'BIDIRECTIONAL')
    ),
    last_synced_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    sync_count INTEGER DEFAULT 1,
    platform_status TEXT,
    external_status TEXT,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_ticketing_sync_integration
        FOREIGN KEY (integration_id)
        REFERENCES federis_ticketing_integrations(integration_id)
        ON DELETE CASCADE,
    CONSTRAINT unique_platform_entity_sync
        UNIQUE (integration_id, platform_entity_type, platform_entity_id)
);

COMMENT ON TABLE federis_ticketing_sync_records IS 'Tracks synchronization between platform entities and external tickets';
COMMENT ON COLUMN federis_ticketing_sync_records.external_ticket_key IS 'Human-readable ticket key (e.g., PROJ-123, INC0012345)';

-- ============================================================================
-- SECTION 5: Create SIEM integrations table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_siem_integrations (
    integration_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (
        provider IN ('SPLUNK', 'ELASTIC', 'DATADOG', 'SUMOLOGIC', 'AZURE_SENTINEL', 'AWS_SECURITY_HUB', 'CHRONICLE', 'QRADAR')
    ),
    enabled BOOLEAN NOT NULL DEFAULT true,
    tenant_id UUID,
    endpoint_url TEXT NOT NULL,
    api_key_ref TEXT,
    index_name TEXT,
    source_type TEXT,
    event_types TEXT[] DEFAULT ARRAY['SECURITY', 'AUDIT', 'COMPLIANCE', 'ANOMALY', 'INCIDENT']::TEXT[],
    batch_size INTEGER DEFAULT 100,
    batch_interval_seconds INTEGER DEFAULT 60,
    compression_enabled BOOLEAN NOT NULL DEFAULT true,
    format TEXT NOT NULL DEFAULT 'JSON' CHECK (
        format IN ('JSON', 'CEF', 'LEEF', 'SYSLOG')
    ),
    field_mapping JSONB DEFAULT '{}'::jsonb,
    last_batch_sent_at TIMESTAMP WITH TIME ZONE,
    total_events_sent BIGINT DEFAULT 0,
    last_error TEXT,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_siem_integrations IS 'SIEM system integrations for security event forwarding';
COMMENT ON COLUMN federis_siem_integrations.event_types IS 'Types of events to forward to SIEM';
COMMENT ON COLUMN federis_siem_integrations.batch_size IS 'Number of events to batch before sending';
COMMENT ON COLUMN federis_siem_integrations.format IS 'Event format: JSON, CEF (Common Event Format), LEEF, Syslog';

-- ============================================================================
-- SECTION 6: Create SIEM event queue table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_siem_event_queue (
    queue_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    integration_id UUID NOT NULL,
    event_type TEXT NOT NULL,
    event_data JSONB NOT NULL,
    priority INTEGER NOT NULL DEFAULT 5 CHECK (priority >= 1 AND priority <= 10),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'RETRYING')
    ),
    retry_count INTEGER DEFAULT 0,
    max_retries INTEGER DEFAULT 3,
    last_attempt_at TIMESTAMP WITH TIME ZONE,
    sent_at TIMESTAMP WITH TIME ZONE,
    error_message TEXT,
    tenant_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_siem_queue_integration
        FOREIGN KEY (integration_id)
        REFERENCES federis_siem_integrations(integration_id)
        ON DELETE CASCADE
);

COMMENT ON TABLE federis_siem_event_queue IS 'Queue for batching and sending events to SIEM systems';
COMMENT ON COLUMN federis_siem_event_queue.priority IS 'Event priority 1-10 (1=highest, 10=lowest)';

-- ============================================================================
-- SECTION 7: Create data warehouse sync configurations table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_datawarehouse_syncs (
    sync_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (
        provider IN ('SNOWFLAKE', 'BIGQUERY', 'REDSHIFT', 'DATABRICKS', 'SYNAPSE', 'ATHENA')
    ),
    enabled BOOLEAN NOT NULL DEFAULT true,
    tenant_id UUID,
    connection_string_ref TEXT NOT NULL,
    dataset_name TEXT,
    table_prefix TEXT DEFAULT 'federis_',
    sync_tables TEXT[] DEFAULT ARRAY[
        'audit_logs', 'cost_tracking', 'model_metrics', 'incidents', 'compliance_events'
    ]::TEXT[],
    sync_mode TEXT NOT NULL DEFAULT 'INCREMENTAL' CHECK (
        sync_mode IN ('FULL', 'INCREMENTAL', 'CDC')
    ),
    sync_schedule TEXT DEFAULT '0 2 * * *',
    last_sync_at TIMESTAMP WITH TIME ZONE,
    last_sync_status TEXT CHECK (
        last_sync_status IS NULL OR last_sync_status IN ('SUCCESS', 'PARTIAL', 'FAILED')
    ),
    last_sync_records INTEGER,
    next_sync_at TIMESTAMP WITH TIME ZONE,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_datawarehouse_syncs IS 'Data warehouse synchronization configurations';
COMMENT ON COLUMN federis_datawarehouse_syncs.sync_schedule IS 'Cron expression for sync schedule';
COMMENT ON COLUMN federis_datawarehouse_syncs.sync_mode IS 'FULL (complete export), INCREMENTAL (new records), CDC (change data capture)';

-- ============================================================================
-- SECTION 8: Create webhook configurations table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_webhook_configurations (
    webhook_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT true,
    tenant_id UUID,
    event_types TEXT[] NOT NULL,
    http_method TEXT NOT NULL DEFAULT 'POST' CHECK (
        http_method IN ('POST', 'PUT', 'PATCH')
    ),
    headers JSONB DEFAULT '{}'::jsonb,
    auth_type TEXT CHECK (
        auth_type IS NULL OR auth_type IN ('NONE', 'BASIC', 'BEARER', 'API_KEY', 'HMAC')
    ),
    auth_config JSONB DEFAULT '{}'::jsonb,
    timeout_seconds INTEGER DEFAULT 30,
    retry_enabled BOOLEAN NOT NULL DEFAULT true,
    max_retries INTEGER DEFAULT 3,
    retry_backoff TEXT DEFAULT 'EXPONENTIAL' CHECK (
        retry_backoff IN ('EXPONENTIAL', 'LINEAR', 'FIXED')
    ),
    last_triggered_at TIMESTAMP WITH TIME ZONE,
    total_invocations INTEGER DEFAULT 0,
    success_count INTEGER DEFAULT 0,
    failure_count INTEGER DEFAULT 0,
    created_by UUID,
    created_by_name TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_webhook_configurations IS 'Webhook configurations for event notifications';
COMMENT ON COLUMN federis_webhook_configurations.event_types IS 'Array of event types that trigger this webhook';
COMMENT ON COLUMN federis_webhook_configurations.auth_config IS 'Authentication configuration (secrets stored by reference)';

-- ============================================================================
-- SECTION 9: Create indexes for performance
-- ============================================================================

-- SSO configurations indexes
CREATE INDEX idx_sso_configs_tenant ON federis_sso_configurations(tenant_id);
CREATE INDEX idx_sso_configs_enabled ON federis_sso_configurations(enabled) WHERE enabled = true;
CREATE INDEX idx_sso_configs_provider ON federis_sso_configurations(provider);

-- SSO sync logs indexes
CREATE INDEX idx_sso_sync_config ON federis_sso_sync_logs(config_id);
CREATE INDEX idx_sso_sync_started ON federis_sso_sync_logs(started_at DESC);

-- Ticketing integrations indexes
CREATE INDEX idx_ticketing_integrations_tenant ON federis_ticketing_integrations(tenant_id);
CREATE INDEX idx_ticketing_integrations_enabled ON federis_ticketing_integrations(enabled) WHERE enabled = true;
CREATE INDEX idx_ticketing_integrations_provider ON federis_ticketing_integrations(provider);

-- Ticketing sync records indexes
CREATE INDEX idx_ticketing_sync_integration ON federis_ticketing_sync_records(integration_id);
CREATE INDEX idx_ticketing_sync_entity ON federis_ticketing_sync_records(platform_entity_type, platform_entity_id);
CREATE INDEX idx_ticketing_sync_tenant ON federis_ticketing_sync_records(tenant_id);

-- SIEM integrations indexes
CREATE INDEX idx_siem_integrations_tenant ON federis_siem_integrations(tenant_id);
CREATE INDEX idx_siem_integrations_enabled ON federis_siem_integrations(enabled) WHERE enabled = true;
CREATE INDEX idx_siem_integrations_provider ON federis_siem_integrations(provider);

-- SIEM event queue indexes
CREATE INDEX idx_siem_queue_integration ON federis_siem_event_queue(integration_id);
CREATE INDEX idx_siem_queue_status ON federis_siem_event_queue(status);
CREATE INDEX idx_siem_queue_priority ON federis_siem_event_queue(priority, created_at);
CREATE INDEX idx_siem_queue_pending ON federis_siem_event_queue(integration_id, status, priority)
    WHERE status IN ('PENDING', 'RETRYING');

-- Data warehouse syncs indexes
CREATE INDEX idx_datawarehouse_syncs_tenant ON federis_datawarehouse_syncs(tenant_id);
CREATE INDEX idx_datawarehouse_syncs_enabled ON federis_datawarehouse_syncs(enabled) WHERE enabled = true;
CREATE INDEX idx_datawarehouse_syncs_next_sync ON federis_datawarehouse_syncs(next_sync_at);

-- Webhook configurations indexes
CREATE INDEX idx_webhooks_tenant ON federis_webhook_configurations(tenant_id);
CREATE INDEX idx_webhooks_enabled ON federis_webhook_configurations(enabled) WHERE enabled = true;
CREATE INDEX idx_webhooks_event_types ON federis_webhook_configurations USING GIN (event_types);

-- ============================================================================
-- SECTION 10: Create update triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION update_integration_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trigger_sso_configs_updated_at
    BEFORE UPDATE ON federis_sso_configurations
    FOR EACH ROW
    EXECUTE FUNCTION update_integration_updated_at();

CREATE TRIGGER trigger_ticketing_integrations_updated_at
    BEFORE UPDATE ON federis_ticketing_integrations
    FOR EACH ROW
    EXECUTE FUNCTION update_integration_updated_at();

CREATE TRIGGER trigger_ticketing_sync_updated_at
    BEFORE UPDATE ON federis_ticketing_sync_records
    FOR EACH ROW
    EXECUTE FUNCTION update_integration_updated_at();

CREATE TRIGGER trigger_siem_integrations_updated_at
    BEFORE UPDATE ON federis_siem_integrations
    FOR EACH ROW
    EXECUTE FUNCTION update_integration_updated_at();

CREATE TRIGGER trigger_datawarehouse_syncs_updated_at
    BEFORE UPDATE ON federis_datawarehouse_syncs
    FOR EACH ROW
    EXECUTE FUNCTION update_integration_updated_at();

CREATE TRIGGER trigger_webhooks_updated_at
    BEFORE UPDATE ON federis_webhook_configurations
    FOR EACH ROW
    EXECUTE FUNCTION update_integration_updated_at();

-- ============================================================================
-- SECTION 11: Row Level Security (RLS) policies
-- ============================================================================

-- Enable RLS on all tables
ALTER TABLE federis_sso_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_sso_sync_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_ticketing_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_ticketing_sync_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_siem_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_siem_event_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_datawarehouse_syncs ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_webhook_configurations ENABLE ROW LEVEL SECURITY;

-- SSO configurations policies
CREATE POLICY sso_configs_access ON federis_sso_configurations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- SSO sync logs policies
CREATE POLICY sso_sync_logs_access ON federis_sso_sync_logs
    FOR ALL
    USING (
        config_id IN (
            SELECT config_id FROM federis_sso_configurations
            WHERE tenant_id IS NULL OR tenant_id = current_setting('app.current_tenant_id', true)::uuid
        )
    );

-- Ticketing integrations policies
CREATE POLICY ticketing_integrations_access ON federis_ticketing_integrations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Ticketing sync records policies
CREATE POLICY ticketing_sync_tenant_isolation ON federis_ticketing_sync_records
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- SIEM integrations policies
CREATE POLICY siem_integrations_access ON federis_siem_integrations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- SIEM event queue policies
CREATE POLICY siem_queue_tenant_isolation ON federis_siem_event_queue
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Data warehouse syncs policies
CREATE POLICY datawarehouse_syncs_access ON federis_datawarehouse_syncs
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- Webhook configurations policies
CREATE POLICY webhooks_tenant_isolation ON federis_webhook_configurations
    FOR ALL
    USING (
        tenant_id IS NULL OR
        tenant_id = current_setting('app.current_tenant_id', true)::uuid
    );

-- ============================================================================
-- Migration complete
-- ============================================================================
