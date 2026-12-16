import type { FastifyInstance } from "fastify";

import {
  evaluateModelDeploymentEligibility,
  type ModelDeploymentEligibility
} from "../infrastructure/model-governance.js";

export type GovernedModelEligibility = ModelDeploymentEligibility & {
  modelId: string;
};

export const getApprovedModelIds = async (
  app: FastifyInstance
): Promise<Set<string>> => {
  try {
    const catalog = await app.platform.adminRegistry.getModelCatalog();
    const approved = catalog.models
      .filter((model) => evaluateModelDeploymentEligibility(model).eligible)
      .map((model) => model.id);

    if (approved.length > 0) {
      return new Set(approved);
    }

    app.log.warn(
      "Model governance catalog returned no deployable models; no model routes will be exposed."
    );
  } catch (error) {
    app.log.warn(
      { err: error },
      "Model governance catalog unavailable; no model routes will be exposed."
    );
  }

  return new Set();
};

export const getModelEligibility = async (
  app: FastifyInstance,
  modelId: string
): Promise<GovernedModelEligibility> => {
  try {
    const catalog = await app.platform.adminRegistry.getModelCatalog();
    const model = catalog.models.find((entry) => entry.id === modelId);

    if (!model) {
      return {
        modelId,
        eligible: false,
        reasons: ["Model is not registered in the governed model ledger."],
        governanceState: "NOT_APPROVED",
        deploymentState: "UNKNOWN",
        operationalHealthState: "UNKNOWN"
      };
    }

    return {
      modelId,
      ...evaluateModelDeploymentEligibility(model)
    };
  } catch (error) {
    app.log.warn({ err: error, modelId }, "Model eligibility check failed.");
    return {
      modelId,
      eligible: false,
      reasons: ["Model governance catalog is unavailable."],
      governanceState: "NOT_APPROVED",
      deploymentState: "UNKNOWN",
      operationalHealthState: "UNKNOWN"
    };
  }
};

export const isApprovedModel = async (
  app: FastifyInstance,
  modelId: string
): Promise<boolean> => (await getModelEligibility(app, modelId)).eligible;

/**
 * FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID, but only while that model is deployable
 * under the governance catalog. A default that was retired or purged is not
 * granted to anyone (it would undo the purge's revocations) and doesn't stop
 * the API from starting.
 */
export const deployableDefaultEmployeeModel = async (app: FastifyInstance): Promise<string | undefined> => {
  const modelId = app.config.FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID;
  if (!modelId) return undefined;
  try {
    const catalog = await app.platform.adminRegistry.getModelCatalog();
    const model = catalog.models.find((entry) => entry.id === modelId);
    return model && evaluateModelDeploymentEligibility(model).eligible ? modelId : undefined;
  } catch {
    // An unreadable catalog grants no default, like an absent model.
    return undefined;
  }
};
