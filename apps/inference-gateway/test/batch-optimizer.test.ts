import { describe, expect, it, vi } from "vitest";

import { FederiseBatchOptimizer, type InstanceHealth } from "../src/batch-optimizer.js";

const healthyInstance = (overrides: Partial<InstanceHealth> = {}): InstanceHealth => ({
  instanceId: "i1",
  url: "http://vllm-1:8000",
  gpuCacheUsage: 0.5,
  runningRequests: 3,
  waitingRequests: 1,
  lastCheckedAt: Date.now(),
  healthy: true,
  ...overrides
});

describe("FederiseBatchOptimizer", () => {
  describe("shouldOverflow", () => {
    it("returns true when all instances above threshold", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [
        healthyInstance({ gpuCacheUsage: 0.9 }),
        healthyInstance({ instanceId: "i2", gpuCacheUsage: 0.95 })
      ];
      expect(optimizer.shouldOverflow(instances)).toBe(true);
    });

    it("returns false when any instance is below threshold", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [
        healthyInstance({ gpuCacheUsage: 0.9 }),
        healthyInstance({ instanceId: "i2", gpuCacheUsage: 0.5 })
      ];
      expect(optimizer.shouldOverflow(instances)).toBe(false);
    });

    it("returns true when no healthy instances", () => {
      const optimizer = new FederiseBatchOptimizer();
      expect(optimizer.shouldOverflow([healthyInstance({ healthy: false })])).toBe(true);
    });

    it("returns true when waiting requests exceed limit", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [
        healthyInstance({ gpuCacheUsage: 0.5, waitingRequests: 15 })
      ];
      expect(optimizer.shouldOverflow(instances)).toBe(true);
    });
  });

  describe("selectBestInstance", () => {
    it("picks instance with lowest combined score", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [
        healthyInstance({ instanceId: "i1", gpuCacheUsage: 0.8, waitingRequests: 5 }),
        healthyInstance({ instanceId: "i2", gpuCacheUsage: 0.3, waitingRequests: 0 }),
        healthyInstance({ instanceId: "i3", gpuCacheUsage: 0.6, waitingRequests: 2 })
      ];
      const best = optimizer.selectBestInstance(instances);
      expect(best?.instanceId).toBe("i2");
    });

    it("excludes critical-threshold instances", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [
        healthyInstance({ instanceId: "i1", gpuCacheUsage: 0.96 }),
        healthyInstance({ instanceId: "i2", gpuCacheUsage: 0.7 })
      ];
      const best = optimizer.selectBestInstance(instances);
      expect(best?.instanceId).toBe("i2");
    });

    it("returns null when all unhealthy", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [healthyInstance({ healthy: false })];
      expect(optimizer.selectBestInstance(instances)).toBeNull();
    });
  });

  describe("getScalingSignal", () => {
    it("signals scale_up when load is high", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [healthyInstance({ gpuCacheUsage: 0.9, waitingRequests: 5 })];
      const signal = optimizer.getScalingSignal(instances);
      expect(signal.action).toBe("scale_up");
    });

    it("signals scale_down when load is low with multiple instances", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [
        healthyInstance({ instanceId: "i1", gpuCacheUsage: 0.2, waitingRequests: 0 }),
        healthyInstance({ instanceId: "i2", gpuCacheUsage: 0.3, waitingRequests: 0 })
      ];
      const signal = optimizer.getScalingSignal(instances);
      expect(signal.action).toBe("scale_down");
    });

    it("signals hold at moderate load", () => {
      const optimizer = new FederiseBatchOptimizer();
      const instances = [healthyInstance({ gpuCacheUsage: 0.6, waitingRequests: 2 })];
      const signal = optimizer.getScalingSignal(instances);
      expect(signal.action).toBe("hold");
    });
  });

  describe("checkInstanceHealth", () => {
    it("parses prometheus metrics correctly", async () => {
      const mockMetrics = [
        "# HELP vllm:gpu_cache_usage_perc GPU KV-cache usage.",
        "# TYPE vllm:gpu_cache_usage_perc gauge",
        "vllm:gpu_cache_usage_perc 65.5",
        "# HELP vllm:num_requests_running Running requests.",
        "vllm:num_requests_running 3",
        "vllm:num_requests_waiting 2"
      ].join("\n");

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(mockMetrics)
      });

      const optimizer = new FederiseBatchOptimizer(mockFetch as unknown as typeof fetch);
      const health = await optimizer.checkInstanceHealth("http://vllm-1:8000/v1/chat/completions");

      expect(health.healthy).toBe(true);
      expect(health.gpuCacheUsage).toBeCloseTo(0.655);
      expect(health.runningRequests).toBe(3);
      expect(health.waitingRequests).toBe(2);
    });

    it("returns unhealthy on fetch failure", async () => {
      const mockFetch = vi.fn().mockRejectedValue(new Error("connection refused"));
      const optimizer = new FederiseBatchOptimizer(mockFetch as unknown as typeof fetch);
      const health = await optimizer.checkInstanceHealth("http://dead-host:8000");

      expect(health.healthy).toBe(false);
      expect(health.gpuCacheUsage).toBe(1);
    });
  });

  describe("recordOverflow", () => {
    it("increments overflow counter", () => {
      const optimizer = new FederiseBatchOptimizer();
      expect(optimizer.getMetrics().overflowRoutedTotal).toBe(0);
      optimizer.recordOverflow();
      optimizer.recordOverflow();
      expect(optimizer.getMetrics().overflowRoutedTotal).toBe(2);
    });
  });
});
