import type { TierControls } from "./control-profile.js";

// §54(7) drift: population stability index (PSI) of a model's observed
// per-request telemetry, current window against a per-version baseline.
// Pure maths; the sweep (infrastructure/evaluation/drift-monitor.ts) reads
// the telemetry and stores the baseline.

// Windows, bin count, smoothing and thresholds are the tier's control profile
// (driftBaselineWindowDays, driftCurrentWindowHours, driftQuantileBins,
// driftEmptyBinProportion, driftPsiWatch/Fail, driftMinimumSamples).

/** One served request as the output monitor recorded it. */
export type DriftTelemetrySample = {
  latencyMs: number;
  outputLengthChars: number;
  refused: boolean;
  /** Hallucination-shield confidence; absent on requests that had none. */
  confidence: number | null;
};

export const DRIFT_FEATURES = ["latencyMs", "outputLengthChars", "refused", "confidence"] as const;
export type DriftFeature = (typeof DRIFT_FEATURES)[number];

// Confidence is not recorded on every request; its absence must not stop the
// other features from being assessed.
const OPTIONAL_FEATURES: ReadonlySet<DriftFeature> = new Set(["confidence"]);
// Refusal is a yes/no outcome: one fixed cut at 0 keeps "refused" and "not
// refused" in separate bins whatever the baseline rate is.
const FIXED_EDGES: Partial<Record<DriftFeature, number[]>> = { refused: [0] };

export type DriftFeatureBaseline = { edges: number[]; proportions: number[]; sampleCount: number };
export type DriftBaselineFeatures = Partial<Record<DriftFeature, DriftFeatureBaseline>>;

export type DriftStatus = "PASS" | "WATCH" | "FAIL" | "NOT_ASSESSED";

export type DriftFeatureResult = {
  feature: DriftFeature;
  status: DriftStatus;
  psi?: number;
  baselineSamples: number;
  currentSamples: number;
  reason?: string;
};

export type DriftAssessment = {
  status: DriftStatus;
  reason?: string;
  maxPsi?: number;
  features: DriftFeatureResult[];
};

const featureValues = (samples: readonly DriftTelemetrySample[], feature: DriftFeature): number[] => {
  const values: number[] = [];
  for (const sample of samples) {
    const value = feature === "refused" ? (sample.refused ? 1 : 0) : sample[feature];
    if (typeof value === "number" && Number.isFinite(value)) values.push(value);
  }
  return values;
};

/** Interior cut points at the baseline's quantiles, de-duplicated; bins are open-ended. */
export const quantileEdges = (values: readonly number[], bins: number): number[] => {
  if (values.length === 0) return [];
  const sorted = [...values].sort((left, right) => left - right);
  const edges: number[] = [];
  for (let index = 1; index < bins; index += 1) {
    const edge = sorted[Math.min(sorted.length - 1, Math.ceil((index * sorted.length) / bins) - 1)]!;
    if (edges[edges.length - 1] !== edge) edges.push(edge);
  }
  return edges;
};

/** Share of values per bin: (-inf, e0], (e0, e1], …, (eN, +inf). */
export const binProportions = (values: readonly number[], edges: readonly number[]): number[] => {
  const counts = new Array<number>(edges.length + 1).fill(0);
  for (const value of values) {
    let bin = edges.findIndex((edge) => value <= edge);
    if (bin === -1) bin = edges.length;
    counts[bin] = counts[bin]! + 1;
  }
  return counts.map((count) => (values.length === 0 ? 0 : count / values.length));
};

/** PSI = Σ (actual − expected) · ln(actual / expected) over the same bins. */
export const populationStabilityIndex = (
  expected: readonly number[],
  actual: readonly number[],
  emptyBinProportion: number
): number => {
  if (expected.length !== actual.length) {
    throw new Error("PSI needs the same bins on both sides");
  }
  let psi = 0;
  for (let index = 0; index < expected.length; index += 1) {
    const e = Math.max(expected[index]!, emptyBinProportion);
    const a = Math.max(actual[index]!, emptyBinProportion);
    psi += (a - e) * Math.log(a / e);
  }
  return psi;
};

export const classifyPsi = (psi: number, controls: TierControls): "PASS" | "WATCH" | "FAIL" => {
  if (psi >= controls.driftPsiFail) return "FAIL";
  if (psi >= controls.driftPsiWatch) return "WATCH";
  return "PASS";
};

const insufficient = (window: string, count: number, minimum: number) =>
  `insufficient samples: the ${window} window has ${count} of ${minimum} required`;

export type DriftBaselineBuild =
  | { ok: true; features: DriftBaselineFeatures; sampleCount: number }
  | { ok: false; reason: string };

/**
 * Bins the baseline window. Fails when the required features have fewer
 * samples than the tier minimum; an optional feature with too few samples
 * is simply left out of the baseline.
 */
export const buildDriftBaseline = (
  samples: readonly DriftTelemetrySample[],
  controls: TierControls
): DriftBaselineBuild => {
  if (samples.length < controls.driftMinimumSamples) {
    return { ok: false, reason: insufficient("baseline", samples.length, controls.driftMinimumSamples) };
  }
  const features: DriftBaselineFeatures = {};
  for (const feature of DRIFT_FEATURES) {
    const values = featureValues(samples, feature);
    if (values.length < controls.driftMinimumSamples) continue;
    const edges = FIXED_EDGES[feature] ?? quantileEdges(values, controls.driftQuantileBins);
    features[feature] = { edges, proportions: binProportions(values, edges), sampleCount: values.length };
  }
  return { ok: true, features, sampleCount: samples.length };
};

const STATUS_ORDER: readonly DriftStatus[] = ["PASS", "WATCH", "FAIL"];

/**
 * Current window against the stored baseline. Too few current samples is
 * NOT_ASSESSED with the reason — never PASS. The overall status is the
 * worst status of the assessed features.
 */
export const assessDrift = (
  baseline: DriftBaselineFeatures,
  current: readonly DriftTelemetrySample[],
  controls: TierControls
): DriftAssessment => {
  const minimum = controls.driftMinimumSamples;
  const features: DriftFeatureResult[] = [];
  for (const feature of DRIFT_FEATURES) {
    const reference = baseline[feature];
    const values = featureValues(current, feature);
    const counts = { baselineSamples: reference?.sampleCount ?? 0, currentSamples: values.length };
    if (!reference) {
      features.push({ feature, status: "NOT_ASSESSED", ...counts, reason: insufficient("baseline", 0, minimum) });
    } else if (values.length < minimum) {
      features.push({ feature, status: "NOT_ASSESSED", ...counts, reason: insufficient("current", values.length, minimum) });
    } else {
      const psi = populationStabilityIndex(
        reference.proportions,
        binProportions(values, reference.edges),
        controls.driftEmptyBinProportion
      );
      features.push({ feature, status: classifyPsi(psi, controls), psi, ...counts });
    }
  }

  const missingRequired = features.find((result) => result.status === "NOT_ASSESSED" && !OPTIONAL_FEATURES.has(result.feature));
  if (missingRequired) {
    return { status: "NOT_ASSESSED", reason: `${missingRequired.feature}: ${missingRequired.reason}`, features };
  }
  const assessed = features.filter((result) => result.psi !== undefined);
  const status = assessed.reduce<DriftStatus>(
    (worst, result) => (STATUS_ORDER.indexOf(result.status) > STATUS_ORDER.indexOf(worst) ? result.status : worst),
    "PASS"
  );
  return { status, maxPsi: Math.max(...assessed.map((result) => result.psi!)), features };
};
