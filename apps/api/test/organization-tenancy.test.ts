import { describe, expect, it } from "vitest";

import { configureDefaultTenantId, defaultTenantId, LOCAL_DEMO_TENANT_ID, systemTenantId } from "../src/domain/defaults.js";
import {
  installationTenant,
  installationTenantIfAny,
  organizationTenantResolver,
  PrincipalTenantRefusedError,
  requirePrincipalTenant,
  resolvePrincipalTenant,
  tenancyFromConfig,
  type Tenancy
} from "../src/infrastructure/organization-tenant.js";

// BDD: bdd-specs/mrmf/organization-tenancy.feature.

const single: Tenancy = {
  mode: "single-organization",
  organizationTenantId: "acme"
};
const multi: Tenancy = { mode: "multi-tenant", organizationTenantId: "acme" };

describe("organisation tenancy", () => {
  it("single-organization: an unclaimed principal acts in the organisation tenant", () => {
    expect(resolvePrincipalTenant(undefined, single)).toEqual({
      ok: true,
      tenantId: "acme"
    });
    expect(resolvePrincipalTenant("  ", single)).toEqual({
      ok: true,
      tenantId: "acme"
    });
    expect(resolvePrincipalTenant("acme", single)).toEqual({
      ok: true,
      tenantId: "acme"
    });
  });

  it("single-organization: a claim naming another tenant is refused (403), never re-homed", () => {
    expect(resolvePrincipalTenant("globex", single)).toMatchObject({
      ok: false,
      refusal: "FOREIGN_TENANT"
    });
    expect(() => requirePrincipalTenant("globex", single)).toThrow(
      PrincipalTenantRefusedError
    );
    try {
      requirePrincipalTenant("globex", single);
    } catch (error) {
      expect((error as PrincipalTenantRefusedError).statusCode).toBe(403);
    }
  });

  it("multi-tenant: the claim is required (401) and kept as is", () => {
    expect(resolvePrincipalTenant(undefined, multi)).toMatchObject({
      ok: false,
      refusal: "TENANT_CLAIM_REQUIRED"
    });
    expect(resolvePrincipalTenant("globex", multi)).toEqual({
      ok: true,
      tenantId: "globex"
    });
  });

  it("catalog models without a tenant are governed in the organisation tenant", () => {
    const of = organizationTenantResolver("acme");
    expect(of({ id: "m" })).toBe("acme");
    expect(of({ id: "m", tenantId: "own" })).toBe("own");
  });

  it("derives the tenancy from config; local-demo falls back to the platform's local tenant", () => {
    expect(
      tenancyFromConfig({
        FEDERIS_TENANCY_MODE: "single-organization",
        FEDERIS_ORGANIZATION_TENANT_ID: "acme",
        FEDERIS_DEPLOYMENT_PROFILE: "on-prem"
      })
    ).toEqual(single);
    expect(
      tenancyFromConfig({
        FEDERIS_TENANCY_MODE: "single-organization",
        FEDERIS_ORGANIZATION_TENANT_ID: undefined,
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo"
      })
    ).toEqual({
      mode: "demo",
      organizationTenantId: "default-system-tenant"
    });
    expect(() =>
      tenancyFromConfig({
        FEDERIS_TENANCY_MODE: "single-organization",
        FEDERIS_ORGANIZATION_TENANT_ID: undefined,
        FEDERIS_DEPLOYMENT_PROFILE: "on-prem"
      })
    ).toThrow();
  });

  it("a local demo without an organisation keeps each principal's own claim", () => {
    const demo = tenancyFromConfig({
      FEDERIS_TENANCY_MODE: "single-organization",
      FEDERIS_ORGANIZATION_TENANT_ID: undefined,
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo"
    });
    expect(resolvePrincipalTenant("tenant-x", demo)).toEqual({ ok: true, tenantId: "tenant-x" });
    expect(resolvePrincipalTenant(undefined, demo)).toEqual({ ok: true, tenantId: "default-system-tenant" });
    // With an organisation configured, local-demo follows the installation's tenancy.
    expect(
      tenancyFromConfig({
        FEDERIS_TENANCY_MODE: "single-organization",
        FEDERIS_ORGANIZATION_TENANT_ID: "acme",
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo"
      })
    ).toEqual(single);
  });

  it("a request without a tenant claim acts in the organisation, never a shared default", () => {
    expect(installationTenant({ FEDERIS_TENANCY_MODE: "single-organization", FEDERIS_ORGANIZATION_TENANT_ID: "acme", FEDERIS_DEPLOYMENT_PROFILE: "on-prem" })).toBe("acme");
    expect(installationTenant({ FEDERIS_TENANCY_MODE: "single-organization", FEDERIS_DEPLOYMENT_PROFILE: "local-demo" })).toBe("default-system-tenant");
    const multi = { FEDERIS_TENANCY_MODE: "multi-tenant" as const, FEDERIS_ORGANIZATION_TENANT_ID: "acme", FEDERIS_DEPLOYMENT_PROFILE: "on-prem" as const };
    expect(() => installationTenant(multi)).toThrow(PrincipalTenantRefusedError);
    expect(installationTenantIfAny(multi)).toBeUndefined();
  });

  it("the pipeline's default tenant is the configured organisation", () => {
    try {
      configureDefaultTenantId(undefined);
      expect(defaultTenantId()).toBe(LOCAL_DEMO_TENANT_ID);
      expect(systemTenantId()).toBe("default-system-tenant");
      configureDefaultTenantId("acme");
      expect(defaultTenantId()).toBe("acme");
      expect(systemTenantId()).toBe("acme");
    } finally {
      configureDefaultTenantId(undefined);
    }
  });
});
