import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import type { PlatformApiKey } from "@federis/contracts";

/**
 * federis_platform_api_keys (migration 0151): the one store of platform and
 * personal API keys. Only a salted scrypt hash of a key is kept — the same
 * format the admin registry document used, so migrated keys verify.
 *
 * Row-level security: a tenant context sees its own keys and platform-wide
 * ones; the registry (a platform-level component) and the scheduled scan read
 * every key as platform-admin.
 */

export type ApiKeyKindColumn = "PLATFORM" | "PERSONAL";

export type StoredApiKey = PlatformApiKey & {
  kind: ApiKeyKindColumn;
  keyPrefix: string;
};

type Executor = Pick<PoolClient, "query">;

type KeyRow = {
  key_id: string;
  tenant_id: string | null;
  kind: ApiKeyKindColumn;
  owner_user_id: string | null;
  label: string;
  application_id: string;
  owner: string;
  key_prefix: string;
  key_hash: string;
  salt: string;
  status: PlatformApiKey["status"];
  scopes: string[];
  allowed_models: string[] | null;
  allowed_workspace_ids: string[] | null;
  monthly_limit: number;
  monthly_usage: number;
  rate_limit_rpm: number | null;
  rate_limit_tokens_per_min: number | null;
  max_concurrent_requests: number | null;
  is_service_account: boolean;
  workflow_label: string | null;
  acting_user_id: string | null;
  created_at: Date;
  updated_at: Date;
  last_used_at: Date | null;
  expires_at: Date | null;
  last_rotated_at: Date | null;
};

const KEY_COLUMNS = `key_id, tenant_id, kind, owner_user_id, label, application_id, owner,
  key_prefix, key_hash, salt, status, scopes, allowed_models, allowed_workspace_ids,
  monthly_limit, monthly_usage, rate_limit_rpm, rate_limit_tokens_per_min,
  max_concurrent_requests, is_service_account, workflow_label, acting_user_id,
  created_at, updated_at, last_used_at, expires_at, last_rotated_at`;

const iso = (value: Date | null): string | undefined => (value ? value.toISOString() : undefined);

const toKey = (row: KeyRow): StoredApiKey => ({
  id: row.key_id,
  label: row.label,
  keyPrefix: row.key_prefix,
  applicationId: row.application_id,
  owner: row.owner,
  ...(row.tenant_id ? { tenantId: row.tenant_id } : {}),
  status: row.status,
  monthlyLimit: row.monthly_limit,
  monthlyUsage: row.monthly_usage,
  scopes: row.scopes,
  rateLimitRpm: row.rate_limit_rpm,
  rateLimitTokensPerMin: row.rate_limit_tokens_per_min,
  maxConcurrentRequests: row.max_concurrent_requests,
  isServiceAccount: row.is_service_account,
  workflowLabel: row.workflow_label,
  ...(row.acting_user_id ? { actingUserId: row.acting_user_id } : {}),
  allowedModels: row.allowed_models,
  allowedWorkspaceIds: row.allowed_workspace_ids,
  kind: row.kind,
  ...(row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}),
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  ...(row.last_used_at ? { lastUsedAt: iso(row.last_used_at) } : {}),
  ...(row.expires_at ? { expiresAt: iso(row.expires_at) } : {}),
  ...(row.last_rotated_at ? { lastRotatedAt: iso(row.last_rotated_at) } : {})
});

// ---------------------------------------------------------------------------
// Key material
// ---------------------------------------------------------------------------

export const API_KEY_PREFIX_LENGTH = 18;

export const hashApiKey = (rawKey: string, salt: string): string =>
  scryptSync(rawKey, salt, 64).toString("base64url");

export const verifyApiKeyHash = (rawKey: string, salt: string, keyHash: string): boolean => {
  if (!keyHash || !salt) return false;
  const candidate = Buffer.from(hashApiKey(rawKey, salt));
  const expected = Buffer.from(keyHash);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
};

export const issueApiKeyMaterial = (
  label: "platform" | "personal"
): { rawKey: string; keyPrefix: string; salt: string; keyHash: string } => {
  const rawKey = `federis_${label}_${randomBytes(32).toString("base64url")}`;
  const salt = randomBytes(16).toString("base64url");
  return { rawKey, keyPrefix: rawKey.slice(0, API_KEY_PREFIX_LENGTH), salt, keyHash: hashApiKey(rawKey, salt) };
};

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

/** Within the caller's transaction: read and write every key (registry, scan). */
export const enterPlatformKeyContext = async (client: Executor): Promise<void> => {
  await client.query(`select set_config('app.current_user_role', 'platform-admin', true)`);
};

/** Within the caller's transaction: only this tenant's keys (and platform-wide ones). */
export const enterTenantKeyContext = async (client: Executor, tenantId: string): Promise<void> => {
  await client.query(
    `select set_config('app.current_tenant_id', $1, true), set_config('app.current_user_role', 'tenant-user', true)`,
    [tenantId]
  );
};

export const withKeyTransaction = async <T>(
  pool: Pool,
  context: { platform: true } | { tenantId: string },
  work: (client: PoolClient) => Promise<T>
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if ("platform" in context) await enterPlatformKeyContext(client);
    else await enterTenantKeyContext(client, context.tenantId);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

// ---------------------------------------------------------------------------
// Platform keys (the registry's operations.apiKeys)
// ---------------------------------------------------------------------------

export const listPlatformKeys = async (client: Executor): Promise<StoredApiKey[]> => {
  const result = await client.query<KeyRow>(
    `select ${KEY_COLUMNS} from federis_platform_api_keys
     where kind = 'PLATFORM' order by created_at desc, key_id`
  );
  return result.rows.map(toKey);
};

/**
 * Write the registry's view of its platform keys: metadata only. A key's hash
 * is written by saveKeyCredential, never here.
 */
export const syncPlatformKeys = async (client: Executor, keys: PlatformApiKey[]): Promise<void> => {
  for (const key of keys) {
    await client.query(
      `insert into federis_platform_api_keys (
         key_id, tenant_id, kind, label, application_id, owner, key_prefix, key_hash, salt,
         status, scopes, allowed_models, allowed_workspace_ids, monthly_limit, monthly_usage,
         rate_limit_rpm, rate_limit_tokens_per_min, max_concurrent_requests, is_service_account,
         workflow_label, acting_user_id, created_at, updated_at, last_used_at, expires_at, last_rotated_at)
       values ($1, $2, 'PLATFORM', $3, $4, $5, $6, '', '', $7, $8, $9, $10, $11, $12, $13, $14, $15,
               $16, $17, $18, $19, $20, $21, $22, $23)
       on conflict (key_id) do update set
         tenant_id = excluded.tenant_id,
         label = excluded.label,
         application_id = excluded.application_id,
         owner = excluded.owner,
         key_prefix = case when excluded.key_prefix = '' then federis_platform_api_keys.key_prefix else excluded.key_prefix end,
         status = excluded.status,
         scopes = excluded.scopes,
         allowed_models = excluded.allowed_models,
         allowed_workspace_ids = excluded.allowed_workspace_ids,
         monthly_limit = excluded.monthly_limit,
         monthly_usage = excluded.monthly_usage,
         rate_limit_rpm = excluded.rate_limit_rpm,
         rate_limit_tokens_per_min = excluded.rate_limit_tokens_per_min,
         max_concurrent_requests = excluded.max_concurrent_requests,
         is_service_account = excluded.is_service_account,
         workflow_label = excluded.workflow_label,
         acting_user_id = excluded.acting_user_id,
         updated_at = excluded.updated_at,
         last_used_at = excluded.last_used_at,
         expires_at = excluded.expires_at,
         last_rotated_at = excluded.last_rotated_at
       where federis_platform_api_keys.kind = 'PLATFORM'`,
      [
        key.id,
        key.tenantId ?? null,
        key.label,
        key.applicationId,
        key.owner,
        key.keyPrefix ?? "",
        key.status,
        key.scopes,
        key.allowedModels ?? null,
        key.allowedWorkspaceIds ?? null,
        key.monthlyLimit,
        key.monthlyUsage,
        key.rateLimitRpm ?? null,
        key.rateLimitTokensPerMin ?? null,
        key.maxConcurrentRequests ?? null,
        key.isServiceAccount ?? false,
        key.workflowLabel ?? null,
        key.actingUserId ?? null,
        key.createdAt,
        key.updatedAt,
        key.lastUsedAt ?? null,
        key.expiresAt ?? null,
        key.lastRotatedAt ?? null
      ]
    );
  }
};

/** A key's hash (on issue or rotation). Creates the row if its metadata is not written yet. */
export const saveKeyCredential = async (
  client: Executor,
  credential: { keyId: string; keyPrefix: string; keyHash: string; salt: string }
): Promise<void> => {
  await client.query(
    `insert into federis_platform_api_keys (key_id, kind, key_prefix, key_hash, salt)
     values ($1, 'PLATFORM', $2, $3, $4)
     on conflict (key_id) do update set
       key_prefix = excluded.key_prefix, key_hash = excluded.key_hash,
       salt = excluded.salt, updated_at = now()`,
    [credential.keyId, credential.keyPrefix, credential.keyHash, credential.salt]
  );
};

/** Forget a key's hash: it can never authenticate again. */
export const clearKeyCredential = async (client: Executor, keyId: string): Promise<void> => {
  await client.query(
    `update federis_platform_api_keys set key_hash = '', updated_at = now() where key_id = $1`,
    [keyId]
  );
};

/**
 * The key a raw credential belongs to, if any: the candidates sharing its
 * prefix, verified against their hash. Locked for the usage update.
 */
export const findKeyByRawCredential = async (
  client: Executor,
  rawKey: string
): Promise<StoredApiKey | undefined> => {
  const result = await client.query<KeyRow>(
    `select ${KEY_COLUMNS} from federis_platform_api_keys
     where key_prefix = $1 and key_hash <> '' for update`,
    [rawKey.slice(0, API_KEY_PREFIX_LENGTH)]
  );
  const row = result.rows.find((candidate) => verifyApiKeyHash(rawKey, candidate.salt, candidate.key_hash));
  return row ? toKey(row) : undefined;
};

export const recordKeyUse = async (client: Executor, keyId: string): Promise<void> => {
  await client.query(
    `update federis_platform_api_keys
     set monthly_usage = monthly_usage + 1, last_used_at = now()
     where key_id = $1`,
    [keyId]
  );
};

// ---------------------------------------------------------------------------
// Personal keys (/api/my-api-keys)
// ---------------------------------------------------------------------------

export type PersonalKeyInput = {
  label: string;
  scopes: string[];
  monthlyLimit: number;
  allowedModels?: string[] | null;
  allowedWorkspaceIds?: string[] | null;
  expiresAt?: string | null;
};

export const listPersonalKeys = async (
  client: Executor,
  tenantId: string,
  ownerUserId: string
): Promise<StoredApiKey[]> => {
  const result = await client.query<KeyRow>(
    `select ${KEY_COLUMNS} from federis_platform_api_keys
     where kind = 'PERSONAL' and tenant_id = $1 and owner_user_id = $2
     order by created_at desc, key_id`,
    [tenantId, ownerUserId]
  );
  return result.rows.map(toKey);
};

export const createPersonalKey = async (
  client: Executor,
  tenantId: string,
  ownerUserId: string,
  input: PersonalKeyInput
): Promise<{ key: StoredApiKey; rawKey: string }> => {
  const material = issueApiKeyMaterial("personal");
  const keyId = `usr-key-${randomUUID()}`;
  const result = await client.query<KeyRow>(
    `insert into federis_platform_api_keys (
       key_id, tenant_id, kind, owner_user_id, label, application_id, owner, key_prefix,
       key_hash, salt, scopes, allowed_models, allowed_workspace_ids, monthly_limit,
       acting_user_id, expires_at)
     values ($1, $2, 'PERSONAL', $3, $4, 'personal', $3, $5, $6, $7, $8, $9, $10, $11, $3, $12)
     returning ${KEY_COLUMNS}`,
    [
      keyId,
      tenantId,
      ownerUserId,
      input.label,
      material.keyPrefix,
      material.keyHash,
      material.salt,
      input.scopes,
      input.allowedModels ?? null,
      input.allowedWorkspaceIds ?? null,
      input.monthlyLimit,
      input.expiresAt ?? null
    ]
  );
  return { key: toKey(result.rows[0]!), rawKey: material.rawKey };
};

/** Revoke one of the owner's own keys. undefined when it is not theirs. */
export const revokePersonalKey = async (
  client: Executor,
  tenantId: string,
  ownerUserId: string,
  keyId: string
): Promise<StoredApiKey | undefined> => {
  const result = await client.query<KeyRow>(
    `update federis_platform_api_keys
     set status = 'REVOKED', key_hash = '', updated_at = now()
     where key_id = $1 and kind = 'PERSONAL' and tenant_id = $2 and owner_user_id = $3
     returning ${KEY_COLUMNS}`,
    [keyId, tenantId, ownerUserId]
  );
  return result.rows[0] ? toKey(result.rows[0]) : undefined;
};

// ---------------------------------------------------------------------------
// Scheduled scan: keys near expiry or unused
// ---------------------------------------------------------------------------

export type ApiKeyAlert = {
  alertId: string;
  keyId: string;
  tenantId?: string;
  alertType: "EXPIRING" | "UNUSED";
  detail: Record<string, unknown>;
  createdAt: string;
};

export type ApiKeyScanOptions = {
  /** Alert on a key that expires within this many days. */
  expiringWithinDays: number;
  /** Alert on a key not used (or never used since issue) for this many days. */
  unusedForDays: number;
  now?: Date;
};

type AlertRow = {
  alert_id: string;
  key_id: string;
  tenant_id: string | null;
  alert_type: "EXPIRING" | "UNUSED";
  detail: Record<string, unknown>;
  created_at: Date;
};

const toAlert = (row: AlertRow): ApiKeyAlert => ({
  alertId: row.alert_id,
  keyId: row.key_id,
  ...(row.tenant_id ? { tenantId: row.tenant_id } : {}),
  alertType: row.alert_type,
  detail: row.detail,
  createdAt: row.created_at.toISOString()
});

/**
 * Record an alert for every active key that expires soon or has gone unused.
 * Each condition alerts once (the alert key is the expiry, or the last use),
 * so only alerts new to this scan are returned.
 */
export const scanApiKeys = async (pool: Pool, options: ApiKeyScanOptions): Promise<ApiKeyAlert[]> =>
  withKeyTransaction(pool, { platform: true }, async (client) => {
    const now = options.now ?? new Date();
    const expiring = await client.query<AlertRow>(
      `insert into federis_api_key_alerts (key_id, tenant_id, alert_type, alert_key, detail)
       select key_id, tenant_id, 'EXPIRING', expires_at::text,
              jsonb_build_object('expiresAt', expires_at, 'kind', kind, 'label', label,
                                 'ownerUserId', owner_user_id)
       from federis_platform_api_keys
       where status <> 'REVOKED' and key_hash <> ''
         and expires_at is not null
         and expires_at <= $1::timestamptz + make_interval(days => $2)
       on conflict (key_id, alert_type, alert_key) do nothing
       returning alert_id, key_id, tenant_id, alert_type, detail, created_at`,
      [now.toISOString(), options.expiringWithinDays]
    );
    const unused = await client.query<AlertRow>(
      `insert into federis_api_key_alerts (key_id, tenant_id, alert_type, alert_key, detail)
       select key_id, tenant_id, 'UNUSED', coalesce(last_used_at, created_at)::text,
              jsonb_build_object('lastUsedAt', last_used_at, 'createdAt', created_at, 'kind', kind,
                                 'label', label, 'ownerUserId', owner_user_id)
       from federis_platform_api_keys
       where status <> 'REVOKED' and key_hash <> ''
         and coalesce(last_used_at, created_at) <= $1::timestamptz - make_interval(days => $2)
       on conflict (key_id, alert_type, alert_key) do nothing
       returning alert_id, key_id, tenant_id, alert_type, detail, created_at`,
      [now.toISOString(), options.unusedForDays]
    );
    return [...expiring.rows, ...unused.rows].map(toAlert);
  });

export const listApiKeyAlerts = async (
  client: Executor,
  options: { keyIds?: string[]; limit?: number } = {}
): Promise<ApiKeyAlert[]> => {
  const result = await client.query<AlertRow>(
    `select alert_id, key_id, tenant_id, alert_type, detail, created_at
     from federis_api_key_alerts
     where ($1::text[] is null or key_id = any($1::text[]))
     order by created_at desc limit $2`,
    [options.keyIds ?? null, Math.min(options.limit ?? 100, 500)]
  );
  return result.rows.map(toAlert);
};
