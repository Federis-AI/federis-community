import type { ApprovedModelRecord } from "@federis/contracts";
import type { Pool, PoolClient } from "pg";

import {
  assessDrift,
  buildDriftBaseline,
  type DriftAssessment,
  type DriftBaselineFeatures,
  type DriftStatus,
  type DriftTelemetrySample,
  type TierControls
} from "../../domain/mrmf/policy/index.js";
import type { AdminRegistry } from "../admin-registry.js";
import type { OrganizationTenantResolver } from "../organization-tenant.js";
import { withTenantTransaction } from "../tenant-unit-of-work.js";
import type { MonitoringLogger, MonitoringResultRecorder } from "./monitoring-result-recorder.js";
import { ModelNotFoundError, patchModelMrmf } from "../admin-registry.js";

// §54(7) drift monitor: for every active catalog model and every tenant
// whose traffic it served, compares the most recent window of recorded
// per-request telemetry with a baseline taken from the first window of
// traffic after the model version went live (both windows from the tier's
// control profile).
// The maths is in the policy kernel (domain/mrmf/policy/drift.ts); this file
// reads telemetry, stores baselines and files results.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type StoredDriftBaseline = {
  id: string;
  versionKey: string;
  windowStart: Date;
  windowEnd: Date;
  sampleCount: number;
  features: DriftBaselineFeatures;
};

/** Where the monitor reads telemetry and keeps baselines (Postgres in production). */
export interface DriftTelemetrySource {
  listTenantIds(): Promise<string[]>;
  /** Catalog model ids with at least one recorded sample at or after `since`. */
  modelsWithTraffic(tenantId: string, since: Date): Promise<string[]>;
  firstSampleAt(tenantId: string, modelId: string, notBefore: Date): Promise<Date | null>;
  readSamples(tenantId: string, modelId: string, from: Date, to: Date, limit: number): Promise<DriftTelemetrySample[]>;
  getBaseline(tenantId: string, modelId: string, versionKey: string): Promise<StoredDriftBaseline | null>;
  /** Stores the baseline unless one exists for that version; returns the stored one. */
  saveBaseline(tenantId: string, modelId: string, baseline: Omit<StoredDriftBaseline, "id">): Promise<StoredDriftBaseline>;
}

/** The version a baseline belongs to, and when that version went live. */
export const driftVersionOf = (model: ApprovedModelRecord): { versionKey: string; activatedAt: Date } => {
  const activatedAt = new Date(model.deployedAt ?? model.approvedAt);
  return {
    versionKey: model.modelVersionId ?? `${model.providerModelId}@${activatedAt.toISOString()}`,
    activatedAt
  };
};

const STATUS_RANK: Record<Exclude<DriftStatus, "NOT_ASSESSED">, number> = { PASS: 0, WATCH: 1, FAIL: 2 };

export type DriftModelOutcome = {
  modelId: string;
  /** Worst assessed status across tenants; absent when no tenant could be assessed. */
  status?: Exclude<DriftStatus, "NOT_ASSESSED">;
  byTenant: Array<{ tenantId: string; assessment: DriftAssessment }>;
};

export class DriftMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<DriftModelOutcome[]> | null = null;

  constructor(
    private readonly deps: {
      adminRegistry: Pick<AdminRegistry, "getModelCatalog" | "upsertModel" | "mutateModel">;
      source: DriftTelemetrySource;
      recorder: MonitoringResultRecorder;
      /** The tier controls (thresholds) that apply to a model in a tenant. */
      controlsFor: (tenantId: string, model: ApprovedModelRecord) => TierControls;
      logger: MonitoringLogger;
      /** The ledger tenant a catalog model's results are filed under. */
      governanceTenantOf: OrganizationTenantResolver;
      /** Upper bound on samples read per window, so one busy model can't exhaust memory. */
      maxSamplesPerWindow: number;
      /** Window used to find which tenants a model served recently. */
      trafficLookbackHours: number;
    }
  ) {}

  /** Sweeps now and then every `intervalMs`; overlapping sweeps share one run. */
  start(intervalMs: number): void {
    if (this.timer) return;
    void this.runShared();
    this.timer = setInterval(() => void this.runShared(), intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  private runShared(): Promise<DriftModelOutcome[]> {
    this.running ??= this.runOnce().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** One sweep. Never throws: a failing model or tenant is logged and skipped. */
  async runOnce(now = new Date()): Promise<DriftModelOutcome[]> {
    const { logger } = this.deps;
    let models: ApprovedModelRecord[];
    let trafficByTenant: Map<string, Set<string>>;
    try {
      models = (await this.deps.adminRegistry.getModelCatalog()).models.filter(
        (model) => model.status === "APPROVED" && model.mrmf?.lifecycleState === "ACTIVE"
      );
      trafficByTenant = await this.trafficByTenant(new Date(now.getTime() - this.deps.trafficLookbackHours * HOUR_MS));
    } catch (error) {
      logger.error({ err: error }, "mrmf.drift.sweep_failed");
      return [];
    }

    const outcomes: DriftModelOutcome[] = [];
    for (const model of models) {
      const tenants = [...trafficByTenant].filter(([, ids]) => ids.has(model.id)).map(([tenantId]) => tenantId);
      if (tenants.length === 0) continue;
      const outcome: DriftModelOutcome = { modelId: model.id, byTenant: [] };
      for (const tenantId of tenants) {
        try {
          const assessment = await this.assessTenant(model, tenantId, now);
          outcome.byTenant.push({ tenantId, assessment });
          if (assessment.status !== "NOT_ASSESSED" && (!outcome.status || STATUS_RANK[assessment.status] > STATUS_RANK[outcome.status])) {
            outcome.status = assessment.status;
          }
        } catch (error) {
          logger.warn({ err: error, modelId: model.id, tenantId }, "mrmf.drift.assessment_failed");
        }
      }
      if (outcome.status) await this.updateCatalog(model, outcome.status, now);
      outcomes.push(outcome);
    }
    return outcomes;
  }

  private async trafficByTenant(since: Date): Promise<Map<string, Set<string>>> {
    const result = new Map<string, Set<string>>();
    for (const tenantId of await this.deps.source.listTenantIds()) {
      try {
        const ids = await this.deps.source.modelsWithTraffic(tenantId, since);
        if (ids.length > 0) result.set(tenantId, new Set(ids));
      } catch (error) {
        this.deps.logger.warn({ err: error, tenantId }, "mrmf.drift.traffic_read_failed");
      }
    }
    return result;
  }

  private async assessTenant(model: ApprovedModelRecord, tenantId: string, now: Date): Promise<DriftAssessment> {
    const { source, recorder } = this.deps;
    const controls = this.deps.controlsFor(tenantId, model);
    const { versionKey, activatedAt } = driftVersionOf(model);
    const notAssessed = (reason: string): DriftAssessment => ({ status: "NOT_ASSESSED", reason, features: [] });

    let baseline = await source.getBaseline(tenantId, model.id, versionKey);
    let assessment: DriftAssessment | undefined;
    if (!baseline) {
      const start = await source.firstSampleAt(tenantId, model.id, activatedAt);
      if (!start) {
        assessment = notAssessed("no traffic recorded since this model version went live");
      } else {
        const end = new Date(start.getTime() + controls.driftBaselineWindowDays * DAY_MS);
        if (now < end) {
          assessment = notAssessed(`the baseline window is still collecting traffic until ${end.toISOString()}`);
        } else {
          const built = buildDriftBaseline(
            await source.readSamples(tenantId, model.id, start, end, this.deps.maxSamplesPerWindow),
            controls
          );
          if (!built.ok) {
            // The window is fixed by the version's first traffic, so a thin
            // baseline stays thin; a new model version gets a fresh one.
            assessment = notAssessed(`${built.reason}; a new baseline is taken when the model version changes`);
          } else {
            baseline = await source.saveBaseline(tenantId, model.id, {
              versionKey,
              windowStart: start,
              windowEnd: end,
              sampleCount: built.sampleCount,
              features: built.features
            });
          }
        }
      }
    }

    const currentWindow = {
      start: new Date(now.getTime() - controls.driftCurrentWindowHours * HOUR_MS),
      end: now,
      sampleCount: 0
    };
    if (baseline && !assessment) {
      const current = await source.readSamples(tenantId, model.id, currentWindow.start, now, this.deps.maxSamplesPerWindow);
      currentWindow.sampleCount = current.length;
      assessment = assessDrift(baseline.features, current, controls);
    }
    const result = assessment ?? notAssessed("no baseline");

    await recorder.recordDrift({
      tenantId: this.deps.governanceTenantOf(model),
      trafficTenantId: tenantId,
      catalogModelId: model.id,
      assessment: result,
      currentWindow,
      ...(baseline
        ? {
            baseline: {
              id: baseline.id,
              versionKey: baseline.versionKey,
              windowStart: baseline.windowStart,
              windowEnd: baseline.windowEnd,
              sampleCount: baseline.sampleCount
            }
          }
        : {}),
      thresholds: {
        driftPsiWatch: controls.driftPsiWatch,
        driftPsiFail: controls.driftPsiFail,
        driftMinimumSamples: controls.driftMinimumSamples
      }
    });
    return result;
  }

  private async updateCatalog(model: ApprovedModelRecord, status: Exclude<DriftStatus, "NOT_ASSESSED">, now: Date): Promise<void> {
    // Applied to the current record, so a concurrent governance edit is kept.
    await patchModelMrmf(this.deps.adminRegistry, model.id, () => ({ driftStatus: status, driftLastAssessedAt: now.toISOString() })).catch(
      (error: unknown) => {
        // A model removed while it was being measured has nothing to record.
        if (!(error instanceof ModelNotFoundError)) throw error;
      }
    );
  }
}

// ── PostgreSQL source ───────────────────────────────────────────────────────

type BaselineRow = {
  id: string;
  version_key: string;
  window_start: Date;
  window_end: Date;
  sample_count: number;
  features: DriftBaselineFeatures;
};

const toBaseline = (row: BaselineRow): StoredDriftBaseline => ({
  id: row.id,
  versionKey: row.version_key,
  windowStart: row.window_start,
  windowEnd: row.window_end,
  sampleCount: row.sample_count,
  features: row.features
});

/**
 * Telemetry and baselines in Postgres. Every read runs in the tenant's own
 * transaction (RLS), with a statement timeout; the tenant list comes from
 * the caller (the runtime governance source already lists active tenants).
 */
export class PostgresDriftTelemetrySource implements DriftTelemetrySource {
  constructor(
    private readonly pool: Pool,
    private readonly listTenants: () => Promise<string[]>,
    private readonly statementTimeoutMs: number
  ) {}

  listTenantIds(): Promise<string[]> {
    return this.listTenants();
  }

  private read<T>(tenantId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      await client.query(`SET LOCAL statement_timeout = ${Math.trunc(this.statementTimeoutMs)}`);
      return work(client);
    });
  }

  modelsWithTraffic(tenantId: string, since: Date): Promise<string[]> {
    return this.read(tenantId, async (client) =>
      (
        await client.query<{ model_id: string }>(
          `SELECT DISTINCT model_id FROM federis_model_output_samples
            WHERE tenant_id = $1 AND recorded_at >= $2`,
          [tenantId, since]
        )
      ).rows.map((row) => row.model_id)
    );
  }

  firstSampleAt(tenantId: string, modelId: string, notBefore: Date): Promise<Date | null> {
    return this.read(tenantId, async (client) =>
      (
        await client.query<{ first: Date | null }>(
          `SELECT MIN(recorded_at) AS first FROM federis_model_output_samples
            WHERE tenant_id = $1 AND model_id = $2 AND recorded_at >= $3`,
          [tenantId, modelId, notBefore]
        )
      ).rows[0]?.first ?? null
    );
  }

  readSamples(tenantId: string, modelId: string, from: Date, to: Date, limit: number): Promise<DriftTelemetrySample[]> {
    return this.read(tenantId, async (client) =>
      (
        await client.query<{ latency_ms: number; output_length_chars: number; refused: boolean; confidence: string | null }>(
          `SELECT latency_ms, output_length_chars, refused, confidence
             FROM federis_model_output_samples
            WHERE tenant_id = $1 AND model_id = $2 AND recorded_at >= $3 AND recorded_at < $4
            ORDER BY recorded_at
            LIMIT $5`,
          [tenantId, modelId, from, to, limit]
        )
      ).rows.map((row) => ({
        latencyMs: row.latency_ms,
        outputLengthChars: row.output_length_chars,
        refused: row.refused,
        confidence: row.confidence === null ? null : Number(row.confidence)
      }))
    );
  }

  getBaseline(tenantId: string, modelId: string, versionKey: string): Promise<StoredDriftBaseline | null> {
    return this.read(tenantId, async (client) => {
      const row = (
        await client.query<BaselineRow>(
          `SELECT id::text AS id, version_key, window_start, window_end, sample_count, features
             FROM federis_mrmf_drift_baselines
            WHERE tenant_id = $1 AND model_id = $2 AND version_key = $3`,
          [tenantId, modelId, versionKey]
        )
      ).rows[0];
      return row ? toBaseline(row) : null;
    });
  }

  saveBaseline(tenantId: string, modelId: string, baseline: Omit<StoredDriftBaseline, "id">): Promise<StoredDriftBaseline> {
    return withTenantTransaction(this.pool, tenantId, async (client) => {
      await client.query(
        `INSERT INTO federis_mrmf_drift_baselines
           (tenant_id, model_id, version_key, window_start, window_end, sample_count, features)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         ON CONFLICT (tenant_id, model_id, version_key) DO NOTHING`,
        [tenantId, modelId, baseline.versionKey, baseline.windowStart, baseline.windowEnd, baseline.sampleCount, JSON.stringify(baseline.features)]
      );
      // A concurrent sweep may have stored it first; the stored one wins.
      const row = (
        await client.query<BaselineRow>(
          `SELECT id::text AS id, version_key, window_start, window_end, sample_count, features
             FROM federis_mrmf_drift_baselines
            WHERE tenant_id = $1 AND model_id = $2 AND version_key = $3`,
          [tenantId, modelId, baseline.versionKey]
        )
      ).rows[0]!;
      return toBaseline(row);
    });
  }
}
