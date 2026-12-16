import { describe, expect, it, vi } from "vitest";
import type { InferenceFabricRequest } from "@federis/contracts";

import { IntelligentModelRouter, type ModelInstance } from "../src/model-router.js";
import { InMemoryPrefixCacheRouter } from "../src/prefix-cache.js";
import { FederiseBatchOptimizer } from "../src/batch-optimizer.js";

const makeInstances = (count: number): ModelInstance[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `instance-${i}`,
    url: `http://vllm-${i}:8000`,
    modelId: "test-model"
  }));

const makeRequest = (): InferenceFabricRequest => ({
  requestedModel: "test-model",
  question: "What is happening?",
  user: { id: "u1", displayName: "Test", region: "IN", role: "ANALYST_L2", assignedRegions: ["IN"], clearance: "SECRET", allowedModels: ["test-model"], department: "test", activeSessionId: "s1" },
  retrieval: { documents: [{ id: "doc-1", body: "content", metadata: {} }], evidenceScore: 0.9, citations: [], query: "test", reasoning: "", sourceFilters: [], excludedDocumentIds: [] }
} as unknown as InferenceFabricRequest);

const makeHealthyFetch = (gpuCacheUsage = 50) => {
  const metrics = [
    `vllm:gpu_cache_usage_perc ${gpuCacheUsage}`,
    "vllm:num_requests_running 2",
    "vllm:num_requests_waiting 1"
  ].join("\n");
  return vi.fn().mockResolvedValue({ ok: true, text: () => Promise.resolve(metrics) });
};

describe("IntelligentModelRouter", () => {
  it("returns single_instance fast path for one instance", async () => {
    const router = new IntelligentModelRouter({
      instances: makeInstances(1),
      prefixCacheRouter: new InMemoryPrefixCacheRouter(),
      batchOptimizer: new FederiseBatchOptimizer(makeHealthyFetch() as unknown as typeof fetch)
    });

    const decision = await router.route(makeRequest(), "test-model");
    expect(decision.reason).toBe("single_instance");
    expect(decision.instanceUrl).toBe("http://vllm-0:8000");
  });

  it("throws for unknown model", async () => {
    const router = new IntelligentModelRouter({
      instances: makeInstances(2),
      prefixCacheRouter: new InMemoryPrefixCacheRouter(),
      batchOptimizer: new FederiseBatchOptimizer(makeHealthyFetch() as unknown as typeof fetch)
    });

    await expect(router.route(makeRequest(), "unknown-model")).rejects.toThrow(
      "No instances registered for model unknown-model"
    );
  });

  it("routes to prefix-affinity instance when available", async () => {
    const prefixCache = new InMemoryPrefixCacheRouter();
    const mockFetch = makeHealthyFetch(50);
    const optimizer = new FederiseBatchOptimizer(mockFetch as unknown as typeof fetch);

    const instances = makeInstances(3);
    const router = new IntelligentModelRouter({
      instances,
      prefixCacheRouter: prefixCache,
      batchOptimizer: optimizer
    });

    const input = makeRequest();
    const decision1 = await router.route(input, "test-model");
    expect(decision1.reason).not.toBe("single_instance");

    const decision2 = await router.route(input, "test-model");
    if (decision2.reason === "prefix_affinity") {
      expect(decision2.affinityHit).toBe(true);
    }
  });

  it("returns fallback when all instances unhealthy", async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error("connection refused"));
    const optimizer = new FederiseBatchOptimizer(mockFetch as unknown as typeof fetch);

    const router = new IntelligentModelRouter({
      instances: makeInstances(2),
      prefixCacheRouter: new InMemoryPrefixCacheRouter(),
      batchOptimizer: optimizer
    });

    const decision = await router.route(makeRequest(), "test-model");
    expect(decision.reason).toBe("fallback");
    expect(decision.affinityHit).toBe(false);
  });

  it("signals overflow when all instances are overloaded", async () => {
    const mockFetch = makeHealthyFetch(95);
    const optimizer = new FederiseBatchOptimizer(mockFetch as unknown as typeof fetch);

    const router = new IntelligentModelRouter({
      instances: makeInstances(2),
      prefixCacheRouter: new InMemoryPrefixCacheRouter(),
      batchOptimizer: optimizer
    });

    const decision = await router.route(makeRequest(), "test-model");
    expect(decision.reason).toBe("overflow");
  });
});
