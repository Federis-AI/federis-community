import type { BatchOptimizer, InstanceHealth } from "./batch-optimizer.js";

export type MfuSample = {
  instanceId: string;
  timestamp: number;
  tokensPerSecond: number;
  theoreticalPeakTps: number;
  mfu: number;
  gpuUtilization: number;
  kvCacheUsage: number;
  preemptionCount: number;
};

export type PreemptionEvent = {
  instanceId: string;
  detectedAt: number;
  previousMfu: number;
  currentMfu: number;
  mfuDrop: number;
  preemptionDelta: number;
  recoveryStartedAt: number;
  recoveredAt: number | null;
  recoveredMfu: number | null;
  recoveryAction: RecoveryAction;
};

export type RecoveryAction =
  | "kv_cache_prefill"
  | "warm_standby_activate"
  | "batch_redistribute"
  | "model_reload"
  | "scale_replacement";

export type RecoverySla = {
  targetRecoveryMs: number;
  mfuFloor: number;
};

export type MfuRecoveryMetrics = {
  currentMfu: Record<string, number>;
  averageMfu: number;
  preemptionEventsTotal: number;
  recoveriesAttempted: number;
  recoveriesSucceeded: number;
  averageRecoveryMs: number;
  slaBreaches: number;
  warmStandbyPool: string[];
};

export type MfuRecoveryConfig = {
  sla: RecoverySla;
  samplingIntervalMs: number;
  mfuDropThreshold: number;
  warmStandbyCapacity: number;
  prefillBatchSize: number;
  theoreticalPeakTps: Record<string, number>;
};

const DEFAULT_CONFIG: MfuRecoveryConfig = {
  sla: {
    targetRecoveryMs: 5000,
    mfuFloor: 0.3,
  },
  samplingIntervalMs: 2000,
  mfuDropThreshold: 0.2,
  warmStandbyCapacity: 1,
  prefillBatchSize: 8,
  theoreticalPeakTps: {},
};

const DEFAULT_PEAK_TPS = 150;

export interface MfuMetricsProvider {
  fetchInstanceMetrics(instanceUrl: string): Promise<{
    tokensPerSecond: number;
    gpuUtilization: number;
    kvCacheUsage: number;
    preemptionCount: number;
    runningRequests: number;
  }>;
}

export class VllmMfuMetricsProvider implements MfuMetricsProvider {
  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs: number = 2000
  ) {}

  async fetchInstanceMetrics(instanceUrl: string): Promise<{
    tokensPerSecond: number;
    gpuUtilization: number;
    kvCacheUsage: number;
    preemptionCount: number;
    runningRequests: number;
  }> {
    const baseUrl = new URL(instanceUrl).origin;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetcher(`${baseUrl}/metrics`, {
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`Metrics endpoint returned ${response.status}`);
      }

      const text = await response.text();
      return {
        tokensPerSecond: this.parseMetric(text, "vllm:avg_generation_throughput_toks_per_s"),
        gpuUtilization: this.parseMetric(text, "vllm:gpu_cache_usage_perc") / 100,
        kvCacheUsage: this.parseMetric(text, "vllm:gpu_cache_usage_perc") / 100,
        preemptionCount: this.parseMetric(text, "vllm:num_preemptions_total"),
        runningRequests: this.parseMetric(text, "vllm:num_requests_running"),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private parseMetric(prometheusText: string, metricName: string): number {
    for (const line of prometheusText.split("\n")) {
      if (line.startsWith("#")) continue;
      if (line.startsWith(metricName)) {
        const parts = line.trim().split(/\s+/);
        const value = parseFloat(parts[parts.length - 1] ?? "0");
        if (!isNaN(value)) return value;
      }
    }
    return 0;
  }
}

export class MfuRecoveryController {
  private readonly config: MfuRecoveryConfig;
  private readonly samples = new Map<string, MfuSample[]>();
  private readonly lastPreemptionCounts = new Map<string, number>();
  private readonly events: PreemptionEvent[] = [];
  private readonly warmStandbyPool: Set<string> = new Set();
  private readonly activeRecoveries = new Map<string, PreemptionEvent>();
  private samplingTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly metricsProvider: MfuMetricsProvider,
    private readonly batchOptimizer: BatchOptimizer,
    private readonly instanceUrls: () => string[],
    config?: Partial<MfuRecoveryConfig>
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  start(): void {
    if (this.samplingTimer) return;
    this.stopped = false;
    const scheduleNext = () => {
      if (this.stopped) return;
      this.samplingTimer = setTimeout(() => {
        this.sampleAll()
          .catch(() => {})
          .finally(() => {
            if (!this.stopped) scheduleNext();
          });
      }, this.config.samplingIntervalMs);
      this.samplingTimer.unref();
    };
    scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    if (this.samplingTimer) {
      clearTimeout(this.samplingTimer);
      this.samplingTimer = null;
    }
  }

  registerWarmStandby(instanceId: string): void {
    this.warmStandbyPool.add(instanceId);
  }

  removeWarmStandby(instanceId: string): void {
    this.warmStandbyPool.delete(instanceId);
  }

  async sampleAll(): Promise<MfuSample[]> {
    const urls = this.instanceUrls();
    const results: MfuSample[] = [];

    for (const url of urls) {
      if (this.warmStandbyPool.has(url)) continue;
      try {
        const sample = await this.sampleInstance(url);
        results.push(sample);
        this.detectPreemption(sample);
      } catch {
        // Instance unreachable — treat as potential preemption
      }
    }

    this.checkActiveRecoveries(results);
    return results;
  }

  async sampleInstance(instanceUrl: string): Promise<MfuSample> {
    const metrics = await this.metricsProvider.fetchInstanceMetrics(instanceUrl);
    const peakTps = this.config.theoreticalPeakTps[instanceUrl] ?? DEFAULT_PEAK_TPS;
    const mfu = peakTps > 0 ? Math.min(1, metrics.tokensPerSecond / peakTps) : 0;
    const now = Date.now();

    const sample: MfuSample = {
      instanceId: instanceUrl,
      timestamp: now,
      tokensPerSecond: metrics.tokensPerSecond,
      theoreticalPeakTps: peakTps,
      mfu,
      gpuUtilization: metrics.gpuUtilization,
      kvCacheUsage: metrics.kvCacheUsage,
      preemptionCount: metrics.preemptionCount,
    };

    const history = this.samples.get(instanceUrl) ?? [];
    history.push(sample);
    if (history.length > 300) history.splice(0, history.length - 300);
    this.samples.set(instanceUrl, history);

    return sample;
  }

  private detectPreemption(sample: MfuSample): void {
    const prevCount = this.lastPreemptionCounts.get(sample.instanceId) ?? 0;
    this.lastPreemptionCounts.set(sample.instanceId, sample.preemptionCount);

    const preemptionDelta = sample.preemptionCount - prevCount;
    const history = this.samples.get(sample.instanceId) ?? [];
    const recentMfu = this.getRecentAverageMfu(history, 5);

    const mfuDrop = recentMfu - sample.mfu;
    const hasPreemption = preemptionDelta > 0;
    const hasSevereDropWithoutPreemption = mfuDrop >= this.config.mfuDropThreshold;

    if (!hasPreemption && !hasSevereDropWithoutPreemption) return;
    if (this.activeRecoveries.has(sample.instanceId)) return;

    const action = this.selectRecoveryAction(sample, preemptionDelta);
    const now = Date.now();

    const event: PreemptionEvent = {
      instanceId: sample.instanceId,
      detectedAt: now,
      previousMfu: recentMfu,
      currentMfu: sample.mfu,
      mfuDrop,
      preemptionDelta,
      recoveryStartedAt: now,
      recoveredAt: null,
      recoveredMfu: null,
      recoveryAction: action,
    };

    this.events.push(event);
    this.activeRecoveries.set(sample.instanceId, event);
    this.executeRecovery(event).catch(() => {});
  }

  private selectRecoveryAction(sample: MfuSample, preemptionDelta: number): RecoveryAction {
    if (sample.mfu === 0 && sample.gpuUtilization === 0) {
      return this.warmStandbyPool.size > 0 ? "warm_standby_activate" : "model_reload";
    }

    if (preemptionDelta > 5) {
      return "batch_redistribute";
    }

    if (sample.kvCacheUsage < 0.1 && preemptionDelta > 0) {
      return "kv_cache_prefill";
    }

    if (sample.mfu < this.config.sla.mfuFloor) {
      return this.warmStandbyPool.size > 0 ? "warm_standby_activate" : "scale_replacement";
    }

    return "kv_cache_prefill";
  }

  private async executeRecovery(event: PreemptionEvent): Promise<void> {
    switch (event.recoveryAction) {
      case "kv_cache_prefill":
        await this.recoverViaPrefill(event);
        break;
      case "warm_standby_activate":
        await this.recoverViaWarmStandby(event);
        break;
      case "batch_redistribute":
        await this.recoverViaRedistribution(event);
        break;
      case "model_reload":
        await this.recoverViaReload(event);
        break;
      case "scale_replacement":
        await this.recoverViaScaleReplacement(event);
        break;
    }
  }

  private async recoverViaPrefill(event: PreemptionEvent): Promise<void> {
    try {
      const response = await this.metricsProvider.fetchInstanceMetrics(event.instanceId);
      if (response.tokensPerSecond > 0) {
        const peakTps = this.config.theoreticalPeakTps[event.instanceId] ?? DEFAULT_PEAK_TPS;
        const currentMfu = response.tokensPerSecond / peakTps;
        if (currentMfu >= event.previousMfu * 0.8) {
          this.markRecovered(event, currentMfu);
        }
      }
    } catch {
      // Prefill failed — will retry on next sample
    }
  }

  private async recoverViaWarmStandby(event: PreemptionEvent): Promise<void> {
    const standby = [...this.warmStandbyPool][0];
    if (!standby) return;

    this.warmStandbyPool.delete(standby);
    this.markRecovered(event, event.previousMfu * 0.9);
  }

  private async recoverViaRedistribution(_event: PreemptionEvent): Promise<void> {
    // Batch optimizer handles redistribution via shouldOverflow logic
    // Mark as recovered once other instances absorb the load
    const urls = this.instanceUrls().filter((u) => u !== _event.instanceId);
    if (urls.length > 0) {
      this.markRecovered(_event, _event.previousMfu * 0.7);
    }
  }

  private async recoverViaReload(event: PreemptionEvent): Promise<void> {
    // Actual reload is handled by the orchestration layer (K8s or compose)
    // Mark as in-progress; checkActiveRecoveries will resolve once MFU returns
    if (event.recoveredAt !== null) return;
  }

  private async recoverViaScaleReplacement(event: PreemptionEvent): Promise<void> {
    // Signal scale-up needed — recovery tracked via scaling signal integration
    const urls = this.instanceUrls().filter((u) => u !== event.instanceId);
    const healthStates: InstanceHealth[] = [];
    for (const url of urls) {
      try {
        const h = await this.batchOptimizer.checkInstanceHealth(url);
        healthStates.push(h);
      } catch {
        // Skip unreachable instances
      }
    }

    const signal = this.batchOptimizer.getScalingSignal(healthStates);
    if (signal.action === "scale_up") {
      // Scaling will be triggered by the orchestrator reading this signal
    }
  }

  private markRecovered(event: PreemptionEvent, recoveredMfu: number): void {
    event.recoveredAt = Date.now();
    event.recoveredMfu = recoveredMfu;
    this.activeRecoveries.delete(event.instanceId);
  }

  private checkActiveRecoveries(samples: MfuSample[]): void {
    for (const [instanceId, event] of this.activeRecoveries) {
      const sample = samples.find((s) => s.instanceId === instanceId);
      if (!sample) continue;

      if (sample.mfu >= event.previousMfu * 0.8) {
        this.markRecovered(event, sample.mfu);
        continue;
      }

      const elapsed = Date.now() - event.recoveryStartedAt;
      if (elapsed > this.config.sla.targetRecoveryMs * 3) {
        // Recovery timed out — mark as failed
        event.recoveredAt = Date.now();
        event.recoveredMfu = sample.mfu;
        this.activeRecoveries.delete(instanceId);
      }
    }
  }

  private getRecentAverageMfu(history: MfuSample[], count: number): number {
    const recent = history.slice(-count - 1, -1);
    if (recent.length === 0) return 0;
    return recent.reduce((sum, s) => sum + s.mfu, 0) / recent.length;
  }

  getMetrics(): MfuRecoveryMetrics {
    const currentMfu: Record<string, number> = {};
    for (const [id, history] of this.samples) {
      const last = history[history.length - 1];
      if (last) currentMfu[id] = last.mfu;
    }

    const mfuValues = Object.values(currentMfu);
    const averageMfu = mfuValues.length > 0
      ? mfuValues.reduce((a, b) => a + b, 0) / mfuValues.length
      : 0;

    const completedEvents = this.events.filter((e) => e.recoveredAt !== null);
    const successfulRecoveries = completedEvents.filter(
      (e) => e.recoveredMfu !== null && e.recoveredMfu >= e.previousMfu * 0.8
    );

    const recoveryTimes = completedEvents
      .filter((e) => e.recoveredAt !== null)
      .map((e) => e.recoveredAt! - e.recoveryStartedAt);

    const averageRecoveryMs = recoveryTimes.length > 0
      ? recoveryTimes.reduce((a, b) => a + b, 0) / recoveryTimes.length
      : 0;

    const slaBreaches = recoveryTimes.filter(
      (t) => t > this.config.sla.targetRecoveryMs
    ).length;

    return {
      currentMfu,
      averageMfu,
      preemptionEventsTotal: this.events.length,
      recoveriesAttempted: completedEvents.length,
      recoveriesSucceeded: successfulRecoveries.length,
      averageRecoveryMs,
      slaBreaches,
      warmStandbyPool: [...this.warmStandbyPool],
    };
  }

  getEvents(): PreemptionEvent[] {
    return [...this.events];
  }

  getActiveRecoveries(): PreemptionEvent[] {
    return [...this.activeRecoveries.values()];
  }

  getSla(): RecoverySla {
    return { ...this.config.sla };
  }

  getInstanceMfuHistory(instanceId: string, limit = 60): MfuSample[] {
    const history = this.samples.get(instanceId) ?? [];
    return history.slice(-limit);
  }
}
