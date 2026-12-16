import { describe, expect, it } from "vitest";

import {
  assessSharedFit,
  GpuScheduler,
  InMemoryGpuModeStore,
  KEDA_PAUSED_REPLICAS,
  loadEtaSeconds,
  residentFromDeployment,
  type GpuResident
} from "../src/infrastructure/gpu-scheduling.js";
import type { K8sClient } from "../src/infrastructure/k8s-client.js";

// A one-GPU cluster in memory: a Deployment's pod exists (and is ready)
// while it has replicas, so "wait for the old model's GPU memory to be
// freed" and "wait until the new one is ready" are observable.
const NAMESPACE = "inference-services";
const NODE = "gpu-node-1";

type FakeDeployment = { name: string; replicas: number; gpuMemoryGiB?: number; modelId: string; hostMemory?: string };

const fakeCluster = (deployments: FakeDeployment[], cardMiB = 23_028, allocatableMemory = "16166932Ki") => {
  const events: string[] = [];
  const paused = new Map<string, string>();
  const byName = new Map(deployments.map((deployment) => [deployment.name, { ...deployment }]));
  const raw = (deployment: FakeDeployment) => ({
    metadata: {
      name: deployment.name,
      namespace: NAMESPACE,
      annotations: {
        "federis.ai/model-id": deployment.modelId,
        ...(deployment.gpuMemoryGiB !== undefined ? { "federis.ai/gpu-memory-gib": String(deployment.gpuMemoryGiB) } : {})
      }
    },
    spec: {
      replicas: deployment.replicas,
      template: {
        spec: {
          nodeSelector: { "kubernetes.io/hostname": NODE },
          containers: [
            {
              resources: {
                limits: { "nvidia.com/gpu": "1" },
                ...(deployment.hostMemory ? { requests: { memory: deployment.hostMemory } } : {})
              }
            }
          ]
        }
      }
    },
    status: { readyReplicas: deployment.replicas }
  });
  const client = {
    listNode: async () => ({
      items: [
        {
          metadata: { name: NODE, labels: { "nvidia.com/gpu.product": "NVIDIA-A10G", "nvidia.com/gpu.memory": String(cardMiB), "nvidia.com/gpu.count": "1" } },
          status: { capacity: { "nvidia.com/gpu": "3" }, allocatable: { "nvidia.com/gpu": "3", memory: allocatableMemory } }
        }
      ]
    }),
    listNamespacedDeployment: async () => ({ items: [...byName.values()].map(raw) }),
    listNamespacedPod: async (_namespace: string, selector?: string) => {
      const app = selector?.startsWith("app=") ? selector.slice(4) : undefined;
      return {
        items: [...byName.values()]
          .filter((deployment) => deployment.replicas > 0 && (!app || deployment.name === app))
          .map((deployment) => ({ metadata: { labels: { app: deployment.name } }, spec: { nodeName: NODE } }))
      };
    },
    readNamespacedDeployment: async (_namespace: string, name: string) => raw(byName.get(name)!),
    patchNamespacedDeployment: async (_namespace: string, name: string, patch: { spec?: { replicas?: number } }) => {
      const deployment = byName.get(name)!;
      if (patch.spec?.replicas !== undefined) {
        deployment.replicas = patch.spec.replicas;
        events.push(`${name}=${patch.spec.replicas}`);
      }
      return {};
    },
    mergePatchNamespacedCustomObject: async (_g: string, _v: string, _ns: string, _plural: string, name: string, patch: { metadata: { annotations: Record<string, string> } }) => {
      paused.set(name, patch.metadata.annotations[KEDA_PAUSED_REPLICAS]!);
      return {};
    }
  } as unknown as K8sClient;
  return { client, events, paused, deployments: byName };
};

const scheduler = (client: K8sClient, store = new InMemoryGpuModeStore()) =>
  new GpuScheduler({ client, store, defaultMode: "SHARED", namespaces: [NAMESPACE], pollIntervalMs: 1 });

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("residentFromDeployment", () => {
  const CARD = 22.5;
  const gpu = { resources: { limits: { "nvidia.com/gpu": "1" } } };
  const triton = (backend: string, modelConfig: string, annotations: Record<string, string> = {}) => ({
    metadata: { name: "t", annotations },
    spec: {
      replicas: 1,
      template: {
        spec: {
          initContainers: [{ command: ["sh", "-c", `cat > /models/x/1/model_config.json << 'EOF'\n${modelConfig}\nEOF`] }],
          containers: [{ ...gpu, env: [{ name: "FEDERIS_TRITON_BACKEND", value: backend }] }]
        }
      }
    },
    status: { readyReplicas: 1 }
  });
  const vllm = (args: string[]) => ({
    metadata: { name: "v" },
    spec: { replicas: 0, template: { spec: { containers: [{ ...gpu, args: ["--model", "meta-llama/Llama-3.2-1B-Instruct", ...args] }] } } }
  });

  it("counts a vLLM model at what its runtime reserves", () => {
    // Triton vllm backend: its gpu_memory_gib as a share of the card...
    expect(residentFromDeployment(triton("vllm", '{"gpu_memory_gib": 8}'), { cardGiB: CARD })).toMatchObject({ gpuMemoryGiB: 8, budgetSource: "runtime" });
    // ...or, deployed before budgets were recorded, the backend's own 35% default (live: Llama 3.2 1B).
    expect(residentFromDeployment(triton("vllm", '{"max_model_len": 8192}'), { cardGiB: CARD })).toMatchObject({ gpuMemoryGiB: 7.9, budgetSource: "runtime" });
    // Standalone vLLM: its --gpu-memory-utilization, else vLLM's 90%.
    expect(residentFromDeployment(vllm(["--gpu-memory-utilization", "0.30"]), { cardGiB: CARD })).toMatchObject({ gpuMemoryGiB: 6.8, budgetSource: "runtime" });
    expect(residentFromDeployment(vllm([]), { cardGiB: CARD })).toMatchObject({ gpuMemoryGiB: 20.3, budgetSource: "runtime", state: "UNLOADED" });
  });

  it("counts a runtime that reserves nothing up front at its recorded estimate, else unknown", () => {
    expect(
      residentFromDeployment(triton("pytorch_diffusion", "{}", { "federis.ai/gpu-memory-gib": "20.1" }), { cardGiB: CARD })
    ).toMatchObject({ gpuMemoryGiB: 20.1, budgetSource: "annotation", state: "LOADED" });
    expect(residentFromDeployment(triton("pytorch_diffusion", "{}"), { cardGiB: CARD })).toMatchObject({ budgetSource: "unknown" });
  });

  it("isn't a GPU resident without a GPU request", () => {
    expect(residentFromDeployment({ metadata: { name: "cpu" }, spec: { replicas: 1, template: { spec: { containers: [{}] } } } }, {})).toBeUndefined();
  });
});

describe("assessSharedFit", () => {
  const resident = (modelId: string, gpuMemoryGiB?: number): GpuResident => ({
    deployment: modelId,
    namespace: NAMESPACE,
    modelId,
    ...(gpuMemoryGiB !== undefined ? { gpuMemoryGiB } : {}),
    budgetSource: gpuMemoryGiB !== undefined ? "annotation" : "unknown",
    desiredReplicas: 1,
    readyReplicas: 1,
    state: "LOADED"
  });

  it("fits when the budgets add up to at most the card", () => {
    expect(assessSharedFit([resident("llama", 4), resident("qwen-vl", 7)], 22.5, NODE)).toEqual({ ok: true, totalGiB: 11 });
  });

  it("names every model and what it's counted at when they don't", () => {
    const result = assessSharedFit([resident("flux", 20.6), resident("llama", 4)], 22.5, NODE);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/24\.6 GiB.*22\.5 GiB.*flux \(20\.6 GiB\), llama \(4\.0 GiB\)/u);
  });

  it("counts an unknown budget as the whole card (fail closed)", () => {
    expect(assessSharedFit([resident("legacy"), resident("llama", 1)], 22.5, NODE).ok).toBe(false);
  });
});

describe("loadEtaSeconds", () => {
  it("is the last measured load time less what has elapsed, at least 10 s", () => {
    const now = Date.parse("2026-09-28T10:00:00Z");
    expect(loadEtaSeconds({ lastLoadSeconds: 220, loadStartedAt: "2026-09-28T09:59:00Z" }, now)).toBe(160);
    expect(loadEtaSeconds({ lastLoadSeconds: 60, loadStartedAt: "2026-09-28T09:50:00Z" }, now)).toBe(10);
    expect(loadEtaSeconds({}, now)).toBe(180);
  });
});

describe("GpuScheduler", () => {
  it("shared: a model the admin turned off stays off and says so", async () => {
    const cluster = fakeCluster([{ name: "triton-model-llama", replicas: 0, gpuMemoryGiB: 4, modelId: "llama" }]);
    const readiness = await scheduler(cluster.client).ensureModelReady("llama");
    expect(readiness).toMatchObject({ ready: false, reason: "NOT_RUNNING" });
    expect(cluster.events).toEqual([]);
  });

  it("exclusive: a request for an unloaded model switches to it — the loaded one is unloaded first", async () => {
    const cluster = fakeCluster([
      { name: "triton-model-flux", replicas: 1, gpuMemoryGiB: 20.6, modelId: "flux" },
      { name: "triton-model-llama", replicas: 0, gpuMemoryGiB: 4, modelId: "llama" }
    ]);
    const store = new InMemoryGpuModeStore();
    await store.set(NODE, "EXCLUSIVE", "admin");
    const gpu = scheduler(cluster.client, store);

    const readiness = await gpu.ensureModelReady("llama");
    expect(readiness).toMatchObject({ ready: false, reason: "LOADING", modelId: "llama", etaSeconds: 180 });
    await flush();

    expect(cluster.events).toEqual(["triton-model-flux=0", "triton-model-llama=1"]);
    expect(cluster.paused.get("triton-model-flux")).toBe("0");
    expect(cluster.paused.get("triton-model-llama")).toBe("1");
    expect(await gpu.ensureModelReady("llama")).toEqual({ ready: true });
  });

  it("exclusive: concurrent requests start one switch", async () => {
    const cluster = fakeCluster([
      { name: "triton-model-flux", replicas: 1, gpuMemoryGiB: 20.6, modelId: "flux" },
      { name: "triton-model-llama", replicas: 0, gpuMemoryGiB: 4, modelId: "llama" }
    ]);
    const store = new InMemoryGpuModeStore();
    await store.set(NODE, "EXCLUSIVE", "admin");
    const gpu = scheduler(cluster.client, store);

    await Promise.all([gpu.ensureModelReady("llama"), gpu.ensureModelReady("llama"), gpu.ensureModelReady("llama")]);
    await flush();
    expect(cluster.events.filter((event) => event === "triton-model-llama=1")).toHaveLength(1);
  });

  it("shared: starting a model that doesn't fit next to what's running is refused", async () => {
    const cluster = fakeCluster([
      { name: "triton-model-flux", replicas: 1, gpuMemoryGiB: 20.6, modelId: "flux" },
      { name: "triton-model-qwen", replicas: 0, gpuMemoryGiB: 7, modelId: "qwen" }
    ]);
    const result = await scheduler(cluster.client).scaleModel("triton-model-qwen", 1);
    expect(result.ok).toBe(false);
    expect(cluster.events).toEqual([]);
  });

  it("shared: a model that fits the GPU must fit the node's RAM too", async () => {
    // The live node: 15.4 GiB allocatable. Qwen2-VL (9 GiB) + Llama 1B (6 GiB) fits.
    const fits = fakeCluster([
      { name: "triton-model-qwen", replicas: 1, gpuMemoryGiB: 8, modelId: "qwen", hostMemory: "9Gi" },
      { name: "triton-model-llama", replicas: 0, gpuMemoryGiB: 7.9, modelId: "llama", hostMemory: "6Gi" }
    ]);
    expect(await scheduler(fits.client).scaleModel("triton-model-llama", 1)).toEqual({ ok: true });

    const tooBig = fakeCluster([
      { name: "triton-model-qwen", replicas: 1, gpuMemoryGiB: 8, modelId: "qwen", hostMemory: "9Gi" },
      { name: "triton-model-big", replicas: 0, gpuMemoryGiB: 7.9, modelId: "big", hostMemory: "8Gi" }
    ]);
    const refused = await scheduler(tooBig.client).scaleModel("triton-model-big", 1);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toMatch(/17\.0 GiB of host RAM.*15\.4 GiB.*qwen \(9\.0 GiB\), big \(8\.0 GiB\)/u);
    expect(tooBig.events).toEqual([]);
  });

  it("counts the memory other pods on the node request — a model that fits beside the GPU models alone can still not fit the node", async () => {
    // Live 2026-10-06: chat3 6 Gi + Guardian 4 Gi running, bge-m3 5 Gi started on a 15.4 GiB node
    // whose system pods (KEDA, device plugin, CoreDNS, model proxy) request ~1.1 GiB: it sat Pending.
    const deployments = [
      { name: "model-factory-chat3", replicas: 1, gpuMemoryGiB: 9.5, modelId: "chat3", hostMemory: "6Gi" },
      { name: "model-factory-guardian", replicas: 1, gpuMemoryGiB: 7.5, modelId: "guardian", hostMemory: "4Gi" },
      { name: "model-factory-bge-m3", replicas: 0, gpuMemoryGiB: 3.9, modelId: "bge-m3", hostMemory: "5Gi" }
    ];
    const pod = (namespace: string, app: string, memory: string, phase = "Running") => ({
      metadata: { namespace, labels: { app } },
      spec: { containers: [{ resources: { requests: { memory } } }] },
      status: { phase }
    });
    const nodePods = [
      pod("inference-services", "model-factory-chat3", "6Gi"),
      pod("inference-services", "model-factory-guardian", "4Gi"),
      pod("keda", "keda-operator", "100Mi"),
      pod("keda", "keda-admission-webhooks", "100Mi"),
      pod("keda", "keda-metrics-apiserver", "100Mi"),
      pod("nvidia-device-plugin", "nfd-master", "128Mi"),
      pod("nvidia-device-plugin", "nfd-gc", "128Mi"),
      pod("nvidia-device-plugin", "nfd-worker", "64Mi"),
      pod("kube-system", "coredns", "70Mi"),
      pod("federis-gpu-site", "model-proxy", "32Mi"),
      pod("kube-system", "helm-install-keda", "32Gi", "Succeeded")
    ];
    const withoutPodRead = fakeCluster(deployments);
    expect(await scheduler(withoutPodRead.client).scaleModel("model-factory-bge-m3", 1)).toEqual({ ok: true });

    const cluster = fakeCluster(deployments);
    const client = { ...cluster.client, listPodsOnNode: async () => ({ items: nodePods }) } as unknown as K8sClient;
    const node = (await scheduler(client).listNodes())[0]!;
    expect(node.otherPodsMemoryGiB).toBeCloseTo(0.71, 2);
    const refused = await scheduler(client).scaleModel("model-factory-bge-m3", 1);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toMatch(/15\.0 GiB of host RAM.*14\.7 GiB left for models/u);
    expect(cluster.events).toEqual([]);
  });

  it("shared mode runs exactly the models the admin chose, if they fit", async () => {
    const cluster = fakeCluster([
      { name: "triton-model-flux", replicas: 1, gpuMemoryGiB: 20.6, modelId: "flux" },
      { name: "triton-model-llama", replicas: 0, gpuMemoryGiB: 4, modelId: "llama" },
      { name: "triton-model-qwen", replicas: 0, gpuMemoryGiB: 7, modelId: "qwen" }
    ]);
    const gpu = scheduler(cluster.client);
    expect((await gpu.setMode(NODE, "SHARED", "admin", { runModels: ["triton-model-flux", "triton-model-llama"] })).ok).toBe(false);
    expect((await gpu.setMode(NODE, "SHARED", "admin", { runModels: ["triton-model-llama", "triton-model-qwen"] })).ok).toBe(true);
    expect(Object.fromEntries([...cluster.deployments].map(([name, deployment]) => [name, deployment.replicas]))).toEqual({
      "triton-model-flux": 0,
      "triton-model-llama": 1,
      "triton-model-qwen": 1
    });
  });

  it("switching to exclusive keeps the chosen model and unloads the rest, with a warning", async () => {
    const cluster = fakeCluster([
      { name: "triton-model-llama", replicas: 1, gpuMemoryGiB: 4, modelId: "llama" },
      { name: "triton-model-qwen", replicas: 1, gpuMemoryGiB: 7, modelId: "qwen" }
    ]);
    const store = new InMemoryGpuModeStore();
    const result = await scheduler(cluster.client, store).setMode(NODE, "EXCLUSIVE", "admin", { keepLoaded: "triton-model-qwen" });
    expect(result).toMatchObject({ ok: true, warning: expect.stringContaining("switch on every turn") });
    expect(cluster.deployments.get("triton-model-llama")!.replicas).toBe(0);
    expect(cluster.deployments.get("triton-model-qwen")!.replicas).toBe(1);
    expect((await store.list()).get(NODE)).toBe("EXCLUSIVE");
  });

  it("places a new deploy only where it fits: shared counts what's running, exclusive only the model", async () => {
    const cluster = fakeCluster([{ name: "triton-model-flux", replicas: 1, gpuMemoryGiB: 20.6, modelId: "flux" }]);
    const store = new InMemoryGpuModeStore();
    const gpu = scheduler(cluster.client, store);
    expect(await gpu.placeNewModel({ deployment: "triton-model-qwen", gpuMemoryGiB: 7 })).toMatchObject({ ok: false });
    // Redeploying a running model doesn't count it twice.
    expect(await gpu.placeNewModel({ deployment: "triton-model-flux", gpuMemoryGiB: 20.6 })).toMatchObject({ ok: true, nodeName: NODE });
    await store.set(NODE, "EXCLUSIVE", "admin");
    expect(await gpu.placeNewModel({ deployment: "triton-model-qwen", gpuMemoryGiB: 7 })).toMatchObject({ ok: true, mode: "EXCLUSIVE" });
  });
});
