import type { ApprovedModelRecord } from "@federis/contracts";

import { artifactIdentityOf } from "../../src/domain/mrmf/policy/index.js";
import type { AdminRegistry } from "../../src/infrastructure/admin-registry.js";

type PreProductionValidation = NonNullable<NonNullable<ApprovedModelRecord["mrmf"]>["preProductionValidation"]>;

/**
 * The record POST .../governance/pre-production-validation leaves after a
 * passing run, bound to `model`'s artifact — for fixtures whose subject is
 * not the validation flow itself (RBI MRMF §§29-31).
 */
export const passedPreProductionValidation = (
  model: Pick<ApprovedModelRecord, "artifactDigest" | "modelVersionId" | "providerModelId">,
  overrides: Partial<PreProductionValidation> = {}
): PreProductionValidation => ({
  status: "COMPLETED",
  environment: "STAGING",
  endpointUrl: "https://staging.example.test/v1",
  artifactIdentity: artifactIdentityOf(model),
  configHash: "cfg-1",
  validatorId: "val-1",
  validatorName: "Independent Model Validation",
  summary: "Pre-production fairness and hallucination validation",
  startedAt: "2026-10-10T00:00:00.000Z",
  completedAt: "2026-10-10T01:00:00.000Z",
  fairnessStatus: "PASS",
  fairnessScore: 0.95,
  hallucinationStatus: "PASS",
  hallucinationRate: 0.02,
  datasetVersion: "dataset-v1",
  error: null,
  ...overrides
});

/** Records a passing pre-production validation on a catalog model, as the governed endpoint would. */
export const seedPassedPreProductionValidation = async (
  registry: Pick<AdminRegistry, "getModelCatalog" | "upsertModel">,
  modelId: string
): Promise<void> => {
  const model = (await registry.getModelCatalog()).models.find((entry) => entry.id === modelId);
  if (!model?.mrmf) throw new Error(`fixture model ${modelId} not found`);
  await registry.upsertModel({ ...model, mrmf: { ...model.mrmf, preProductionValidation: passedPreProductionValidation(model) } });
};
