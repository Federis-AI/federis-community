/**
 * Unit coverage for the pre-deploy GPU capability check — closes the gap
 * where a model could be pulled/deployed onto a GPU config that either
 * can't fit it at all (insufficient VRAM across the requested GPU count)
 * or fits with so little headroom that it's effectively unusable at the
 * requested context length. See gpu-capability.ts's own doc comment for
 * the KV-cache heuristic's calibration.
 */
import { describe, expect, it } from "vitest";

import type { K8sClient } from "../src/infrastructure/k8s-client.js";
import { assessGpuCapability, estimateKvCacheGiB } from "../src/infrastructure/gpu-capability.js";

const fakeClient = (nodes: unknown[]): K8sClient =>
  ({ listNode: async () => ({ items: nodes }) }) as unknown as K8sClient;

const gpuNode = (opts: { product: string; memoryMiB?: number; capacity: number; allocatable: number }) => ({
  metadata: {
    name: `node-${opts.product}`,
    labels: {
      "nvidia.com/gpu.product": opts.product,
      ...(opts.memoryMiB ? { "nvidia.com/gpu.memory": String(opts.memoryMiB) } : {})
    }
  },
  status: {
    capacity: { "nvidia.com/gpu": String(opts.capacity) },
    allocatable: { "nvidia.com/gpu": String(opts.allocatable) }
  }
});

describe("estimateKvCacheGiB", () => {
  it("scales linearly with context length for a known param count", () => {
    const at4k = estimateKvCacheGiB(8, 4096);
    const at16k = estimateKvCacheGiB(8, 16384);
    expect(at16k).toBeCloseTo(at4k * 4, 5);
  });

  it("assumes a ~7B model when paramsBillion is unknown, instead of zero", () => {
    expect(estimateKvCacheGiB(undefined, 4096)).toBeCloseTo(estimateKvCacheGiB(7, 4096), 5);
  });
});

describe("assessGpuCapability", () => {
  it("skips the check entirely for the CPU fallback (gpuCount 0)", async () => {
    const result = await assessGpuCapability(fakeClient([]), {
      gpuCount: 0,
      weightsGiB: 999,
      contextLength: 4096
    });
    expect(result).toEqual({ ok: true });
  });

  it("fails open with a warning when the cluster can't be queried", async () => {
    const brokenClient = { listNode: async () => { throw new Error("connection refused"); } } as unknown as K8sClient;
    const result = await assessGpuCapability(brokenClient, { gpuCount: 1, weightsGiB: 8, contextLength: 4096 });
    expect(result.ok).toBe(true);
    expect((result as { warning?: string }).warning).toMatch(/Could not verify GPU capacity/u);
  });

  it("rejects when the cluster doesn't have enough total GPUs", async () => {
    const client = fakeClient([gpuNode({ product: "NVIDIA-A100-80GB", memoryMiB: 81920, capacity: 2, allocatable: 2 })]);
    const result = await assessGpuCapability(client, { gpuCount: 4, weightsGiB: 8, contextLength: 4096 });
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/only has 2 total/u);
  });

  it("warns instead of blocking when no node reports GPU memory", async () => {
    const client = fakeClient([gpuNode({ product: "UNKNOWN", capacity: 1, allocatable: 1 })]);
    const result = await assessGpuCapability(client, { gpuCount: 1, weightsGiB: 8, contextLength: 4096 });
    expect(result.ok).toBe(true);
    expect((result as { warning?: string }).warning).toMatch(/could not be determined/u);
  });

  it("rejects a model that plainly won't fit in available VRAM", async () => {
    // 1x 16GiB GPU asked to hold a 70B fp16 model (~140GiB weights).
    const client = fakeClient([gpuNode({ product: "NVIDIA-T4", memoryMiB: 16384, capacity: 1, allocatable: 1 })]);
    const result = await assessGpuCapability(client, {
      gpuCount: 1,
      weightsGiB: 140,
      paramsBillion: 70,
      contextLength: 4096
    });
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/needs an estimated/u);
    expect((result as { reason: string }).reason).toMatch(/NVIDIA-T4/u);
  });

  it("warns on thin headroom instead of blocking a deploy that does fit", async () => {
    // 8GiB weights + KV cache against a single 10GiB GPU — fits, but tight.
    const client = fakeClient([gpuNode({ product: "NVIDIA-RTX-A4000", memoryMiB: 10240, capacity: 1, allocatable: 1 })]);
    const result = await assessGpuCapability(client, {
      gpuCount: 1,
      weightsGiB: 8,
      paramsBillion: 8,
      contextLength: 16384
    });
    expect(result.ok).toBe(true);
    expect((result as { warning?: string }).warning).toMatch(/little headroom/u);
  });

  it("passes cleanly with no warning when there's ample headroom", async () => {
    const client = fakeClient([gpuNode({ product: "NVIDIA-A100-80GB", memoryMiB: 81920, capacity: 1, allocatable: 1 })]);
    const result = await assessGpuCapability(client, {
      gpuCount: 1,
      weightsGiB: 8,
      paramsBillion: 8,
      contextLength: 4096
    });
    expect(result).toEqual({ ok: true });
  });

  it("picks the best available GPU across nodes of different sizes", async () => {
    const client = fakeClient([
      gpuNode({ product: "NVIDIA-T4", memoryMiB: 16384, capacity: 1, allocatable: 1 }),
      gpuNode({ product: "NVIDIA-A100-80GB", memoryMiB: 81920, capacity: 1, allocatable: 1 })
    ]);
    const result = await assessGpuCapability(client, {
      gpuCount: 1,
      weightsGiB: 40,
      paramsBillion: 40,
      contextLength: 4096
    });
    expect(result.ok).toBe(true);
  });
});
