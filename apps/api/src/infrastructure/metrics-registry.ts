import { MetricsSnapshotSchema, type MetricsSnapshot } from "@federis/contracts";

import type { MetricsRegistry } from "../domain/ports.js";

// Bounds how many per-request timing samples are kept per metric name, so
// a long-running process's timingSamples map can't grow unbounded — oldest
// samples for a metric are dropped once this is exceeded.
const MAX_TIMING_SAMPLES_PER_METRIC = 500;

interface TimingSample {
  durationMs: number;
  requestId?: string;
  recordedAt: string;
}

export class InMemoryMetricsRegistry implements MetricsRegistry {
  private readonly counters = new Map<string, number>();
  private readonly timingsMs = new Map<string, number>();
  // Recent per-request samples per metric, so concurrent requests recording
  // the same metric name don't silently overwrite each other the way the
  // single-value timingsMs map above does — lets a future consumer compute
  // real percentiles/averages and attribute a given timing to its request.
  private readonly timingSamples = new Map<string, TimingSample[]>();
  private readonly circuitState = new Map<string, string>();
  private readonly gauges = new Map<string, number>();

  incrementCounter(name: string, value = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + value);
  }

  recordTiming(name: string, durationMs: number, requestId?: string): void {
    const rounded = Number(durationMs.toFixed(2));
    this.timingsMs.set(name, rounded);

    const samples = this.timingSamples.get(name) ?? [];
    samples.push({ durationMs: rounded, requestId, recordedAt: new Date().toISOString() });
    if (samples.length > MAX_TIMING_SAMPLES_PER_METRIC) {
      samples.splice(0, samples.length - MAX_TIMING_SAMPLES_PER_METRIC);
    }
    this.timingSamples.set(name, samples);
  }

  setCircuitState(name: string, state: string): void {
    this.circuitState.set(name, state);
  }

  // Set a point-in-time gauge value — e.g. inference queue depth for KEDA autoscaling.
  setGauge(name: string, value: number): void {
    this.gauges.set(name, value);
  }

  snapshot(): MetricsSnapshot {
    return MetricsSnapshotSchema.parse({
      productName: "Federis AI",
      counters: Object.fromEntries(this.counters),
      timingsMs: Object.fromEntries(this.timingsMs),
      timingSamples: Object.fromEntries(this.timingSamples),
      circuitState: Object.fromEntries(this.circuitState),
      gauges: Object.fromEntries(this.gauges),
      generatedAt: new Date().toISOString()
    });
  }
}
