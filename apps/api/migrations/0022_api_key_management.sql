-- Migration 0022: API Key Management System
-- Description: API key generation, rotation, revocation, and audit logging
-- Created: 2026-06-13

-- ============================================================================
-- 1. API Keys Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_api_keys (
  key_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  key_name TEXT NOT NULL,
  key_prefix TEXT NOT NULL, -- First 12 chars (visible for identification)
  key_hash TEXT NOT NULL, -- Bcrypt hash of full key
  tier TEXT NOT NULL CHECK (tier IN ('ANONYMOUS', 'STANDARD', 'PREMIUM', 'ENTERPRISE')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED')),
  scopes TEXT[] DEFAULT ARRAY[]::TEXT[], -- Permission scopes
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP WITH TIME ZONE, -- NULL = never expires
  last_used_at TIMESTAMP WITH TIME ZONE,
  usage_count INTEGER NOT NULL DEFAULT 0,
  rotation_required BOOLEAN NOT NULL DEFAULT FALSE,
  rotation_due_at TIMESTAMP WITH TIME ZONE, -- Auto-rotation deadline
  revoked_at TIMESTAMP WITH TIME ZONE,
  revoked_reason TEXT,
  metadata JSONB DEFAULT '{}'::jsonb
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON federis_api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON federis_api_keys(tenant_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON federis_api_keys(key_prefix);
CREATE INDEX IF NOT EXISTS idx_api_keys_status ON federis_api_keys(status);
CREATE INDEX IF NOT EXISTS idx_api_keys_rotation_due ON federis_api_keys(rotation_due_at)
  WHERE status = 'ACTIVE' AND rotation_due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_api_keys_expires_at ON federis_api_keys(expires_at)
  WHERE status = 'ACTIVE' AND expires_at IS NOT NULL;

-- Comments
COMMENT ON TABLE federis_api_keys IS 'API keys for programmatic access to the platform';
COMMENT ON COLUMN federis_api_keys.key_prefix IS 'First 12 characters of key (e.g., sk_standard_ab) for display';
COMMENT ON COLUMN federis_api_keys.key_hash IS 'Bcrypt hash of full API key';
COMMENT ON COLUMN federis_api_keys.scopes IS 'Array of permission scopes (e.g., read:models, write:deployments)';
COMMENT ON COLUMN federis_api_keys.rotation_due_at IS 'Date when key rotation is recommended';
COMMENT ON COLUMN federis_api_keys.metadata IS 'Additional metadata (rotation_interval_days, created_via, etc.)';

-- ============================================================================
-- 2. API Key Audit Log Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_api_key_audit_log (
  event_id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'KEY_CREATED', 'KEY_REVOKED', 'KEY_EXPIRED', 'KEY_ROTATED',
    'KEY_USED', 'ROTATION_REMINDER_SENT', 'VALIDATION_FAILED'
  )),
  event_details JSONB DEFAULT '{}'::jsonb,
  event_timestamp TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ip_address INET,
  user_agent TEXT
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_api_key_audit_key ON federis_api_key_audit_log(key_id, event_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_api_key_audit_user ON federis_api_key_audit_log(user_id, event_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_api_key_audit_type ON federis_api_key_audit_log(event_type, event_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_api_key_audit_timestamp ON federis_api_key_audit_log(event_timestamp DESC);

-- GIN index for event_details JSONB
CREATE INDEX IF NOT EXISTS idx_api_key_audit_details ON federis_api_key_audit_log USING GIN(event_details);

COMMENT ON TABLE federis_api_key_audit_log IS 'Immutable audit log for all API key events';

-- ============================================================================
-- 3. Security Events Table (for attack detection)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_security_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'ATTACK_DETECTED', 'SQL_INJECTION', 'XSS_ATTEMPT', 'PATH_TRAVERSAL',
    'COMMAND_INJECTION', 'PROMPT_INJECTION', 'RATE_LIMIT_EXCEEDED',
    'INVALID_API_KEY', 'INSUFFICIENT_SCOPES'
  )),
  event_timestamp TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ip_address INET NOT NULL,
  user_agent TEXT,
  request_method TEXT NOT NULL,
  request_path TEXT NOT NULL,
  event_details JSONB DEFAULT '{}'::jsonb,
  user_id TEXT,
  tenant_id TEXT,
  severity TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL'))
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_security_events_timestamp ON federis_security_events(event_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_type ON federis_security_events(event_type, event_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_ip ON federis_security_events(ip_address, event_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_severity ON federis_security_events(severity, event_timestamp DESC)
  WHERE severity IN ('HIGH', 'CRITICAL');
CREATE INDEX IF NOT EXISTS idx_security_events_user ON federis_security_events(user_id, event_timestamp DESC)
  WHERE user_id IS NOT NULL;

-- GIN index for event_details
CREATE INDEX IF NOT EXISTS idx_security_events_details ON federis_security_events USING GIN(event_details);

COMMENT ON TABLE federis_security_events IS 'Security events and attack attempts';

-- ============================================================================
-- 4. Validation Log Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_validation_log (
  log_id TEXT PRIMARY KEY,
  timestamp TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ip_address INET NOT NULL,
  request_method TEXT NOT NULL,
  request_path TEXT NOT NULL,
  valid BOOLEAN NOT NULL,
  errors JSONB, -- Array of validation errors
  user_agent TEXT
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_validation_log_timestamp ON federis_validation_log(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_validation_log_valid ON federis_validation_log(valid, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_validation_log_ip ON federis_validation_log(ip_address, timestamp DESC);

COMMENT ON TABLE federis_validation_log IS 'Request validation audit log';

-- ============================================================================
-- 5. Row-Level Security Policies
-- ============================================================================

-- Enable RLS
ALTER TABLE federis_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_api_key_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_security_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_validation_log ENABLE ROW LEVEL SECURITY;

-- API Keys: Users can see their own keys or be platform admin
CREATE POLICY api_keys_user_select ON federis_api_keys
  FOR SELECT
  TO PUBLIC
  USING (
    user_id = current_setting('app.current_user_id', true)
    OR current_setting('app.current_user_role', true) = 'platform-admin'
  );

CREATE POLICY api_keys_user_insert ON federis_api_keys
  FOR INSERT
  TO PUBLIC
  WITH CHECK (
    user_id = current_setting('app.current_user_id', true)
    OR current_setting('app.current_user_role', true) = 'platform-admin'
  );

CREATE POLICY api_keys_user_update ON federis_api_keys
  FOR UPDATE
  TO PUBLIC
  USING (
    user_id = current_setting('app.current_user_id', true)
    OR current_setting('app.current_user_role', true) = 'platform-admin'
  );

-- Audit Log: Users can see logs for their keys or be admin
CREATE POLICY api_key_audit_user_select ON federis_api_key_audit_log
  FOR SELECT
  TO PUBLIC
  USING (
    user_id = current_setting('app.current_user_id', true)
    OR current_setting('app.current_user_role', true) IN ('platform-admin', 'security-admin')
  );

-- Security Events: Only admins can see
CREATE POLICY security_events_admin_select ON federis_security_events
  FOR SELECT
  TO PUBLIC
  USING (
    current_setting('app.current_user_role', true) IN ('platform-admin', 'security-admin')
  );

-- Validation Log: Only admins can see
CREATE POLICY validation_log_admin_select ON federis_validation_log
  FOR SELECT
  TO PUBLIC
  USING (
    current_setting('app.current_user_role', true) IN ('platform-admin', 'security-admin')
  );

-- ============================================================================
-- 6. Helper Functions
-- ============================================================================

-- Get keys due for rotation (for background job)
CREATE OR REPLACE FUNCTION get_keys_due_for_rotation()
RETURNS TABLE (
  key_id TEXT,
  user_id TEXT,
  tenant_id TEXT,
  key_name TEXT,
  key_prefix TEXT,
  rotation_due_at TIMESTAMP WITH TIME ZONE
)
LANGUAGE sql
STABLE
AS $$
  SELECT key_id, user_id, tenant_id, key_name, key_prefix, rotation_due_at
  FROM federis_api_keys
  WHERE status = 'ACTIVE'
    AND rotation_due_at IS NOT NULL
    AND rotation_due_at <= CURRENT_TIMESTAMP
  ORDER BY rotation_due_at ASC;
$$;

COMMENT ON FUNCTION get_keys_due_for_rotation IS 'Get all API keys that are due for rotation';

-- Get key usage statistics
CREATE OR REPLACE FUNCTION get_key_usage_stats(p_user_id TEXT, p_days INTEGER DEFAULT 30)
RETURNS TABLE (
  key_id TEXT,
  key_name TEXT,
  key_prefix TEXT,
  tier TEXT,
  usage_count INTEGER,
  last_used_at TIMESTAMP WITH TIME ZONE,
  days_since_last_use INTEGER,
  total_events INTEGER
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    k.key_id,
    k.key_name,
    k.key_prefix,
    k.tier,
    k.usage_count,
    k.last_used_at,
    CASE
      WHEN k.last_used_at IS NOT NULL
      THEN EXTRACT(DAY FROM (CURRENT_TIMESTAMP - k.last_used_at))::INTEGER
      ELSE NULL
    END AS days_since_last_use,
    COUNT(DISTINCT a.event_id)::INTEGER AS total_events
  FROM federis_api_keys k
  LEFT JOIN federis_api_key_audit_log a
    ON k.key_id = a.key_id
    AND a.event_timestamp >= CURRENT_TIMESTAMP - (p_days || ' days')::INTERVAL
  WHERE k.user_id = p_user_id
  GROUP BY k.key_id, k.key_name, k.key_prefix, k.tier, k.usage_count, k.last_used_at
  ORDER BY k.last_used_at DESC NULLS LAST;
$$;

COMMENT ON FUNCTION get_key_usage_stats IS 'Get usage statistics for user API keys';

-- Get security events summary
CREATE OR REPLACE FUNCTION get_security_events_summary(p_days INTEGER DEFAULT 7)
RETURNS TABLE (
  event_type TEXT,
  event_count BIGINT,
  unique_ips BIGINT,
  latest_event TIMESTAMP WITH TIME ZONE
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    event_type,
    COUNT(*) AS event_count,
    COUNT(DISTINCT ip_address) AS unique_ips,
    MAX(event_timestamp) AS latest_event
  FROM federis_security_events
  WHERE event_timestamp >= CURRENT_TIMESTAMP - (p_days || ' days')::INTERVAL
  GROUP BY event_type
  ORDER BY event_count DESC;
$$;

COMMENT ON FUNCTION get_security_events_summary IS 'Get summary of security events in last N days';

-- ============================================================================
-- 7. Triggers
-- ============================================================================

-- Auto-update updated_at timestamp
CREATE OR REPLACE FUNCTION update_api_key_timestamp()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

-- Note: updated_at column not in schema above, add if needed
-- CREATE TRIGGER trigger_api_keys_updated_at
--   BEFORE UPDATE ON federis_api_keys
--   FOR EACH ROW
--   EXECUTE FUNCTION update_api_key_timestamp();

-- ============================================================================
-- 8. Sample Data (Development Only)
-- ============================================================================

-- Uncomment for dev environment
-- INSERT INTO federis_api_keys (
--   key_id, user_id, tenant_id, key_name, key_prefix, key_hash,
--   tier, status, scopes, expires_at, rotation_due_at
-- ) VALUES (
--   'key_dev_sample_001',
--   'user-analyst-01',
--   'bank-tenant',
--   'Development Key',
--   'sk_standard_',
--   '$2b$10$abcdefghijklmnopqrstuvwxyz', -- Placeholder hash
--   'STANDARD',
--   'ACTIVE',
--   ARRAY['read:models', 'read:deployments'],
--   CURRENT_TIMESTAMP + INTERVAL '90 days',
--   CURRENT_TIMESTAMP + INTERVAL '30 days'
-- ) ON CONFLICT (key_id) DO NOTHING;

-- ============================================================================
-- Migration Complete
-- ============================================================================

-- Verify tables created
DO $$
DECLARE
  v_table_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_table_count
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name IN (
      'federis_api_keys',
      'federis_api_key_audit_log',
      'federis_security_events',
      'federis_validation_log'
    );

  IF v_table_count = 4 THEN
    RAISE NOTICE 'Migration 0022 completed successfully. 4 tables created.';
  ELSE
    RAISE WARNING 'Migration 0022 may be incomplete. Expected 4 tables, found %', v_table_count;
  END IF;
END $$;
