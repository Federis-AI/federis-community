import { ApprovedModelCatalogSchema, type ApprovedModelCatalog } from "@federis/contracts";
import { z } from "zod/v3";

// Sole owner of this gateway replica's approved-model catalog.
//
// Authoritative mode (sourceUrl set): federis-api's
// GET /internal/inference-gateway/model-catalog is the only source of truth.
// Every replica — api, worker or hybrid role, any runtime engine — pulls it
// itself on startup and revalidates on an interval with If-None-Match, so a
// replica's freshness never depends on a push having reached it. A push to
// /v1/catalog/reload is only a "revalidate now" trigger; its body is ignored.
//
// The bootstrap catalog (static ConfigMap file) is installed as revision 0:
// it is never served in authoritative mode and any real revision (>= 1)
// replaces it. Installs are monotonic and whole-object — a response carrying
// a lower revision than the one installed is rejected.
//
// Age is measured from the last successful contact with the source (200 or
// 304). Within maxAgeMs a failed refresh keeps the last-known-good catalog
// ("degraded"); beyond it the replica fails closed — not ready, and admission
// answers 503 rather than serving a catalog of unknown staleness.
//
// Static mode (sourceUrl unset): legacy behaviour, unchanged — bootstrap file
// at startup, push body installs whatever it carries.
//
// Never logs, exposes or stores catalog credentials: status() and the
// structured log events carry revisions, counts and error messages only.

export type CatalogSyncState =
  | "static"
  | "uninitialized"
  | "live"
  | "degraded"
  | "fail_closed";

export type CatalogRefreshOutcome =
  | "installed"
  | "not_modified"
  | "unchanged"
  | "rejected"
  | "failed"
  | "static";

export type CatalogSyncStatus = {
  source: "authoritative" | "static";
  state: CatalogSyncState;
  revision: number;
  modelCount: number;
  lastContactAt: string | null;
  ageMs: number | null;
  maxAgeMs: number | null;
  lastError: string | null;
};

export type CatalogSyncMetrics = {
  refreshTotal: number;
  installedTotal: number;
  notModifiedTotal: number;
  rejectedTotal: number;
  failedTotal: number;
};

const CatalogSourceResponseSchema = z.object({
  revision: z.number().int().positive(),
  catalog: ApprovedModelCatalogSchema
});

export class CatalogSync {
  private catalog: ApprovedModelCatalog;
  private revision = 0;
  private lastContactAt: number | undefined;
  private lastError: string | undefined;
  private lastErrorAt: number | undefined;
  private inflight: Promise<CatalogRefreshOutcome> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  readonly metrics: CatalogSyncMetrics = {
    refreshTotal: 0,
    installedTotal: 0,
    notModifiedTotal: 0,
    rejectedTotal: 0,
    failedTotal: 0
  };

  constructor(
    private readonly options: {
      bootstrap: ApprovedModelCatalog;
      sourceUrl?: string | undefined;
      authToken?: string | undefined;
      pollIntervalMs: number;
      maxAgeMs?: number | undefined;
      requestTimeoutMs?: number;
      fetcher: typeof fetch;
      now?: () => number;
      log?: (event: Record<string, unknown>) => void;
      random?: () => number;
    }
  ) {
    this.catalog = options.bootstrap;
    if (options.sourceUrl && !options.maxAgeMs) {
      throw new Error("CatalogSync authoritative mode requires maxAgeMs.");
    }
  }

  get authoritative(): boolean {
    return Boolean(this.options.sourceUrl);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private log(event: Record<string, unknown>): void {
    (this.options.log ?? ((payload) => console.warn(JSON.stringify(payload))))(event);
  }

  current(): ApprovedModelCatalog {
    return this.catalog;
  }

  currentRevision(): number {
    return this.revision;
  }

  state(): CatalogSyncState {
    if (!this.authoritative) return "static";
    if (this.revision === 0 || this.lastContactAt === undefined) return "uninitialized";
    if (this.now() - this.lastContactAt > this.options.maxAgeMs!) return "fail_closed";
    if (this.lastErrorAt !== undefined && this.lastErrorAt > this.lastContactAt) return "degraded";
    return "live";
  }

  // Whether admission may use current(). False → callers answer 503.
  servable(): boolean {
    const state = this.state();
    return state === "static" || state === "live" || state === "degraded";
  }

  status(): CatalogSyncStatus {
    return {
      source: this.authoritative ? "authoritative" : "static",
      state: this.state(),
      revision: this.revision,
      modelCount: this.catalog.models.length,
      lastContactAt:
        this.lastContactAt === undefined ? null : new Date(this.lastContactAt).toISOString(),
      ageMs: this.lastContactAt === undefined ? null : this.now() - this.lastContactAt,
      maxAgeMs: this.options.maxAgeMs ?? null,
      lastError: this.lastError ?? null
    };
  }

  // Legacy static mode only: install a pushed catalog body as-is.
  installStatic(catalog: ApprovedModelCatalog): void {
    if (this.authoritative) {
      throw new Error("installStatic is not permitted in authoritative mode.");
    }
    this.catalog = catalog;
  }

  // Single-flight: concurrent triggers (timer, push, startup) share one
  // in-flight request, so responses can never be applied out of order.
  refresh(reason: string): Promise<CatalogRefreshOutcome> {
    if (!this.authoritative) return Promise.resolve("static");
    if (!this.inflight) {
      this.inflight = this.pull(reason).finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  private recordFailure(reason: string, message: string, outcome: "failed" | "rejected"): CatalogRefreshOutcome {
    this.lastError = message;
    this.lastErrorAt = this.now();
    if (outcome === "rejected") this.metrics.rejectedTotal += 1;
    else this.metrics.failedTotal += 1;
    this.log({
      event: outcome === "rejected" ? "catalog_refresh_rejected" : "catalog_refresh_failed",
      reason,
      error: message,
      revision: this.revision,
      state: this.state()
    });
    return outcome;
  }

  private async pull(reason: string): Promise<CatalogRefreshOutcome> {
    this.metrics.refreshTotal += 1;
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.options.authToken) headers.authorization = `Bearer ${this.options.authToken}`;
    if (this.revision > 0) headers["if-none-match"] = `"${this.revision}"`;

    let response: Response;
    try {
      response = await this.options.fetcher(this.options.sourceUrl!, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 10_000)
      });
    } catch (error) {
      return this.recordFailure(reason, error instanceof Error ? error.message : String(error), "failed");
    }

    if (response.status === 304) {
      if (this.revision === 0) {
        return this.recordFailure(reason, "304 Not Modified with no installed revision", "rejected");
      }
      this.lastContactAt = this.now();
      this.metrics.notModifiedTotal += 1;
      return "not_modified";
    }
    if (!response.ok) {
      // Body deliberately not read into logs — status only.
      return this.recordFailure(reason, `HTTP ${response.status}`, "failed");
    }

    let parsed: z.infer<typeof CatalogSourceResponseSchema>;
    try {
      parsed = CatalogSourceResponseSchema.parse(await response.json());
    } catch (error) {
      // Only the zod issue paths/messages, never the payload itself.
      const message =
        error instanceof z.ZodError
          ? `invalid catalog payload: ${error.issues
              .slice(0, 3)
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; ")}`
          : `unparseable catalog payload: ${error instanceof Error ? error.message : String(error)}`;
      return this.recordFailure(reason, message, "rejected");
    }

    const etag = response.headers.get("etag");
    if (etag && etag.replace(/^W\//, "") !== `"${parsed.revision}"`) {
      return this.recordFailure(
        reason,
        `ETag ${etag} does not match body revision ${parsed.revision}`,
        "rejected"
      );
    }

    if (parsed.revision < this.revision) {
      return this.recordFailure(
        reason,
        `revision ${parsed.revision} is older than installed revision ${this.revision}`,
        "rejected"
      );
    }

    this.lastContactAt = this.now();
    if (parsed.revision === this.revision) {
      return "unchanged";
    }
    const previousRevision = this.revision;
    this.catalog = parsed.catalog;
    this.revision = parsed.revision;
    this.metrics.installedTotal += 1;
    this.log({
      event: "catalog_installed",
      reason,
      previousRevision,
      revision: parsed.revision,
      modelCount: parsed.catalog.models.length
    });
    return "installed";
  }

  // Startup pull, then periodic revalidation with ±10% jitter so replicas
  // started together don't revalidate in lockstep.
  start(): void {
    if (!this.authoritative || this.timer || this.stopped) return;
    const schedule = (): void => {
      if (this.stopped) return;
      const jitter = 1 + ((this.options.random ?? Math.random)() * 0.2 - 0.1);
      this.timer = setTimeout(() => {
        void this.refresh("interval").finally(schedule);
      }, Math.max(1, Math.round(this.options.pollIntervalMs * jitter)));
      this.timer.unref?.();
    };
    void this.refresh("startup").finally(schedule);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

// /v1/catalog response shape: credentials never leave the gateway.
export const redactCatalogApiKeys = (catalog: ApprovedModelCatalog): ApprovedModelCatalog => ({
  ...catalog,
  models: catalog.models.map((model) => {
    const rest = { ...model };
    delete rest.apiKey;
    return rest;
  })
});
