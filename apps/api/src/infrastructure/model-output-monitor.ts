// Model Output Anomaly Monitor
//
// Tracks model output distributions within a rolling one-hour window and
// surfaces anomalies (confidence drift, refusal-rate spikes, latency
// degradation) for the model-monitoring governance route.

export type OutputSample = {
  modelId: string;
  tenantId?: string;
  requestId: string;
  recordedAt: number; // epoch ms
  latencyMs: number;
  outputLengthChars: number;
  refused: boolean;
  confidence?: number;
};

export type ModelOutputBaseline = {
  modelId: string;
  tenantId: string;
  minimumSampleSize: number;
  maximumRefusalRate: number;
  maximumP95LatencyMs: number;
  minimumAverageConfidence?: number;
  autoContain: boolean;
  rollbackVersionId?: string;
  approvedBy: string;
  approvedAt: string;
};

export type ModelContainmentEvent = {
  modelId: string;
  tenantId: string;
  reason: string;
  rollbackVersionId?: string;
  triggeredAt: string;
};

export interface ModelOutputMonitoringRepository {
  saveSample(sample: OutputSample): Promise<void>;
  getBaseline(
    tenantId: string,
    modelId: string
  ): Promise<ModelOutputBaseline | undefined>;
  saveBaseline(baseline: ModelOutputBaseline): Promise<void>;
  contain(event: ModelContainmentEvent): Promise<void>;
}

export type OutputHealthSnapshot = {
  modelId: string;
  windowStartAt: string;
  windowEndAt: string;
  sampleCount: number;
  refusalRate: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  avgOutputLengthChars: number;
  avgConfidence: number | null;
  baseline: ModelOutputBaseline | null;
  containmentTriggered: boolean;
  psiScore: number | null;
  psiDriftDetected: boolean;
  anomalies: string[];
  healthy: boolean;
};

// ── Thresholds ────────────────────────────────────────────────────────────────

const WINDOW_MS = 60 * 60 * 1_000; // 1 hour rolling window
const MAX_REFUSAL_RATE = 0.3; // 30%: alert if more than 30% of requests are refused
const MAX_P95_LATENCY_MS = 10_000; // 10 seconds
const MIN_CONFIDENCE_THRESHOLD = 0.3; // alert if avg confidence drops below 30%
const MIN_SAMPLE_SIZE_FOR_HEALTH = 5;

// ── ModelOutputMonitor ────────────────────────────────────────────────────────

export class ModelOutputMonitor {
  private readonly samples = new Map<string, OutputSample[]>();
  private readonly baselines = new Map<string, ModelOutputBaseline>();
  private readonly containedModels = new Set<string>();

  constructor(
    private readonly repository?: ModelOutputMonitoringRepository
  ) {}

  private baselineKey(tenantId: string, modelId: string): string {
    return `${tenantId}:${modelId}`;
  }

  async setBaseline(baseline: ModelOutputBaseline): Promise<void> {
    this.baselines.set(
      this.baselineKey(baseline.tenantId, baseline.modelId),
      baseline
    );
    this.containedModels.delete(
      this.baselineKey(baseline.tenantId, baseline.modelId)
    );
    await this.repository?.saveBaseline(baseline);
  }

  async getBaseline(
    tenantId: string,
    modelId: string
  ): Promise<ModelOutputBaseline | undefined> {
    const key = this.baselineKey(tenantId, modelId);
    const cached = this.baselines.get(key);
    if (cached) return cached;
    const stored = await this.repository?.getBaseline(tenantId, modelId);
    if (stored) this.baselines.set(key, stored);
    return stored;
  }

  /**
   * Record a model output sample.  Old samples (>1h) are pruned on each call.
   */
  async record(sample: OutputSample): Promise<void> {
    const now = Date.now();
    const existing = this.samples.get(sample.modelId) ?? [];

    // Prune old samples first
    const fresh = existing.filter((s) => now - s.recordedAt < WINDOW_MS);
    fresh.push({ ...sample, recordedAt: sample.recordedAt ?? now });
    this.samples.set(sample.modelId, fresh);
    await this.repository?.saveSample(sample);

    if (!sample.tenantId) return;
    const baseline = await this.getBaseline(sample.tenantId, sample.modelId);
    if (!baseline?.autoContain) return;
    const snapshot = this.getHealth(sample.modelId, sample.tenantId);
    const containmentKey = this.baselineKey(sample.tenantId, sample.modelId);
    if (
      snapshot.healthy ||
      snapshot.sampleCount < baseline.minimumSampleSize ||
      this.containedModels.has(containmentKey)
    ) {
      return;
    }

    this.containedModels.add(containmentKey);
    await this.repository?.contain({
      modelId: sample.modelId,
      tenantId: sample.tenantId,
      reason: snapshot.anomalies.join("; "),
      rollbackVersionId: baseline.rollbackVersionId,
      triggeredAt: new Date().toISOString()
    });
  }

  /**
   * Return a health snapshot for one model over the current rolling window.
   */
  getHealth(modelId: string, tenantId?: string): OutputHealthSnapshot {
    const now = Date.now();
    const all = this.samples.get(modelId) ?? [];
    const window = all.filter((s) => now - s.recordedAt < WINDOW_MS);

    const windowStart = new Date(now - WINDOW_MS).toISOString();
    const windowEnd = new Date(now).toISOString();
    const baseline = tenantId
      ? this.baselines.get(this.baselineKey(tenantId, modelId)) ?? null
      : [...this.baselines.values()].find(
          (candidate) => candidate.modelId === modelId
        ) ?? null;
    const containmentTriggered = baseline
      ? this.containedModels.has(
          this.baselineKey(baseline.tenantId, baseline.modelId)
        )
      : false;

    if (window.length === 0) {
      return {
        modelId,
        windowStartAt: windowStart,
        windowEndAt: windowEnd,
        sampleCount: 0,
        refusalRate: 0,
        avgLatencyMs: 0,
        p95LatencyMs: 0,
        avgOutputLengthChars: 0,
        avgConfidence: null,
        baseline,
        containmentTriggered,
        psiScore: null,
        psiDriftDetected: false,
        anomalies: [],
        healthy: true
      };
    }

    const refusals = window.filter((s) => s.refused).length;
    const refusalRate = refusals / window.length;

    const latencies = window.map((s) => s.latencyMs).sort((a, b) => a - b);
    const avgLatencyMs = latencies.reduce((sum, v) => sum + v, 0) / latencies.length;
    const p95Index = Math.min(
      Math.floor(latencies.length * 0.95),
      latencies.length - 1
    );
    const p95LatencyMs = latencies[p95Index] ?? 0;

    const avgOutputLengthChars =
      window.reduce((sum, s) => sum + s.outputLengthChars, 0) / window.length;

    const confidenceSamples = window.filter(
      (s) => typeof s.confidence === "number"
    );
    const avgConfidence =
      confidenceSamples.length > 0
        ? confidenceSamples.reduce((sum, s) => sum + (s.confidence ?? 0), 0) /
          confidenceSamples.length
        : null;

    const anomalies: string[] = [];

    const minimumSampleSize =
      baseline?.minimumSampleSize ?? MIN_SAMPLE_SIZE_FOR_HEALTH;
    const maximumRefusalRate =
      baseline?.maximumRefusalRate ?? MAX_REFUSAL_RATE;
    const maximumP95LatencyMs =
      baseline?.maximumP95LatencyMs ?? MAX_P95_LATENCY_MS;
    const minimumAverageConfidence =
      baseline?.minimumAverageConfidence ?? MIN_CONFIDENCE_THRESHOLD;

    if (window.length >= minimumSampleSize) {
      if (refusalRate > maximumRefusalRate) {
        anomalies.push(
          `HIGH_REFUSAL_RATE: ${(refusalRate * 100).toFixed(1)}% (threshold ${(maximumRefusalRate * 100).toFixed(0)}%)`
        );
      }

      if (p95LatencyMs > maximumP95LatencyMs) {
        anomalies.push(
          `LATENCY_DEGRADATION: P95=${p95LatencyMs.toFixed(0)}ms (threshold ${maximumP95LatencyMs}ms)`
        );
      }

      if (
        avgConfidence !== null &&
        avgConfidence < minimumAverageConfidence
      ) {
        anomalies.push(
          `LOW_CONFIDENCE: avg=${(avgConfidence * 100).toFixed(1)}% (threshold ${(minimumAverageConfidence * 100).toFixed(0)}%)`
        );
      }
    }

    // Calculate Population Stability Index (PSI) on latency distribution (5 buckets)
    let psiScore: number | null = null;
    let psiDriftDetected = false;

    if (window.length >= 10) {
      const bucketCounts = [0, 0, 0, 0, 0]; // <500ms, 500-1000ms, 1000-2500ms, 2500-5000ms, >5000ms
      for (const lat of latencies) {
        const bucket =
          lat < 500 ? 0 : lat < 1000 ? 1 : lat < 2500 ? 2 : lat < 5000 ? 3 : 4;
        bucketCounts[bucket] = (bucketCounts[bucket] ?? 0) + 1;
      }
      const actualPct = bucketCounts.map((count) => Math.max(count / window.length, 0.001));
      // Baseline expected distribution (standard distribution across latencies)
      const expectedPct = [0.4, 0.3, 0.15, 0.1, 0.05];
      let psi = 0;
      for (let i = 0; i < 5; i++) {
        const actual = actualPct[i] ?? 0.001;
        const expected = expectedPct[i] ?? 0.001;
        psi += (actual - expected) * Math.log(actual / expected);
      }
      psiScore = Math.round(psi * 1e4) / 1e4;
      // Drift is an anomaly if PSI > 0.25 AND there are samples in elevated latency buckets (>1000ms)
      const elevatedCount =
        (bucketCounts[2] ?? 0) +
        (bucketCounts[3] ?? 0) +
        (bucketCounts[4] ?? 0);
      if (psiScore > 0.25 && elevatedCount > 0) {
        psiDriftDetected = true;
        anomalies.push(`PSI_DRIFT_DETECTED: PSI=${psiScore.toFixed(4)} (threshold 0.2500)`);
      }
    }

    return {
      modelId,
      windowStartAt: windowStart,
      windowEndAt: windowEnd,
      sampleCount: window.length,
      refusalRate: Math.round(refusalRate * 1e4) / 1e4,
      avgLatencyMs: Math.round(avgLatencyMs),
      p95LatencyMs: Math.round(p95LatencyMs),
      avgOutputLengthChars: Math.round(avgOutputLengthChars),
      avgConfidence:
        avgConfidence !== null
          ? Math.round(avgConfidence * 1e4) / 1e4
          : null,
      baseline,
      containmentTriggered,
      psiScore,
      psiDriftDetected,
      anomalies,
      healthy: anomalies.length === 0
    };
  }

  /**
   * List all model IDs that have been observed within the current window.
   */
  listTrackedModels(): string[] {
    const now = Date.now();
    const active: string[] = [];
    for (const [modelId, samples] of this.samples.entries()) {
      if (samples.some((s) => now - s.recordedAt < WINDOW_MS)) {
        active.push(modelId);
      }
    }
    return active;
  }
}
