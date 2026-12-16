import { RegionSchema, type Tenant } from "@federis/contracts";

type Region = Tenant["dataResidency"];

/**
 * The region a tenant's document directories live in: the tenant's own data
 * residency, or, for a tenant whose residency is GLOBAL or that is not on
 * record, the region the deployment serves (FEDERIS_TARGET_REGION). It is
 * never the caller's choice.
 */
export const tenantDirectoryRegion = (tenant: Pick<Tenant, "dataResidency"> | null | undefined, deploymentRegion: string): Region => {
  if (tenant && tenant.dataResidency !== "GLOBAL") return tenant.dataResidency;
  const parsed = RegionSchema.safeParse(deploymentRegion);
  return parsed.success && parsed.data !== "GLOBAL" ? parsed.data : "IN";
};
