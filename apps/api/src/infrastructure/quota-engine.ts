// Quota Engine — runtime enforcement of the department → workspace → user
// quota hierarchy, and of API key rate limits.
//
// Hierarchy. A request is made by a user, optionally inside a workspace. It
// counts against every scope that applies:
//   USER        the requesting user (their override in federis_user_quotas)
//   WORKSPACE   the workspace the request is made in (federis_workspaces)
//   DEPARTMENT  the workspace's owning department, or — when the request is in
//               no workspace, or the workspace has no owner — the user's own
//               department (federis_departments)
// Usage rolls up: one request adds to the counters of all of them. Each scope's
// limit is compared with that scope's own aggregate counter, and the request is
// allowed only if every scope still has room. When several are exhausted the
// tightest (lowest) limit decides. A user override can therefore only narrow
// what the department and workspace allow, never widen it.
//
// Limit types enforced:
//   1. Requests per minute (RPM)         — sliding window per scope
//   2. Tokens per minute (TPM)           — sliding window per scope
//   3. Monthly token budget              — PostgresTokenBudgetGovernor (same hierarchy)
//   4. Concurrent requests               — in-flight counter per scope
//
// Every decision taken against a resolved policy is written to
// federis_quota_decisions (stage RATE). An audit write that fails denies the
// request like any other unavailable quota store.
//
// API keys cover agents, workflows, and any service-account access — keyed by
// keyId (checkApiKey below).
//
// Production uses PostgreSQL for policy reads and atomic request reservations.
// The in-memory path is retained only for explicit local-demo/test construction.

import type { Pool, PoolClient } from "pg";

// ── Types ──────────────────────────────────────────────────────────────────

export type QuotaScope = "DEPARTMENT" | "WORKSPACE" | "USER";

export type QuotaPolicy = {
  tenantId: string;
  // department-level (null when no department quota applies)
  deptId: string | null;
  deptCode: string | null;
  rateLimitRpm: number | null;            // null = no limit
  rateLimitTokensPerMin: number | null;
  maxConcurrentRequests: number | null;
  tokenBudgetMonthly: number;             // 0 = no limit
  // workspace-level (null when the request is in no workspace)
  workspaceId: string | null;
  workspaceActive: boolean;
  workspaceRateLimitRpm: number | null;
  workspaceRateLimitTokensPerMin: number | null;
  workspaceMaxConcurrentRequests: number | null;
  // user-level override (populated when userId is supplied)
  userRateLimitRpm: number | null;
  userRateLimitTokensPerMin: number | null;
  userMaxConcurrentRequests: number | null;
  userTokenBudgetMonthly: number | null;  // null = inherit from dept
  userRequestsEnabled: boolean;
  /** The key the department's counters are kept under. */
  deptKey: string;
};

export type QuotaCheckResult = {
  allowed: boolean;
  reason: string | null;
  limitType: "RPM" | "TPM" | "CONCURRENT" | "USER_DISABLED" | "SCOPE_DISABLED" | "BUDGET" | null;
  /** The scope whose limit decided a denial (the tightest exhausted one). */
  decidingScope?: QuotaScope | null;
  // Headers to include in the response
  headers: {
    "X-RateLimit-Limit-RPM"?: string;
    "X-RateLimit-Remaining-RPM"?: string;
    "X-RateLimit-Reset-RPM"?: string;
    "X-RateLimit-Limit-TPM"?: string;
    "X-RateLimit-Remaining-TPM"?: string;
    "X-Concurrent-Limit"?: string;
    "X-Concurrent-Active"?: string;
    "X-Budget-Monthly"?: string;
    "X-Budget-Consumed"?: string;
  };
};

/** check() plus the reservation it made, released once the request ends. */
export type QuotaReservation = QuotaCheckResult & { release(): Promise<void> };

export type QuotaRequest = {
  tenantId: string;
  userId: string;
  department: string;
  /** The workspace the request is made in; the caller must have checked membership. */
  workspaceId?: string | null;
  requestId?: string | null;
  estimatedTokens?: number;
  classification?: "PUBLIC" | "CONFIDENTIAL" | "SECRET" | "TOP_SECRET";
};

// One scope a request counts against, with its effective limits.
type ScopeLimits = {
  scope: QuotaScope;
  id: string;
  windowKey: string;
  concurrencyKey: string;
  /** Whether in-flight requests are counted for this scope. */
  tracksConcurrency: boolean;
  rpm: number | null;
  tpm: number | null;
  concurrent: number | null;
};

type ScopeUsage = { requests: number; tokens: number; concurrent: number; windowStart: number };

type Violation = {
  scope: ScopeLimits;
  limitType: "RPM" | "TPM" | "CONCURRENT";
  limit: number;
  usage: ScopeUsage;
};

// ── In-memory sliding window counter ──────────────────────────────────────

type WindowEntry = { count: number; tokens: number; windowStart: number };

const RPM_WINDOW_MS = 60_000;
const POLICY_TTL_MS = 60_000;
const DEFAULT_ESTIMATED_TOKENS = 500;

const SCOPE_ORDER: Record<QuotaScope, number> = { DEPARTMENT: 0, WORKSPACE: 1, USER: 2 };
const SCOPE_LABEL: Record<QuotaScope, string> = { DEPARTMENT: "department", WORKSPACE: "workspace", USER: "user" };

const quotaStoreUnavailable = (error: unknown): Error =>
  error instanceof Error && error.message.startsWith("DURABLE_QUOTA_STORE_UNAVAILABLE:")
    ? error
    : new Error(`DURABLE_QUOTA_STORE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`);

const classificationWeight = (classification: QuotaRequest["classification"]): number => {
  // Phase 4.3: Classification-weighted rate limits. Higher-classification
  // requests consume more of the rate limit budget because they carry greater
  // governance overhead and risk. A TOP_SECRET request at RPM=60 effectively
  // limits to 6 req/min.
  switch (classification) {
    case "TOP_SECRET":   return 10;
    case "SECRET":       return 4;
    case "CONFIDENTIAL": return 2;
    default:             return 1;
  }
};

// The scopes a request counts against, department first.
export const quotaScopesFor = (policy: QuotaPolicy, input: QuotaRequest): ScopeLimits[] => {
  const weight = classificationWeight(input.classification);
  const rpm = (raw: number | null) => (raw === null ? null : Math.max(1, Math.floor(raw / weight)));
  const scopes: ScopeLimits[] = [];
  if (policy.deptId) {
    scopes.push({
      scope: "DEPARTMENT",
      id: policy.deptId,
      windowKey: `dept:${policy.tenantId}:${policy.deptKey}`,
      concurrencyKey: `${policy.tenantId}:${policy.deptKey}`,
      tracksConcurrency: true,
      rpm: rpm(policy.rateLimitRpm),
      tpm: policy.rateLimitTokensPerMin,
      concurrent: policy.maxConcurrentRequests
    });
  }
  if (policy.workspaceId) {
    scopes.push({
      scope: "WORKSPACE",
      id: policy.workspaceId,
      windowKey: `ws:${policy.tenantId}:${policy.workspaceId}`,
      concurrencyKey: `ws-concurrent:${policy.tenantId}:${policy.workspaceId}`,
      tracksConcurrency: true,
      rpm: rpm(policy.workspaceRateLimitRpm),
      tpm: policy.workspaceRateLimitTokensPerMin,
      concurrent: policy.workspaceMaxConcurrentRequests
    });
  }
  scopes.push({
    scope: "USER",
    id: input.userId,
    windowKey: `user:${policy.tenantId}:${input.userId}`,
    concurrencyKey: `user-concurrent:${policy.tenantId}:${input.userId}`,
    tracksConcurrency: policy.userMaxConcurrentRequests !== null || policy.userRateLimitTokensPerMin !== null,
    rpm: rpm(policy.userRateLimitRpm),
    tpm: policy.userRateLimitTokensPerMin,
    concurrent: policy.userMaxConcurrentRequests
  });
  return scopes;
};

// Every exhausted scope; the tightest limit first, department before
// workspace before user on a tie.
const violationsFor = (scopes: ScopeLimits[], usage: Map<string, ScopeUsage>, estimatedTokens: number): Violation[] => {
  const found: Violation[] = [];
  for (const scope of scopes) {
    const current = usage.get(scope.windowKey) ?? { requests: 0, tokens: 0, concurrent: 0, windowStart: Date.now() };
    if (scope.rpm !== null && current.requests >= scope.rpm) {
      found.push({ scope, limitType: "RPM", limit: scope.rpm, usage: current });
    }
    if (scope.tpm !== null && current.tokens + estimatedTokens > scope.tpm) {
      found.push({ scope, limitType: "TPM", limit: scope.tpm, usage: current });
    }
    if (scope.concurrent !== null && current.concurrent >= scope.concurrent) {
      found.push({ scope, limitType: "CONCURRENT", limit: scope.concurrent, usage: current });
    }
  }
  const typeOrder = { RPM: 0, TPM: 1, CONCURRENT: 2 } as const;
  return found.sort(
    (a, b) =>
      typeOrder[a.limitType] - typeOrder[b.limitType] ||
      a.limit - b.limit ||
      SCOPE_ORDER[a.scope.scope] - SCOPE_ORDER[b.scope.scope]
  );
};

const denialReason = (violation: Violation): string => {
  const label = SCOPE_LABEL[violation.scope.scope];
  switch (violation.limitType) {
    case "RPM":
      return `Rate limit exceeded: ${violation.limit} requests per minute (${label} limit).`;
    case "TPM":
      return violation.scope.scope === "DEPARTMENT"
        ? `Department token-per-minute quota exceeded: ${violation.limit} tokens/min.`
        : `${label.charAt(0).toUpperCase()}${label.slice(1)} token-per-minute quota exceeded: ${violation.limit} tokens/min.`;
    case "CONCURRENT":
      return `Too many concurrent requests: limit is ${violation.limit} for this ${label}.`;
  }
};

const deniedResult = (violation: Violation): QuotaCheckResult => {
  const resetAt = Math.ceil((violation.usage.windowStart + RPM_WINDOW_MS) / 1000);
  const headers: QuotaCheckResult["headers"] =
    violation.limitType === "RPM"
      ? {
          "X-RateLimit-Limit-RPM": String(violation.limit),
          "X-RateLimit-Remaining-RPM": "0",
          "X-RateLimit-Reset-RPM": String(resetAt)
        }
      : violation.limitType === "TPM"
        ? {
            "X-RateLimit-Limit-TPM": String(violation.limit),
            "X-RateLimit-Remaining-TPM": String(Math.max(0, violation.limit - violation.usage.tokens))
          }
        : {
            "X-Concurrent-Limit": String(violation.limit),
            "X-Concurrent-Active": String(violation.usage.concurrent)
          };
  return {
    allowed: false,
    reason: denialReason(violation),
    limitType: violation.limitType,
    decidingScope: violation.scope.scope,
    headers
  };
};

// Informational headers for an allowed request: the scope with the least
// room left for each limit type.
const allowedResult = (scopes: ScopeLimits[], usage: Map<string, ScopeUsage>): QuotaCheckResult => {
  const headers: QuotaCheckResult["headers"] = {};
  let rpmRoom: { limit: number; remaining: number; resetAt: number } | null = null;
  let concurrentRoom: { limit: number; active: number } | null = null;
  for (const scope of scopes) {
    const current = usage.get(scope.windowKey) ?? { requests: 0, tokens: 0, concurrent: 0, windowStart: Date.now() };
    if (scope.rpm !== null) {
      const remaining = Math.max(0, scope.rpm - current.requests);
      if (!rpmRoom || remaining < rpmRoom.remaining) {
        rpmRoom = { limit: scope.rpm, remaining, resetAt: Math.ceil((current.windowStart + RPM_WINDOW_MS) / 1000) };
      }
    }
    if (scope.concurrent !== null && (!concurrentRoom || scope.concurrent - current.concurrent < concurrentRoom.limit - concurrentRoom.active)) {
      concurrentRoom = { limit: scope.concurrent, active: current.concurrent };
    }
  }
  if (rpmRoom) {
    headers["X-RateLimit-Limit-RPM"] = String(rpmRoom.limit);
    headers["X-RateLimit-Remaining-RPM"] = String(rpmRoom.remaining);
    headers["X-RateLimit-Reset-RPM"] = String(rpmRoom.resetAt);
  }
  if (concurrentRoom) {
    headers["X-Concurrent-Limit"] = String(concurrentRoom.limit);
    headers["X-Concurrent-Active"] = String(concurrentRoom.active);
  }
  return { allowed: true, reason: null, limitType: null, decidingScope: null, headers };
};

// ── QuotaEngine ─────────────────────────────────────────────────────────────

export class QuotaEngine {
  // Sliding window state: key = "dept:…", "ws:…", "user:…" or "apikey:…"
  private readonly rpmWindows = new Map<string, WindowEntry>();
  // In-flight concurrent request counts, per scope's concurrency key
  private readonly concurrentCounts = new Map<string, number>();
  // Policy cache: key = "tenantId:department:workspaceId:userId"
  private readonly policyCache = new Map<string, { policy: QuotaPolicy; cachedAt: number }>();

  constructor(
    private readonly pool: Pool | null,
    private readonly options: { durableCounters?: boolean } = {}
  ) {}

  private get durableCounters(): boolean {
    return this.options.durableCounters === true && this.pool !== null;
  }

  private static cacheKey(tenantId: string, department: string, workspaceId: string | null | undefined, userId: string): string {
    return `${tenantId}:${department}:${workspaceId ?? ""}:${userId}`;
  }

  // Load the quota policy for a user (+ workspace) + department, with TTL cache.
  private async loadPolicy(input: QuotaRequest): Promise<QuotaPolicy | null> {
    const { tenantId, department, userId } = input;
    const workspaceId = input.workspaceId ?? null;
    const cacheKey = QuotaEngine.cacheKey(tenantId, department, workspaceId, userId);
    const cached = this.policyCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < POLICY_TTL_MS) {
      return cached.policy;
    }

    if (!this.pool) return null; // local-demo mode — no enforcement from DB

    try {
      const client = await this.pool.connect();
      try {
        // A transaction, so the tenant set here governs every read below
        // (row-level security) and is cleared when it ends.
        await client.query("BEGIN");
        await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);

        type WorkspaceRow = {
          workspace_id: string;
          owner_dept_id: string | null;
          status: string;
          rate_limit_rpm: number | null;
          rate_limit_tokens_per_min: number | null;
          max_concurrent_requests: number | null;
        };
        const workspace = workspaceId
          ? (
              await client.query<WorkspaceRow>(
                `SELECT w.workspace_id, w.owner_dept_id, w.status,
                        w.rate_limit_rpm, w.rate_limit_tokens_per_min, w.max_concurrent_requests
                   FROM federis_workspaces w
                  WHERE w.tenant_id = $1 AND w.workspace_id = $2
                  LIMIT 1`,
                [tenantId, workspaceId]
              )
            ).rows[0]
          : undefined;

        type DeptRow = {
          dept_id: string;
          dept_code: string;
          rate_limit_rpm: number | null;
          rate_limit_tokens_per_min: number | null;
          max_concurrent_requests: number | null;
          token_budget_monthly: string;
        };
        // The workspace's owner when it has one, otherwise the user's own
        // department.
        const deptResult = workspace?.owner_dept_id
          ? await client.query<DeptRow>(
              `SELECT d.dept_id, d.code AS dept_code,
                      d.rate_limit_rpm, d.rate_limit_tokens_per_min,
                      d.max_concurrent_requests, d.token_budget_monthly
               FROM federis_departments d
               WHERE d.tenant_id = $1 AND d.dept_id = $2
                 AND d.status = 'ACTIVE'
               LIMIT 1`,
              [tenantId, workspace.owner_dept_id]
            )
          : await client.query<DeptRow>(
              `SELECT d.dept_id, d.code AS dept_code,
                      d.rate_limit_rpm, d.rate_limit_tokens_per_min,
                      d.max_concurrent_requests, d.token_budget_monthly
               FROM federis_departments d
               WHERE d.tenant_id = $1 AND (d.code = $2 OR d.name = $2)
                 AND d.status = 'ACTIVE'
               LIMIT 1`,
              [tenantId, department]
            );
        const dept = deptResult.rows[0];
        if (!dept && !workspace) {
          await client.query("COMMIT");
          return null;
        }

        const userResult = await client.query<{
          rate_limit_rpm: number | null;
          rate_limit_tokens_per_min: number | null;
          max_concurrent_requests: number | null;
          token_budget_monthly: number | null;
          requests_enabled: boolean;
        }>(
          `SELECT rate_limit_rpm, rate_limit_tokens_per_min,
                  max_concurrent_requests, token_budget_monthly, requests_enabled
           FROM federis_user_quotas
           WHERE tenant_id = $1 AND user_id = $2
             AND (effective_from IS NULL OR effective_from <= NOW())
             AND (effective_until IS NULL OR effective_until > NOW())
           LIMIT 1`,
          [tenantId, userId]
        );
        await client.query("COMMIT");
        const userOverride = userResult.rows[0] ?? null;

        const policy: QuotaPolicy = {
          tenantId,
          deptId: dept?.dept_id ?? null,
          deptCode: dept?.dept_code ?? null,
          // Counters stay under the name the caller used for its own
          // department, and under the owner's code for an owned workspace.
          deptKey: workspace?.owner_dept_id && dept ? dept.dept_code : department,
          rateLimitRpm: dept?.rate_limit_rpm ?? null,
          rateLimitTokensPerMin: dept?.rate_limit_tokens_per_min ?? null,
          maxConcurrentRequests: dept?.max_concurrent_requests ?? null,
          tokenBudgetMonthly: Number(dept?.token_budget_monthly ?? 0),
          workspaceId: workspace?.workspace_id ?? null,
          workspaceActive: workspace ? workspace.status === "ACTIVE" : true,
          workspaceRateLimitRpm: workspace?.rate_limit_rpm ?? null,
          workspaceRateLimitTokensPerMin: workspace?.rate_limit_tokens_per_min ?? null,
          workspaceMaxConcurrentRequests: workspace?.max_concurrent_requests ?? null,
          userRateLimitRpm: userOverride?.rate_limit_rpm ?? null,
          userRateLimitTokensPerMin: userOverride?.rate_limit_tokens_per_min ?? null,
          userMaxConcurrentRequests: userOverride?.max_concurrent_requests ?? null,
          userTokenBudgetMonthly: userOverride?.token_budget_monthly ?? null,
          userRequestsEnabled: userOverride?.requests_enabled ?? true
        };

        this.policyCache.set(cacheKey, { policy, cachedAt: Date.now() });
        return policy;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* keep the original error */ }
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      // Quota state is a security boundary. A database outage must not turn
      // an unavailable policy store into an implicit allow.
      throw quotaStoreUnavailable(error);
    }
  }

  // Get or initialise a sliding window entry.
  private getWindow(key: string): WindowEntry {
    const now = Date.now();
    const entry = this.rpmWindows.get(key);
    if (!entry || now - entry.windowStart >= RPM_WINDOW_MS) {
      const fresh: WindowEntry = { count: 0, tokens: 0, windowStart: now };
      this.rpmWindows.set(key, fresh);
      return fresh;
    }
    return entry;
  }

  // Writes one decision row. Runs on the caller's client when it already holds
  // a tenant transaction, otherwise in its own.
  private async auditDecision(
    input: QuotaRequest,
    policy: QuotaPolicy,
    scopes: ScopeLimits[],
    usage: Map<string, ScopeUsage>,
    result: QuotaCheckResult,
    client?: PoolClient
  ): Promise<void> {
    if (!this.pool) return;
    const details = {
      estimatedTokens: input.estimatedTokens ?? DEFAULT_ESTIMATED_TOKENS,
      classification: input.classification ?? "PUBLIC",
      scopes: scopes.map((scope) => {
        const current = usage.get(scope.windowKey);
        return {
          scope: scope.scope,
          id: scope.id,
          limits: { rpm: scope.rpm, tpm: scope.tpm, concurrent: scope.concurrent },
          usage: current ? { requests: current.requests, tokens: current.tokens, concurrent: current.concurrent } : null
        };
      })
    };
    const write = async (target: PoolClient) =>
      target.query(
        `INSERT INTO federis_quota_decisions
           (tenant_id, request_id, user_id, dept_id, workspace_id, stage, outcome,
            deciding_scope, limit_type, reason, details)
         VALUES ($1, $2, $3, $4, $5, 'RATE', $6, $7, $8, $9, $10)`,
        [
          policy.tenantId,
          input.requestId ?? null,
          input.userId,
          policy.deptId,
          policy.workspaceId,
          result.allowed ? "ALLOWED" : "DENIED",
          result.decidingScope ?? null,
          result.limitType,
          result.reason ?? "Within every applicable quota.",
          JSON.stringify(details)
        ]
      );
    if (client) {
      await write(client);
      return;
    }
    try {
      const own = await this.pool.connect();
      try {
        await own.query("BEGIN");
        await own.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", policy.tenantId]);
        await write(own);
        await own.query("COMMIT");
      } catch (error) {
        try { await own.query("ROLLBACK"); } catch { /* keep the original error */ }
        throw error;
      } finally {
        own.release();
      }
    } catch (error) {
      throw quotaStoreUnavailable(error);
    }
  }

  private async beginWindowTransaction(): Promise<PoolClient> {
    if (!this.pool) {
      throw new Error("DURABLE_QUOTA_STORE_UNAVAILABLE: PostgreSQL is not configured.");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      return client;
    } catch (error) {
      client.release();
      throw new Error(
        `DURABLE_QUOTA_STORE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async loadDurableWindow(client: PoolClient, scopeKey: string): Promise<{
    requestCount: number;
    tokenCount: number;
    concurrentCount: number;
    windowStart: Date;
  }> {
    await client.query(
      `INSERT INTO federis_quota_windows (scope_key)
       VALUES ($1)
       ON CONFLICT (scope_key) DO NOTHING`,
      [scopeKey]
    );
    const result = await client.query<{
      request_count: string | number;
      token_count: string | number;
      concurrent_count: string | number;
      window_start: Date | string;
    }>(
      `SELECT request_count, token_count, concurrent_count, window_start
         FROM federis_quota_windows
        WHERE scope_key = $1
        FOR UPDATE`,
      [scopeKey]
    );
    const row = result.rows[0];
    if (!row) throw new Error(`Quota window ${scopeKey} could not be loaded.`);
    const windowStart = new Date(row.window_start);
    if (Date.now() - windowStart.getTime() >= RPM_WINDOW_MS) {
      await client.query(
        `UPDATE federis_quota_windows
            SET request_count = 0, token_count = 0,
                window_start = NOW(), updated_at = NOW()
          WHERE scope_key = $1`,
        [scopeKey]
      );
      return { requestCount: 0, tokenCount: 0, concurrentCount: Number(row.concurrent_count), windowStart: new Date() };
    }
    return {
      requestCount: Number(row.request_count),
      tokenCount: Number(row.token_count),
      concurrentCount: Number(row.concurrent_count),
      windowStart
    };
  }

  private async reserveDurableWindows(input: {
    userScopeKey: string;
    departmentScopeKey: string;
    effectiveRpm: number | null;
    effectiveTpm: number | null;
    effectiveConcurrent: number | null;
    estimatedTokens: number;
  }): Promise<QuotaCheckResult> {
    const client = await this.beginWindowTransaction();
    try {
      const userWindow = await this.loadDurableWindow(client, input.userScopeKey);
      const departmentWindow = await this.loadDurableWindow(client, input.departmentScopeKey);
      const resetAt = Math.ceil((userWindow.windowStart.getTime() + RPM_WINDOW_MS) / 1000);

      if (input.effectiveRpm !== null && userWindow.requestCount >= input.effectiveRpm) {
        await client.query("ROLLBACK");
        return {
          allowed: false,
          reason: `Rate limit exceeded: ${input.effectiveRpm} requests per minute.`,
          limitType: "RPM",
          headers: {
            "X-RateLimit-Limit-RPM": String(input.effectiveRpm),
            "X-RateLimit-Remaining-RPM": "0",
            "X-RateLimit-Reset-RPM": String(resetAt)
          }
        };
      }

      if (input.effectiveTpm !== null && departmentWindow.tokenCount + input.estimatedTokens > input.effectiveTpm) {
        await client.query("ROLLBACK");
        return {
          allowed: false,
          reason: `Department token-per-minute quota exceeded: ${input.effectiveTpm} tokens/min.`,
          limitType: "TPM",
          headers: {
            "X-RateLimit-Limit-TPM": String(input.effectiveTpm),
            "X-RateLimit-Remaining-TPM": String(Math.max(0, input.effectiveTpm - departmentWindow.tokenCount))
          }
        };
      }

      if (input.effectiveConcurrent !== null && departmentWindow.concurrentCount >= input.effectiveConcurrent) {
        await client.query("ROLLBACK");
        return {
          allowed: false,
          reason: `Too many concurrent requests: limit is ${input.effectiveConcurrent} for this department.`,
          limitType: "CONCURRENT",
          headers: {
            "X-Concurrent-Limit": String(input.effectiveConcurrent),
            "X-Concurrent-Active": String(departmentWindow.concurrentCount)
          }
        };
      }

      await client.query(
        `UPDATE federis_quota_windows
            SET request_count = request_count + 1, updated_at = NOW()
          WHERE scope_key = $1`,
        [input.userScopeKey]
      );
      await client.query(
        `UPDATE federis_quota_windows
            SET token_count = token_count + $2,
                concurrent_count = concurrent_count + 1,
                updated_at = NOW()
          WHERE scope_key = $1`,
        [input.departmentScopeKey, input.effectiveTpm === null ? 0 : input.estimatedTokens]
      );
      await client.query("COMMIT");

      return {
        allowed: true,
        reason: null,
        limitType: null,
        headers: {
          ...(input.effectiveRpm !== null && {
            "X-RateLimit-Limit-RPM": String(input.effectiveRpm),
            "X-RateLimit-Remaining-RPM": String(Math.max(0, input.effectiveRpm - userWindow.requestCount)),
            "X-RateLimit-Reset-RPM": String(resetAt)
          }),
          ...(input.effectiveConcurrent !== null && {
            "X-Concurrent-Limit": String(input.effectiveConcurrent),
            "X-Concurrent-Active": String(departmentWindow.concurrentCount)
          })
        }
      };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve the durable-store error */ }
      throw new Error(
        `DURABLE_QUOTA_STORE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      client.release();
    }
  }


  // Reserves one request against every scope in a single transaction: the
  // windows are locked in key order, each scope's limit is checked against its
  // own counter, and either all counters move or none do. The decision row is
  // written in the same transaction.
  private async reserveDurableScopes(
    input: QuotaRequest,
    policy: QuotaPolicy,
    scopes: ScopeLimits[]
  ): Promise<{ result: QuotaCheckResult; reservedKeys: string[] }> {
    const client = await this.beginWindowTransaction();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", policy.tenantId]);
      const usage = new Map<string, ScopeUsage>();
      for (const scope of [...scopes].sort((a, b) => a.windowKey.localeCompare(b.windowKey))) {
        const window = await this.loadDurableWindow(client, scope.windowKey);
        usage.set(scope.windowKey, {
          requests: window.requestCount,
          tokens: window.tokenCount,
          concurrent: window.concurrentCount,
          windowStart: window.windowStart.getTime()
        });
      }
      const estimatedTokens = input.estimatedTokens ?? DEFAULT_ESTIMATED_TOKENS;
      const violation = violationsFor(scopes, usage, estimatedTokens)[0];
      const result = violation ? deniedResult(violation) : allowedResult(scopes, usage);
      if (result.allowed) {
        for (const scope of scopes) {
          await client.query(
            `UPDATE federis_quota_windows
                SET request_count = request_count + 1, updated_at = NOW()
              WHERE scope_key = $1`,
            [scope.windowKey]
          );
          if (scope.tracksConcurrency) {
            await client.query(
              `UPDATE federis_quota_windows
                  SET token_count = token_count + $2,
                      concurrent_count = concurrent_count + 1,
                      updated_at = NOW()
                WHERE scope_key = $1`,
              [scope.windowKey, scope.tpm === null ? 0 : estimatedTokens]
            );
          }
        }
      }
      await this.auditDecision(input, policy, scopes, usage, result, client);
      await client.query("COMMIT");
      return {
        result,
        reservedKeys: result.allowed ? scopes.filter((scope) => scope.tracksConcurrency).map((scope) => scope.windowKey) : []
      };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve the durable-store error */ }
      throw quotaStoreUnavailable(error);
    } finally {
      client.release();
    }
  }

  private memoryUsage(scopes: ScopeLimits[]): Map<string, ScopeUsage> {
    const usage = new Map<string, ScopeUsage>();
    for (const scope of scopes) {
      const window = this.getWindow(scope.windowKey);
      usage.set(scope.windowKey, {
        requests: window.count,
        tokens: window.tokens,
        concurrent: this.concurrentCounts.get(scope.concurrencyKey) ?? 0,
        windowStart: window.windowStart
      });
    }
    return usage;
  }

  private recordScopes(scopes: ScopeLimits[], estimatedTokens: number | undefined): void {
    for (const scope of scopes) {
      const window = this.getWindow(scope.windowKey);
      window.count++;
      if (estimatedTokens) window.tokens += estimatedTokens;
      if (scope.tracksConcurrency) {
        this.concurrentCounts.set(scope.concurrencyKey, (this.concurrentCounts.get(scope.concurrencyKey) ?? 0) + 1);
      }
    }
  }

  private releaseMemoryKeys(keys: string[]): void {
    for (const key of keys) {
      const current = this.concurrentCounts.get(key) ?? 0;
      if (current > 0) this.concurrentCounts.set(key, current - 1);
    }
  }

  // A disabled user or workspace denies before any counter is consulted.
  private static disabledResult(policy: QuotaPolicy): QuotaCheckResult | null {
    if (!policy.userRequestsEnabled) {
      return {
        allowed: false,
        reason: "Your AI access has been disabled by an administrator.",
        limitType: "USER_DISABLED",
        decidingScope: "USER",
        headers: {}
      };
    }
    if (policy.workspaceId && !policy.workspaceActive) {
      return {
        allowed: false,
        reason: "This workspace is not active, so requests made in it are not allowed.",
        limitType: "SCOPE_DISABLED",
        decidingScope: "WORKSPACE",
        headers: {}
      };
    }
    return null;
  }

  // The legacy scope set record() falls back to when no policy is cached:
  // the user's own department and the user.
  private static fallbackScopes(input: QuotaRequest): ScopeLimits[] {
    return [
      {
        scope: "DEPARTMENT",
        id: input.department,
        windowKey: `dept:${input.tenantId}:${input.department}`,
        concurrencyKey: `${input.tenantId}:${input.department}`,
        tracksConcurrency: true,
        rpm: null,
        tpm: null,
        concurrent: null
      },
      {
        scope: "USER",
        id: input.userId,
        windowKey: `user:${input.tenantId}:${input.userId}`,
        concurrencyKey: `user-concurrent:${input.tenantId}:${input.userId}`,
        tracksConcurrency: false,
        rpm: null,
        tpm: null,
        concurrent: null
      }
    ];
  }

  // ── Public API ────────────────────────────────────────────────────────────

  // Check whether a request is allowed under the current quotas.
  // Call BEFORE dispatching inference. In durable mode this also reserves the
  // request (see acquire() for a reservation that knows how to release itself).
  async check(input: QuotaRequest): Promise<QuotaCheckResult> {
    const policy = await this.loadPolicy(input);
    if (!policy) {
      // No quota policy found — allow by default (no quota configured)
      return { allowed: true, reason: null, limitType: null, decidingScope: null, headers: {} };
    }
    const disabled = QuotaEngine.disabledResult(policy);
    if (disabled) {
      await this.auditDecision(input, policy, [], new Map(), disabled);
      return disabled;
    }
    const scopes = quotaScopesFor(policy, input);
    if (this.durableCounters) {
      return (await this.reserveDurableScopes(input, policy, scopes)).result;
    }
    const usage = this.memoryUsage(scopes);
    const violation = violationsFor(scopes, usage, input.estimatedTokens ?? DEFAULT_ESTIMATED_TOKENS)[0];
    const result = violation ? deniedResult(violation) : allowedResult(scopes, usage);
    await this.auditDecision(input, policy, scopes, usage, result);
    return result;
  }

  // Checks and, when allowed, reserves the request against every scope.
  // release() gives back exactly the in-flight slots taken here; call it once
  // the response has been sent. Calling it again does nothing.
  async acquire(input: QuotaRequest): Promise<QuotaReservation> {
    const noop = async () => undefined;
    const policy = await this.loadPolicy(input);
    if (!policy) {
      return { allowed: true, reason: null, limitType: null, decidingScope: null, headers: {}, release: noop };
    }
    const disabled = QuotaEngine.disabledResult(policy);
    if (disabled) {
      await this.auditDecision(input, policy, [], new Map(), disabled);
      return { ...disabled, release: noop };
    }
    const scopes = quotaScopesFor(policy, input);
    const estimatedTokens = input.estimatedTokens ?? DEFAULT_ESTIMATED_TOKENS;
    let released = false;
    if (this.durableCounters) {
      const { result, reservedKeys } = await this.reserveDurableScopes(input, policy, scopes);
      return {
        ...result,
        release: async () => {
          if (released) return;
          released = true;
          for (const key of reservedKeys) await this.releaseDurableSlot(key);
        }
      };
    }
    const usage = this.memoryUsage(scopes);
    const violation = violationsFor(scopes, usage, estimatedTokens)[0];
    const result = violation ? deniedResult(violation) : allowedResult(scopes, usage);
    await this.auditDecision(input, policy, scopes, usage, result);
    if (!result.allowed) return { ...result, release: noop };
    this.recordScopes(scopes, estimatedTokens);
    const keys = scopes.filter((scope) => scope.tracksConcurrency).map((scope) => scope.concurrencyKey);
    return {
      ...result,
      release: async () => {
        if (released) return;
        released = true;
        this.releaseMemoryKeys(keys);
      }
    };
  }

  // Record a request start — local-demo/test only. Production check() reserves atomically.
  record(input: QuotaRequest): void {
    if (this.durableCounters) return;
    const cached = this.policyCache.get(
      QuotaEngine.cacheKey(input.tenantId, input.department, input.workspaceId, input.userId)
    );
    const scopes = cached ? quotaScopesFor(cached.policy, input) : QuotaEngine.fallbackScopes(input);
    this.recordScopes(scopes, input.estimatedTokens);
  }

  // Release a department concurrent slot — call after inference completes or
  // errors. A reservation from acquire() releases every scope it took instead.
  release(tenantId: string, department: string): void | Promise<void> {
    if (this.durableCounters) {
      return this.releaseDurableSlot(`dept:${tenantId}:${department}`);
    }
    this.releaseMemoryKeys([`${tenantId}:${department}`]);
  }

  private async releaseDurableSlot(scopeKey: string): Promise<void> {
    try {
      await this.pool!.query(
        `UPDATE federis_quota_windows
            SET concurrent_count = GREATEST(0, concurrent_count - 1), updated_at = NOW()
          WHERE scope_key = $1`,
        [scopeKey]
      );
    } catch (error) {
      throw quotaStoreUnavailable(error);
    }
  }

  // Invalidate cached policy for a user/department — call after admin updates quota.
  invalidate(tenantId: string, department: string, userId?: string): void {
    for (const key of this.policyCache.keys()) {
      if (key.startsWith(`${tenantId}:${department}:`)) {
        this.policyCache.delete(key);
      }
    }
    if (userId) {
      for (const key of this.policyCache.keys()) {
        if (key.endsWith(`:${userId}`)) {
          this.policyCache.delete(key);
        }
      }
    }
  }

  // Drops every cached policy of a tenant — a workspace's owner or limits, or
  // a department reached through a workspace, changed.
  invalidateTenant(tenantId: string): void {
    for (const key of this.policyCache.keys()) {
      if (key.startsWith(`${tenantId}:`)) this.policyCache.delete(key);
    }
  }

  // ── API key quota enforcement ─────────────────────────────────────────────
  //
  // API keys are used by agents, workflows, and service accounts.
  // Limits are stored directly on the PlatformApiKey record (no DB round-trip needed
  // — the key is already loaded during authentication).

  async checkApiKey(input: {
    keyId: string;
    keyPrefix: string;
    tenantId: string;
    rateLimitRpm: number | null;
    rateLimitTokensPerMin: number | null;
    maxConcurrentRequests: number | null;
    estimatedTokens?: number;
    workflowLabel?: string | null;
  }): Promise<QuotaCheckResult> {
    const { keyId, tenantId, rateLimitRpm, rateLimitTokensPerMin, maxConcurrentRequests } = input;

    if (this.durableCounters && (rateLimitRpm !== null || rateLimitTokensPerMin !== null || maxConcurrentRequests !== null)) {
      return this.reserveDurableWindows({
        userScopeKey: `apikey:${tenantId}:${keyId}`,
        departmentScopeKey: `apikey:${tenantId}:${keyId}`,
        effectiveRpm: rateLimitRpm,
        effectiveTpm: rateLimitTokensPerMin,
        effectiveConcurrent: maxConcurrentRequests,
        estimatedTokens: input.estimatedTokens ?? 500
      });
    }

    // RPM — per key sliding window (local-demo/test only)
    const keyWindowKey = `apikey:${tenantId}:${keyId}`;
    const keyWindow = this.getWindow(keyWindowKey);
    const resetAt = Math.ceil((keyWindow.windowStart + RPM_WINDOW_MS) / 1000);

    if (rateLimitRpm !== null && keyWindow.count >= rateLimitRpm) {
      return {
        allowed: false,
        reason: `API key rate limit exceeded: ${rateLimitRpm} requests per minute.${input.workflowLabel ? ` (workflow: ${input.workflowLabel})` : ""}`,
        limitType: "RPM",
        headers: {
          "X-RateLimit-Limit-RPM": String(rateLimitRpm),
          "X-RateLimit-Remaining-RPM": "0",
          "X-RateLimit-Reset-RPM": String(resetAt)
        }
      };
    }

    // TPM — per key sliding window
    if (rateLimitTokensPerMin !== null) {
      const estimatedTokens = input.estimatedTokens ?? 500;
      if (keyWindow.tokens + estimatedTokens > rateLimitTokensPerMin) {
        return {
          allowed: false,
          reason: `API key token-per-minute limit exceeded: ${rateLimitTokensPerMin} tokens/min.`,
          limitType: "TPM",
          headers: {
            "X-RateLimit-Limit-TPM": String(rateLimitTokensPerMin),
            "X-RateLimit-Remaining-TPM": String(Math.max(0, rateLimitTokensPerMin - keyWindow.tokens))
          }
        };
      }
    }

    // Concurrent — per key
    const keyConcKey = `apikey-concurrent:${tenantId}:${keyId}`;
    if (maxConcurrentRequests !== null) {
      const active = this.concurrentCounts.get(keyConcKey) ?? 0;
      if (active >= maxConcurrentRequests) {
        return {
          allowed: false,
          reason: `API key concurrent request limit reached: ${maxConcurrentRequests}.`,
          limitType: "CONCURRENT",
          headers: {
            "X-Concurrent-Limit": String(maxConcurrentRequests),
            "X-Concurrent-Active": String(active)
          }
        };
      }
    }

    // Allowed — build informational headers
    const remainingRpm = rateLimitRpm !== null
      ? Math.max(0, rateLimitRpm - keyWindow.count)
      : undefined;
    return {
      allowed: true,
      reason: null,
      limitType: null,
      headers: {
        ...(rateLimitRpm !== null && {
          "X-RateLimit-Limit-RPM": String(rateLimitRpm),
          "X-RateLimit-Remaining-RPM": String(remainingRpm),
          "X-RateLimit-Reset-RPM": String(resetAt)
        }),
        ...(maxConcurrentRequests !== null && {
          "X-Concurrent-Limit": String(maxConcurrentRequests),
          "X-Concurrent-Active": String(this.concurrentCounts.get(keyConcKey) ?? 0)
        })
      }
    };
  }

  recordApiKey(input: {
    keyId: string;
    tenantId: string;
    estimatedTokens?: number;
  }): void {
    if (this.durableCounters) return;
    const keyWindowKey = `apikey:${input.tenantId}:${input.keyId}`;
    const keyWindow = this.getWindow(keyWindowKey);
    keyWindow.count++;
    if (input.estimatedTokens) keyWindow.tokens += input.estimatedTokens;
    const keyConcKey = `apikey-concurrent:${input.tenantId}:${input.keyId}`;
    this.concurrentCounts.set(keyConcKey, (this.concurrentCounts.get(keyConcKey) ?? 0) + 1);
  }

  releaseApiKey(tenantId: string, keyId: string): void | Promise<void> {
    if (this.durableCounters) {
      return this.releaseDurableSlot(`apikey:${tenantId}:${keyId}`);
    }
    const keyConcKey = `apikey-concurrent:${tenantId}:${keyId}`;
    const current = this.concurrentCounts.get(keyConcKey) ?? 0;
    if (current > 0) this.concurrentCounts.set(keyConcKey, current - 1);
  }

  invalidateApiKey(keyId: string): void {
    // API key limits live on the key record itself — no policy cache to clear.
    // Just remove any in-flight concurrent count so next request starts fresh.
    for (const k of this.concurrentCounts.keys()) {
      if (k.endsWith(`:${keyId}`)) this.concurrentCounts.delete(k);
    }
  }

  // Snapshot for metrics/observability
  snapshot(): {
    activePolicies: number;
    activeWindows: number;
    concurrentByDept: Record<string, number>;
  } {
    return {
      activePolicies: this.policyCache.size,
      activeWindows: this.rpmWindows.size,
      concurrentByDept: Object.fromEntries(this.concurrentCounts)
    };
  }
}

/**
 * The workspace a request's quota is counted in: the one the caller names
 * (request body `workspaceId` or the `x-federis-workspace-id` header) when
 * the user is a member of it, otherwise the user's first workspace — the same
 * default the query, chat and OpenAI-compatible routes scope the request to.
 * A workspace the user is not a member of is never charged.
 */
export const quotaWorkspaceFor = (input: {
  requested?: unknown;
  memberships?: readonly string[] | undefined;
}): string | null => {
  const memberships = input.memberships ?? [];
  const requested = typeof input.requested === "string" ? input.requested.trim() : "";
  if (requested && memberships.includes(requested)) return requested;
  return memberships[0] ?? null;
};
