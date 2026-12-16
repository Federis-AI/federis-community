-- Migration 0024: HSM Key Management
-- Description: Hardware Security Module integration for data sovereignty
-- Created: 2026-06-14

-- ============================================================================
-- 1. HSM Master Keys Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_hsm_master_keys (
  key_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  hsm_key_label TEXT NOT NULL,
  hsm_slot_id INTEGER NOT NULL,
  key_algorithm TEXT NOT NULL DEFAULT 'AES_256',
  key_purpose TEXT NOT NULL CHECK (key_purpose IN ('KEK', 'SIGNING', 'BACKUP')),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  rotated_at TIMESTAMP WITH TIME ZONE,
  rotation_due_at TIMESTAMP WITH TIME ZONE,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'ROTATING', 'RETIRED', 'COMPROMISED')) DEFAULT 'ACTIVE',
  metadata JSONB DEFAULT '{}',
  CONSTRAINT unique_tenant_purpose UNIQUE (tenant_id, key_purpose)
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_hsm_master_keys_tenant ON federis_hsm_master_keys(tenant_id);
CREATE INDEX IF NOT EXISTS idx_hsm_master_keys_status ON federis_hsm_master_keys(status);
CREATE INDEX IF NOT EXISTS idx_hsm_master_keys_rotation ON federis_hsm_master_keys(rotation_due_at)
  WHERE status = 'ACTIVE' AND rotation_due_at IS NOT NULL;

COMMENT ON TABLE federis_hsm_master_keys IS 'Master Key Encryption Keys (KEKs) stored in HSM partitions';

-- ============================================================================
-- 2. Data Encryption Keys Table (wrapped by HSM KEK)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_encrypted_data_keys (
  dek_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('MODEL', 'EMBEDDING', 'AUDIT_LOG', 'USER_DATA', 'CONFIG', 'BACKUP')),
  resource_id TEXT NOT NULL,
  dek_encrypted BYTEA NOT NULL,
  key_algorithm TEXT NOT NULL DEFAULT 'AES_256_GCM',
  hsm_wrapping_key_id TEXT NOT NULL,
  iv BYTEA,
  auth_tag BYTEA,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TIMESTAMP WITH TIME ZONE,
  usage_count BIGINT DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'ROTATED', 'COMPROMISED')) DEFAULT 'ACTIVE',
  CONSTRAINT fk_wrapping_key FOREIGN KEY (hsm_wrapping_key_id)
    REFERENCES federis_hsm_master_keys(key_id) ON DELETE RESTRICT
);

-- Indexes
CREATE UNIQUE INDEX IF NOT EXISTS idx_dek_tenant_resource ON federis_encrypted_data_keys(tenant_id, resource_type, resource_id)
  WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_dek_wrapping_key ON federis_encrypted_data_keys(hsm_wrapping_key_id);
CREATE INDEX IF NOT EXISTS idx_dek_last_used ON federis_encrypted_data_keys(last_used_at DESC);

COMMENT ON TABLE federis_encrypted_data_keys IS 'Data Encryption Keys wrapped by HSM master keys';

-- ============================================================================
-- 3. HSM Operations Audit Log
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_hsm_operations_log (
  operation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN (
    'GENERATE_KEY', 'WRAP_KEY', 'UNWRAP_KEY', 'SIGN', 'VERIFY',
    'ROTATE_KEY', 'RETIRE_KEY', 'EXPORT_PUBLIC_KEY', 'HSM_LOGIN', 'HSM_LOGOUT'
  )),
  key_id TEXT,
  hsm_slot_id INTEGER NOT NULL,
  success BOOLEAN NOT NULL,
  error_code TEXT,
  error_message TEXT,
  operation_timestamp TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  client_ip INET,
  user_id TEXT,
  user_agent TEXT,
  request_id TEXT,
  duration_ms INTEGER,
  metadata JSONB DEFAULT '{}'
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_hsm_ops_tenant ON federis_hsm_operations_log(tenant_id, operation_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_hsm_ops_type ON federis_hsm_operations_log(operation_type, operation_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_hsm_ops_failed ON federis_hsm_operations_log(operation_timestamp DESC)
  WHERE NOT success;
CREATE INDEX IF NOT EXISTS idx_hsm_ops_key ON federis_hsm_operations_log(key_id, operation_timestamp DESC);

COMMENT ON TABLE federis_hsm_operations_log IS 'Audit log of all HSM cryptographic operations';

-- ============================================================================
-- 4. HSM Configuration Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_hsm_config (
  config_id TEXT PRIMARY KEY,
  hsm_vendor TEXT NOT NULL CHECK (hsm_vendor IN ('thales_luna', 'utimaco', 'aws_cloudhsm', 'azure_hsm', 'softhsm')),
  hsm_model TEXT,
  serial_number TEXT,
  firmware_version TEXT,
  slot_id INTEGER NOT NULL,
  slot_label TEXT,
  partition_label TEXT,
  fips_level TEXT CHECK (fips_level IN ('LEVEL_1', 'LEVEL_2', 'LEVEL_3', 'LEVEL_4')),
  pkcs11_library_path TEXT NOT NULL,
  connection_type TEXT NOT NULL CHECK (connection_type IN ('NETWORK', 'USB', 'PCIE')),
  primary_ip INET,
  backup_ip INET,
  is_primary BOOLEAN DEFAULT TRUE,
  is_active BOOLEAN DEFAULT TRUE,
  last_health_check TIMESTAMP WITH TIME ZONE,
  health_status TEXT CHECK (health_status IN ('HEALTHY', 'DEGRADED', 'OFFLINE', 'TAMPERED')),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  metadata JSONB DEFAULT '{}'
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_hsm_config_active ON federis_hsm_config(is_active, is_primary);
CREATE INDEX IF NOT EXISTS idx_hsm_config_health ON federis_hsm_config(health_status, last_health_check DESC);

COMMENT ON TABLE federis_hsm_config IS 'HSM hardware configuration and health status';

-- ============================================================================
-- 5. Key Rotation History
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_hsm_key_rotation_history (
  rotation_id TEXT PRIMARY KEY,
  old_key_id TEXT NOT NULL,
  new_key_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  rotation_type TEXT NOT NULL CHECK (rotation_type IN ('SCHEDULED', 'EMERGENCY', 'COMPROMISED', 'MANUAL')),
  rotation_reason TEXT,
  started_at TIMESTAMP WITH TIME ZONE NOT NULL,
  completed_at TIMESTAMP WITH TIME ZONE,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED', 'ROLLED_BACK')),
  affected_resources_count INTEGER,
  re_encrypted_count INTEGER DEFAULT 0,
  failed_count INTEGER DEFAULT 0,
  initiated_by TEXT NOT NULL,
  error_details TEXT,
  metadata JSONB DEFAULT '{}'
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_rotation_tenant ON federis_hsm_key_rotation_history(tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_rotation_status ON federis_hsm_key_rotation_history(status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_rotation_old_key ON federis_hsm_key_rotation_history(old_key_id);
CREATE INDEX IF NOT EXISTS idx_rotation_new_key ON federis_hsm_key_rotation_history(new_key_id);

COMMENT ON TABLE federis_hsm_key_rotation_history IS 'History of key rotation operations';

-- ============================================================================
-- 6. Helper Functions
-- ============================================================================

-- Check if HSM is available and healthy
CREATE OR REPLACE FUNCTION is_hsm_available()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT EXISTS(
    SELECT 1 FROM federis_hsm_config
    WHERE is_active = TRUE
      AND health_status = 'HEALTHY'
      AND last_health_check >= CURRENT_TIMESTAMP - INTERVAL '5 minutes'
  );
$$;

COMMENT ON FUNCTION is_hsm_available IS 'Check if any HSM is currently available and healthy';

-- Get active master key for tenant
CREATE OR REPLACE FUNCTION get_active_master_key(p_tenant_id TEXT, p_purpose TEXT DEFAULT 'KEK')
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT key_id
  FROM federis_hsm_master_keys
  WHERE tenant_id = p_tenant_id
    AND key_purpose = p_purpose
    AND status = 'ACTIVE'
  LIMIT 1;
$$;

COMMENT ON FUNCTION get_active_master_key IS 'Get active master key ID for a tenant';

-- Get HSM operation statistics
CREATE OR REPLACE FUNCTION get_hsm_operation_stats(p_tenant_id TEXT, p_hours INTEGER DEFAULT 24)
RETURNS TABLE (
  operation_type TEXT,
  total_operations BIGINT,
  successful_operations BIGINT,
  failed_operations BIGINT,
  avg_duration_ms NUMERIC,
  last_operation_at TIMESTAMP WITH TIME ZONE
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    operation_type,
    COUNT(*) as total_operations,
    COUNT(*) FILTER (WHERE success) as successful_operations,
    COUNT(*) FILTER (WHERE NOT success) as failed_operations,
    AVG(duration_ms) as avg_duration_ms,
    MAX(operation_timestamp) as last_operation_at
  FROM federis_hsm_operations_log
  WHERE tenant_id = p_tenant_id
    AND operation_timestamp >= CURRENT_TIMESTAMP - (p_hours || ' hours')::INTERVAL
  GROUP BY operation_type
  ORDER BY total_operations DESC;
$$;

COMMENT ON FUNCTION get_hsm_operation_stats IS 'Get HSM operation statistics for a tenant';

-- Check for HSM master keys due for rotation
CREATE OR REPLACE FUNCTION get_hsm_keys_due_for_rotation()
RETURNS TABLE (
  key_id TEXT,
  tenant_id TEXT,
  key_purpose TEXT,
  rotation_due_at TIMESTAMP WITH TIME ZONE,
  days_overdue INTEGER
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    key_id,
    tenant_id,
    key_purpose,
    rotation_due_at,
    EXTRACT(DAY FROM CURRENT_TIMESTAMP - rotation_due_at)::INTEGER as days_overdue
  FROM federis_hsm_master_keys
  WHERE status = 'ACTIVE'
    AND rotation_due_at IS NOT NULL
    AND rotation_due_at <= CURRENT_TIMESTAMP
  ORDER BY rotation_due_at ASC;
$$;

COMMENT ON FUNCTION get_hsm_keys_due_for_rotation IS 'List all HSM master keys that are due for rotation';

-- ============================================================================
-- 7. Triggers
-- ============================================================================

-- Update timestamp trigger
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_hsm_config_updated_at ON federis_hsm_config;
CREATE TRIGGER trigger_hsm_config_updated_at
  BEFORE UPDATE ON federis_hsm_config
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- Prevent deletion of active master keys
CREATE OR REPLACE FUNCTION prevent_active_key_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'ACTIVE' THEN
    RAISE EXCEPTION 'Cannot delete active HSM master key. Retire the key first.';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trigger_prevent_active_key_deletion ON federis_hsm_master_keys;
CREATE TRIGGER trigger_prevent_active_key_deletion
  BEFORE DELETE ON federis_hsm_master_keys
  FOR EACH ROW
  EXECUTE FUNCTION prevent_active_key_deletion();

-- ============================================================================
-- 8. Row-Level Security
-- ============================================================================

ALTER TABLE federis_hsm_master_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_encrypted_data_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_hsm_operations_log ENABLE ROW LEVEL SECURITY;

-- Users can see their own tenant's keys
CREATE POLICY hsm_master_keys_tenant_select ON federis_hsm_master_keys
  FOR SELECT
  TO PUBLIC
  USING (
    tenant_id = current_setting('app.current_tenant_id', true)
    OR current_setting('app.current_user_role', true) IN ('platform-admin', 'security-admin')
  );

CREATE POLICY encrypted_data_keys_tenant_select ON federis_encrypted_data_keys
  FOR SELECT
  TO PUBLIC
  USING (
    tenant_id = current_setting('app.current_tenant_id', true)
    OR current_setting('app.current_user_role', true) IN ('platform-admin', 'security-admin')
  );

-- Only platform admins can insert/update keys
CREATE POLICY hsm_master_keys_admin_insert ON federis_hsm_master_keys
  FOR INSERT
  TO PUBLIC
  WITH CHECK (
    current_setting('app.current_user_role', true) IN ('platform-admin', 'security-admin')
  );

CREATE POLICY hsm_master_keys_admin_update ON federis_hsm_master_keys
  FOR UPDATE
  TO PUBLIC
  USING (
    current_setting('app.current_user_role', true) IN ('platform-admin', 'security-admin')
  );

-- Operations log is append-only (no updates or deletes)
CREATE POLICY hsm_operations_log_insert ON federis_hsm_operations_log
  FOR INSERT
  TO PUBLIC
  WITH CHECK (true);

CREATE POLICY hsm_operations_log_select ON federis_hsm_operations_log
  FOR SELECT
  TO PUBLIC
  USING (
    tenant_id = current_setting('app.current_tenant_id', true)
    OR current_setting('app.current_user_role', true) IN ('platform-admin', 'security-admin', 'auditor')
  );

-- ============================================================================
-- 9. Initial Data
-- ============================================================================

-- Insert default HSM configuration (SoftHSM for development)
INSERT INTO federis_hsm_config (
  config_id,
  hsm_vendor,
  hsm_model,
  slot_id,
  slot_label,
  partition_label,
  fips_level,
  pkcs11_library_path,
  connection_type,
  is_primary,
  is_active,
  health_status
) VALUES (
  'hsm-softhsm-dev',
  'softhsm',
  'SoftHSM v2',
  0,
  'federis-dev',
  'dev-partition',
  'LEVEL_1',
  '/usr/lib/softhsm/libsofthsm2.so',
  'NETWORK',
  TRUE,
  FALSE,  -- Disabled by default, enable when HSM is configured
  'OFFLINE'
) ON CONFLICT (config_id) DO NOTHING;

-- ============================================================================
-- Migration Complete
-- ============================================================================

DO $$
BEGIN
  RAISE NOTICE 'Migration 0024 completed successfully. HSM key management tables created.';
  RAISE NOTICE 'Next steps:';
  RAISE NOTICE '  1. Configure HSM connection (update federis_hsm_config)';
  RAISE NOTICE '  2. Run key ceremony to generate master keys';
  RAISE NOTICE '  3. Enable HSM in application config (FEDERIS_HSM_ENABLED=true)';
END $$;
