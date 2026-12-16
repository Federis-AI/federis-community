import { describe, expect, it, beforeEach, vi } from "vitest";

import { QuotaEngine } from "../src/infrastructure/quota-engine.js";
import type { Pool } from "pg";

// ── Mock Postgres pool ─────────────────────────────────────────────────────

const makePool = (deptRow: Record<string, unknown> | null, userRow: Record<string, unknown> | null = null): Pool => {
  const client = {
    query: vi.fn(async (sql: string) => {
      if (typeof sql === "string" && sql.includes("set_config")) return { rows: [] };
      if (typeof sql === "string" && sql.includes("FROM federis_departments")) {
        return { rows: deptRow ? [deptRow] : [] };
      }
      if (typeof sql === "string" && sql.includes("federis_user_quotas")) {
        return { rows: userRow ? [userRow] : [] };
      }
      return { rows: [] };
    }),
    release: vi.fn()
  };
  return {
    connect: vi.fn().mockResolvedValue(client)
  } as unknown as Pool;
};

const baseInput = {
  tenantId: "tenant-bank",
  userId: "user-001",
  department: "retail-banking"
};

// ── Tests ──────────────────────────────────────────────────────────────────

describe("QuotaEngine — no policy (local-demo / no Postgres)", () => {
  it("allows all requests when pool is null", async () => {
    const engine = new QuotaEngine(null);
    const result = await engine.check(baseInput);
    expect(result.allowed).toBe(true);
    expect(result.limitType).toBeNull();
  });
});

describe("QuotaEngine — department not found", () => {
  it("allows when no quota row exists (no quota = no restriction)", async () => {
    const engine = new QuotaEngine(makePool(null));
    const result = await engine.check(baseInput);
    expect(result.allowed).toBe(true);
  });
});

describe("QuotaEngine — RPM enforcement", () => {
  let engine: QuotaEngine;

  beforeEach(() => {
    engine = new QuotaEngine(makePool({
      dept_id: "dept-001",
      dept_code: "retail-banking",
      rate_limit_rpm: 3,
      rate_limit_tokens_per_min: null,
      max_concurrent_requests: null,
      token_budget_monthly: "0"
    }));
  });

  it("allows requests within RPM limit", async () => {
    for (let i = 0; i < 3; i++) {
      const result = await engine.check(baseInput);
      expect(result.allowed).toBe(true);
      engine.record(baseInput);
    }
  });

  it("blocks the (N+1)th request when RPM exceeded", async () => {
    for (let i = 0; i < 3; i++) {
      await engine.check(baseInput);
      engine.record(baseInput);
    }
    const result = await engine.check(baseInput);
    expect(result.allowed).toBe(false);
    expect(result.limitType).toBe("RPM");
    expect(result.headers["X-RateLimit-Limit-RPM"]).toBe("3");
    expect(result.headers["X-RateLimit-Remaining-RPM"]).toBe("0");
  });

  it("attaches X-RateLimit-* headers on allowed response", async () => {
    const result = await engine.check(baseInput);
    expect(result.headers["X-RateLimit-Limit-RPM"]).toBe("3");
    expect(result.headers["X-RateLimit-Remaining-RPM"]).toBeDefined();
    expect(result.headers["X-RateLimit-Reset-RPM"]).toBeDefined();
  });
});

describe("QuotaEngine — tokens-per-minute enforcement", () => {
  let engine: QuotaEngine;

  beforeEach(() => {
    engine = new QuotaEngine(makePool({
      dept_id: "dept-001",
      dept_code: "retail-banking",
      rate_limit_rpm: null,
      rate_limit_tokens_per_min: 1000,
      max_concurrent_requests: null,
      token_budget_monthly: "0"
    }));
  });

  it("allows when estimated tokens stay under TPM", async () => {
    const result = await engine.check({ ...baseInput, estimatedTokens: 800 });
    expect(result.allowed).toBe(true);
    engine.record({ ...baseInput, estimatedTokens: 800 });
  });

  it("blocks when estimated tokens exceed TPM", async () => {
    engine.record({ ...baseInput, estimatedTokens: 900 });
    const result = await engine.check({ ...baseInput, estimatedTokens: 200 });
    expect(result.allowed).toBe(false);
    expect(result.limitType).toBe("TPM");
    expect(result.headers["X-RateLimit-Limit-TPM"]).toBe("1000");
    expect(result.headers["X-RateLimit-Remaining-TPM"]).toBe("100");
  });
});

describe("QuotaEngine — concurrent request enforcement", () => {
  let engine: QuotaEngine;

  beforeEach(() => {
    engine = new QuotaEngine(makePool({
      dept_id: "dept-001",
      dept_code: "retail-banking",
      rate_limit_rpm: null,
      rate_limit_tokens_per_min: null,
      max_concurrent_requests: 2,
      token_budget_monthly: "0"
    }));
  });

  it("allows up to max concurrent requests", async () => {
    for (let i = 0; i < 2; i++) {
      const result = await engine.check(baseInput);
      expect(result.allowed).toBe(true);
      engine.record(baseInput);
    }
  });

  it("blocks when concurrent limit is reached", async () => {
    engine.record(baseInput);
    engine.record(baseInput);
    const result = await engine.check(baseInput);
    expect(result.allowed).toBe(false);
    expect(result.limitType).toBe("CONCURRENT");
    expect(result.headers["X-Concurrent-Limit"]).toBe("2");
    expect(result.headers["X-Concurrent-Active"]).toBe("2");
  });

  it("allows again after release()", async () => {
    engine.record(baseInput);
    engine.record(baseInput);
    engine.release(baseInput.tenantId, baseInput.department);
    const result = await engine.check(baseInput);
    expect(result.allowed).toBe(true);
  });

  it("concurrent counter never goes below zero", () => {
    engine.release(baseInput.tenantId, baseInput.department);
    expect(engine.snapshot().concurrentByDept).toEqual({});
  });
});

describe("QuotaEngine — user kill-switch", () => {
  it("blocks all requests when user.requests_enabled = false", async () => {
    const engine = new QuotaEngine(makePool(
      {
        dept_id: "dept-001",
        dept_code: "retail-banking",
        rate_limit_rpm: null,
        rate_limit_tokens_per_min: null,
        max_concurrent_requests: null,
        token_budget_monthly: "10000000"
      },
      {
        rate_limit_rpm: null,
        rate_limit_tokens_per_min: null,
        max_concurrent_requests: null,
        token_budget_monthly: null,
        requests_enabled: false
      }
    ));
    const result = await engine.check(baseInput);
    expect(result.allowed).toBe(false);
    expect(result.limitType).toBe("USER_DISABLED");
  });
});

describe("QuotaEngine — user override takes precedence over department", () => {
  it("applies user RPM limit even when department has no limit", async () => {
    const engine = new QuotaEngine(makePool(
      {
        dept_id: "dept-001",
        dept_code: "retail-banking",
        rate_limit_rpm: null,
        rate_limit_tokens_per_min: null,
        max_concurrent_requests: null,
        token_budget_monthly: "0"
      },
      {
        rate_limit_rpm: 1,
        rate_limit_tokens_per_min: null,
        max_concurrent_requests: null,
        token_budget_monthly: null,
        requests_enabled: true
      }
    ));
    // First request allowed
    const first = await engine.check(baseInput);
    expect(first.allowed).toBe(true);
    engine.record(baseInput);
    // Second blocked by user override
    const second = await engine.check(baseInput);
    expect(second.allowed).toBe(false);
    expect(second.limitType).toBe("RPM");
  });

  it("uses stricter of user vs dept RPM (user override wins)", async () => {
    // Dept allows 100 rpm, user only 2 rpm — user limit should apply
    const engine = new QuotaEngine(makePool(
      {
        dept_id: "dept-001",
        dept_code: "retail-banking",
        rate_limit_rpm: 100,
        rate_limit_tokens_per_min: null,
        max_concurrent_requests: null,
        token_budget_monthly: "0"
      },
      {
        rate_limit_rpm: 2,
        rate_limit_tokens_per_min: null,
        max_concurrent_requests: null,
        token_budget_monthly: null,
        requests_enabled: true
      }
    ));
    for (let i = 0; i < 2; i++) {
      await engine.check(baseInput);
      engine.record(baseInput);
    }
    const result = await engine.check(baseInput);
    expect(result.allowed).toBe(false);
    expect(result.headers["X-RateLimit-Limit-RPM"]).toBe("2");
  });
});

describe("QuotaEngine — cache invalidation", () => {
  it("invalidate() causes next check to re-query the pool", async () => {
    const pool = makePool({
      dept_id: "dept-001",
      dept_code: "retail-banking",
      rate_limit_rpm: 100,
      rate_limit_tokens_per_min: null,
      max_concurrent_requests: null,
      token_budget_monthly: "0"
    });
    const engine = new QuotaEngine(pool);
    await engine.check(baseInput); // populates cache
    const snapshot1 = engine.snapshot();
    expect(snapshot1.activePolicies).toBe(1);

    engine.invalidate(baseInput.tenantId, baseInput.department);
    const snapshot2 = engine.snapshot();
    expect(snapshot2.activePolicies).toBe(0);

    // Next check re-queries
    await engine.check(baseInput);
    const snapshot3 = engine.snapshot();
    expect(snapshot3.activePolicies).toBe(1);
  });
});

describe("QuotaEngine — snapshot", () => {
  it("reports active policies, windows, and concurrent counts", async () => {
    const engine = new QuotaEngine(makePool({
      dept_id: "dept-001",
      dept_code: "retail-banking",
      rate_limit_rpm: 10,
      rate_limit_tokens_per_min: null,
      max_concurrent_requests: 5,
      token_budget_monthly: "0"
    }));
    await engine.check(baseInput);
    engine.record(baseInput);
    const s = engine.snapshot();
    expect(s.activePolicies).toBe(1);
    expect(s.activeWindows).toBeGreaterThan(0);
    expect(Object.keys(s.concurrentByDept).length).toBe(1);
  });
});
