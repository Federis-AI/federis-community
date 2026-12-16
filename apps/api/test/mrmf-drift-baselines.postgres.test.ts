import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it } from "vitest";

import { PostgresDriftTelemetrySource } from "../src/infrastructure/evaluation/drift-monitor.js";
import { withTenantTransaction } from "../src/infrastructure/tenant-unit-of-work.js";
import { createMrmfPgContext, describeIfPg, type MrmfPgContext } from "./helpers/mrmf-pg.js";

// Migration 0130 + PostgresDriftTelemetrySource, as the restricted app role:
// telemetry and baselines are tenant-scoped, a baseline is stored once per
// model version and can never be rewritten.

describeIfPg("MRMF drift telemetry and baselines (PostgreSQL)", () => {
  let ctx: MrmfPgContext;
  let other: MrmfPgContext;
  let source: PostgresDriftTelemetrySource;
  const modelId = `drift-model-${randomUUID()}`;
  const start = new Date("2026-09-01T00:00:00.000Z");
  const end = new Date("2026-09-08T00:00:00.000Z");

  beforeAll(async () => {
    ctx = createMrmfPgContext("drift-a");
    other = createMrmfPgContext("drift-b");
    source = new PostgresDriftTelemetrySource(ctx.appPool, async () => [ctx.tenantId, other.tenantId], 10_000);
    for (const [tenantId, latency] of [[ctx.tenantId, 900], [other.tenantId, 5000]] as const) {
      await withTenantTransaction(ctx.appPool, tenantId, async (client) => {
        for (let index = 0; index < 5; index += 1) {
          await client.query(
            `INSERT INTO federis_model_output_samples
               (tenant_id, model_id, request_id, recorded_at, latency_ms, output_length_chars, refused, confidence)
             VALUES ($1, $2, $3, $4, $5, 300, false, 0.9)`,
            [tenantId, modelId, randomUUID(), new Date(start.getTime() + index * 3_600_000), latency + index]
          );
        }
      });
    }
  });

  afterAll(async () => {
    await ctx.close();
    await other.close();
  });

  it("reads only the tenant's own telemetry", async () => {
    expect(await source.modelsWithTraffic(ctx.tenantId, start)).toEqual([modelId]);
    expect(await source.firstSampleAt(ctx.tenantId, modelId, new Date(0))).toEqual(start);
    const own = await source.readSamples(ctx.tenantId, modelId, start, end, 100);
    expect(own.map((sample) => sample.latencyMs)).toEqual([900, 901, 902, 903, 904]);
    expect(own[0]).toEqual({ latencyMs: 900, outputLengthChars: 300, refused: false, confidence: 0.9 });
  });

  it("stores a baseline once per version, visible only to its tenant", async () => {
    const baseline = { versionKey: "v1", windowStart: start, windowEnd: end, sampleCount: 5, features: { latencyMs: { edges: [902], proportions: [0.6, 0.4], sampleCount: 5 } } };
    const first = await source.saveBaseline(ctx.tenantId, modelId, baseline);
    const second = await source.saveBaseline(ctx.tenantId, modelId, { ...baseline, sampleCount: 99 });

    expect(second).toEqual(first);
    expect(first.sampleCount).toBe(5);
    expect(await source.getBaseline(ctx.tenantId, modelId, "v1")).toEqual(first);
    expect(await source.getBaseline(other.tenantId, modelId, "v1")).toBeNull();
  });

  it("refuses to rewrite a stored baseline (trigger, as the app role)", async () => {
    await expect(
      withTenantTransaction(ctx.appPool, ctx.tenantId, (client) =>
        client.query(`UPDATE federis_mrmf_drift_baselines SET sample_count = 1 WHERE model_id = $1`, [modelId])
      )
    ).rejects.toMatchObject({ code: "P0001", message: expect.stringMatching(/^MRMF_INVARIANT: a stored drift baseline cannot be changed/) });
  });
});
