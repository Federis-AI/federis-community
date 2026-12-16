import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { guardrailsRulesRoutes } from "../src/routes/guardrails-rules.js";
import type { SemanticCache } from "../src/infrastructure/semantic-cache.js";

// A row shape that satisfies both mapRuleRow() and setEnforcementConfig()'s
// column expectations, so the same mock can back every endpoint under test
// without per-test row shaping.
const FAKE_ROW = {
  id: "rule-1",
  name: "Test rule",
  type: "KEYWORD_LIST",
  category: "PII",
  description: "test",
  pattern: null,
  keywords: ["secret"],
  model_id: null,
  threshold: 0.5,
  action: "BLOCK",
  severity: "HIGH",
  enabled: true,
  applies_to: ["INPUT", "OUTPUT"],
  hit_count: 0,
  created_at: new Date(),
  updated_at: new Date(),
  mode: "MODERATE",
  block_on_uncertainty: false,
  log_all_requests: true,
  alert_threshold: 0.8
};

// Cast targets for the minimal fakes below — narrower than `any` (still
// caught by lint) while not requiring a full structural implementation of
// pg.Pool / the real Platform object.
type FakePgPool = NonNullable<FastifyInstance["pg"]>["pool"];
type FakePlatform = FastifyInstance["platform"];

class FakeSemanticCache implements SemanticCache {
  readonly enabled = true;
  invalidateAllCalls = 0;
  invalidateForDataDomainCalls: Array<{ tenantId: string; dataDomainId: string }> = [];
  async lookup() { return null; }
  async store() {}
  async invalidateForDataDomain(tenantId: string, dataDomainId: string) {
    this.invalidateForDataDomainCalls.push({ tenantId, dataDomainId });
  }
  async invalidateAll() { this.invalidateAllCalls++; }
  async close() {}
}

const buildApp = (fakeCache: FakeSemanticCache): FastifyInstance => {
  const app = Fastify();

  // Real routes require { preValidation: [app.authenticate] } plus an
  // internal requireWriteAccess(app) preHandler keyed off
  // request.authPrincipal.roles — stub both rather than standing up real
  // JWT verification, since that's not what's under test here.
  app.decorate("authenticate", async (request: FastifyRequest) => {
    request.authPrincipal = { subject: "test", userId: "admin-1", roles: ["POLICY_ADMIN"] };
  });

  const query = vi.fn().mockResolvedValue({ rows: [FAKE_ROW] });
  app.decorate("pg", { pool: { query } as unknown as FakePgPool });
  app.decorate("platform", { semanticCache: fakeCache } as unknown as FakePlatform);

  app.register(guardrailsRulesRoutes);
  return app;
};

describe("guardrails-rules.ts — semantic cache invalidation", () => {
  let fakeCache: FakeSemanticCache;
  let app: FastifyInstance;

  beforeEach(() => {
    fakeCache = new FakeSemanticCache();
    app = buildApp(fakeCache);
  });

  afterEach(async () => {
    await app.close();
  });

  it("invalidates on rule creation", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/admin/guardrails/rules",
      payload: {
        name: "n",
        type: "KEYWORD_LIST",
        category: "PII",
        action: "BLOCK",
        keywords: ["secret"]
      }
    });
    expect(response.statusCode).toBe(201);
    expect(fakeCache.invalidateAllCalls).toBe(1);
  });

  it("invalidates on rule update", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/admin/guardrails/rules/rule-1",
      payload: { enabled: false }
    });
    expect(response.statusCode).toBe(200);
    expect(fakeCache.invalidateAllCalls).toBe(1);
  });

  it("invalidates on rule disable (DELETE)", async () => {
    const response = await app.inject({
      method: "DELETE",
      url: "/api/admin/guardrails/rules/rule-1"
    });
    expect(response.statusCode).toBe(200);
    expect(fakeCache.invalidateAllCalls).toBe(1);
  });

  it("invalidates on enforcement-config update", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/admin/guardrails/config",
      payload: { mode: "STRICT" }
    });
    expect(response.statusCode).toBe(200);
    expect(fakeCache.invalidateAllCalls).toBe(1);
  });

  it("does NOT invalidate on a read-only GET request", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/admin/guardrails/rules/rule-1"
    });
    expect(response.statusCode).toBe(200);
    expect(fakeCache.invalidateAllCalls).toBe(0);
  });

  it("does NOT invalidate when write access is denied (wrong role)", async () => {
    const readOnlyApp = Fastify();
    readOnlyApp.decorate("authenticate", async (request: FastifyRequest) => {
      request.authPrincipal = { subject: "test", userId: "auditor-1", roles: ["AUDIT_OFFICER"] };
    });
    const query = vi.fn().mockResolvedValue({ rows: [FAKE_ROW] });
    readOnlyApp.decorate("pg", { pool: { query } as unknown as FakePgPool });
    readOnlyApp.decorate("platform", { semanticCache: fakeCache } as unknown as FakePlatform);
    readOnlyApp.register(guardrailsRulesRoutes);

    const response = await readOnlyApp.inject({
      method: "POST",
      url: "/api/admin/guardrails/rules",
      payload: {
        name: "n",
        type: "KEYWORD_LIST",
        category: "PII",
        action: "BLOCK",
        keywords: ["secret"]
      }
    });

    expect(response.statusCode).toBe(403);
    expect(fakeCache.invalidateAllCalls).toBe(0);
    await readOnlyApp.close();
  });
});
