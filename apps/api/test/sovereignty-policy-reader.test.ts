import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

import { PostgresSovereigntyPolicyReader } from "../src/infrastructure/sovereignty-policy-reader.js";

const buildPool = (rows: Array<{ content: unknown }>): Pool =>
  ({ query: vi.fn().mockResolvedValue({ rows }) }) as unknown as Pool;

describe("PostgresSovereigntyPolicyReader", () => {
  it("returns null when no DATA_SOVEREIGNTY policy is published", async () => {
    const reader = new PostgresSovereigntyPolicyReader(buildPool([]));
    expect(await reader.getPublishedAllowedRegions()).toBeNull();
  });

  it("returns null when published policies exist but declare no regions", async () => {
    const reader = new PostgresSovereigntyPolicyReader(
      buildPool([{ content: { enforcement: "hard" } }])
    );
    expect(await reader.getPublishedAllowedRegions()).toBeNull();
  });

  it("aggregates and upper-cases regions across all published policies", async () => {
    const reader = new PostgresSovereigntyPolicyReader(
      buildPool([{ content: { regions: ["in", "US"] } }, { content: { regions: ["eu"] } }])
    );
    const regions = await reader.getPublishedAllowedRegions();
    expect(regions).not.toBeNull();
    expect(new Set(regions)).toEqual(new Set(["IN", "US", "EU"]));
  });

  it("ignores non-string / malformed region entries defensively", async () => {
    const reader = new PostgresSovereigntyPolicyReader(
      buildPool([{ content: { regions: ["IN", 42, null, "  "] } }])
    );
    expect(await reader.getPublishedAllowedRegions()).toEqual(["IN"]);
  });

  it("queries only PUBLISHED DATA_SOVEREIGNTY policies at their current version", async () => {
    const pool = buildPool([]);
    const reader = new PostgresSovereigntyPolicyReader(pool);
    await reader.getPublishedAllowedRegions();
    const [sql] = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(sql).toMatch(/type = 'DATA_SOVEREIGNTY'/);
    expect(sql).toMatch(/current_status = 'PUBLISHED'/);
    expect(sql).toMatch(/pv\.version = p\.current_version/);
  });
});
