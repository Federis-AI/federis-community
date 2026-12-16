export type InstanceHealth = {
  instanceId: string;
  url: string;
  gpuCacheUsage: number;
  runningRequests: number;
  waitingRequests: number;
  lastCheckedAt: number;
  healthy: boolean;
};

export type BatchOptimizerMetrics = {
  overflowRoutedTotal: number;
  instanceHealthChecksTotal: number;
  lastScalingSignal: string;
};

export type ScalingSignal = {
  action: "scale_up" | "scale_down" | "hold";
  reason: string;
  currentLoad: number;
};

export interface BatchOptimizer {
  checkInstanceHealth(instanceUrl: string): Promise<InstanceHealth>;
  selectBestInstance(instances: InstanceHealth[]): InstanceHealth | null;
  shouldOverflow(instances: InstanceHealth[]): boolean;
  getScalingSignal(instances: InstanceHealth[]): ScalingSignal;
  recordOverflow(): void;
  getMetrics(): BatchOptimizerMetrics;
}

const KV_CACHE_OVERLOAD_THRESHOLD = 0.85;
const KV_CACHE_UNDERLOAD_THRESHOLD = 0.40;
const KV_CACHE_CRITICAL_THRESHOLD = 0.95;
const MAX_WAITING_BEFORE_OVERFLOW = 10;

export class FederiseBatchOptimizer implements BatchOptimizer {
  private readonly metrics: BatchOptimizerMetrics = {
    overflowRoutedTotal: 0,
    instanceHealthChecksTotal: 0,
    lastScalingSignal: "hold"
  };

  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly healthTimeoutMs: number = 2000
  ) {}

  async checkInstanceHealth(instanceUrl: string): Promise<InstanceHealth> {
    this.metrics.instanceHealthChecksTotal++;

    const baseUrl = new URL(instanceUrl).origin;
    const metricsUrl = `${baseUrl}/metrics`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.healthTimeoutMs);

    try {
      const response = await this.fetcher(metricsUrl, {
        signal: controller.signal
      });

      if (!response.ok) {
        return this.buildUnhealthyInstance(instanceUrl);
      }

      const text = await response.text();
      return {
        instanceId: instanceUrl,
        url: instanceUrl,
        gpuCacheUsage: this.parseMetric(text, "vllm:gpu_cache_usage_perc") / 100,
        runningRequests: this.parseMetric(text, "vllm:num_requests_running"),
        waitingRequests: this.parseMetric(text, "vllm:num_requests_waiting"),
        lastCheckedAt: Date.now(),
        healthy: true
      };
    } catch {
      return this.buildUnhealthyInstance(instanceUrl);
    } finally {
      clearTimeout(timeout);
    }
  }

  selectBestInstance(instances: InstanceHealth[]): InstanceHealth | null {
    const healthy = instances.filter(
      (i) => i.healthy && i.gpuCacheUsage < KV_CACHE_CRITICAL_THRESHOLD
    );

    if (healthy.length === 0) return null;

    healthy.sort((a, b) => {
      const scoreA = a.gpuCacheUsage + (a.waitingRequests / 20);
      const scoreB = b.gpuCacheUsage + (b.waitingRequests / 20);
      return scoreA - scoreB;
    });

    return healthy[0]!;
  }

  shouldOverflow(instances: InstanceHealth[]): boolean {
    const healthy = instances.filter((i) => i.healthy);
    if (healthy.length === 0) return true;

    return healthy.every(
      (i) => i.gpuCacheUsage > KV_CACHE_OVERLOAD_THRESHOLD ||
             i.waitingRequests > MAX_WAITING_BEFORE_OVERFLOW
    );
  }

  recordOverflow(): void {
    this.metrics.overflowRoutedTotal++;
  }

  getScalingSignal(instances: InstanceHealth[]): ScalingSignal {
    const healthy = instances.filter((i) => i.healthy);
    if (healthy.length === 0) {
      this.metrics.lastScalingSignal = "scale_up";
      return { action: "scale_up", reason: "no_healthy_instances", currentLoad: 1 };
    }

    const avgCacheUtil = healthy.reduce((sum, i) => sum + i.gpuCacheUsage, 0) / healthy.length;
    const totalWaiting = healthy.reduce((sum, i) => sum + i.waitingRequests, 0);

    if (avgCacheUtil > KV_CACHE_OVERLOAD_THRESHOLD || totalWaiting > MAX_WAITING_BEFORE_OVERFLOW * healthy.length) {
      this.metrics.lastScalingSignal = "scale_up";
      return { action: "scale_up", reason: `cache_util=${(avgCacheUtil * 100).toFixed(0)}%,waiting=${totalWaiting}`, currentLoad: avgCacheUtil };
    }

    if (avgCacheUtil < KV_CACHE_UNDERLOAD_THRESHOLD && healthy.length > 1 && totalWaiting === 0) {
      this.metrics.lastScalingSignal = "scale_down";
      return { action: "scale_down", reason: `cache_util=${(avgCacheUtil * 100).toFixed(0)}%,idle`, currentLoad: avgCacheUtil };
    }

    this.metrics.lastScalingSignal = "hold";
    return { action: "hold", reason: `cache_util=${(avgCacheUtil * 100).toFixed(0)}%,waiting=${totalWaiting}`, currentLoad: avgCacheUtil };
  }

  getMetrics(): BatchOptimizerMetrics {
    return { ...this.metrics };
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

  private buildUnhealthyInstance(url: string): InstanceHealth {
    return {
      instanceId: url,
      url,
      gpuCacheUsage: 1,
      runningRequests: 0,
      waitingRequests: 0,
      lastCheckedAt: Date.now(),
      healthy: false
    };
  }
}
