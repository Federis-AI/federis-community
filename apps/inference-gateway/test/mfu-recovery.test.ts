import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  MfuRecoveryController,
  VllmMfuMetricsProvider,
  type MfuMetricsProvider,
} from "../src/mfu-recovery.js";
import type { BatchOptimizer, InstanceHealth } from "../src/batch-optimizer.js";

const makeMockMetricsProvider = (
  defaults?: Partial<Awaited<ReturnType<MfuMetricsProvider["fetchInstanceMetrics"]>>>
): MfuMetricsProvider => ({
  fetchInstanceMetrics: vi.fn().mockResolvedValue({
    tokensPerSecond: 120,
    gpuUtilization: 0.75,
    kvCacheUsage: 0.6,
    preemptionCount: 0,
    runningRequests: 4,
    ...defaults,
  }),
});

const makeMockBatchOptimizer = (): BatchOptimizer => ({
  checkInstanceHealth: vi.fn().mockResolvedValue({
    instanceId: "http://gpu-1:8000",
    url: "http://gpu-1:8000",
    gpuCacheUsage: 0.5,
    runningRequests: 3,
    waitingRequests: 0,
    lastCheckedAt: Date.now(),
    healthy: true,
  } satisfies InstanceHealth),
  selectBestInstance: vi.fn().mockReturnValue(null),
  shouldOverflow: vi.fn().mockReturnValue(false),
  getScalingSignal: vi.fn().mockReturnValue({ action: "hold", reason: "ok", currentLoad: 0.5 }),
  recordOverflow: vi.fn(),
  getMetrics: vi.fn().mockReturnValue({
    overflowRoutedTotal: 0,
    instanceHealthChecksTotal: 0,
    lastScalingSignal: "hold",
  }),
});

describe("MfuRecoveryController", () => {
  let metricsProvider: MfuMetricsProvider;
  let batchOptimizer: BatchOptimizer;
  let instances: string[];
  let controller: MfuRecoveryController;

  beforeEach(() => {
    instances = ["http://gpu-0:8000/v1/completions", "http://gpu-1:8000/v1/completions"];
    metricsProvider = makeMockMetricsProvider();
    batchOptimizer = makeMockBatchOptimizer();
    controller = new MfuRecoveryController(
      metricsProvider,
      batchOptimizer,
      () => instances,
      {
        sla: { targetRecoveryMs: 5000, mfuFloor: 0.3 },
        samplingIntervalMs: 100,
        mfuDropThreshold: 0.2,
        warmStandbyCapacity: 1,
        prefillBatchSize: 8,
        theoreticalPeakTps: {
          "http://gpu-0:8000/v1/completions": 150,
          "http://gpu-1:8000/v1/completions": 150,
        },
      }
    );
  });

  it("computes MFU from token throughput vs peak", async () => {
    const sample = await controller.sampleInstance("http://gpu-0:8000/v1/completions");
    expect(sample.mfu).toBeCloseTo(0.8, 1); // 120/150
    expect(sample.tokensPerSecond).toBe(120);
    expect(sample.theoreticalPeakTps).toBe(150);
  });

  it("collects samples from all instances", async () => {
    const samples = await controller.sampleAll();
    expect(samples).toHaveLength(2);
    expect(samples[0]!.instanceId).toBe("http://gpu-0:8000/v1/completions");
    expect(samples[1]!.instanceId).toBe("http://gpu-1:8000/v1/completions");
  });

  it("detects preemption when count increases", async () => {
    // First sample — baseline
    await controller.sampleAll();

    // Second sample — preemption occurs, MFU drops
    (metricsProvider.fetchInstanceMetrics as ReturnType<typeof vi.fn>).mockResolvedValue({
      tokensPerSecond: 30,
      gpuUtilization: 0.2,
      kvCacheUsage: 0.1,
      preemptionCount: 3,
      runningRequests: 1,
    });

    await controller.sampleAll();
    const events = controller.getEvents();
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]!.preemptionDelta).toBe(3);
    expect(events[0]!.recoveryAction).toBeDefined();
  });

  it("detects severe MFU drop even without preemption counter", async () => {
    // Baseline at 0.8 MFU
    await controller.sampleAll();

    // Drop to 0.2 MFU without preemption counter change
    (metricsProvider.fetchInstanceMetrics as ReturnType<typeof vi.fn>).mockResolvedValue({
      tokensPerSecond: 30,
      gpuUtilization: 0.75,
      kvCacheUsage: 0.6,
      preemptionCount: 0,
      runningRequests: 4,
    });

    await controller.sampleAll();
    const events = controller.getEvents();
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]!.mfuDrop).toBeGreaterThanOrEqual(0.2);
  });

  it("selects warm_standby_activate when instance is fully down and standby available", async () => {
    controller.registerWarmStandby("http://gpu-standby:8000/v1/completions");

    await controller.sampleAll();

    (metricsProvider.fetchInstanceMetrics as ReturnType<typeof vi.fn>).mockResolvedValue({
      tokensPerSecond: 0,
      gpuUtilization: 0,
      kvCacheUsage: 0,
      preemptionCount: 5,
      runningRequests: 0,
    });

    await controller.sampleAll();
    const events = controller.getEvents();
    const activateEvent = events.find((e) => e.recoveryAction === "warm_standby_activate");
    expect(activateEvent).toBeDefined();
  });

  it("selects batch_redistribute on heavy preemption", async () => {
    await controller.sampleAll();

    (metricsProvider.fetchInstanceMetrics as ReturnType<typeof vi.fn>).mockResolvedValue({
      tokensPerSecond: 50,
      gpuUtilization: 0.4,
      kvCacheUsage: 0.3,
      preemptionCount: 10,
      runningRequests: 2,
    });

    await controller.sampleAll();
    const events = controller.getEvents();
    const redistributeEvent = events.find((e) => e.recoveryAction === "batch_redistribute");
    expect(redistributeEvent).toBeDefined();
  });

  it("marks recovery complete when MFU restores", async () => {
    await controller.sampleAll();

    // Trigger preemption
    (metricsProvider.fetchInstanceMetrics as ReturnType<typeof vi.fn>).mockResolvedValue({
      tokensPerSecond: 30,
      gpuUtilization: 0.2,
      kvCacheUsage: 0.1,
      preemptionCount: 2,
      runningRequests: 1,
    });
    await controller.sampleAll();
    expect(controller.getActiveRecoveries().length).toBeGreaterThan(0);

    // Restore MFU
    (metricsProvider.fetchInstanceMetrics as ReturnType<typeof vi.fn>).mockResolvedValue({
      tokensPerSecond: 120,
      gpuUtilization: 0.75,
      kvCacheUsage: 0.6,
      preemptionCount: 2,
      runningRequests: 4,
    });
    await controller.sampleAll();
    expect(controller.getActiveRecoveries().length).toBe(0);
  });

  it("reports MFU recovery metrics", async () => {
    await controller.sampleAll();
    const metrics = controller.getMetrics();
    expect(metrics.averageMfu).toBeCloseTo(0.8, 1);
    expect(metrics.preemptionEventsTotal).toBe(0);
    expect(metrics.warmStandbyPool).toEqual([]);
  });

  it("skips warm standby instances during sampling", async () => {
    controller.registerWarmStandby("http://gpu-1:8000/v1/completions");
    const samples = await controller.sampleAll();
    expect(samples).toHaveLength(1);
    expect(samples[0]!.instanceId).toBe("http://gpu-0:8000/v1/completions");
  });

  it("tracks MFU history per instance", async () => {
    await controller.sampleAll();
    await controller.sampleAll();
    await controller.sampleAll();

    const history = controller.getInstanceMfuHistory("http://gpu-0:8000/v1/completions");
    expect(history).toHaveLength(3);
    expect(history[0]!.mfu).toBeCloseTo(0.8, 1);
  });

  it("exposes SLA config", () => {
    const sla = controller.getSla();
    expect(sla.targetRecoveryMs).toBe(5000);
    expect(sla.mfuFloor).toBe(0.3);
  });
});

describe("VllmMfuMetricsProvider", () => {
  it("parses vLLM Prometheus metrics", async () => {
    const metricsText = [
      "# HELP vllm:avg_generation_throughput_toks_per_s Average generation throughput",
      "# TYPE vllm:avg_generation_throughput_toks_per_s gauge",
      "vllm:avg_generation_throughput_toks_per_s 142.5",
      "# HELP vllm:gpu_cache_usage_perc GPU cache usage percent",
      "# TYPE vllm:gpu_cache_usage_perc gauge",
      "vllm:gpu_cache_usage_perc 67.3",
      "# HELP vllm:num_preemptions_total Total preemptions",
      "# TYPE vllm:num_preemptions_total counter",
      "vllm:num_preemptions_total 4",
      "# HELP vllm:num_requests_running Running requests",
      "# TYPE vllm:num_requests_running gauge",
      "vllm:num_requests_running 7",
    ].join("\n");

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(metricsText),
    });

    const provider = new VllmMfuMetricsProvider(mockFetch as unknown as typeof fetch, 2000);
    const result = await provider.fetchInstanceMetrics("http://gpu-0:8000/v1/completions");

    expect(result.tokensPerSecond).toBe(142.5);
    expect(result.gpuUtilization).toBeCloseTo(0.673, 2);
    expect(result.kvCacheUsage).toBeCloseTo(0.673, 2);
    expect(result.preemptionCount).toBe(4);
    expect(result.runningRequests).toBe(7);
  });
});
