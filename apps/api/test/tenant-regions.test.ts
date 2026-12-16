import { describe, expect, it } from "vitest";

import { countTenantsByRegion } from "../src/infrastructure/tenant-regions.js";

// federis_tenants is visible in full only to the platform-admin role, so the
// count reads it as that role for the length of one read-only transaction.

const fakePool = (rows: Array<{ data_residency: string; count: string }>) => {
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      return { rows: sql.startsWith("SELECT data_residency") ? rows : [] };
    },
    release: () => statements.push("release")
  };
  return { statements, pool: { connect: async () => client } as never };
};

describe("countTenantsByRegion", () => {
  it("counts tenants per data residency as the platform-admin role, in one transaction", async () => {
    const { pool, statements } = fakePool([{ data_residency: "IN", count: "41" }, { data_residency: "GLOBAL", count: "1" }]);
    expect(await countTenantsByRegion(pool)).toEqual({ IN: 41, GLOBAL: 1 });
    expect(statements[0]).toBe("BEGIN");
    expect(statements[1]).toContain("set_config('app.current_user_role', 'platform-admin', true)");
    expect(statements).toContain("COMMIT");
    expect(statements.at(-1)).toBe("release");
  });

  it("rolls back and rethrows when the read fails", async () => {
    const statements: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          statements.push(sql);
          if (sql.startsWith("SELECT data_residency")) throw new Error("boom");
          return { rows: [] };
        },
        release: () => undefined
      })
    } as never;
    await expect(countTenantsByRegion(pool)).rejects.toThrow("boom");
    expect(statements).toContain("ROLLBACK");
  });
});
