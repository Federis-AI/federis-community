// Service Health Checker — Fail-Closed Dependency Monitoring
//
// Probes every infrastructure dependency and maintains a health state map.
// When a component is UNAVAILABLE, all requests depending on it immediately
// return the appropriate error code — no attempt, no retry storm.
//
// Circuit-breaker: 5 consecutive failures → UNAVAILABLE for 30s before retrying.

import type { Pool } from "pg";

export type HealthStatus = "HEALTHY" | "DEGRADED" | "UNAVAILABLE" | "UNKNOWN";

export type ComponentHealth = {
  status: HealthStatus;
  consecutiveFailures: number;
  lastCheckedAt: string;
  unavailableSince: string | null;
  nextRetryAt: string | null;
};

export type ServiceCheckResult = {
  ok: boolean;
  durationMs: number;
  /** Why the check failed; absent when it passed. */
  error?: string;
};

export type ServiceHealthSnapshot = {
  overall: HealthStatus;
  components: Record<string, HealthStatus>;
  generatedAt: string;
};

type ComponentProbe = {
  name: string;
  probe: () => Promise<void>;
  timeoutMs: number;
};

type RetrievalAuth =
  | { apiKey: string }
  | { username: string; password: string };

const CIRCUIT_OPEN_FAILURES = 5;
const CIRCUIT_OPEN_DURATION_MS = 30_000;
const PROBE_INTERVAL_MS = 30_000;

const buildRetrievalHealthHeaders = (
  auth?: RetrievalAuth
): Record<string, string> => {
  if (!auth) return {};

  if ("apiKey" in auth) {
    const hasScheme = /^(ApiKey|Basic|Bearer)\s/u.test(auth.apiKey);
    return {
      Authorization: hasScheme ? auth.apiKey : `ApiKey ${auth.apiKey}`,
      ...(!hasScheme ? { "api-key": auth.apiKey } : {})
    };
  }

  return {
    Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`
  };
};

export class ServiceHealthChecker {
  private readonly state = new Map<string, ComponentHealth>();
  private interval: ReturnType<typeof setInterval> | null = null;
  private readonly probes: ComponentProbe[] = [];

  register(name: string, probe: () => Promise<void>, timeoutMs = 5_000): void {
    const entry: ComponentProbe = { name, probe, timeoutMs };
    const existingIndex = this.probes.findIndex((p) => p.name === name);
    if (existingIndex >= 0) {
      this.probes[existingIndex] = entry;
    } else {
      this.probes.push(entry);
    }
    this.state.set(name, {
      status: "UNKNOWN",
      consecutiveFailures: 0,
      lastCheckedAt: new Date().toISOString(),
      unavailableSince: null,
      nextRetryAt: null
    });
  }

  has(name: string): boolean {
    return this.probes.some((p) => p.name === name);
  }

  /**
   * Runs one registered probe now, outside the circuit breaker, and reports
   * what it found. A probe that does not answer within its timeout fails.
   */
  async check(name: string): Promise<ServiceCheckResult | null> {
    const registered = this.probes.find((p) => p.name === name);
    if (!registered) return null;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        registered.probe(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out after ${registered.timeoutMs}ms`)), registered.timeoutMs);
        })
      ]);
      return { ok: true, durationMs: Date.now() - startedAt };
    } catch (error) {
      return { ok: false, durationMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  isAvailable(name: string): boolean {
    const state = this.state.get(name);
    if (!state) return true; // unregistered component → not monitored → allow
    return state.status === "HEALTHY" || state.status === "DEGRADED";
  }

  getStatus(name: string): HealthStatus {
    return this.state.get(name)?.status ?? "UNKNOWN";
  }

  snapshot(): ServiceHealthSnapshot {
    const components: Record<string, HealthStatus> = {};
    for (const [name, health] of this.state) {
      components[name] = health.status;
    }
    const statuses = Object.values(components);
    const overall: HealthStatus =
      statuses.some((s) => s === "UNAVAILABLE") ? "UNAVAILABLE" :
      statuses.some((s) => s === "DEGRADED") ? "DEGRADED" :
      statuses.every((s) => s === "HEALTHY") ? "HEALTHY" : "UNKNOWN";

    return { overall, components, generatedAt: new Date().toISOString() };
  }

  private async runProbe(p: ComponentProbe): Promise<void> {
    const current = this.state.get(p.name)!;
    const now = new Date();

    // Circuit breaker: if open, check if retry window has passed
    if (current.status === "UNAVAILABLE" && current.nextRetryAt) {
      if (now < new Date(current.nextRetryAt)) return; // still in open state
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), p.timeoutMs);

    try {
      await p.probe();
      clearTimeout(timeout);
      // Success — reset
      this.state.set(p.name, {
        status: "HEALTHY",
        consecutiveFailures: 0,
        lastCheckedAt: now.toISOString(),
        unavailableSince: null,
        nextRetryAt: null
      });
    } catch {
      clearTimeout(timeout);
      const failures = current.consecutiveFailures + 1;
      const circuitOpen = failures >= CIRCUIT_OPEN_FAILURES;
      const nextRetryAt = circuitOpen
        ? new Date(now.getTime() + CIRCUIT_OPEN_DURATION_MS).toISOString()
        : null;

      this.state.set(p.name, {
        status: circuitOpen ? "UNAVAILABLE" : "DEGRADED",
        consecutiveFailures: failures,
        lastCheckedAt: now.toISOString(),
        unavailableSince: circuitOpen && !current.unavailableSince
          ? now.toISOString()
          : current.unavailableSince,
        nextRetryAt
      });
    }
  }

  async runAll(): Promise<void> {
    await Promise.allSettled(this.probes.map((p) => this.runProbe(p)));
  }

  start(): void {
    void this.runAll(); // run immediately on start
    this.interval = setInterval(() => void this.runAll(), PROBE_INTERVAL_MS);
    this.interval.unref?.();
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
}

// Factory: build and register probes for all Federis AI infrastructure components
export const buildServiceHealthChecker = (options: {
  pool: Pool | null;
  opaUrl?: string;
  retrievalUrl?: string;
  /** FEDERIS_RETRIEVAL_PROVIDER_MODE — which engine retrievalUrl is. */
  retrievalProvider?: string;
  retrievalAuth?: RetrievalAuth;
  inferenceGatewayUrl?: string;
  inferenceGatewayAuthToken?: string;
  keycloakJwksUrl?: string;
  fetcher?: typeof fetch;
}): ServiceHealthChecker => {
  const checker = new ServiceHealthChecker();
  const fetcher = options.fetcher ?? fetch;

  // Postgres
  if (options.pool) {
    checker.register("database", async () => {
      const client = await options.pool!.connect();
      try { await client.query("SELECT 1"); }
      finally { client.release(); }
    }, 3_000);
  }

  // OPA policy engine
  if (options.opaUrl) {
    checker.register("policyEngine", async () => {
      const res = await fetcher(`${options.opaUrl}/health`, { signal: AbortSignal.timeout(2_000) });
      if (!res.ok) throw new Error(`OPA health returned ${res.status}`);
    }, 2_000);
  }

  // Retrieval engine (OpenSearch/Qdrant) — probe the health endpoint
  if (options.retrievalUrl) {
    checker.register("retrievalEngine", async () => {
      // The configured provider says which engine this is; the hostname
      // is only a fallback (http://localhost:9200 is OpenSearch too).
      const isOpenSearch = options.retrievalProvider
        ? options.retrievalProvider === "opensearch" || options.retrievalProvider === "hybrid"
        : options.retrievalUrl!.includes("opensearch");
      const url = isOpenSearch
        ? `${options.retrievalUrl}/_cluster/health`
        : `${options.retrievalUrl}/healthz`;
      const headers = buildRetrievalHealthHeaders(options.retrievalAuth);
      const res = await fetcher(url, {
        headers,
        signal: AbortSignal.timeout(2_000)
      });
      if (!res.ok) throw new Error(`Retrieval health returned ${res.status}`);
    }, 2_000);
  }

  // Inference gateway
  if (options.inferenceGatewayUrl) {
    checker.register("inferenceGateway", async () => {
      const url = (options.inferenceGatewayUrl ?? "").replace("/v1/generate", "");
      const res = await fetcher(`${url}/health/live`, {
        headers: options.inferenceGatewayAuthToken
          ? { Authorization: `Bearer ${options.inferenceGatewayAuthToken}` }
          : undefined,
        signal: AbortSignal.timeout(3_000)
      });
      if (!res.ok) throw new Error(`Inference gateway health returned ${res.status}`);
    }, 3_000);
  }

  // Keycloak JWKS — verify it's reachable
  if (options.keycloakJwksUrl) {
    checker.register("identityProvider", async () => {
      const res = await fetcher(options.keycloakJwksUrl!, { signal: AbortSignal.timeout(2_000) });
      if (!res.ok) throw new Error(`JWKS endpoint returned ${res.status}`);
    }, 2_000);
  }

  return checker;
};
