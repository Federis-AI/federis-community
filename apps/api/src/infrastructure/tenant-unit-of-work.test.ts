import { describe, expect, it, vi } from "vitest";

import {
  requireTenantId,
  TenantContextRequiredError,
  withTenantTransaction
} from "./tenant-unit-of-work.js";
import { BaseRepository } from "./base-repository.js";

const buildPool = () => {
  const client = {
    query: vi.fn(),
    release: vi.fn()
  };
  const pool = {
    connect: vi.fn().mockResolvedValue(client)
  };
  return { client, pool };
};

describe("tenant unit of work", () => {
  it("sets transaction-local tenant context and commits", async () => {
    const { client, pool } = buildPool();
    client.query.mockResolvedValue({ rows: [] });

    const result = await withTenantTransaction(
      pool as never,
      "tenant-bank-a",
      async (transaction) => {
        await transaction.query("SELECT 1");
        return "ok";
      }
    );

    expect(result).toBe("ok");
    expect(client.query.mock.calls).toEqual([
      ["BEGIN"],
      ["SELECT set_config($1, $2, true)", ["app.current_tenant_id", "tenant-bank-a"]],
      ["SELECT 1"],
      ["COMMIT"]
    ]);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("rolls back and releases when the operation fails", async () => {
    const { client, pool } = buildPool();
    client.query.mockResolvedValue({ rows: [] });
    const failure = new Error("write failed");

    await expect(
      withTenantTransaction(pool as never, "tenant-bank-a", async () => {
        throw failure;
      })
    ).rejects.toBe(failure);

    expect(client.query.mock.calls).toEqual([
      ["BEGIN"],
      ["SELECT set_config($1, $2, true)", ["app.current_tenant_id", "tenant-bank-a"]],
      ["ROLLBACK"]
    ]);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("closes the connection and keeps the first failure when the rollback fails", async () => {
    const { client, pool } = buildPool();
    const failure = new Error("write failed");
    client.query.mockImplementation(async (sql: string) => {
      if (sql === "ROLLBACK") throw new Error("rollback failed");
      return { rows: [] };
    });

    await expect(
      withTenantTransaction(pool as never, "tenant-bank-a", async () => {
        throw failure;
      })
    ).rejects.toBe(failure);

    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("rejects an absent tenant outside local demo", () => {
    expect(() => requireTenantId(undefined, "private-cloud")).toThrow(
      TenantContextRequiredError
    );
    expect(requireTenantId(undefined, "local-demo")).toBe("default-system-tenant");
  });
});

class TestGovernanceRepository extends BaseRepository {
  async read(tenantId: string) {
    return this.readQuery<{ id: string; row_version: number }>(
      tenantId,
      "SELECT * FROM governed_record WHERE tenant_id = $1",
      [tenantId]
    );
  }

  async mutate(tenantId: string) {
    return this.withTransaction(tenantId, async (client) => {
      const result = await client.query(
        "UPDATE governed_record SET row_version = row_version + 1 RETURNING *"
      );
      return result.rows[0];
    });
  }
}

describe("MRMF base repository", () => {
  it("uses tenant context for reads and maps PostgreSQL column names", async () => {
    const { client, pool } = buildPool();
    client.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith("SELECT *")) {
        return { rows: [{ id: "record-1", row_version: 3 }], rowCount: 1 };
      }
      return { rows: [] };
    });
    const repository = new TestGovernanceRepository(pool as never, "private-cloud");

    const result = await repository.read("bank-a");

    expect(result.rows).toEqual([{ id: "record-1", rowVersion: 3 }]);
    expect(client.query.mock.calls[1]).toEqual([
      "SELECT set_config($1, $2, true)",
      ["app.current_tenant_id", "bank-a"]
    ]);
  });

  it("commits aggregate, immutable audit event and outbox event atomically", async () => {
    const { client, pool } = buildPool();
    client.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith("UPDATE governed_record")) {
        return { rows: [{ id: "00000000-0000-4000-8000-000000000001", row_version: 2, created_by: "approver-a" }] };
      }
      return { rows: [] };
    });
    const repository = new TestGovernanceRepository(pool as never, "private-cloud");

    const result = await repository.mutate("bank-a");

    expect(result).toEqual(expect.objectContaining({ rowVersion: 2, createdBy: "approver-a" }));
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes("federis_governance_audit_events"))).toBe(true);
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes("federis_governance_outbox"))).toBe(true);
    expect(client.query.mock.calls.at(-1)).toEqual(["COMMIT"]);
  });
});
