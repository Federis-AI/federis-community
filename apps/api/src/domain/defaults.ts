/**
 * Shared fallback constants for request context resolution.
 *
 * The default tenant is where a principal or record without a tenant of its
 * own belongs: the installation's organisation (FEDERIS_ORGANIZATION_TENANT_ID,
 * set once at startup through configureDefaultTenantId), or, in a local demo
 * without one, LOCAL_DEMO_TENANT_ID — the ACTIVE tenant seeded by migration
 * 0069. DEFAULT_WORKSPACE_ID is backfilled into federis_workspaces
 * (migration 0068).
 */
export const LOCAL_DEMO_TENANT_ID = "federis-bank";
/**
 * The local demo's tenant for audit and governance records written without
 * a tenant claim (and the tenant RLS-scoped work uses there,
 * tenant-unit-of-work.ts). Outside a local demo the organisation tenant is
 * used instead.
 */
export const LOCAL_DEMO_SYSTEM_TENANT_ID = "default-system-tenant";
export const DEFAULT_WORKSPACE_ID = "";

/**
 * Local demo tenants of the chat/workspace and regulated-data paths (also
 * seeded by migration 0069). Outside a local demo the organisation tenant
 * is used instead (organizationTenantOr).
 */
export const LOCAL_DEMO_WORKSPACE_TENANT_ID = "tenant_federis_internal";
export const LOCAL_DEMO_BANK_TENANT_ID = "tenant_bankhq";

let configuredDefaultTenantId: string | undefined;

/** Sets the installation's organisation tenant (startup, from config). */
export const configureDefaultTenantId = (organizationTenantId: string | undefined): void => {
  configuredDefaultTenantId = organizationTenantId?.trim() || undefined;
};

export const defaultTenantId = (): string => configuredDefaultTenantId ?? LOCAL_DEMO_TENANT_ID;

/** Audit and governance records without a tenant claim: the organisation, or the local demo's system tenant. */
export const systemTenantId = (): string => configuredDefaultTenantId ?? LOCAL_DEMO_SYSTEM_TENANT_ID;

/** The organisation tenant, or in a local demo without one the given local tenant. */
export const organizationTenantOr = (localDemoTenantId: string): string => configuredDefaultTenantId ?? localDemoTenantId;
