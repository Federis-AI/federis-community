/**
 * FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID is only granted while the model is
 * deployable. A purged or decommissioned default used to stop the API from
 * starting at all (and was re-granted to every user on each directory load,
 * undoing the purge's revocations).
 */
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { deployableDefaultEmployeeModel } from "../src/routes/model-approval.js";

const appWith = (defaultModelId: string | undefined, models: unknown[]) =>
  ({
    config: { FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: defaultModelId },
    platform: { adminRegistry: { getModelCatalog: async () => ({ models }) } },
    log: { warn: () => undefined }
  }) as unknown as FastifyInstance;

describe("deployableDefaultEmployeeModel", () => {
  it("is undefined when no default is configured", async () => {
    expect(await deployableDefaultEmployeeModel(appWith(undefined, []))).toBeUndefined();
  });

  it("is undefined when the configured default was purged from the catalog", async () => {
    expect(await deployableDefaultEmployeeModel(appWith("federis-azure-foundry-grok", []))).toBeUndefined();
  });

  it("is undefined when the configured default is decommissioned", async () => {
    const decommissioned = {
      id: "federis-azure-foundry-grok",
      status: "APPROVED",
      mrmf: { lifecycleState: "DECOMMISSIONED" }
    };
    expect(await deployableDefaultEmployeeModel(appWith("federis-azure-foundry-grok", [decommissioned]))).toBeUndefined();
  });

  it("is undefined when the catalog can't be read, instead of throwing", async () => {
    const app = {
      config: { FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID: "federis-azure-foundry-grok" },
      platform: { adminRegistry: { getModelCatalog: async () => { throw new Error("db down"); } } },
      log: { warn: () => undefined }
    } as unknown as FastifyInstance;
    expect(await deployableDefaultEmployeeModel(app)).toBeUndefined();
  });
});
