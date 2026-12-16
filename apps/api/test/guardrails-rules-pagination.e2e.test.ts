import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { guardrailsRulesRoutes } from "../src/routes/guardrails-rules.js";

// GET /api/admin/guardrails/rules and /violations are paged by the server: the
// page's rows come from LIMIT/OFFSET, the total honours the filters, and the
// figures the page header needs cover the whole table.

type FakePgPool = NonNullable<FastifyInstance["pg"]>["pool"];
type Call = { sql: string; params: unknown[] };

const ruleRow = (id: string) => ({
  id,
  name: `Rule ${id}`,
  type: "REGEX",
  category: "PII",
  description: "",
  pattern: "x",
  keywords: null,
  model_id: null,
  threshold: null,
  action: "BLOCK",
  severity: "HIGH",
  enabled: true,
  applies_to: ["INPUT"],
  hit_count: 0,
  created_at: new Date("2026-10-01T00:00:00Z"),
  updated_at: new Date("2026-10-01T00:00:00Z")
});

const violationRow = (id: string) => ({
  id,
  rule_id: "r1",
  rule_name: "Rule r1",
  category: "PII",
  severity: "HIGH",
  action: "BLOCK",
  created_at: new Date("2026-10-22T00:00:00Z"),
  tenant_id: "t1",
  user_id: "u1",
  input_snippet: "x",
  confidence: null,
  blocked: true,
  redacted_fields: null,
  flagged_for_review: false
});

let calls: Call[] = [];

const buildApp = (): FastifyInstance => {
  const app = Fastify();
  app.decorate("authenticate", async (request: FastifyRequest) => {
    request.authPrincipal = { subject: "test", userId: "admin-1", roles: ["POLICY_ADMIN"] };
  });
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes("FROM federis_guardrail_rules") && sql.includes("GROUP BY category")) {
      return { rows: [{ category: "PII", total: "20", active: "18" }, { category: "BIAS", total: "9", active: "0" }] };
    }
    if (sql.includes("FROM federis_guardrail_rules") && sql.includes("COUNT(*)")) return { rows: [{ total: "20" }] };
    if (sql.includes("FROM federis_guardrail_rules")) return { rows: [ruleRow("a"), ruleRow("b")] };
    if (sql.includes("FROM federis_guardrail_violations") && sql.includes("last_24h")) return { rows: [{ total: "75", last_24h: "4", blocked: "30" }] };
    if (sql.includes("FROM federis_guardrail_violations") && sql.includes("COUNT(*)")) return { rows: [{ total: "12" }] };
    if (sql.includes("FROM federis_guardrail_violations")) return { rows: [violationRow("v1")] };
    return { rows: [] };
  });
  app.decorate("pg", { pool: { query } as unknown as FakePgPool });
  app.register(guardrailsRulesRoutes);
  return app;
};

describe("GET /api/admin/guardrails/rules", () => {
  let app: FastifyInstance;
  beforeEach(() => {
    calls = [];
    app = buildApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it("asks the database for the requested page and nothing more", async () => {
    const response = await app.inject({ method: "GET", url: "/api/admin/guardrails/rules?page=2&limit=15" });
    expect(response.statusCode).toBe(200);
    const list = calls.find((call) => call.sql.includes("ORDER BY") && call.sql.includes("LIMIT"));
    expect(list?.params.slice(-2)).toEqual([15, 15]);
    const body = response.json();
    expect(body).toMatchObject({ page: 2, limit: 15 });
    expect(body.rules).toHaveLength(2);
  });

  it("counts the total with the same filters as the list", async () => {
    const response = await app.inject({ method: "GET", url: "/api/admin/guardrails/rules?category=PII&limit=15" });
    const count = calls.find((call) => call.sql.includes("COUNT(*)") && !call.sql.includes("GROUP BY"));
    expect(count?.sql).toContain("category = $1");
    expect(count?.params).toEqual(["PII"]);
    expect(response.json().total).toBe(20);
  });

  it("returns figures that cover every rule: per-category counts, active rules and categories covered", async () => {
    const body = (await app.inject({ method: "GET", url: "/api/admin/guardrails/rules?limit=15" })).json();
    expect(body.categoryCounts).toEqual({ PII: 20, BIAS: 9 });
    expect(body.summary).toEqual({ total: 29, active: 18, categoriesCovered: 1 });
  });

  it("serves page 1 with the default limit when the page and limit are not valid", async () => {
    const body = (await app.inject({ method: "GET", url: "/api/admin/guardrails/rules?page=abc&limit=-3" })).json();
    expect(body).toMatchObject({ page: 1, limit: 100 });
  });
});

describe("GET /api/admin/guardrails/violations", () => {
  let app: FastifyInstance;
  beforeEach(() => {
    calls = [];
    app = buildApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it("asks the database for the requested page", async () => {
    const body = (await app.inject({ method: "GET", url: "/api/admin/guardrails/violations?page=3&limit=10" })).json();
    const list = calls.find((call) => call.sql.includes("ORDER BY") && call.sql.includes("LIMIT"));
    expect(list?.params.slice(-2)).toEqual([10, 20]);
    expect(body).toMatchObject({ page: 3, limit: 10 });
  });

  it("names each violation's rule, so the page needs no other page of rules", async () => {
    const body = (await app.inject({ method: "GET", url: "/api/admin/guardrails/violations?limit=10" })).json();
    expect(body.violations[0]).toMatchObject({ ruleId: "r1", ruleName: "Rule r1" });
  });

  it("counts the total with the same filters as the list", async () => {
    const body = (await app.inject({ method: "GET", url: "/api/admin/guardrails/violations?category=PII" })).json();
    const count = calls.find((call) => call.sql.includes("COUNT(*)") && !call.sql.includes("last_24h"));
    expect(count?.sql).toContain("category = $1");
    expect(body.total).toBe(12);
  });

  it("returns figures that cover every violation: today and blocked", async () => {
    const body = (await app.inject({ method: "GET", url: "/api/admin/guardrails/violations?limit=10" })).json();
    expect(body.summary).toEqual({ total: 75, last24h: 4, blocked: 30 });
  });

  it("serves page 1 when the page is not valid", async () => {
    const body = (await app.inject({ method: "GET", url: "/api/admin/guardrails/violations?page=0&limit=abc" })).json();
    expect(body).toMatchObject({ page: 1, limit: 50 });
  });
});
