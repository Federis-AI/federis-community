import { describe, expect, it } from "vitest";

import { assessHostMemory, memoryQuantityGiB } from "../src/infrastructure/gpu-capability.js";
import type { K8sClient } from "../src/infrastructure/k8s-client.js";

// The live case: FLUX.2-klein-4B reserved 18 GiB on a GPU node with 15.4 GiB
// allocatable and sat Pending forever. The deploy now refuses up front.
const gpuNode = { metadata: { name: "gpu-1" }, status: { allocatable: { memory: "16166932Ki" }, capacity: { "nvidia.com/gpu": "3" } } };
const cpuNode = { metadata: { name: "cpu-1" }, status: { allocatable: { memory: "64Gi" }, capacity: {} } };
const pod = (name: string, memory: string, nodeName = "gpu-1") => ({
  metadata: { name },
  spec: { nodeName, containers: [{ resources: { requests: { memory } } }] },
  status: { phase: "Running" }
});
const cluster = (pods: unknown[], nodes: unknown[] = [gpuNode, cpuNode]) =>
  ({ listNode: async () => ({ items: nodes }), listNamespacedPod: async () => ({ items: pods }) }) as unknown as K8sClient;

describe("memoryQuantityGiB", () => {
  it("parses Kubernetes quantities", () => {
    expect(memoryQuantityGiB("16166932Ki")).toBeCloseTo(15.42, 2);
    expect(memoryQuantityGiB("9Gi")).toBe(9);
    expect(memoryQuantityGiB("6144Mi")).toBe(6);
    expect(memoryQuantityGiB(undefined)).toBe(0);
  });
});

describe("assessHostMemory", () => {
  const request = { gpuNodesOnly: true, namespace: "inference-services" };

  it("refuses a pod no GPU node can ever hold, with the numbers", async () => {
    const result = await assessHostMemory(cluster([pod("triton-model-qwen-vl-abc", "9Gi")]), { ...request, memoryGiB: 18 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/needs 18 GiB of host RAM, but the most any GPU node has free is 6\.4 GiB \(gpu-1: 15\.4 GiB allocatable\)/u);
  });

  it("allows it once the other model's reservation is gone, and ignores CPU nodes for a GPU deploy", async () => {
    expect((await assessHostMemory(cluster([]), { ...request, memoryGiB: 7 })).ok).toBe(true);
    expect((await assessHostMemory(cluster([]), { ...request, memoryGiB: 20 })).ok).toBe(false);
  });

  it("doesn't count the pod a redeploy replaces", async () => {
    const pods = [pod("triton-model-qwen-vl-abc", "9Gi")];
    expect(
      (await assessHostMemory(cluster(pods), { ...request, memoryGiB: 12, replacingDeployment: "triton-model-qwen-vl" })).ok
    ).toBe(true);
  });

  it("fails open when the cluster can't be queried", async () => {
    const broken = { listNode: async () => { throw new Error("forbidden"); }, listNamespacedPod: async () => ({ items: [] }) } as unknown as K8sClient;
    expect(await assessHostMemory(broken, { ...request, memoryGiB: 99 })).toMatchObject({ ok: true });
  });
});
