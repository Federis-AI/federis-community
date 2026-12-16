import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

import { QuotaEngine } from "../src/infrastructure/quota-engine.js";

type Window = {
  request_count: number;
  token_count: number;
  concurrent_count: number;
  window_start: Date;
};

const makeDurablePool = (limits: {
  rpm?: number | null;
  tpm?: number | null;
  concurrent?: number | null;
}): { pool: Pool; windows: Map<string, Window> } => {
  const windows = new Map<string, Window>();
  const client = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.includes("set_config")) {
        return { rows: [] };
      }
      if (sql.includes("FROM federis_departments")) {
        return {
          rows: [{
            dept_id: "dept-001",
            dept_code: "retail-banking",
            rate_limit_rpm: limits.rpm ?? null,
            rate_limit_tokens_per_min: limits.tpm ?? null,
            max_concurrent_requests: limits.concurrent ?? null,
            token_budget_monthly: "0"
          }]
        };
      }
      if (sql.includes("federis_user_quotas")) return { rows: [] };
      if (sql.includes("INSERT INTO federis_quota_windows")) {
        const key = String(values[0]);
        if (!windows.has(key)) {
          windows.set(key, {
            request_count: 0,
            token_count: 0,
            concurrent_count: 0,
            window_start: new Date()
          });
        }
        return { rows: [] };
      }
      if (sql.includes("SELECT request_count, token_count, concurrent_count")) {
        const window = windows.get(String(values[0]));
        return { rows: window ? [window] : [] };
      }
      if (sql.includes("SET request_count = 0")) {
        const window = windows.get(String(values[0]));
        if (window) {
          window.request_count = 0;
          window.token_count = 0;
          window.window_start = new Date();
        }
        return { rows: [] };
      }
      if (sql.includes("request_count = request_count + 1")) {
        const window = windows.get(String(values[0]))!;
        window.request_count += 1;
        return { rows: [] };
      }
      if (sql.includes("token_count = token_count +")) {
        const window = windows.get(String(values[0]))!;
        window.token_count += Number(values[1]);
        window.concurrent_count += 1;
        return { rows: [] };
      }
      if (sql.includes("GREATEST(0, concurrent_count - 1)")) {
        const window = windows.get(String(values[0]));
        if (window) window.concurrent_count = Math.max(0, window.concurrent_count - 1);
        return { rows: [] };
      }
      return { rows: [] };
    }),
    release: vi.fn()
  };

  return {
    pool: {
      connect: vi.fn().mockResolvedValue(client),
      query: client.query
    } as unknown as Pool,
    windows
  };
};

describe("QuotaEngine durable reservations", () => {
  it("reserves and releases concurrency in PostgreSQL state", async () => {
    const { pool, windows } = makeDurablePool({ concurrent: 1 });
    const engine = new QuotaEngine(pool, { durableCounters: true });
    const input = { tenantId: "tenant-bank", userId: "user-001", department: "retail-banking" };

    const first = await engine.check(input);
    expect(first.allowed).toBe(true);
    expect(windows.get("dept:tenant-bank:retail-banking")?.concurrent_count).toBe(1);

    const blocked = await engine.check(input);
    expect(blocked.allowed).toBe(false);
    expect(blocked.limitType).toBe("CONCURRENT");

    await engine.release(input.tenantId, input.department);
    const afterRelease = await engine.check(input);
    expect(afterRelease.allowed).toBe(true);
  });

  it("keeps RPM state after the engine object is recreated", async () => {
    const { pool } = makeDurablePool({ rpm: 1 });
    const input = { tenantId: "tenant-bank", userId: "user-001", department: "retail-banking" };
    const firstEngine = new QuotaEngine(pool, { durableCounters: true });
    expect((await firstEngine.check(input)).allowed).toBe(true);

    const secondEngine = new QuotaEngine(pool, { durableCounters: true });
    const second = await secondEngine.check(input);
    expect(second.allowed).toBe(false);
    expect(second.limitType).toBe("RPM");
  });
});
