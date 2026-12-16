import { describe, expect, it, vi } from "vitest";

import { engineStatusFrom, probeModelHealth } from "../src/infrastructure/runtime-engine-health.js";
import type { K8sClient } from "../src/infrastructure/k8s-client.js";

const triton = {
  id: "federis-qwen-vl",
  runtimeTarget: "triton",
  endpointUrl: "http://triton-model-federis-qwen-vl.inference-services.svc.cluster.local:8000/v2/models/federis-qwen-vl"
};
const status = (code: number) => (vi.fn(async () => new Response("", { status: code })) as unknown) as typeof fetch;
const down = (vi.fn(async () => { throw new Error("connect ECONNREFUSED"); }) as unknown) as typeof fetch;
const k8sWith = (deployment: unknown) =>
  ({ readNamespacedDeployment: vi.fn(async () => deployment) }) as unknown as K8sClient & { readNamespacedDeployment: ReturnType<typeof vi.fn> };

describe("probeModelHealth", () => {
  it("checks a Triton model at its own server's /v2/models/<id>/ready", async () => {
    const fetcher = status(200);
    expect((await probeModelHealth(triton, { fetcher })).state).toBe("READY");
    expect((fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe(`${triton.endpointUrl}/ready`);
  });

  it("checks a vLLM model at its server's /health", async () => {
    const fetcher = status(200);
    await probeModelHealth({ id: "m", runtimeTarget: "vllm", endpointUrl: "http://vllm-model-m.inference-services.svc.cluster.local:8000/v1" }, { fetcher });
    expect((fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe("http://vllm-model-m.inference-services.svc.cluster.local:8000/health");
  });

  it("checks an Ollama model at Ollama's /v1/models/<id> — Ollama has no /health", async () => {
    const fetcher = status(200);
    const health = await probeModelHealth({ id: "federis-gemma4-e2b", runtimeTarget: "ollama", endpointUrl: "http://localhost:11434/v1" }, { fetcher });
    expect(health.state).toBe("READY");
    expect((fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe("http://localhost:11434/v1/models/federis-gemma4-e2b");
  });

  it("reports an intentionally scaled-down model as SCALED_DOWN, read from its Deployment", async () => {
    const k8s = k8sWith({ spec: { replicas: 0 }, status: {} });
    expect((await probeModelHealth(triton, { fetcher: down, k8s })).state).toBe("SCALED_DOWN");
    expect(k8s.readNamespacedDeployment).toHaveBeenCalledWith("inference-services", "triton-model-federis-qwen-vl");
  });

  it("reports a model still loading as STARTING and a failing running one as DOWN", async () => {
    expect((await probeModelHealth(triton, { fetcher: down, k8s: k8sWith({ spec: { replicas: 1 }, status: { readyReplicas: 0 } }) })).state).toBe("STARTING");
    const failing = await probeModelHealth(triton, { fetcher: status(503), k8s: k8sWith({ spec: { replicas: 1 }, status: { readyReplicas: 1 } }) });
    expect(failing).toMatchObject({ state: "DOWN", detail: "readiness returned 503" });
  });
});

describe("engineStatusFrom", () => {
  const at = "2026-09-27T00:00:00.000Z";
  it("is VERIFIED when every model that should run is ready — a scaled-down model is not a failure", () => {
    expect(engineStatusFrom([{ state: "READY", checkedAt: at }, { state: "SCALED_DOWN", checkedAt: at }])).toBe("VERIFIED");
  });
  it("is DEGRADED when any model is down, CONFIGURED while nothing is ready yet", () => {
    expect(engineStatusFrom([{ state: "READY", checkedAt: at }, { state: "DOWN", checkedAt: at }])).toBe("DEGRADED");
    expect(engineStatusFrom([{ state: "STARTING", checkedAt: at }, { state: "SCALED_DOWN", checkedAt: at }])).toBe("CONFIGURED");
  });
});
