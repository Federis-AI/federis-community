import { describe, expect, it } from "vitest";

import { checkRuntimeEngineHealth } from "../src/routes/admin.js";

// Inference Providers → model status for GPU-scheduled models: the
// scheduler's state when it has turned a model off or is loading it (a
// runtime like Ollama answers its readiness probe for a model it merely has
// installed); a loaded model is still probed.
const appWith = (state: "LOADED" | "LOADING" | "UNLOADED", mode: "SHARED" | "EXCLUSIVE") => {
  const probed: string[] = [];
  const app = {
    config: { FEDERIS_MODEL_DEPLOYMENT_MODE: "local" },
    gpuScheduler: {
      listNodes: async () => [{ nodeName: "mac", mode, residents: [{ deployment: "d", modelId: "federis-gemma", state }] }]
    },
    platform: {
      integrationFetcher: async (url: string) => {
        probed.push(url);
        return new Response("{}", { status: 200 });
      },
      adminRegistry: {
        getModelCatalog: async () => ({ models: [{ id: "federis-gemma", runtimeTarget: "ollama", endpointUrl: "http://localhost:11434/v1" }] }),
        getOperations: async () => ({ llmProviderProfiles: [{ id: "ollama", status: "VERIFIED", runtimeEngine: "ollama", modelIds: ["federis-gemma"] }] }),
        mutateLlmProviderProfile: async () => undefined
      }
    }
  };
  return { app: app as never, probed };
};

describe("checkRuntimeEngineHealth with a GPU scheduler", () => {
  it("reports a model turned off on a shared GPU as scaled down, without trusting the runtime's probe", async () => {
    const { app, probed } = appWith("UNLOADED", "SHARED");
    expect((await checkRuntimeEngineHealth(app)).get("federis-gemma")).toMatchObject({ state: "SCALED_DOWN" });
    expect(probed).toEqual([]);
  });

  it("reports a loading model as starting", async () => {
    const { app } = appWith("LOADING", "SHARED");
    expect((await checkRuntimeEngineHealth(app)).get("federis-gemma")).toMatchObject({ state: "STARTING" });
  });

  it("probes a loaded model, and an unloaded one on an exclusive GPU (it loads on use)", async () => {
    for (const [state, mode] of [["LOADED", "SHARED"], ["UNLOADED", "EXCLUSIVE"]] as const) {
      const { app, probed } = appWith(state, mode);
      expect((await checkRuntimeEngineHealth(app)).get("federis-gemma")).toMatchObject({ state: "READY" });
      expect(probed.length).toBe(1);
    }
  });
});
