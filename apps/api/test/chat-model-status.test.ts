import { describe, expect, it, vi } from "vitest";

import { ChatModelStatusCache, resolveChatModelStatuses } from "../src/infrastructure/chat-model-status.js";
import type { GpuNodeSchedule, GpuResident } from "../src/infrastructure/gpu-scheduling.js";
import type { ModelHealth } from "../src/infrastructure/runtime-engine-health.js";

const resident = (modelId: string, state: GpuResident["state"], extra: Partial<GpuResident> = {}): GpuResident => ({
  deployment: modelId,
  namespace: "inference-services",
  modelId,
  budgetSource: "runtime",
  desiredReplicas: state === "UNLOADED" ? 0 : 1,
  readyReplicas: state === "LOADED" ? 1 : 0,
  state,
  ...extra
});
const node = (mode: GpuNodeSchedule["mode"], residents: GpuResident[]): GpuNodeSchedule => ({
  nodeName: `gpu-${mode}`,
  product: "NVIDIA-A10G",
  gpuMemoryGiB: 22,
  hostMemoryGiB: 15,
  mode,
  modeSource: "setting",
  residents
});
const probeAnswering = (states: Record<string, ModelHealth["state"]>) =>
  vi.fn(async (model: { id: string }): Promise<ModelHealth> => ({ state: states[model.id] ?? "READY", checkedAt: "now", detail: `${model.id} detail` }));

describe("resolveChatModelStatuses", () => {
  it("reads GPU-scheduled models from the scheduler: loaded, loading, turned off (shared), loads on use (exclusive)", async () => {
    const now = Date.parse("2026-10-06T05:00:00Z");
    const scheduler = {
      listNodes: async () => [
        node("SHARED", [resident("chat3", "LOADED"), resident("chat2", "UNLOADED")]),
        node("EXCLUSIVE", [
          resident("vision", "LOADING", { lastLoadSeconds: 200, loadStartedAt: new Date(now - 50_000).toISOString() }),
          resident("big", "UNLOADED", { lastLoadSeconds: 240 })
        ])
      ]
    };
    const probe = probeAnswering({});
    const statuses = await resolveChatModelStatuses(
      ["chat3", "chat2", "vision", "big"].map((id) => ({ id, runtimeTarget: "vllm", endpointUrl: `http://${id}.inference-services.svc:8000/v1` })),
      { scheduler, providers: [], probe, now: () => now }
    );
    expect(statuses).toEqual({
      chat3: { state: "READY" },
      chat2: { state: "SCALED_DOWN", detail: "Turned off on its GPU by an administrator" },
      vision: { state: "LOADING", etaSeconds: 150, detail: "Loading onto its GPU" },
      big: { state: "LOADS_ON_USE", etaSeconds: 240, detail: "Loads onto its GPU when used" }
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("probes other self-hosted models, and takes an external model's state from its provider", async () => {
    const probe = probeAnswering({ gemma: "SCALED_DOWN", tri: "DOWN", starting: "STARTING" });
    const statuses = await resolveChatModelStatuses(
      [
        { id: "gemma", runtimeTarget: "ollama", endpointUrl: "http://ollama.inference-services.svc:11434/v1" },
        { id: "tri", runtimeTarget: "triton", endpointUrl: "http://triton-model-tri.inference-services.svc:8000/v2/models/tri" },
        { id: "starting", runtimeTarget: "vllm", endpointUrl: "http://starting.inference-services.svc:8000/v1" },
        { id: "gpt", runtimeTarget: "external_openai", endpointUrl: "https://example.openai.azure.com/v1" },
        { id: "claude", runtimeTarget: "external_anthropic", endpointUrl: "https://api.anthropic.com/v1" },
        { id: "kimi", runtimeTarget: "external_openai", endpointUrl: "https://example.services.ai.azure.com/v1" }
      ],
      {
        providers: [
          { status: "DEGRADED", modelIds: ["gpt"] },
          { status: "DISABLED", modelIds: ["claude"] },
          { status: "VERIFIED", modelIds: ["kimi"] },
          // An engine provider's status is derived from these same probes; the probe decides.
          { status: "DEGRADED", modelIds: ["gemma"], runtimeEngine: "ollama" }
        ],
        probe
      }
    );
    expect(statuses).toEqual({
      gemma: { state: "SCALED_DOWN", detail: "gemma detail" },
      tri: { state: "DOWN", detail: "tri detail" },
      starting: { state: "LOADING", detail: "starting detail" },
      gpt: { state: "DEGRADED", detail: "Its provider is degraded" },
      claude: { state: "DOWN", detail: "Its provider is disabled by an administrator" },
      kimi: { state: "READY" }
    });
    expect(probe.mock.calls.map(([model]) => model.id)).toEqual(["gemma", "tri", "starting"]);
  });

  it("still answers when the scheduler can't be read", async () => {
    const statuses = await resolveChatModelStatuses([{ id: "chat3", runtimeTarget: "vllm", endpointUrl: "http://chat3.inference-services.svc:8000/v1" }], {
      scheduler: { listNodes: async () => { throw new Error("tunnel down"); } },
      providers: [],
      probe: probeAnswering({ chat3: "DOWN" })
    });
    expect(statuses.chat3!.state).toBe("DOWN");
  });
});

describe("ChatModelStatusCache", () => {
  it("re-resolves a model only after its entry expires", async () => {
    let now = 0;
    const cache = new ChatModelStatusCache(15_000, () => now);
    const resolve = vi.fn(async (models: Array<{ id: string }>) => Object.fromEntries(models.map((m) => [m.id, { state: "READY" as const }])));
    const a = { id: "a", runtimeTarget: "vllm" };
    const b = { id: "b", runtimeTarget: "vllm" };
    await cache.get([a], resolve);
    now = 10_000;
    expect(await cache.get([a, b], resolve)).toEqual({ a: { state: "READY" }, b: { state: "READY" } });
    expect(resolve.mock.calls.map(([models]) => models.map((m) => m.id))).toEqual([["a"], ["b"]]);
    now = 20_000;
    await cache.get([a, b], resolve);
    expect(resolve.mock.calls.at(-1)![0].map((m) => m.id)).toEqual(["a"]);
  });
});
