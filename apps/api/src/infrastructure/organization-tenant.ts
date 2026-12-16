import type { ApiConfig } from "./config.js";
import { requireTenantId } from "./tenant-unit-of-work.js";

// The installation's organisation tenant (FEDERIS_ORGANIZATION_TENANT_ID).
//
// Federis AI is normally installed once per organisation. In that
// "single-organization" tenancy every principal belongs to the organisation:
// a principal without a tenant claim acts in the organisation tenant, and a
// principal whose claim names a different tenant is refused rather than
// re-homed, so a stray or forged claim can never reach another tenant's rows
// (RLS still scopes every query to the resolved tenant). A "multi-tenant"
// installation requires an explicit tenant claim on every principal; the
// organisation tenant is then only the home of catalog models that carry no
// tenant of their own.

export type TenancyMode = "single-organization" | "multi-tenant";

export type Tenancy = {
  /**
   * "demo": local-demo without a configured organisation — a claim is kept
   * as is and an unclaimed principal acts in the platform's local tenant.
   */
  mode: TenancyMode | "demo";
  organizationTenantId: string;
};

export type PrincipalTenantResolution =
  | { ok: true; tenantId: string }
  | {
      ok: false;
      refusal: "TENANT_CLAIM_REQUIRED" | "FOREIGN_TENANT";
      reason: string;
    };

/**
 * The installation's tenancy: FEDERIS_TENANCY_MODE and the organisation
 * tenant (config validation requires it outside local-demo, where the
 * platform's local tenant applies).
 */
export const tenancyFromConfig = (
  config: Pick<
    ApiConfig,
    | "FEDERIS_TENANCY_MODE"
    | "FEDERIS_ORGANIZATION_TENANT_ID"
    | "FEDERIS_DEPLOYMENT_PROFILE"
  >
): Tenancy => ({
  mode:
    config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo" && !config.FEDERIS_ORGANIZATION_TENANT_ID
      ? "demo"
      : config.FEDERIS_TENANCY_MODE,
  organizationTenantId: requireTenantId(
    config.FEDERIS_ORGANIZATION_TENANT_ID,
    config.FEDERIS_DEPLOYMENT_PROFILE
  )
});

export const resolvePrincipalTenant = (
  claim: string | undefined | null,
  tenancy: Tenancy
): PrincipalTenantResolution => {
  const claimed = claim?.trim();
  if (tenancy.mode === "demo") return { ok: true, tenantId: claimed || tenancy.organizationTenantId };
  if (tenancy.mode === "multi-tenant") {
    return claimed
      ? { ok: true, tenantId: claimed }
      : {
          ok: false,
          refusal: "TENANT_CLAIM_REQUIRED",
          reason: "Tenant and actor context required"
        };
  }
  if (!claimed || claimed === tenancy.organizationTenantId) {
    return { ok: true, tenantId: tenancy.organizationTenantId };
  }
  return {
    ok: false,
    refusal: "FOREIGN_TENANT",
    reason: "The principal's tenant is not this installation's organization"
  };
};

/** A principal refused by resolvePrincipalTenant; statusCode drives the HTTP answer. */
export class PrincipalTenantRefusedError extends Error {
  readonly statusCode: 401 | 403;
  constructor(resolution: Extract<PrincipalTenantResolution, { ok: false }>) {
    super(resolution.reason);
    this.name = "PrincipalTenantRefusedError";
    this.statusCode = resolution.refusal === "FOREIGN_TENANT" ? 403 : 401;
  }
}

export const requirePrincipalTenant = (
  claim: string | undefined | null,
  tenancy: Tenancy
): string => {
  const resolution = resolvePrincipalTenant(claim, tenancy);
  if (!resolution.ok) throw new PrincipalTenantRefusedError(resolution);
  return resolution.tenantId;
};

// The MRMF ledger tenant a catalog model is filed under: its own tenantId,
// otherwise the organisation tenant. The catalog → v2 inventory sync and the
// MRMF monitoring jobs use the same resolver, so their results reference the
// same tenant's model row.
export type OrganizationTenantResolver = (model: object) => string;

export const organizationTenantResolver =
  (organizationTenantId: string): OrganizationTenantResolver =>
  (model) =>
    (model as { tenantId?: string }).tenantId ?? organizationTenantId;

/**
 * The tenant a request without a tenant claim acts in: the organisation
 * tenant of a single-organization installation (the platform's local tenant
 * in a local demo without one). A multi-tenant installation has no such
 * tenant, so an unclaimed request is refused (401) rather than filed under a
 * shared default.
 */
export const installationTenant = (
  config: Partial<Pick<ApiConfig, "FEDERIS_TENANCY_MODE" | "FEDERIS_ORGANIZATION_TENANT_ID" | "FEDERIS_DEPLOYMENT_PROFILE">>
): string => {
  const organizationTenantId = config.FEDERIS_ORGANIZATION_TENANT_ID?.trim();
  const demo = config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo";
  if (config.FEDERIS_TENANCY_MODE !== "multi-tenant" || (demo && !organizationTenantId)) {
    if (organizationTenantId) return organizationTenantId;
    if (demo) return requireTenantId(undefined, "local-demo");
  }
  throw new PrincipalTenantRefusedError({
    ok: false,
    refusal: "TENANT_CLAIM_REQUIRED",
    reason: "Tenant and actor context required"
  });
};

/** installationTenant, or undefined where it would refuse (for callers that answer the refusal themselves). */
export const installationTenantIfAny = (
  config: Parameters<typeof installationTenant>[0]
): string | undefined => {
  try {
    return installationTenant(config);
  } catch (error) {
    if (error instanceof PrincipalTenantRefusedError) return undefined;
    throw error;
  }
};
