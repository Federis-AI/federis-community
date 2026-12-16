import { describe, expect, it } from "vitest";

import { PostgresAdminRegistry } from "../src/infrastructure/admin-registry.js";

// The Postgres registry reads component statuses from the
// federis_component_statuses view (columns status / checks) and updates the
// control-plane record by its record_key.

type Query = { sql: string; params: unknown[] };

const registryOver = (rows: Record<string, unknown>[]) => {
  const queries: Query[] = [];
  const registry = Object.create(PostgresAdminRegistry.prototype) as PostgresAdminRegistry;
  (registry as unknown as { pool: unknown }).pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rows };
    }
  };
  return { registry, queries };
};

const viewRow = {
  component_id: "comp:opa-sidecar",
  component_type: "CONTROL_PLANE_STORE",
  status: "VERIFIED",
  checks: [{ checkId: "c1", checkType: "CONNECTIVITY", status: "PASS", message: "ok", timestamp: "2026-10-26T00:00:00.000Z" }],
  last_checked_at: new Date("2026-10-26T05:00:00.000Z"),
  last_verified_at: new Date("2026-10-26T05:00:00.000Z"),
  status_reason: "Live policyEngine check passed",
  configured_at: new Date("2026-07-01T00:00:00.000Z")
};

describe("PostgresAdminRegistry component statuses", () => {
  it("maps the view's status and checks, and dates as ISO strings", async () => {
    const { registry } = registryOver([viewRow]);
    const [component] = await registry.getAllComponentStatuses();
    expect(component).toMatchObject({
      componentId: "comp:opa-sidecar",
      status: "VERIFIED",
      statusReason: "Live policyEngine check passed",
      lastCheckedAt: "2026-10-26T05:00:00.000Z",
      configuredAt: "2026-07-01T00:00:00.000Z"
    });
    expect(component!.checks).toHaveLength(1);
  });

  it("finds one component through the same view, connectors included", async () => {
    const { registry, queries } = registryOver([{ ...viewRow, component_id: "conn-demo-bank-core", component_type: "DATA_CONNECTOR" }]);
    const component = await registry.getComponentStatus("conn-demo-bank-core");
    expect(component).toMatchObject({ componentId: "conn-demo-bank-core", componentType: "DATA_CONNECTOR", status: "VERIFIED" });
    expect(queries[0]!.sql).toContain("federis_component_statuses");
    expect(queries[0]!.params).toEqual(["conn-demo-bank-core"]);
  });

  it("answers null for a component the view does not have", async () => {
    const { registry } = registryOver([]);
    expect(await registry.getComponentStatus("nope")).toBeNull();
  });

  it("updates the control-plane record by record_key", async () => {
    const { registry, queries } = registryOver([viewRow]);
    await registry.updateComponentStatus("comp:opa-sidecar", "VERIFIED", "why", []);
    expect(queries[0]!.sql).toContain("where record_key = $1");
    expect(queries[0]!.sql).not.toContain("record_id");
  });
});
