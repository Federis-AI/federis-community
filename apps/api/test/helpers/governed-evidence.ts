import type { ModelMrmfMetadata } from "@federis/contracts";
import type { FastifyInstance } from "fastify";

// Validation, monitoring and oversight evidence is recorded only by its
// governed endpoint or job; the generic model edit keeps the stored values
// (keepControlledGovernanceFields). A test that needs a model to already
// carry such evidence records it here, as that process would.
export const recordGovernedEvidence = async (
  app: FastifyInstance,
  modelId: string,
  evidence: Partial<ModelMrmfMetadata>
): Promise<void> => {
  await app.ready();
  const model = (await app.platform.adminRegistry.getModelCatalog()).models.find((entry) => entry.id === modelId);
  if (!model?.mrmf) throw new Error(`recordGovernedEvidence: model ${modelId} has no MRMF record`);
  await app.platform.adminRegistry.upsertModel({ ...model, mrmf: { ...model.mrmf, ...evidence } });
};
