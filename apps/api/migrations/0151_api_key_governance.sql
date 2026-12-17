-- Migration: 0151_api_key_governance.sql
-- Description: API keys move out of the admin registry document into their
--   own table, gain entitlements, can be personal, and are scanned for
--   expiry and disuse.
--
--   * federis_platform_api_keys holds every platform key (issued by an admin)
--     and every personal key (issued by a user for themself). Only a salted
--     scrypt hash of a key is stored (key_hash, salt), the same format the
--     registry document used, so keys migrated below keep working.
--   * Entitlements: allowed_models and allowed_workspace_ids restrict what a
--     key can reach (NULL = not restricted); monthly_limit, the rate limits
--     and expires_at bound how much and how long. Every key-authenticated
--     request is checked against them (middleware/api-key-manager.ts).
--   * A personal key (kind PERSONAL) belongs to one user of one tenant and
--     acts only as that user, so it can never reach more than they can.
--   * federis_api_key_alerts records the scheduled scan's findings: keys near
--     expiry or unused for too long, once per key and condition.
--
--   Row-level security follows federis_control_plane_records (0007): a tenant
--   sees its own keys and platform-wide ones; the registry, a platform-level
--   component, reads all of them as platform-admin.
-- Created: 2026-12-17

-- ============================================================================
-- federis_platform_api_keys
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_platform_api_keys (
  key_id TEXT PRIMARY KEY,
  -- NULL = a platform-wide key, usable by every tenant (PlatformApiKey.tenantId).
  tenant_id TEXT,
  kind TEXT NOT NULL DEFAULT 'PLATFORM' CHECK (kind IN ('PLATFORM', 'PERSONAL')),
  -- The user a PERSONAL key belongs to and acts as.
  owner_user_id TEXT,
  label TEXT NOT NULL DEFAULT '',
  application_id TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  key_prefix TEXT NOT NULL,
  -- scrypt(raw key, salt, 64) as base64url. '' once revoked: it never verifies.
  key_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATION_DUE', 'REVOKED')),
  scopes TEXT[] NOT NULL DEFAULT ARRAY['query:run']::TEXT[],
  allowed_models TEXT[],
  allowed_workspace_ids TEXT[],
  monthly_limit INTEGER NOT NULL DEFAULT 10000 CHECK (monthly_limit >= 0),
  monthly_usage INTEGER NOT NULL DEFAULT 0 CHECK (monthly_usage >= 0),
  rate_limit_rpm INTEGER CHECK (rate_limit_rpm IS NULL OR rate_limit_rpm > 0),
  rate_limit_tokens_per_min INTEGER CHECK (rate_limit_tokens_per_min IS NULL OR rate_limit_tokens_per_min > 0),
  max_concurrent_requests INTEGER CHECK (max_concurrent_requests IS NULL OR max_concurrent_requests > 0),
  is_service_account BOOLEAN NOT NULL DEFAULT FALSE,
  workflow_label TEXT,
  acting_user_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  last_rotated_at TIMESTAMPTZ,
  CONSTRAINT ck_platform_api_keys_personal_owner CHECK (
    kind <> 'PERSONAL' OR (owner_user_id IS NOT NULL AND tenant_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_platform_api_keys_prefix
  ON federis_platform_api_keys(key_prefix);
CREATE INDEX IF NOT EXISTS idx_platform_api_keys_owner
  ON federis_platform_api_keys(tenant_id, owner_user_id)
  WHERE kind = 'PERSONAL';
CREATE INDEX IF NOT EXISTS idx_platform_api_keys_expiry
  ON federis_platform_api_keys(expires_at)
  WHERE status <> 'REVOKED';

ALTER TABLE federis_platform_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_platform_api_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON federis_platform_api_keys;
CREATE POLICY tenant_isolation ON federis_platform_api_keys
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR tenant_id IS NULL
    OR is_platform_admin()
  )
  WITH CHECK (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- ============================================================================
-- federis_api_key_alerts: findings of the scheduled key scan
-- ============================================================================

CREATE TABLE IF NOT EXISTS federis_api_key_alerts (
  alert_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id TEXT NOT NULL REFERENCES federis_platform_api_keys(key_id) ON DELETE CASCADE,
  tenant_id TEXT,
  alert_type TEXT NOT NULL CHECK (alert_type IN ('EXPIRING', 'UNUSED')),
  -- What the alert is about, so one condition alerts once: the expiry time
  -- for EXPIRING, the last use (or creation) for UNUSED.
  alert_key TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_api_key_alerts_once UNIQUE (key_id, alert_type, alert_key)
);

CREATE INDEX IF NOT EXISTS idx_api_key_alerts_tenant
  ON federis_api_key_alerts(tenant_id, created_at DESC);

ALTER TABLE federis_api_key_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE federis_api_key_alerts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON federis_api_key_alerts;
CREATE POLICY tenant_isolation ON federis_api_key_alerts
  FOR ALL
  TO PUBLIC
  USING (
    tenant_id = current_user_tenant_id()
    OR tenant_id IS NULL
    OR is_platform_admin()
  )
  WITH CHECK (
    tenant_id = current_user_tenant_id()
    OR is_platform_admin()
  );

-- ============================================================================
-- Move platform keys out of the registry document
-- ============================================================================

-- Each key's metadata (operations.apiKeys) with its hash
-- (api_key_credentials). A key whose hash is missing was already revoked:
-- it moves with an empty hash, which never verifies.
INSERT INTO federis_platform_api_keys (
  key_id, tenant_id, kind, label, application_id, owner, key_prefix, key_hash, salt,
  status, scopes, monthly_limit, monthly_usage, rate_limit_rpm,
  rate_limit_tokens_per_min, max_concurrent_requests, is_service_account,
  workflow_label, acting_user_id, created_at, updated_at, last_used_at,
  expires_at, last_rotated_at
)
SELECT
  key ->> 'id',
  NULLIF(key ->> 'tenantId', ''),
  'PLATFORM',
  COALESCE(key ->> 'label', ''),
  COALESCE(key ->> 'applicationId', ''),
  COALESCE(key ->> 'owner', ''),
  COALESCE(credential ->> 'keyPrefix', key ->> 'keyPrefix', ''),
  COALESCE(credential ->> 'keyHash', ''),
  COALESCE(credential ->> 'salt', ''),
  CASE WHEN key ->> 'status' IN ('ACTIVE', 'ROTATION_DUE', 'REVOKED') THEN key ->> 'status' ELSE 'REVOKED' END,
  COALESCE(ARRAY(SELECT jsonb_array_elements_text(key -> 'scopes')), ARRAY[]::TEXT[]),
  GREATEST(COALESCE((key ->> 'monthlyLimit')::INTEGER, 0), 0),
  GREATEST(COALESCE((key ->> 'monthlyUsage')::INTEGER, 0), 0),
  NULLIF((key ->> 'rateLimitRpm')::INTEGER, 0),
  NULLIF((key ->> 'rateLimitTokensPerMin')::INTEGER, 0),
  NULLIF((key ->> 'maxConcurrentRequests')::INTEGER, 0),
  COALESCE((key ->> 'isServiceAccount')::BOOLEAN, FALSE),
  key ->> 'workflowLabel',
  key ->> 'actingUserId',
  COALESCE((key ->> 'createdAt')::TIMESTAMPTZ, now()),
  COALESCE((key ->> 'updatedAt')::TIMESTAMPTZ, now()),
  (key ->> 'lastUsedAt')::TIMESTAMPTZ,
  (key ->> 'expiresAt')::TIMESTAMPTZ,
  (key ->> 'lastRotatedAt')::TIMESTAMPTZ
FROM federis_control_plane_records operations
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(operations.payload -> 'apiKeys') = 'array'
       THEN operations.payload -> 'apiKeys' ELSE '[]'::jsonb END
) AS key
LEFT JOIN LATERAL (
  SELECT candidate AS credential
  FROM federis_control_plane_records credentials
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(credentials.payload -> 'credentials') = 'array'
         THEN credentials.payload -> 'credentials' ELSE '[]'::jsonb END
  ) AS candidate
  WHERE credentials.record_key = 'api_key_credentials'
    AND candidate ->> 'kind' = 'platform'
    AND candidate ->> 'keyId' = key ->> 'id'
  LIMIT 1
) AS matched ON TRUE
WHERE operations.record_key = 'operations'
  AND key ->> 'id' IS NOT NULL
ON CONFLICT (key_id) DO NOTHING;

-- The document keeps developer keys only.
UPDATE federis_control_plane_records
SET payload = jsonb_set(payload, '{apiKeys}', '[]'::jsonb),
    version = version + 1,
    updated_at = now()
WHERE record_key = 'operations'
  AND jsonb_typeof(payload -> 'apiKeys') = 'array'
  AND jsonb_array_length(payload -> 'apiKeys') > 0;

UPDATE federis_control_plane_records
SET payload = jsonb_set(
      payload,
      '{credentials}',
      COALESCE(
        (SELECT jsonb_agg(candidate)
         FROM jsonb_array_elements(payload -> 'credentials') AS candidate
         WHERE candidate ->> 'kind' IS DISTINCT FROM 'platform'),
        '[]'::jsonb
      )
    ),
    version = version + 1,
    updated_at = now()
WHERE record_key = 'api_key_credentials'
  AND jsonb_typeof(payload -> 'credentials') = 'array'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(payload -> 'credentials') AS candidate
    WHERE candidate ->> 'kind' = 'platform'
  );

-- ============================================================================
-- Grants for the restricted application role (0071)
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'federis_app') THEN
    GRANT SELECT, INSERT, UPDATE ON federis_platform_api_keys TO federis_app;
    GRANT SELECT, INSERT ON federis_api_key_alerts TO federis_app;
  END IF;
END $$;
