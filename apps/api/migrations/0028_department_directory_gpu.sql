-- Migration 0028: Department Management, Directory Integration & GPU Provisioning
-- Description: Enterprise identity governance and GPU resource management tables
-- Created: 2026-06-29

-- ============================================================================
-- 1. Departments Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_departments (
  dept_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  head_name TEXT NOT NULL,
  parent_dept_id TEXT REFERENCES federis_departments(dept_id),
  cost_center TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'ARCHIVED')),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  metadata JSONB DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_departments_code ON federis_departments(code);
CREATE INDEX IF NOT EXISTS idx_departments_status ON federis_departments(status);
CREATE INDEX IF NOT EXISTS idx_departments_parent ON federis_departments(parent_dept_id);

COMMENT ON TABLE federis_departments IS 'Organizational departments with hierarchy support';

-- ============================================================================
-- 2. Department Quotas Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_department_quotas (
  dept_id TEXT PRIMARY KEY REFERENCES federis_departments(dept_id),
  token_budget_monthly BIGINT NOT NULL DEFAULT 0,
  gpu_mig_slices INTEGER NOT NULL DEFAULT 0,
  gpu_priority_class TEXT NOT NULL DEFAULT 'BEST_EFFORT' CHECK (gpu_priority_class IN ('GUARANTEED', 'BURSTABLE', 'BEST_EFFORT')),
  gpu_burst_limit INTEGER NOT NULL DEFAULT 0,
  gpu_scheduling_weight INTEGER NOT NULL DEFAULT 50 CHECK (gpu_scheduling_weight BETWEEN 1 AND 100),
  gpu_preemption_policy TEXT NOT NULL DEFAULT 'NEVER' CHECK (gpu_preemption_policy IN ('NEVER', 'LOWER_PRIORITY', 'AFTER_GRACE_PERIOD')),
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
  rate_limit_tokens_per_min INTEGER NOT NULL DEFAULT 100000,
  max_concurrent_requests INTEGER NOT NULL DEFAULT 10,
  max_concurrent_users INTEGER NOT NULL DEFAULT 50,
  monthly_gpu_hours_budget NUMERIC(10,2) NOT NULL DEFAULT 0,
  cost_rate_per_hour NUMERIC(10,2) NOT NULL DEFAULT 850.00,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_department_quotas IS 'Resource quotas per department: tokens, GPU, rate limits';

-- ============================================================================
-- 3. Department Usage (rolling consumption tracking)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_department_usage (
  usage_id TEXT PRIMARY KEY,
  dept_id TEXT NOT NULL REFERENCES federis_departments(dept_id),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  tokens_consumed BIGINT NOT NULL DEFAULT 0,
  tokens_budget BIGINT NOT NULL DEFAULT 0,
  gpu_hours_consumed NUMERIC(10,2) NOT NULL DEFAULT 0,
  gpu_hours_budget NUMERIC(10,2) NOT NULL DEFAULT 0,
  active_users INTEGER NOT NULL DEFAULT 0,
  api_calls INTEGER NOT NULL DEFAULT 0,
  ui_sessions INTEGER NOT NULL DEFAULT 0,
  cost_incurred NUMERIC(12,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(dept_id, period_start)
);

CREATE INDEX IF NOT EXISTS idx_dept_usage_period ON federis_department_usage(dept_id, period_start DESC);

COMMENT ON TABLE federis_department_usage IS 'Per-department resource consumption per billing period';

-- ============================================================================
-- 4. Department Audit Log
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_department_audit_log (
  event_id TEXT PRIMARY KEY,
  dept_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN (
    'CREATED', 'UPDATED', 'ARCHIVED', 'SUSPENDED', 'ACTIVATED',
    'QUOTA_UPDATED', 'USER_ADDED', 'USER_REMOVED'
  )),
  details JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dept_audit_dept ON federis_department_audit_log(dept_id, created_at DESC);

-- ============================================================================
-- 5. Directory Connectors Table
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_directory_connectors (
  connector_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('LDAP_V3', 'ACTIVE_DIRECTORY', 'AZURE_AD', 'OKTA', 'GOOGLE_WORKSPACE')),
  connection_url TEXT NOT NULL,
  bind_dn TEXT,
  bind_password_encrypted TEXT,
  base_dn TEXT,
  search_filter TEXT,
  tls_certificate TEXT,
  sync_interval_minutes INTEGER NOT NULL DEFAULT 60,
  auto_provision BOOLEAN NOT NULL DEFAULT FALSE,
  auto_suspend BOOLEAN NOT NULL DEFAULT FALSE,
  domain_allowlist TEXT[] DEFAULT ARRAY[]::TEXT[],
  status TEXT NOT NULL DEFAULT 'DISABLED' CHECK (status IN ('CONNECTED', 'ERROR', 'DISABLED', 'SYNCING')),
  last_sync_at TIMESTAMP WITH TIME ZONE,
  users_synced INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dir_connectors_status ON federis_directory_connectors(status);

COMMENT ON TABLE federis_directory_connectors IS 'Directory service connectors for identity federation (LDAP, AD, SCIM)';

-- ============================================================================
-- 6. SCIM Configuration
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_scim_config (
  config_id TEXT PRIMARY KEY DEFAULT 'default',
  endpoint_url TEXT NOT NULL DEFAULT 'https://platform.federis.example.com/scim/v2',
  bearer_token_hash TEXT NOT NULL,
  bearer_token_prefix TEXT NOT NULL,
  webhook_url TEXT,
  supported_operations TEXT[] DEFAULT ARRAY['CREATE', 'UPDATE', 'DELETE', 'BULK']::TEXT[],
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================================
-- 7. SCIM Clients
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_scim_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  connector_id TEXT REFERENCES federis_directory_connectors(connector_id),
  users_managed INTEGER NOT NULL DEFAULT 0,
  last_request_at TIMESTAMP WITH TIME ZONE,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE', 'ERROR')),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ============================================================================
-- 8. Directory Attribute Mappings
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_directory_attribute_mappings (
  mapping_id TEXT PRIMARY KEY,
  connector_id TEXT REFERENCES federis_directory_connectors(connector_id),
  directory_attribute TEXT NOT NULL,
  platform_field TEXT NOT NULL,
  transform TEXT,
  is_required BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(connector_id, directory_attribute)
);

COMMENT ON TABLE federis_directory_attribute_mappings IS 'Maps directory attributes to platform user fields';

-- ============================================================================
-- 9. Directory Sync Events
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_directory_sync_events (
  event_id TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL REFERENCES federis_directory_connectors(connector_id),
  action TEXT NOT NULL CHECK (action IN (
    'USER_CREATED', 'USER_UPDATED', 'USER_SUSPENDED', 'USER_DELETED',
    'SYNC_STARTED', 'SYNC_COMPLETED', 'SYNC_FAILED',
    'CONNECTION_TEST', 'CONNECTION_ERROR'
  )),
  user_identifier TEXT,
  details JSONB DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('SUCCESS', 'FAILED', 'PENDING')),
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dir_sync_events_connector ON federis_directory_sync_events(connector_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dir_sync_events_action ON federis_directory_sync_events(action, created_at DESC);

-- ============================================================================
-- 10. GPU Quotas (per-department Kubernetes resource quotas)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_gpu_quotas (
  dept_id TEXT PRIMARY KEY,
  dept_code TEXT NOT NULL,
  mig_slices_guaranteed INTEGER NOT NULL DEFAULT 0,
  mig_slices_burst INTEGER NOT NULL DEFAULT 0,
  priority_class TEXT NOT NULL DEFAULT 'BEST_EFFORT' CHECK (priority_class IN ('GUARANTEED', 'BURSTABLE', 'BEST_EFFORT')),
  scheduling_weight INTEGER NOT NULL DEFAULT 50 CHECK (scheduling_weight BETWEEN 1 AND 100),
  preemption_policy TEXT NOT NULL DEFAULT 'NEVER' CHECK (preemption_policy IN ('NEVER', 'LOWER_PRIORITY', 'AFTER_GRACE_PERIOD')),
  monthly_gpu_hours_budget NUMERIC(10,2) NOT NULL DEFAULT 0,
  cost_rate_per_hour NUMERIC(10,2) NOT NULL DEFAULT 850.00,
  k8s_namespace TEXT,
  k8s_resource_quota_name TEXT,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE federis_gpu_quotas IS 'GPU resource quotas synced to Kubernetes ResourceQuota objects';

-- ============================================================================
-- 11. GPU MIG Instances (tracking live MIG partitions)
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_gpu_mig_instances (
  instance_id TEXT PRIMARY KEY,
  node_name TEXT NOT NULL,
  gpu_index INTEGER NOT NULL,
  profile TEXT NOT NULL CHECK (profile IN ('1g.10gb', '2g.20gb', '3g.40gb', '4g.40gb', '7g.80gb')),
  dept_code TEXT NOT NULL,
  priority_class TEXT NOT NULL DEFAULT 'BURSTABLE',
  workload_label TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'IDLE', 'RESERVED', 'TERMINATED')),
  k8s_resource_name TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  terminated_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_gpu_mig_node ON federis_gpu_mig_instances(node_name, status);
CREATE INDEX IF NOT EXISTS idx_gpu_mig_dept ON federis_gpu_mig_instances(dept_code, status);

COMMENT ON TABLE federis_gpu_mig_instances IS 'Active MIG GPU partitions tracked from NVIDIA GPU Operator';

-- ============================================================================
-- 12. GPU Consumption History
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_gpu_consumption (
  record_id TEXT PRIMARY KEY,
  dept_code TEXT NOT NULL,
  user_id TEXT,
  period_date DATE NOT NULL,
  gpu_hours NUMERIC(10,2) NOT NULL DEFAULT 0,
  gpu_model TEXT,
  mig_profile TEXT,
  avg_utilization_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
  peak_concurrent_slices INTEGER NOT NULL DEFAULT 0,
  idle_hours NUMERIC(10,2) NOT NULL DEFAULT 0,
  cost_inr NUMERIC(12,2) NOT NULL DEFAULT 0,
  models_run INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_gpu_consumption_dept ON federis_gpu_consumption(dept_code, period_date DESC);
CREATE INDEX IF NOT EXISTS idx_gpu_consumption_user ON federis_gpu_consumption(user_id, period_date DESC);
CREATE INDEX IF NOT EXISTS idx_gpu_consumption_date ON federis_gpu_consumption(period_date DESC);

COMMENT ON TABLE federis_gpu_consumption IS 'Historical GPU usage per department/user for billing and reporting';

-- ============================================================================
-- 13. GPU Audit Log
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_gpu_audit_log (
  event_id TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN (
    'MIG_CREATED', 'MIG_DESTROYED', 'QUOTA_UPDATED',
    'NAMESPACE_CREATED', 'RESOURCE_QUOTA_APPLIED',
    'CONSUMPTION_RECORDED', 'ALERT_TRIGGERED'
  )),
  dept_code TEXT,
  actor_id TEXT NOT NULL,
  details JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_gpu_audit_dept ON federis_gpu_audit_log(dept_code, created_at DESC);
