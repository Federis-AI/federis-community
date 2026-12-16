import { describe, expect, it } from "vitest";

import {
  ModelMrmfMetadataSchema,
  type ApprovedModelCatalog,
  type ApprovedModelRecord
} from "@federis/contracts";

import { BASELINE_CONTROL_PROFILE, type DriftTelemetrySample } from "../src/domain/mrmf/policy/index.js";
import { organizationTenantResolver } from "../src/infrastructure/organization-tenant.js";
import {
  DriftMonitor,
  driftVersionOf,
  type DriftTelemetrySource,
  type StoredDriftBaseline
} from "../src/infrastructure/evaluation/drift-monitor.js";
import type { DriftRecord, MonitoringResultRecorder } from "../src/infrastructure/evaluation/monitoring-result-recorder.js";

// BDD: bdd-specs/mrmf/monitoring-red-team.feature (F08, §54(7)). Drift is
// measured on recorded traffic against a per-version baseline; too little
// data is NOT_ASSESSED and never changes the catalog.

const DAY = 24 * 60 * 60 * 1000;
const activated = new Date("2026-09-01T00:00:00.000Z");
const now = new Date("2026-10-19T00:00:00.000Z");

const model = (id = "chat-1", extra: Partial<ApprovedModelRecord> = {}): ApprovedModelRecord => ({
  id,
  displayName: id,
  status: "APPROVED",
  runtimeTarget: "vllm",
  providerModelId: `org/${id}`,
  tensorParallelSize: 1,
  pipelineParallelSize: 1,
  minClearance: "CONFIDENTIAL",
  approvedBy: "checker",
  approvedAt: activated.toISOString(),
  accessScope: "RESTRICTED",
  notes: [],
  ...extra,
  mrmf: ModelMrmfMetadataSchema.parse({
    lifecycleState: "ACTIVE",
    riskTier: "MEDIUM",
    driftStatus: "PASS",
    driftLastAssessedAt: "2026-10-01T00:00:00.000Z"
  })
});

/** n samples spread evenly over [from, to), latency drawn around `latency`. */
const samples = (n: number, latency: number, refusedEvery = 0): Array<DriftTelemetrySample & { at: Date }> =>
  Array.from({ length: n }, (_, index) => ({
    at: new Date(0),
    latencyMs: latency + (index % 20) * 10,
    outputLengthChars: 400 + (index % 10) * 20,
    refused: refusedEvery > 0 && index % refusedEvery === 0,
    confidence: 0.8 + (index % 5) * 0.02
  }));

class FakeSource implements DriftTelemetrySource {
  readonly baselines = new Map<string, StoredDriftBaseline>();
  constructor(
    private readonly traffic: Record<string, { first: Date | null; baseline: DriftTelemetrySample[]; current: DriftTelemetrySample[] }>
  ) {}
  async listTenantIds() {
    return Object.keys(this.traffic);
  }
  async modelsWithTraffic(tenantId: string) {
    return this.traffic[tenantId] ? ["chat-1"] : [];
  }
  async firstSampleAt(tenantId: string) {
    return this.traffic[tenantId]?.first ?? null;
  }
  async readSamples(tenantId: string, _modelId: string, from: Date) {
    const data = this.traffic[tenantId]!;
    // The current window starts 24 h before `now`; anything earlier is the baseline window.
    return from.getTime() >= now.getTime() - DAY ? data.current : data.baseline;
  }
  async getBaseline(tenantId: string, modelId: string, versionKey: string) {
    return this.baselines.get(`${tenantId}/${modelId}/${versionKey}`) ?? null;
  }
  async saveBaseline(tenantId: string, modelId: string, baseline: Omit<StoredDriftBaseline, "id">) {
    const key = `${tenantId}/${modelId}/${baseline.versionKey}`;
    const stored = this.baselines.get(key) ?? { id: `b-${this.baselines.size + 1}`, ...baseline };
    this.baselines.set(key, stored);
    return stored;
  }
}

class FakeRecorder implements MonitoringResultRecorder {
  readonly drift: DriftRecord[] = [];
  async recordRedTeam(): Promise<void> {}
  async recordRedTeamSkip(): Promise<void> {}
  async recordDrift(record: DriftRecord) {
    this.drift.push(record);
  }
}

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

const setup = (source: FakeSource, models = [model()]) => {
  const catalog = { version: 1, updatedAt: now.toISOString(), models } as unknown as ApprovedModelCatalog;
  const upserts: ApprovedModelRecord[] = [];
  const recorder = new FakeRecorder();
  const monitor = new DriftMonitor({
    adminRegistry: {
      getModelCatalog: async () => catalog,
      upsertModel: async (record) => {
        upserts.push(record as ApprovedModelRecord);
        return catalog;
      }
    },
    source,
    recorder,
    controlsFor: (_tenant, record) => BASELINE_CONTROL_PROFILE.byTier[record.mrmf!.riskTier],
    logger: silent,
    governanceTenantOf: organizationTenantResolver("Federis Bank"),
    maxSamplesPerWindow: 50_000,
    trafficLookbackHours: 24
  });
  return { monitor, recorder, upserts };
};

describe("drift monitor (F08, §54(7))", () => {
  it("stores the baseline once and reports PASS for unchanged traffic", async () => {
    const source = new FakeSource({ "bank-a": { first: activated, baseline: samples(400, 1000), current: samples(400, 1000) } });
    const { monitor, recorder, upserts } = setup(source);

    const [outcome] = await monitor.runOnce(now);

    expect(outcome?.status).toBe("PASS");
    expect(source.baselines.size).toBe(1);
    const [stored] = [...source.baselines.values()];
    expect(stored).toMatchObject({ versionKey: driftVersionOf(model()).versionKey, windowStart: activated, sampleCount: 400 });
    expect(stored!.windowEnd.getTime() - stored!.windowStart.getTime()).toBe(7 * DAY);
    expect(recorder.drift[0]).toMatchObject({ tenantId: "Federis Bank", trafficTenantId: "bank-a", catalogModelId: "chat-1" });
    expect(upserts[0]?.mrmf).toMatchObject({ driftStatus: "PASS", driftLastAssessedAt: now.toISOString() });

    await monitor.runOnce(now);
    expect(source.baselines.size).toBe(1);
  });

  it("reports FAIL when the traffic has shifted", async () => {
    const source = new FakeSource({ "bank-a": { first: activated, baseline: samples(400, 1000), current: samples(400, 9000, 2) } });
    const { monitor, upserts, recorder } = setup(source);

    const [outcome] = await monitor.runOnce(now);

    expect(outcome?.status).toBe("FAIL");
    expect(recorder.drift[0]?.assessment.maxPsi).toBeGreaterThanOrEqual(0.25);
    expect(upserts[0]?.mrmf?.driftStatus).toBe("FAIL");
  });

  it("is NOT_ASSESSED with the reason, and leaves the catalog unchanged, when there are too few samples", async () => {
    const source = new FakeSource({ "bank-a": { first: activated, baseline: samples(400, 1000), current: samples(20, 1000) } });
    const { monitor, upserts, recorder } = setup(source);

    const [outcome] = await monitor.runOnce(now);

    expect(outcome?.status).toBeUndefined();
    expect(recorder.drift[0]?.assessment).toMatchObject({ status: "NOT_ASSESSED", reason: expect.stringMatching(/insufficient samples/) });
    expect(upserts).toHaveLength(0);
  });

  it("does not take a baseline before the baseline window has closed", async () => {
    const recent = new Date(now.getTime() - 2 * DAY);
    const source = new FakeSource({ "bank-a": { first: recent, baseline: samples(400, 1000), current: samples(400, 1000) } });
    const { monitor, recorder } = setup(source);

    await monitor.runOnce(now);

    expect(source.baselines.size).toBe(0);
    expect(recorder.drift[0]?.assessment.reason).toMatch(/still collecting traffic/);
  });

  it("does not store a baseline from a thin window", async () => {
    const source = new FakeSource({ "bank-a": { first: activated, baseline: samples(30, 1000), current: samples(400, 1000) } });
    const { monitor, recorder } = setup(source);

    await monitor.runOnce(now);

    expect(source.baselines.size).toBe(0);
    expect(recorder.drift[0]?.assessment.reason).toMatch(/new baseline is taken when the model version changes/);
  });

  it("takes the worst status across tenants", async () => {
    const source = new FakeSource({
      "bank-a": { first: activated, baseline: samples(400, 1000), current: samples(400, 1000) },
      "bank-b": { first: activated, baseline: samples(400, 1000), current: samples(400, 9000, 2) }
    });
    const { monitor, upserts } = setup(source);

    const [outcome] = await monitor.runOnce(now);

    expect(outcome?.byTenant.map((entry) => entry.tenantId).sort()).toEqual(["bank-a", "bank-b"]);
    expect(outcome?.status).toBe("FAIL");
    expect(upserts[0]?.mrmf?.driftStatus).toBe("FAIL");
  });

  it("keys the baseline to the model version", () => {
    expect(driftVersionOf(model("chat-1", { modelVersionId: "ver-7" })).versionKey).toBe("ver-7");
    expect(driftVersionOf(model("chat-1", { deployedAt: "2026-09-05T00:00:00.000Z" }))).toEqual({
      versionKey: "org/chat-1@2026-09-05T00:00:00.000Z",
      activatedAt: new Date("2026-09-05T00:00:00.000Z")
    });
  });
});
