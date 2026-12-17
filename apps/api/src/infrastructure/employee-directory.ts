import {
  type OperationsCatalog,
  type PlatformUserAccount,
  type PlatformUserMutation,
  type User,
  UserSchema
} from "@federis/contracts";
import type { Pool, PoolClient } from "pg";

import { defaultTenantId } from "../domain/defaults.js";
import type { AuthPrincipal } from "../domain/ports.js";
import { markInvitationAccepted } from "./user-invitations.js";

const directoryRoles = new Set([
  "ANALYST_L2",
  "COMMANDER_OPS",
  "POLICY_ADMIN",
  "AUDIT_OFFICER",
  "INTELLIGENCE_REVIEWER",
  "RMCB_ADMIN"
]);

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

const displayNameFor = (principal: AuthPrincipal): string => {
  const claims = principal.claims ?? {};
  const candidates = [
    claims.name,
    claims.preferred_username,
    claims.email,
    principal.userId,
    principal.subject
  ];
  return candidates.find(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.trim().length > 0
  )?.trim() ?? principal.subject;
};

const emailFor = (principal: AuthPrincipal): string | null => {
  const value = principal.claims?.email;
  return typeof value === "string" && value.trim().length > 0
    ? value.trim().toLowerCase()
    : null;
};

const emailDomainFor = (email: string | null): string | null => {
  const domain = email?.split("@").at(-1)?.trim().toLowerCase();
  return domain && domain.includes(".") ? domain : null;
};

const configuredMicrosoftDomains = async (
  pool: Pool,
  tenantId: string
): Promise<string[]> => {
  const result = await pool.query(
    `select configuration
       from federis_sso_configurations
      where provider = 'AZURE_AD'
        and enabled = true
        and (tenant_id is null or tenant_id::text = $1)`,
    [tenantId]
  );
  return result.rows.flatMap((row) => {
    const configuration = row.configuration as Record<string, unknown> | null;
    const configured = configuration?.allowedDomains;
    if (Array.isArray(configured)) {
      return configured.filter((value): value is string => typeof value === "string").map((value) => value.toLowerCase());
    }
    const legacy = configuration?.allowedDomain;
    return typeof legacy === "string" ? [legacy.toLowerCase()] : [];
  });
};

const enforceConfiguredMicrosoftDomain = async (
  pool: Pool,
  principal: AuthPrincipal,
  email: string | null
): Promise<void> => {
  if (!principal.tenantId) return;
  const allowedDomains = [...new Set(await configuredMicrosoftDomains(pool, principal.tenantId))];
  if (allowedDomains.length === 0) return;
  const emailDomain = emailDomainFor(email);
  if (!emailDomain || !allowedDomains.includes(emailDomain)) {
    throw new Error("The authenticated Microsoft account is outside the organization's configured email domain.");
  }
};

/**
 * `row.workspace_ids` / `row.allowed_data_domains` are the legacy jsonb
 * columns — write-once at JIT insert and never updated since (confirmed: no
 * UPDATE statement in this file touches either). `federis_user_workspaces`
 * and `federis_user_data_domains` (the real, admin-managed junction tables)
 * are now the source of truth for both; `extraWorkspaceIds`/
 * `extraDataDomainIds` carry what was actually assigned there. Union both
 * sides so a legacy-populated jsonb value (if any tenant ever set one by
 * hand, or a pre-migration grant) isn't silently dropped, while new
 * assignments — made via POST /api/admin/workspaces/:id/users and
 * POST /api/admin/data-domains/:id/users — actually take effect at
 * enforcement time instead of being invisible to policy-engine.ts/admin.ts,
 * which both read straight off `User.workspaceIds`/`User.allowedDataDomains`.
 */
const toUser = (
  row: Record<string, unknown>,
  extraWorkspaceIds?: string[],
  extraDataDomainIds?: string[]
): User => {
  const mergedWorkspaceIds = [
    ...new Set([...asStringArray(row.workspace_ids), ...(extraWorkspaceIds ?? [])])
  ];
  const workspaceIds = mergedWorkspaceIds.length > 0 ? mergedWorkspaceIds : undefined;
  const mergedDataDomainIds = [
    ...new Set([...asStringArray(row.allowed_data_domains), ...(extraDataDomainIds ?? [])])
  ];
  const allowedDataDomains = mergedDataDomainIds.length > 0 ? mergedDataDomainIds : undefined;
  return UserSchema.parse({
    id: row.user_id,
    displayName: row.display_name,
    role: row.role,
    ...(row.tenant_id ? { tenantId: row.tenant_id } : {}),
    ...(row.organization_id ? { organizationId: row.organization_id } : {}),
    ...(workspaceIds ? { workspaceIds } : {}),
    ...(allowedDataDomains ? { allowedDataDomains } : {}),
    region: row.region,
    assignedRegions: asStringArray(row.assigned_regions),
    department: row.department,
    clearance: row.clearance,
    allowedModels: asStringArray(row.allowed_models)
  });
};

/**
 * federis_user_workspaces has row-level security keyed on
 * app.current_tenant_id, so it must be queried on a dedicated client with
 * that session variable set inside an explicit transaction (SET LOCAL only
 * holds for the current transaction — a bare pool.query() with is_local=true
 * would lose it immediately, and a session-level set risks leaking across
 * requests once the connection is returned to the pool).
 */
const loadUserWorkspaceIds = async (
  pool: Pool,
  tenantId: string,
  userId: string
): Promise<string[]> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
    const result = await client.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM federis_user_workspaces WHERE tenant_id = $1 AND user_id = $2",
      [tenantId, userId]
    );
    await client.query("COMMIT");
    return result.rows.map((r) => r.workspace_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

/** Same as loadUserWorkspaceIds but batched across every tenant present in
 * a bulk-loaded row set, for loadEmployeeDirectoryUsers. */
const loadWorkspaceAssignmentsByTenant = async (
  pool: Pool,
  rows: Record<string, unknown>[]
): Promise<Map<string, string[]>> => {
  const userIdsByTenant = new Map<string, string[]>();
  for (const row of rows) {
    const tenantId = row.tenant_id as string | null;
    const userId = row.user_id as string;
    if (!tenantId) continue;
    const list = userIdsByTenant.get(tenantId) ?? [];
    list.push(userId);
    userIdsByTenant.set(tenantId, list);
  }

  const assignments = new Map<string, string[]>();
  for (const [tenantId, userIds] of userIdsByTenant) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query<{ user_id: string; workspace_id: string }>(
        "SELECT user_id, workspace_id FROM federis_user_workspaces WHERE tenant_id = $1 AND user_id = ANY($2::text[])",
        [tenantId, userIds]
      );
      await client.query("COMMIT");
      for (const r of result.rows) {
        const list = assignments.get(r.user_id) ?? [];
        list.push(r.workspace_id);
        assignments.set(r.user_id, list);
      }
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return assignments;
};

/** Same as loadUserWorkspaceIds, for federis_user_data_domains. */
const loadUserDataDomainIds = async (
  pool: Pool,
  tenantId: string,
  userId: string
): Promise<string[]> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
    const result = await client.query<{ domain_id: string }>(
      "SELECT domain_id FROM federis_user_data_domains WHERE tenant_id = $1 AND user_id = $2",
      [tenantId, userId]
    );
    await client.query("COMMIT");
    return result.rows.map((r) => r.domain_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

/** Same as loadWorkspaceAssignmentsByTenant, for federis_user_data_domains. */
const loadDataDomainAssignmentsByTenant = async (
  pool: Pool,
  rows: Record<string, unknown>[]
): Promise<Map<string, string[]>> => {
  const userIdsByTenant = new Map<string, string[]>();
  for (const row of rows) {
    const tenantId = row.tenant_id as string | null;
    const userId = row.user_id as string;
    if (!tenantId) continue;
    const list = userIdsByTenant.get(tenantId) ?? [];
    list.push(userId);
    userIdsByTenant.set(tenantId, list);
  }

  const assignments = new Map<string, string[]>();
  for (const [tenantId, userIds] of userIdsByTenant) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query<{ user_id: string; domain_id: string }>(
        "SELECT user_id, domain_id FROM federis_user_data_domains WHERE tenant_id = $1 AND user_id = ANY($2::text[])",
        [tenantId, userIds]
      );
      await client.query("COMMIT");
      for (const r of result.rows) {
        const list = assignments.get(r.user_id) ?? [];
        list.push(r.domain_id);
        assignments.set(r.user_id, list);
      }
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return assignments;
};

// Columns the directory needs — migration 0114 creates them all.
const EMPLOYEE_DIRECTORY_COLUMNS = ["identity_subject", "identity_issuer", "identity_email", "provisioning_source", "last_authenticated_at"];

export const ensureEmployeeDirectoryTable = async (pool: Pool): Promise<void> => {
  // Migrations own this table (0114). Postgres checks DDL rights even for
  // "if not exists", so when the table is already complete no DDL runs — a
  // restricted app role (0071) can't run any. The DDL below remains for a
  // database where the API itself owns the schema.
  const existing = await pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns where table_schema = current_schema() and table_name = 'federis_employee_ai_users'`
  );
  const columns = new Set(existing.rows.map((row) => row.column_name));
  if (columns.size > 0 && EMPLOYEE_DIRECTORY_COLUMNS.every((column) => columns.has(column))) return;
  await pool.query(`
    create table if not exists federis_employee_ai_users (
      user_id text primary key,
      display_name text not null,
      role text not null check (role in ('ANALYST_L2', 'COMMANDER_OPS', 'POLICY_ADMIN', 'AUDIT_OFFICER', 'INTELLIGENCE_REVIEWER', 'RMCB_ADMIN')),
      tenant_id text,
      organization_id text,
      workspace_ids jsonb not null default '[]'::jsonb,
      allowed_data_domains jsonb not null default '[]'::jsonb,
      region text not null check (region in ('IN', 'US', 'EU', 'GLOBAL')),
      assigned_regions jsonb not null,
      department text not null,
      clearance text not null check (clearance in ('PUBLIC', 'CONFIDENTIAL', 'SECRET', 'TOP_SECRET')),
      allowed_models jsonb not null,
      status text not null default 'ACTIVE' check (status in ('ACTIVE', 'SUSPENDED', 'DEPROVISIONED')),
      provisioned_by text not null,
      provisioned_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      identity_subject text,
      identity_issuer text,
      identity_email text,
      provisioning_source text not null default 'ADMIN',
      last_authenticated_at timestamptz
    )
  `);
  await pool.query("alter table federis_employee_ai_users add column if not exists identity_subject text");
  await pool.query("alter table federis_employee_ai_users add column if not exists identity_issuer text");
  await pool.query("alter table federis_employee_ai_users add column if not exists identity_email text");
  await pool.query("alter table federis_employee_ai_users add column if not exists provisioning_source text not null default 'ADMIN'");
  await pool.query("alter table federis_employee_ai_users add column if not exists last_authenticated_at timestamptz");
  await pool.query("create index if not exists idx_employee_ai_users_status on federis_employee_ai_users(status)");
  await pool.query("create index if not exists idx_employee_ai_users_tenant on federis_employee_ai_users(tenant_id)");
  await pool.query("create unique index if not exists idx_employee_ai_users_identity_subject on federis_employee_ai_users(identity_subject) where identity_subject is not null");
};

export const loadEmployeeDirectoryUsers = async (
  pool: Pool,
  defaultModelId?: string
): Promise<User[]> => {
  await ensureEmployeeDirectoryTable(pool);
  if (defaultModelId) {
    await pool.query(
      `update federis_employee_ai_users
          set allowed_models = case when allowed_models ? $1 then allowed_models else allowed_models || jsonb_build_array($1::text) end,
              updated_at = now()
        where status = 'ACTIVE'`,
      [defaultModelId]
    );
  }
  const result = await pool.query(`select user_id, display_name, role, tenant_id, organization_id,
      workspace_ids, allowed_data_domains, region, assigned_regions, department, clearance, allowed_models
    from federis_employee_ai_users where status = 'ACTIVE' order by user_id`);
  const assignments = await loadWorkspaceAssignmentsByTenant(pool, result.rows);
  const domainAssignments = await loadDataDomainAssignmentsByTenant(pool, result.rows);
  return result.rows.map((row) =>
    toUser(
      row,
      assignments.get(row.user_id as string),
      domainAssignments.get(row.user_id as string)
    )
  );
};

/**
 * Runs `work` as `tenantId`: the tenant-scoped tables (federis_tenants,
 * federis_departments, …) are row-level secured to the session's tenant
 * (current_user_tenant_id() / app.current_tenant_id), and the restricted
 * app role (0071) is bound by it — a statement without the context sees
 * only the default tenant and can't write any other ("tenant is not
 * active", "violates row-level security policy", live). A table owner
 * bypasses RLS, which is why an owner-role deployment never showed it.
 */
const withTenantContext = async <T>(pool: Pool, tenantId: string, work: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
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

const ensureDepartmentQuota = async (
  pool: Pool,
  tenantId: string,
  department: string
): Promise<void> => {
  const code = department.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const departmentId = `dept-jit-${Buffer.from(`${tenantId}:${department}`).toString("hex").slice(0, 24)}`;
  // Quota columns live directly on federis_departments (see migration 0075)
  // — a single insert, so a JIT-created department can never end up
  // without quota values the way the old two-table insert could if the
  // second statement was ever skipped or failed independently.
  await withTenantContext(pool, tenantId, (client) => client.query(
    `insert into federis_departments (
       dept_id, tenant_id, name, code, head_name, status,
       token_budget_monthly, max_concurrent_users,
       gpu_share_percent, gpu_mig_slices, gpu_priority_class, gpu_burst_limit
     )
     values ($1, $2, $3, $4, $5, 'ACTIVE', 10000000, 50, 0, 0, 'BEST_EFFORT', 0)
     on conflict (tenant_id, code) do nothing`,
    [departmentId, tenantId, department, code, "Federis directory provisioning"]
  ));
};

/**
 * Thrown when a JWT's tenant_id claim does not correspond to a real, ACTIVE
 * row in federis_tenants. Callers should map this to a 403 (the credential
 * itself verified fine — this is a tenant-membership problem, not an auth
 * failure).
 */
export class UnverifiedTenantError extends Error {
  constructor(tenantId: string) {
    super(`Tenant "${tenantId}" is not a known ACTIVE tenant.`);
    this.name = "UnverifiedTenantError";
  }
}

/**
 * Thrown when a returning employee's federis_employee_ai_users row is
 * SUSPENDED or DEPROVISIONED — i.e. blocked/deleted through the admin
 * console. Without this check, blocking a user only flipped a DB column
 * nobody read; the account could still authenticate and use the platform
 * as normal.
 */
export class AccountDeprovisionedError extends Error {
  constructor(userId: string, status: string) {
    super(`Directory account "${userId}" is ${status}, not ACTIVE.`);
    this.name = "AccountDeprovisionedError";
  }
}

const validateTenantOrThrow = async (
  pool: Pool,
  tenantId: string
): Promise<{ tenantName?: string }> => {
  const result = await withTenantContext(pool, tenantId, (client) =>
    client.query<{ status?: string; tenant_name?: string }>("select status, tenant_name from federis_tenants where tenant_id = $1", [tenantId])
  );
  const row = result.rows[0];
  if (!row || row.status !== "ACTIVE") {
    throw new UnverifiedTenantError(tenantId);
  }
  return { tenantName: row.tenant_name };
};

/**
 * Looks up a tenant's display name. Used by resolveEffectivePrincipal to
 * attach a human-readable tenantName to the principal — separate from
 * validateTenantOrThrow's ACTIVE-status enforcement so a lookup here still
 * works under the bypassTenantValidation (local-demo) path, where
 * membership validation is skipped but a real name is still nice to show.
 */
// A PUBLIC (auto-granted) model reaches every active directory account in
// the tenant — the employee directory is where real (federated) users live
// when FEDERIS_BOOTSTRAP_DATA_MODE=external, not the operations record's
// seed accounts. No tenant means every active account. Returns how many
// accounts gained the model.
export const grantModelToDirectoryUsers = async (
  pool: Pool,
  modelId: string,
  tenantId?: string
): Promise<number> => {
  await ensureEmployeeDirectoryTable(pool);
  const result = await pool.query(
    `update federis_employee_ai_users
        set allowed_models = allowed_models || jsonb_build_array($1::text), updated_at = now()
      where status = 'ACTIVE' and not (allowed_models ? $1) and ($2::text is null or tenant_id = $2)`,
    [modelId, tenantId ?? null]
  );
  return result.rowCount ?? 0;
};

/** Takes a purged model out of every directory user's allowed models; returns how many lost it. */
export const revokeModelFromDirectoryUsers = async (pool: Pool, modelId: string): Promise<number> => {
  await ensureEmployeeDirectoryTable(pool);
  const result = await pool.query(
    `update federis_employee_ai_users
        set allowed_models = allowed_models - $1::text, updated_at = now()
      where allowed_models ? $1`,
    [modelId]
  );
  return result.rowCount ?? 0;
};

/**
 * How the tenant's people are shown: each id's directory display name, else
 * its sign-in email. Ids outside the tenant, or not in the directory, are
 * left out (the caller shows them as they are).
 */
export const directoryDisplayNames = async (
  pool: Pool,
  tenantId: string,
  userIds: readonly string[]
): Promise<Array<{ id: string; displayName: string }>> => {
  if (userIds.length === 0) return [];
  const result = await pool.query<{ user_id: string; display_name: string | null; identity_email: string | null }>(
    `select user_id, display_name, identity_email
       from federis_employee_ai_users
      where tenant_id = $1 and user_id = any($2::text[])`,
    [tenantId, [...userIds]]
  );
  return result.rows.flatMap((row) => {
    const displayName = row.display_name?.trim() || row.identity_email?.trim();
    return displayName ? [{ id: row.user_id, displayName }] : [];
  });
};

/** Most people one search returns. */
export const DIRECTORY_SEARCH_LIMIT = 10;

/**
 * The tenant's active people whose name, email or user id contains `query`
 * (case-insensitive), for choosing a person by name. Names first, then by
 * name; at most `limit`.
 */
export const searchDirectoryPeople = async (
  pool: Pool,
  tenantId: string,
  query: string,
  limit: number = DIRECTORY_SEARCH_LIMIT
): Promise<Array<{ id: string; displayName: string; email: string | null }>> => {
  // LIKE wildcards in the query are matched literally.
  const pattern = `%${query.trim().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const result = await pool.query<{ user_id: string; display_name: string | null; identity_email: string | null }>(
    `select user_id, display_name, identity_email
       from federis_employee_ai_users
      where tenant_id = $1 and status = 'ACTIVE'
        and (display_name ilike $2 or identity_email ilike $2 or user_id ilike $2)
      order by (display_name ilike $2) desc, lower(coalesce(display_name, identity_email, user_id))
      limit $3`,
    [tenantId, pattern, limit]
  );
  return result.rows.map((row) => ({
    id: row.user_id,
    displayName: row.display_name?.trim() || row.identity_email?.trim() || row.user_id,
    email: row.identity_email?.trim() || null
  }));
};

export const getTenantName = async (pool: Pool, tenantId: string): Promise<string | undefined> => {
  const result = await withTenantContext(pool, tenantId, (client) =>
    client.query<{ tenant_name?: string }>("select tenant_name from federis_tenants where tenant_id = $1", [tenantId])
  );
  return result.rows[0]?.tenant_name;
};

export const provisionAuthenticatedEmployee = async (
  pool: Pool,
  principal: AuthPrincipal,
  defaultModelId?: string,
  bypassTenantValidation = false,
  // PUBLIC (auto-granted) models a first-time account starts with, same as
  // accounts that existed when the model was approved.
  publicModelIds: string[] = []
): Promise<User> => {
  await ensureEmployeeDirectoryTable(pool);
  const email = emailFor(principal);
  await enforceConfiguredMicrosoftDomain(pool, principal, email);

  // Microsoft Entra ID logins get a real tenant_id claim (Keycloak's
  // microsoft-tenant-id-mapper stamps it from the `tid` claim at JIT
  // provisioning, configured in the Keycloak realm).
  // Google has no equivalent claim to source a tenant GUID from, and a
  // native Keycloak username/password account never runs any identity-
  // provider mapper at all — both simply arrive here with no tenant_id
  // claim. Previously this fell back to the literal "default-system-tenant",
  // which has no corresponding federis_tenants row and made
  // validateTenantOrThrow below reject every such login outright (or,
  // under bypassTenantValidation, silently persisted a tenant_id that
  // matched nothing real). Falling back to the same real, seeded
  // defaultTenantId() used everywhere else in the pipeline (query-service,
  // policy-engine, retrieval-engine) means Google and native-Keycloak
  // logins land in a real, working tenant instead of erroring or being
  // orphaned in a nonexistent one — the same practical outcome Microsoft
  // logins get, just via a fixed default rather than a resolved claim.
  const tenantId = principal.tenantId ?? defaultTenantId();
  // Checked before the existing-user lookup so a re-authenticating user
  // whose tenant has since been decommissioned/suspended is also blocked,
  // not just brand-new JIT rows.
  if (!bypassTenantValidation) {
    await validateTenantOrThrow(pool, tenantId);
  }

  const candidateIds = [...new Set([principal.subject, principal.userId, email].filter((value): value is string => Boolean(value)))];
  const existing = await pool.query(
    `select * from federis_employee_ai_users
      where identity_subject = $1
         or ($3::text is not null and lower(identity_email) = lower($3::text))
         or user_id = any($2::text[])
      order by
        case
          when identity_subject = $1 then 0
          when $3::text is not null and lower(identity_email) = lower($3::text) then 1
          when user_id = any($2::text[]) then 2
          else 3
        end,
        case when provisioning_source = 'ADMIN' then 0 else 1 end,
        updated_at desc
      limit 1`,
    [principal.subject, candidateIds, email]
  );

  if (existing.rows[0]) {
    const row = existing.rows[0] as Record<string, unknown>;
    if (row.status !== "ACTIVE") {
      throw new AccountDeprovisionedError(row.user_id as string, row.status as string);
    }
    const syncedRole = directoryRoleFromTokenRoles(principal.roles);
    // Backfills tenant_id when the existing row has none — this is the
    // real gap behind "created via Keycloak but never lands in the right
    // tenant": a row can end up in this table with tenant_id left NULL
    // through paths outside this file entirely (direct SQL, a Keycloak-
    // side admin action, a migration/seed script) — anything that isn't
    // the fresh-INSERT branch below, which is the only place the
    // principal.tenantId ?? DEFAULT_TENANT_ID fallback used to apply. A
    // NULL tenant_id was preserved forever on every subsequent login,
    // since this UPDATE never touched the column at all. coalesce here
    // only ever fills in a missing value — an already-assigned real
    // tenant is never overwritten.
    const effectiveTenantId = (row.tenant_id as string | null) ?? tenantId;
    await pool.query(
      `update federis_employee_ai_users
          set identity_subject = coalesce(identity_subject, $2),
              identity_issuer = coalesce(identity_issuer, $3),
              identity_email = coalesce(identity_email, $4),
              role = coalesce($5, role),
              tenant_id = coalesce(tenant_id, $6),
              last_authenticated_at = now(), updated_at = now()
        where user_id = $1`,
      [row.user_id, principal.subject, principal.issuer ?? null, email, syncedRole ?? null, effectiveTenantId]
    );
    // An invited user's first sign-in accepts their invitation.
    if (row.provisioning_source === "INVITATION" && effectiveTenantId) {
      await markInvitationAccepted(pool, effectiveTenantId, row.user_id as string);
    }
    const assignedWorkspaceIds = await loadUserWorkspaceIds(pool, effectiveTenantId, row.user_id as string);
    const assignedDataDomainIds = await loadUserDataDomainIds(pool, effectiveTenantId, row.user_id as string);
    return toUser(
      {
        ...row,
        tenant_id: effectiveTenantId,
        role: syncedRole ?? row.role,
        identity_subject: principal.subject,
        identity_issuer: principal.issuer ?? null,
        identity_email: email
      },
      assignedWorkspaceIds,
      assignedDataDomainIds
    );
  }

  // department comes from a Keycloak-side default-department mapper when
  // configured (mirroring the tenant_id mapper pattern); realms that haven't
  // configured it yet fall back to the same literal used before this claim
  // existed, so there is no behavior change for them.
  const department = principal.department ?? "Enterprise AI Users";
  await ensureDepartmentQuota(pool, tenantId, department);
  const modelIds = [...new Set([...(defaultModelId ? [defaultModelId] : []), ...publicModelIds])];
  const initialRole = directoryRoleFromTokenRoles(principal.roles) ?? "ANALYST_L2";
  const inserted = await pool.query(
    `insert into federis_employee_ai_users (
       user_id, display_name, role, tenant_id, workspace_ids, allowed_data_domains,
       region, assigned_regions, department, clearance, allowed_models, status,
       provisioned_by, identity_subject, identity_issuer, identity_email,
       provisioning_source, last_authenticated_at
     ) values ($1, $2, $8, $3, '[]'::jsonb, '[]'::jsonb,
       'IN', '["IN"]'::jsonb, $4, 'PUBLIC', $5::jsonb, 'ACTIVE',
       'federated-directory-sync', $1, $6, $7, 'JIT_FEDERATED', now())
     returning *`,
    [principal.subject, displayNameFor(principal), tenantId, department, JSON.stringify(modelIds), principal.issuer ?? null, email, initialRole]
  );
  return toUser(inserted.rows[0]);
};

export const platformRoleForDirectoryRole = (role: string): string => {
  switch (role.trim().toUpperCase()) {
    case "PLATFORM_ADMIN":
    case "POLICY_ADMIN": return "PLATFORM_ADMIN";
    case "ADMIN": return "PLATFORM_ADMIN";
    case "COMMANDER_OPS": return "DEVOPS";
    case "AUDIT_OFFICER": return "AUDITOR";
    // The model validator (RBI MRMF §§29-33), who also reviews the audit trail.
    case "INTELLIGENCE_REVIEWER": return "MODEL_VALIDATOR";
    // RBI MRMF committee decisions; RMCB_MEMBER is the role's former name.
    case "RMCB_ADMIN":
    case "RMCB_MEMBER": return "RMCB_ADMIN";
    default: return "ANALYST_L2";
  }
};

/**
 * The identity provider's realm role for a platform role: its own name,
 * except where the realm carries it under its directory name (the model
 * validator is the realm's intelligence_reviewer).
 */
const IDENTITY_PROVIDER_ROLE_NAMES: Readonly<Record<string, string>> = { MODEL_VALIDATOR: "INTELLIGENCE_REVIEWER" };
export const identityProviderRoleForPlatformRole = (role: string): string =>
  IDENTITY_PROVIDER_ROLE_NAMES[role.trim().toUpperCase()] ?? role;

export const directoryRoleForPlatformRole = (role: string): string => {
  const normalized = role.trim().toUpperCase();
  if (normalized === "PLATFORM_ADMIN" || normalized === "POLICY_ADMIN") return "POLICY_ADMIN";
  if (normalized === "DEVOPS" || normalized === "COMMANDER_OPS") return "COMMANDER_OPS";
  if (normalized === "AUDITOR" || normalized === "COMPLIANCE" || normalized === "AUDIT_OFFICER") return "AUDIT_OFFICER";
  if (["INTELLIGENCE_REVIEWER", "MODEL_VALIDATOR", "INDEPENDENT_VALIDATOR", "RISK_VALIDATOR"].includes(normalized)) return "INTELLIGENCE_REVIEWER";
  if (normalized === "RMCB_ADMIN" || normalized === "RMCB_MEMBER" || normalized === "RMCB") return "RMCB_ADMIN";
  return "ANALYST_L2";
};

/**
 * Derive the Federis directory role a Keycloak token's roles imply, so a
 * platform-admin/policy-admin (etc.) role granted in Keycloak takes effect in
 * Federis on every login, not just at first-time provisioning. Returns
 * undefined when the token carries none of the recognized aliases, so an
 * account managed purely through the Federis admin console (no elevated
 * Keycloak role at all) is left untouched rather than being reset to
 * ANALYST_L2 for lack of a signal either way. Priority (highest wins) covers
 * a token holding multiple aliases at once.
 */
const directoryRoleFromTokenRoles = (roles: string[]): string | undefined => {
  const mapped = new Set(roles.map((role) => directoryRoleForPlatformRole(role)));
  const priority = ["POLICY_ADMIN", "RMCB_ADMIN", "COMMANDER_OPS", "INTELLIGENCE_REVIEWER", "AUDIT_OFFICER"];
  return priority.find((candidate) => mapped.has(candidate));
};

export const directoryAccountsForOperations = async (
  pool: Pool,
  operations: OperationsCatalog,
  // Tenant-scoped just like document sources and departments: a caller
  // with a real tenant only ever sees that tenant's directory accounts.
  // null means a true platform-wide caller (no tenant of their own) and
  // returns every tenant's accounts — the Users console used to always do
  // this unconditionally, letting one tenant's admin list (and, via the
  // mutation routes, block/delete/re-role) every other tenant's users.
  tenantId: string | null = null
): Promise<PlatformUserAccount[]> => {
  await ensureEmployeeDirectoryTable(pool);
  const result = tenantId
    ? await pool.query(
        `select user_id, display_name, identity_email, provisioning_source,
            role, department, status, clearance, allowed_models, provisioned_at, updated_at
            from federis_employee_ai_users where tenant_id = $1 order by display_name, user_id`,
        [tenantId]
      )
    : await pool.query(`select user_id, display_name, identity_email, provisioning_source,
      role, department, status, clearance, allowed_models, provisioned_at, updated_at
      from federis_employee_ai_users order by display_name, user_id`);
  return result.rows.map((row) => {
    const role = platformRoleForDirectoryRole(row.role);
    const roleDefinition = operations.roles.find((candidate) => candidate.name === role);
    return {
      id: row.user_id,
      name: row.display_name,
      ...(row.identity_email ? { identityEmail: row.identity_email } : {}),
      ...(row.provisioning_source ? { provisioningSource: row.provisioning_source } : {}),
      role,
      ...(roleDefinition ? { roleId: roleDefinition.id } : {}),
      department: row.department,
      status: row.status,
      access: [],
      permissions: roleDefinition?.permissions ?? [],
      clearance: row.clearance,
      allowedModels: asStringArray(row.allowed_models),
      createdAt: new Date(row.provisioned_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString()
    };
  });
};

export const mergeDirectoryAccounts = (
  operations: OperationsCatalog,
  directoryAccounts: PlatformUserAccount[]
): OperationsCatalog => ({
  ...operations,
  users: [
    ...directoryAccounts,
    ...operations.users.filter((user) => !directoryAccounts.some((directoryUser) => directoryUser.id === user.id))
  ]
});

export const hasDirectoryAccount = async (pool: Pool, userId: string): Promise<boolean> => {
  await ensureEmployeeDirectoryTable(pool);
  const result = await pool.query("select 1 from federis_employee_ai_users where user_id = $1", [userId]);
  return Boolean(result.rows[0]);
};

// Lets a :userId route confirm a target account belongs to the caller's
// tenant before mutating it — undefined means no such directory account
// exists at all (distinct from null, a platform-wide account with no
// tenant), so callers can tell "not found" from "found, no tenant".
export const directoryAccountTenantId = async (
  pool: Pool,
  userId: string
): Promise<string | null | undefined> => {
  await ensureEmployeeDirectoryTable(pool);
  const result = await pool.query("select tenant_id from federis_employee_ai_users where user_id = $1", [userId]);
  if (!result.rows[0]) return undefined;
  return (result.rows[0].tenant_id as string | null) ?? null;
};

/** The directory role a profile update assigns, or undefined when it changes no role. */
export const directoryRoleForMutation = (mutation: PlatformUserMutation, operations: OperationsCatalog): string | undefined => {
  if (mutation.action !== "update_profile") return undefined;
  let directoryRole: string | undefined;
  if (mutation.roleId) {
    const role = operations.roles.find((candidate) => candidate.id === mutation.roleId);
    if (!role || !role.assignable) throw new Error("The selected Federis role is not assignable.");
    directoryRole = directoryRoleForPlatformRole(role.name);
  } else if (mutation.role) {
    directoryRole = directoryRoleForPlatformRole(mutation.role);
  }
  if (directoryRole && !directoryRoles.has(directoryRole)) throw new Error("The selected Federis role is not supported by the employee directory.");
  return directoryRole;
};

export const mutateDirectoryAccount = async (
  pool: Pool,
  userId: string,
  mutation: PlatformUserMutation,
  operations: OperationsCatalog
): Promise<void> => {
  const existing = await pool.query("select 1 from federis_employee_ai_users where user_id = $1", [userId]);
  if (!existing.rows[0]) throw new Error(`Directory user ${userId} was not found.`);
  if (mutation.action === "suspend" || mutation.action === "activate") {
    await pool.query("update federis_employee_ai_users set status = $2, updated_at = now() where user_id = $1", [userId, mutation.action === "suspend" ? "SUSPENDED" : "ACTIVE"]);
    return;
  }
  if (mutation.action === "update_rate_limit") return;
  if (mutation.action !== "update_profile") return;

  const directoryRole = directoryRoleForMutation(mutation, operations);
  await pool.query(
    `update federis_employee_ai_users set
       display_name = coalesce($2, display_name), role = coalesce($3, role),
       department = coalesce($4, department), clearance = coalesce($5, clearance),
       allowed_models = coalesce($6::jsonb, allowed_models),
       updated_at = now() where user_id = $1`,
    [
      userId,
      mutation.name ?? null,
      directoryRole ?? null,
      mutation.department ?? null,
      mutation.clearance ?? null,
      mutation.allowedModels ? JSON.stringify(mutation.allowedModels) : null
    ]
  );
};

/**
 * "Block" — soft, reversible. Revokes access (resolveEffectivePrincipal
 * should reject a DEPROVISIONED status on next login) but keeps the
 * directory row and audit history intact. Does not touch Keycloak — the
 * account can still authenticate there, it just gets refused on the
 * Federis side.
 */
export const deprovisionDirectoryAccount = async (pool: Pool, userId: string): Promise<void> => {
  const result = await pool.query(
    "update federis_employee_ai_users set status = 'DEPROVISIONED', updated_at = now() where user_id = $1",
    [userId]
  );
  if (result.rowCount === 0) throw new Error(`Directory user ${userId} was not found.`);
};

/**
 * "Delete" — hard, irreversible. Removes the federis_employee_ai_users row
 * entirely and returns identity_subject (the Keycloak internal user id) so
 * the caller can also delete the account from Keycloak itself. Unlike
 * deprovisionDirectoryAccount, there is no record left behind afterward.
 */
// Read-only counterpart of deleteDirectoryAccountCompletely's `returning
// identity_subject` — used by the password-reset route, which needs the
// Keycloak user id (and email, for the username/email password-reuse
// check in validatePasswordStrength) WITHOUT deleting anything.
export const directoryAccountIdentity = async (
  pool: Pool,
  userId: string
): Promise<{ identitySubject: string | null; identityEmail: string | null } | undefined> => {
  const result = await pool.query<{ identity_subject: string | null; identity_email: string | null }>(
    "select identity_subject, identity_email from federis_employee_ai_users where user_id = $1",
    [userId]
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return { identitySubject: row.identity_subject, identityEmail: row.identity_email };
};

export const deleteDirectoryAccountCompletely = async (
  pool: Pool,
  userId: string
): Promise<{ identitySubject: string | null }> => {
  const result = await pool.query<{ identity_subject: string | null }>(
    "delete from federis_employee_ai_users where user_id = $1 returning identity_subject",
    [userId]
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Directory user ${userId} was not found.`);
  return { identitySubject: row.identity_subject };
};
