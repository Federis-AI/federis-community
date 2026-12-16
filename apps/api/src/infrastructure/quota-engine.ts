// Quota Engine — runtime enforcement of department, user-level, and API key rate limits.
//
// Enforcement hierarchy (most specific wins):
//   API key limits > User override > Department quota > Platform default (allow)
//
// Limit types enforced:
//   1. Requests per minute (RPM)         — sliding window per user/API key/department
//   2. Tokens per minute (TPM)           — sliding window per department/API key
//   3. Monthly token budget              — delegated to PostgresTokenBudgetGovernor (existing)
//   4. Concurrent requests               — in-flight counter per department/API key
//
// API keys cover agents, workflows, and any service-account access — same enforcement
// path as human users, keyed by keyId instead of userId.
//
// Production uses PostgreSQL for policy reads and atomic request reservations.
// The in-memory path is retained only for explicit local-demo/test construction.

import type { Pool, PoolClient } from "pg";

// ── Types ──────────────────────────────────────────────────────────────────

export type QuotaPolicy = {
  // department-level
  deptId: string;
  tenantId: string;
  deptCode: string;
  rateLimitRpm: number | null;            // null = no limit
  rateLimitTokensPerMin: number | null;
  maxConcurrentRequests: number | null;
  tokenBudgetMonthly: number;             // 0 = no limit
  // user-level override (populated when userId is supplied)
  userRateLimitRpm: number | null;
  userRateLimitTokensPerMin: number | null;
  userMaxConcurrentRequests: number | null;
  userTokenBudgetMonthly: number | null;  // null = inherit from dept
  userRequestsEnabled: boolean;
};

export type QuotaCheckResult = {
  allowed: boolean;
  reason: string | null;
  limitType: "RPM" | "TPM" | "CONCURRENT" | "USER_DISABLED" | "BUDGET" | null;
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

// ── In-memory sliding window counter ──────────────────────────────────────

type WindowEntry = { count: number; tokens: number; windowStart: number };

const RPM_WINDOW_MS = 60_000;
const POLICY_TTL_MS = 60_000;

// ── QuotaEngine ─────────────────────────────────────────────────────────────

export class QuotaEngine {
  // Sliding window state: key = "dept:deptId" or "user:userId"
  private readonly rpmWindows = new Map<string, WindowEntry>();
  // In-flight concurrent request counts: key = deptId
  private readonly concurrentCounts = new Map<string, number>();
  // Policy cache: key = "tenantId:userId" or "tenantId:deptCode"
  private readonly policyCache = new Map<string, { policy: QuotaPolicy; cachedAt: number }>();

  constructor(
    private readonly pool: Pool | null,
    private readonly options: { durableCounters?: boolean } = {}
  ) {}

  private get durableCounters(): boolean {
    return this.options.durableCounters === true && this.pool !== null;
  }

  // Load quota policy for a given user + department, with TTL cache.
  private async loadPolicy(
    tenantId: string,
    department: string,
    userId: string
  ): Promise<QuotaPolicy | null> {
    const cacheKey = `${tenantId}:${department}:${userId}`;
    const cached = this.policyCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < POLICY_TTL_MS) {
      return cached.policy;
    }

    if (!this.pool) return null; // local-demo mode — no enforcement from DB

    try {
      const client = await this.pool.connect();
      try {
        await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);

        const deptResult = await client.query<{
          dept_id: string;
          dept_code: string;
          rate_limit_rpm: number | null;
          rate_limit_tokens_per_min: number | null;
          max_concurrent_requests: number | null;
          token_budget_monthly: string;
        }>(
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
        if (!dept) return null;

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
        const userOverride = userResult.rows[0] ?? null;

        const policy: QuotaPolicy = {
          deptId: dept.dept_id,
          tenantId,
          deptCode: dept.dept_code,
          rateLimitRpm: dept.rate_limit_rpm,
          rateLimitTokensPerMin: dept.rate_limit_tokens_per_min,
          maxConcurrentRequests: dept.max_concurrent_requests,
          tokenBudgetMonthly: Number(dept.token_budget_monthly),
          userRateLimitRpm: userOverride?.rate_limit_rpm ?? null,
          userRateLimitTokensPerMin: userOverride?.rate_limit_tokens_per_min ?? null,
          userMaxConcurrentRequests: userOverride?.max_concurrent_requests ?? null,
          userTokenBudgetMonthly: userOverride?.token_budget_monthly ?? null,
          userRequestsEnabled: userOverride?.requests_enabled ?? true
        };

        this.policyCache.set(cacheKey, { policy, cachedAt: Date.now() });
        return policy;
      } finally {
        client.release();
      }
    } catch (error) {
      // Quota state is a security boundary. A database outage must not turn
      // an unavailable policy store into an implicit allow.
      throw new Error(
        `DURABLE_QUOTA_STORE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`
      );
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

  // ── Public API ────────────────────────────────────────────────────────────

  // Check whether a request is allowed under the current quotas.
  // Call BEFORE dispatching inference. Resolves in <1ms when policy is cached.
  async check(input: {
    tenantId: string;
    userId: string;
    department: string;
    estimatedTokens?: number;
    classification?: "PUBLIC" | "CONFIDENTIAL" | "SECRET" | "TOP_SECRET";
  }): Promise<QuotaCheckResult> {
    const policy = await this.loadPolicy(input.tenantId, input.department, input.userId);

    if (!policy) {
      // No quota policy found — allow by default (no quota configured)
      return { allowed: true, reason: null, limitType: null, headers: {} };
    }

    // 1. User kill-switch
    if (!policy.userRequestsEnabled) {
      return {
        allowed: false,
        reason: "Your AI access has been disabled by an administrator.",
        limitType: "USER_DISABLED",
        headers: {}
      };
    }

    // Phase 4.3: Classification-weighted rate limits.
    // Higher-classification requests consume more of the rate limit budget
    // because they carry greater governance overhead and risk.
    // PUBLIC=1.0×, CONFIDENTIAL=0.5×, SECRET=0.25×, TOP_SECRET=0.1×
    // A TOP_SECRET request at dept RPM=60 effectively limits to 6 req/min.
    const classificationWeight = (() => {
      switch (input.classification) {
        case "TOP_SECRET":   return 10;   // costs 10× normal
        case "SECRET":       return 4;    // costs 4× normal
        case "CONFIDENTIAL": return 2;    // costs 2× normal
        default:             return 1;    // PUBLIC: normal cost
      }
    })();

    // Effective limits: user override > department quota
    // For classification-weighted limits, divide the raw RPM by the weight
    // so a classification=SECRET user at dept RPM=60 gets effective 15 req/min
    const rawRpm = policy.userRateLimitRpm ?? policy.rateLimitRpm;
    const effectiveRpm = rawRpm !== null
      ? Math.max(1, Math.floor(rawRpm / classificationWeight))
      : null;
    const effectiveTpm = policy.userRateLimitTokensPerMin ?? policy.rateLimitTokensPerMin;
    const effectiveConcurrent = policy.userMaxConcurrentRequests ?? policy.maxConcurrentRequests;

    // Production reserves all authoritative counters in one PostgreSQL transaction.
    if (this.durableCounters) {
      return this.reserveDurableWindows({
        userScopeKey: `user:${input.tenantId}:${input.userId}`,
        departmentScopeKey: `dept:${input.tenantId}:${input.department}`,
        effectiveRpm,
        effectiveTpm,
        effectiveConcurrent,
        estimatedTokens: input.estimatedTokens ?? 500
      });
    }

    // 2. RPM check — per user sliding window (local-demo/test only)
    const userWindowKey = `user:${input.tenantId}:${input.userId}`;
    const userWindow = this.getWindow(userWindowKey);
    const resetAt = Math.ceil((userWindow.windowStart + RPM_WINDOW_MS) / 1000);

    if (effectiveRpm !== null && userWindow.count >= effectiveRpm) {
      return {
        allowed: false,
        reason: `Rate limit exceeded: ${effectiveRpm} requests per minute.`,
        limitType: "RPM",
        headers: {
          "X-RateLimit-Limit-RPM": String(effectiveRpm),
          "X-RateLimit-Remaining-RPM": "0",
          "X-RateLimit-Reset-RPM": String(resetAt)
        }
      };
    }

    // 3. Department TPM check — per department sliding window
    if (effectiveTpm !== null) {
      const deptWindowKey = `dept:${input.tenantId}:${input.department}`;
      const deptWindow = this.getWindow(deptWindowKey);
      const estimatedTokens = input.estimatedTokens ?? 500;
      if (deptWindow.tokens + estimatedTokens > effectiveTpm) {
        return {
          allowed: false,
          reason: `Department token-per-minute quota exceeded: ${effectiveTpm} tokens/min.`,
          limitType: "TPM",
          headers: {
            "X-RateLimit-Limit-TPM": String(effectiveTpm),
            "X-RateLimit-Remaining-TPM": String(Math.max(0, effectiveTpm - deptWindow.tokens))
          }
        };
      }
    }

    // 4. Concurrent request check — department-level
    if (effectiveConcurrent !== null) {
      const active = this.concurrentCounts.get(`${input.tenantId}:${input.department}`) ?? 0;
      if (active >= effectiveConcurrent) {
        return {
          allowed: false,
          reason: `Too many concurrent requests: limit is ${effectiveConcurrent} for this department.`,
          limitType: "CONCURRENT",
          headers: {
            "X-Concurrent-Limit": String(effectiveConcurrent),
            "X-Concurrent-Active": String(active)
          }
        };
      }
    }

    // All checks passed — build response headers
    const remainingRpm = effectiveRpm !== null
      ? Math.max(0, effectiveRpm - userWindow.count)
      : undefined;

    return {
      allowed: true,
      reason: null,
      limitType: null,
      headers: {
        ...(effectiveRpm !== null && {
          "X-RateLimit-Limit-RPM": String(effectiveRpm),
          "X-RateLimit-Remaining-RPM": String(remainingRpm),
          "X-RateLimit-Reset-RPM": String(resetAt)
        }),
        ...(effectiveConcurrent !== null && {
          "X-Concurrent-Limit": String(effectiveConcurrent),
          "X-Concurrent-Active": String(
            this.concurrentCounts.get(`${input.tenantId}:${input.department}`) ?? 0
          )
        })
      }
    };
  }

  // Record a request start — local-demo/test only. Production check() reserves atomically.
  record(input: {
    tenantId: string;
    userId: string;
    department: string;
    estimatedTokens?: number;
  }): void {
    if (this.durableCounters) return;
    const userWindowKey = `user:${input.tenantId}:${input.userId}`;
    const userWindow = this.getWindow(userWindowKey);
    userWindow.count++;

    if (input.estimatedTokens) {
      const deptWindowKey = `dept:${input.tenantId}:${input.department}`;
      const deptWindow = this.getWindow(deptWindowKey);
      deptWindow.tokens += input.estimatedTokens;
    }

    const concKey = `${input.tenantId}:${input.department}`;
    this.concurrentCounts.set(concKey, (this.concurrentCounts.get(concKey) ?? 0) + 1);
  }

  // Release a concurrent slot — call after inference completes or errors.
  release(tenantId: string, department: string): void | Promise<void> {
    if (this.durableCounters) {
      return this.releaseDurableSlot(`dept:${tenantId}:${department}`);
    }
    const concKey = `${tenantId}:${department}`;
    const current = this.concurrentCounts.get(concKey) ?? 0;
    if (current > 0) {
      this.concurrentCounts.set(concKey, current - 1);
    }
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
      throw new Error(
        `DURABLE_QUOTA_STORE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`
      );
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
