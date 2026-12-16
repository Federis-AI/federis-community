import type { Tenancy } from "../../src/infrastructure/organization-tenant.js";

// Route-test tenancies: MULTI_TENANT keeps each test principal's own tenant
// claim (tests use per-suite tenants); LOCAL_DEMO_TENANCY is what
// tenancyFromConfig yields for local-demo without an organisation tenant.
export const MULTI_TENANT: Tenancy = {
  mode: "multi-tenant",
  organizationTenantId: "test-organization"
};
export const LOCAL_DEMO_TENANCY: Tenancy = {
  mode: "demo",
  organizationTenantId: "default-system-tenant"
};
