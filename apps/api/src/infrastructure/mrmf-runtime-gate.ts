import type { Pool, PoolClient } from "pg";

import {
  ASSURANCE_CONTROLS,
  BUNDLED_POLICY,
  resolveControlProfile,
  toCatalogTier,
  type AnyTier,
  type AssuranceException,
  type ControlProfile,
  type LedgerTier,
  type PolicyBase,
  type TierControls
} from "../domain/mrmf/policy/index.js";
import { withTenantTransaction } from "./tenant-unit-of-work.js";

// Runtime inputs for catalog eligibility (RBI MRMF F06). Eligibility is
// evaluated synchronously on every chat turn and catalog listing, so the
// tenant's published control profile and its active assurance exceptions are
// read here, on startup and on a timer, and never per request. Anything that
// cannot be read falls back to the baseline profile with no exceptions: the
// strictest view, never "no rules".

export type MrmfGateMode = "shadow" | "enforce";

export type GateLogger = {
  warn: (obj: object, msg: string) => void;
};

/** One tenant's runtime governance: its profile and its waivers per model. */
export type TenantGovernanceView = {
  tenantId: string | null;
  profile: ControlProfile;
  exceptionsByModel: ReadonlyMap<string, readonly AssuranceException[]>;
  /** False for a baseline fallback (miss or load failure). */
  loaded: boolean;
};

export type RuntimeExceptionRow = AssuranceException & { modelId: string };

export type TenantGovernanceData = {
  /** The published framework's control overrides; null when none is published. */
  publishedOverrides: unknown;
  /** Why the published profile was rejected before resolution, if it was. */
  publishedRejection?: string;
  exceptions: RuntimeExceptionRow[];
};

export interface RuntimeGovernanceSource {
  listTenantIds(): Promise<string[]>;
  loadTenant(tenantId: string): Promise<TenantGovernanceData>;
}

const baselineView = (tenantId: string | null, policy: PolicyBase): TenantGovernanceView => ({
  tenantId,
  profile: resolveControlProfile(undefined, policy),
  exceptionsByModel: new Map(),
  loaded: false
});

const groupByModel = (rows: readonly RuntimeExceptionRow[]) => {
  const byModel = new Map<string, AssuranceException[]>();
  for (const { modelId, ...exception } of rows) {
    const list = byModel.get(modelId) ?? [];
    list.push(exception);
    byModel.set(modelId, list);
  }
  return byModel;
};

const toView = (tenantId: string, data: TenantGovernanceData, policy: PolicyBase): TenantGovernanceView => {
  const profile = data.publishedRejection
    ? {
        ...resolveControlProfile(undefined, policy),
        source: "BASELINE_INVALID_PUBLISHED" as const,
        adjustments: [data.publishedRejection]
      }
    : resolveControlProfile(data.publishedOverrides ?? undefined, policy);
  return {
    tenantId,
    profile,
    exceptionsByModel: groupByModel(data.exceptions),
    loaded: true
  };
};

const hasGovernanceData = (view: TenantGovernanceView): boolean =>
  view.profile.source !== "BASELINE" || view.exceptionsByModel.size > 0;

/**
 * Cached per-tenant control profiles and assurance exceptions, refreshed on
 * an interval and on demand (framework publish, exception grant/revoke).
 */
export class ActiveControlProfileProvider {
  private views = new Map<string, TenantGovernanceView>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly source: RuntimeGovernanceSource,
    private readonly logger: GateLogger,
    /** FEDERIS_MRMF_GATE_REFRESH_INTERVAL_MS */
    private readonly refreshIntervalMs: number,
    /** The validated policy data profiles are resolved from. */
    private readonly policy: PolicyBase
  ) {}

  async start(): Promise<void> {
    await this.refresh();
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(), this.refreshIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Reloads every known tenant. Never throws. */
  async refresh(): Promise<void> {
    let tenantIds: string[];
    try {
      tenantIds = await this.source.listTenantIds();
    } catch (error) {
      // Without the tenant list nothing is known to be current: drop every
      // view so evaluation uses the baseline with no waivers.
      this.views = new Map();
      this.logger.warn(
        { err: error, event: "mrmf.gate.profile_load_failed" },
        "MRMF runtime governance could not list tenants; using the baseline control profile with no exceptions"
      );
      return;
    }
    const known = new Set([...tenantIds, ...this.views.keys()]);
    await Promise.all([...known].map((tenantId) => this.refreshTenant(tenantId)));
  }

  /** Reloads one tenant. Never throws; a failure leaves the baseline view. */
  async refreshTenant(tenantId: string): Promise<void> {
    try {
      this.views.set(tenantId, toView(tenantId, await this.source.loadTenant(tenantId), this.policy));
    } catch (error) {
      this.views.set(tenantId, baselineView(tenantId, this.policy));
      this.logger.warn(
        { err: error, tenantId, event: "mrmf.gate.profile_load_failed" },
        "MRMF runtime governance could not be loaded for tenant; using the baseline control profile with no exceptions"
      );
    }
  }

  /**
   * The views eligibility is evaluated against. With a tenant, that tenant's
   * view (baseline on a miss). Without one — the shared catalog's listings and
   * gates — every tenant that has governance data must allow the model, so
   * one tenant's waiver never opens a model for another; baseline when no
   * tenant has published a profile or granted an exception.
   */
  viewsFor(tenantId?: string): TenantGovernanceView[] {
    if (tenantId) {
      const view = this.views.get(tenantId);
      if (view) return [view];
      return [baselineView(tenantId, this.policy)];
    }
    const governing = [...this.views.values()].filter(hasGovernanceData);
    return governing.length > 0 ? governing : [baselineView(null, this.policy)];
  }
}


/**
 * Process-wide runtime gate settings read by evaluateModelDeploymentEligibility
 * when its caller passes no explicit context. The defaults (enforce, baseline,
 * no exceptions) are what a process without a configured gate gets.
 */
export class MrmfRuntimeGate {
  readonly mode: MrmfGateMode;
  /** The validated policy data (bundled defaults unless the deployment supplies its own). */
  readonly policy: PolicyBase;
  private readonly provider: ActiveControlProfileProvider | undefined;
  private readonly logger: GateLogger | undefined;
  private readonly shadowLogIntervalMs: number;
  /**
   * How often a streaming response re-reads the catalog for the model's kill
   * switch (FEDERIS_MRMF_STREAM_RECHECK_INTERVAL_MS); 0 checks before every
   * chunk, which an unconfigured gate (tests, tools) does.
   */
  readonly streamRecheckIntervalMs: number;
  private readonly lastShadowLog = new Map<string, number>();
  private warnedMissingProvider = false;

  constructor(options: {
    mode?: MrmfGateMode;
    policy?: PolicyBase;
    provider?: ActiveControlProfileProvider;
    /** With a logger, how often one model's shadow denial is logged (FEDERIS_MRMF_GATE_SHADOW_LOG_INTERVAL_MS). */
    logging?: { logger: GateLogger; shadowLogIntervalMs: number };
    streamRecheckIntervalMs?: number;
  } = {}) {
    // A process without a configured gate enforces the bundled policy.
    this.mode = options.mode ?? "enforce";
    this.policy = options.policy ?? BUNDLED_POLICY;
    this.provider = options.provider;
    this.logger = options.logging?.logger;
    this.shadowLogIntervalMs = options.logging?.shadowLogIntervalMs ?? 0;
    this.streamRecheckIntervalMs = options.streamRecheckIntervalMs ?? 0;
  }

  /** The baseline profile under this gate's policy data. */
  baselineProfile(): ControlProfile {
    return resolveControlProfile(undefined, this.policy);
  }

  async start(): Promise<void> {
    if (!this.provider) {
      this.logger?.warn(
        { event: "mrmf.gate.no_durable_store" },
        "MRMF runtime governance has no durable store; the baseline control profile applies with no exceptions"
      );
      this.warnedMissingProvider = true;
      return;
    }
    await this.provider.start();
  }

  stop(): void {
    this.provider?.stop();
  }

  async refreshTenant(tenantId: string): Promise<void> {
    await this.provider?.refreshTenant(tenantId);
  }

  /** A model's tier controls under a tenant's profile (baseline on a miss). */
  tierControlsFor(tenantId: string, riskTier: AnyTier | undefined): TierControls {
    // An unrecorded tier is treated as the strictest one.
    return this.viewsFor(tenantId)[0]!.profile.byTier[toCatalogTier(riskTier ?? "CRITICAL")];
  }

  viewsFor(tenantId?: string): TenantGovernanceView[] {
    if (!this.provider) {
      if (!this.warnedMissingProvider && this.logger) {
        this.warnedMissingProvider = true;
        this.logger.warn(
          { event: "mrmf.gate.no_durable_store" },
          "MRMF runtime governance has no durable store; the baseline control profile applies with no exceptions"
        );
      }
      return [baselineView(tenantId ?? null, this.policy)];
    }
    return this.provider.viewsFor(tenantId);
  }

  /** Structured WARN for a shadow-mode denial, at most once per model and
   * reason set per interval (eligibility runs on every request). */
  reportShadowDenial(modelId: string, reasons: readonly string[], now = Date.now()): void {
    if (!this.logger || reasons.length === 0) return;
    const key = `${modelId}\u0000${reasons.join("\u0000")}`;
    const last = this.lastShadowLog.get(key);
    if (last !== undefined && now - last < this.shadowLogIntervalMs) return;
    this.lastShadowLog.set(key, now);
    this.logger.warn(
      { event: "mrmf.gate.shadow_denial", modelId, reasons },
      "mrmf.gate.shadow_denial"
    );
  }
}

let currentGate = new MrmfRuntimeGate();

export const getMrmfRuntimeGate = (): MrmfRuntimeGate => currentGate;

/** Installs `gate` process-wide; returns a function that restores the previous one. */
export const setMrmfRuntimeGate = (gate: MrmfRuntimeGate): (() => void) => {
  const previous = currentGate;
  currentGate = gate;
  return () => {
    if (currentGate === gate) currentGate = previous;
  };
};

// ── PostgreSQL source ───────────────────────────────────────────────────────

type ProfileRow = { profile_code: string; tier_threshold: string; control_overrides: unknown };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Combines the published framework's control-profile rows into the kernel's
 * override shape. A row for "ALL" carries the whole override object; a row
 * for one tier carries that tier's control overrides. Two rows setting the
 * same field are ambiguous policy, so the whole profile is rejected.
 */
export const composePublishedOverrides = (
  rows: readonly ProfileRow[]
): { overrides: unknown; rejection?: string } => {
  if (rows.length === 0) return { overrides: null };
  const composed: Record<string, unknown> = {};
  const byTier: Record<string, Record<string, unknown>> = {};
  const seen = new Map<string, string>();
  const claim = (path: string, profileCode: string): string | undefined => {
    const owner = seen.get(path);
    if (owner !== undefined) return `control profiles ${owner} and ${profileCode} both set ${path}`;
    seen.set(path, profileCode);
    return undefined;
  };

  for (const row of rows) {
    if (!isPlainObject(row.control_overrides)) {
      return { overrides: null, rejection: `control profile ${row.profile_code} overrides are not an object` };
    }
    let entries: Array<[string, Record<string, unknown>]>;
    if (row.tier_threshold === "ALL") {
      const { byTier: tiers, ...rest } = row.control_overrides;
      for (const [key, value] of Object.entries(rest)) {
        const conflict = claim(key, row.profile_code);
        if (conflict) return { overrides: null, rejection: conflict };
        composed[key] = value;
      }
      if (tiers === undefined) continue;
      if (!isPlainObject(tiers)) {
        return { overrides: null, rejection: `control profile ${row.profile_code} byTier is not an object` };
      }
      entries = [];
      for (const [tier, value] of Object.entries(tiers)) {
        if (!isPlainObject(value)) {
          return { overrides: null, rejection: `control profile ${row.profile_code} byTier.${tier} is not an object` };
        }
        entries.push([tier, value]);
      }
    } else {
      let tier: string;
      try {
        tier = toCatalogTier(row.tier_threshold as LedgerTier);
      } catch {
        return { overrides: null, rejection: `control profile ${row.profile_code} has unknown tier ${row.tier_threshold}` };
      }
      entries = [[tier, row.control_overrides]];
    }
    for (const [tier, controls] of entries) {
      for (const [field, value] of Object.entries(controls)) {
        const conflict = claim(`byTier.${tier}.${field}`, row.profile_code);
        if (conflict) return { overrides: null, rejection: conflict };
        (byTier[tier] ??= {})[field] = value;
      }
    }
  }
  if (Object.keys(byTier).length > 0) composed.byTier = byTier;
  return { overrides: composed };
};

const KNOWN_CONTROLS = new Set<string>(ASSURANCE_CONTROLS);

export class PostgresRuntimeGovernanceSource implements RuntimeGovernanceSource {
  constructor(
    private readonly pool: Pool,
    /** FEDERIS_MRMF_DB_STATEMENT_TIMEOUT_MS */
    private readonly statementTimeoutMs: number
  ) {}

  private async withTimeout<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
    await client.query(`SET LOCAL statement_timeout = ${Math.trunc(this.statementTimeoutMs)}`);
    return work();
  }

  async listTenantIds(): Promise<string[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // federis_tenants is visible in full only to the platform-admin role
      // (migration 0007); this read-only system job lists active tenants as
      // that role for the length of this transaction.
      await client.query("SELECT set_config('app.current_user_role', 'platform-admin', true)");
      const result = await this.withTimeout(client, () =>
        client.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM federis_tenants WHERE status = 'ACTIVE' ORDER BY tenant_id"
        )
      );
      await client.query("COMMIT");
      return result.rows.map((row) => row.tenant_id);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async loadTenant(tenantId: string): Promise<TenantGovernanceData> {
    return withTenantTransaction(this.pool, tenantId, (client) =>
      this.withTimeout(client, async () => {
        // In force: the approved version with the latest effective date that
        // has arrived (status + date; later approvals take over on their date).
        const framework = await client.query<{ id: string }>(
          `SELECT id FROM federis_mrmf_framework_versions
            WHERE tenant_id::text = $1
              AND publication_status = 'PUBLISHED'
              AND effective_from <= now()
            ORDER BY effective_from DESC, version_number DESC
            LIMIT 1`,
          [tenantId]
        );
        let publishedOverrides: unknown = null;
        let publishedRejection: string | undefined;
        const frameworkId = framework.rows[0]?.id;
        if (frameworkId) {
          const profiles = await client.query<ProfileRow>(
            `SELECT profile_code, tier_threshold, control_overrides
               FROM federis_control_profiles
              WHERE tenant_id::text = $1 AND framework_id = $2
              ORDER BY profile_code`,
            [tenantId, frameworkId]
          );
          const composed = composePublishedOverrides(profiles.rows);
          publishedOverrides = composed.overrides;
          publishedRejection = composed.rejection;
        }

        const exceptions = await client.query<{
          id: string;
          model_id: string;
          status: string;
          expires_at: Date | null;
          controls: string[] | null;
        }>(
          `SELECT id::text AS id, model_id, status, expires_at, controls
             FROM federis_model_exception_approvals
            WHERE tenant_id = $1
              AND exception_type = 'ASSURANCE_RESULT'
              AND status = 'ACTIVE'
              AND expires_at > now()`,
          [tenantId]
        );

        return {
          publishedOverrides,
          ...(publishedRejection ? { publishedRejection } : {}),
          exceptions: exceptions.rows.map((row) => ({
            id: row.id,
            modelId: row.model_id,
            status: row.status,
            expiresAt: row.expires_at,
            controls: (row.controls ?? []).filter((control) => KNOWN_CONTROLS.has(control))
          }))
        };
      })
    );
  }
}
