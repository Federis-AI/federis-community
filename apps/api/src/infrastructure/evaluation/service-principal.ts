import {
  RegionSchema,
  type ApprovedModelRecord,
  type Role,
  type User
} from "@federis/contracts";

// The identity MRMF's own evaluations (scheduled red-teaming, fairness and
// hallucination assessments) call models as: FEDERIS_MRMF_SERVICE_PRINCIPAL_*
// in FEDERIS_TARGET_REGION.

export type MrmfServicePrincipalConfig = {
  id: string;
  displayName: string;
  role: Role;
  department: string;
  region: string;
};

/**
 * The service principal for one evaluation: allowed exactly the model under
 * test (and any judge model, e.g. the guard model), at the model's own
 * clearance, in the tenant the evaluation runs for — nothing a person could
 * use.
 */
export const mrmfServiceUser = (
  model: Pick<ApprovedModelRecord, "id" | "minClearance">,
  tenantId: string,
  principal: MrmfServicePrincipalConfig,
  judgeModelIds: string[] = []
): User => {
  const region = RegionSchema.parse(principal.region);
  return {
    id: principal.id,
    displayName: principal.displayName,
    role: principal.role,
    tenantId,
    region,
    assignedRegions: [region],
    department: principal.department,
    clearance: model.minClearance,
    allowedModels: [model.id, ...judgeModelIds]
  };
};
