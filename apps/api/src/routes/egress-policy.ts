/**
 * Egress Policy Admin Routes
 *
 * GET    /api/admin/egress/policy       — get current policy + all rules
 * PUT    /api/admin/egress/policy       — update mode (permissive/allowlist/denylist)
 * POST   /api/admin/egress/rules        — add a rule
 * DELETE /api/admin/egress/rules/:id    — remove a rule
 * POST   /api/admin/egress/check        — test a URL against the current policy
 *
 * All routes require PLATFORM_ADMIN role. Changes are stored (infrastructure/egress-policy-store.ts)
 * and applied again on startup, so an API restart does not undo them.
 */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod/v3";

import type { AuthPrincipal } from "../domain/ports.js";
import { PostgresDurableRecordRepository } from "../infrastructure/durable-record-repository.js";
import { createEgressPolicyStore, restoreEgressPolicy } from "../infrastructure/egress-policy-store.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";
import { requireRoles } from "./access-control.js";

const auth = { preHandler: requireRoles(["PLATFORM_ADMIN"], "egress-policy") };

const UpdatePolicyBodySchema = z.object({
  mode: z.enum(["permissive", "allowlist", "denylist"]),
  defaultAction: z.enum(["ALLOW", "DENY"]).optional()
});

const AddRuleBodySchema = z.object({
  pattern: z.string().min(1).max(255),
  action: z.enum(["ALLOW", "DENY"]),
  reason: z.string().min(1).max(500)
});

const CheckUrlBodySchema = z.object({
  url: z.string().min(1).max(2048)
});

const RuleIdParamsSchema = z.object({
  id: z.string().min(1).max(100)
});

export const egressPolicyRoutes: FastifyPluginAsync = async (app) => {
  const store = createEgressPolicyStore(app.pg?.pool ? new PostgresDurableRecordRepository(app.pg.pool) : undefined, installationTenant(app.config));
  // Fail closed: if the stored rules cannot be read, the API does not start with only the baseline.
  await restoreEgressPolicy(app.egressPolicyEngine, store);

  // GET /api/admin/egress/policy — return current policy + all rules
  app.get("/api/admin/egress/policy", auth, async () => {
    return app.egressPolicyEngine.getPolicy();
  });

  // PUT /api/admin/egress/policy — update policy mode (and optional defaultAction)
  app.put("/api/admin/egress/policy", auth, async (request, reply) => {
    const parsed = UpdatePolicyBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
    const current = app.egressPolicyEngine.getPolicy();
    const next = { mode: parsed.data.mode, defaultAction: parsed.data.defaultAction ?? current.defaultAction };
    await store.saveSettings(next);
    app.egressPolicyEngine.updatePolicy({ ...current, ...next });
    app.log.info(
      { mode: parsed.data.mode },
      "[egress-policy] Policy mode updated"
    );
    return app.egressPolicyEngine.getPolicy();
  });

  // POST /api/admin/egress/rules — add a rule
  app.post("/api/admin/egress/rules", auth, async (request, reply) => {
    const parsed = AddRuleBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
    // Who added the rule is the signed-in caller, never a field of the body.
    const principal = request.user as AuthPrincipal;
    const rule = app.egressPolicyEngine.addRule({ ...parsed.data, addedBy: principal.userId });
    try {
      await store.saveRule(rule);
    } catch (error) {
      app.egressPolicyEngine.removeRule(rule.id);
      throw error;
    }
    app.log.info(
      { ruleId: rule.id, pattern: rule.pattern, action: rule.action },
      "[egress-policy] Rule added"
    );
    return reply.status(201).send(rule);
  });

  // DELETE /api/admin/egress/rules/:id — remove a rule
  app.delete("/api/admin/egress/rules/:id", auth, async (request, reply) => {
    const params = RuleIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.status(400).send({ error: params.error.message });
    }
    const rule = app.egressPolicyEngine.getPolicy().rules.find((candidate) => candidate.id === params.data.id);
    if (!rule) {
      return reply.status(404).send({ error: "Rule not found." });
    }
    await store.removeRule(rule);
    app.egressPolicyEngine.removeRule(rule.id);
    app.log.info({ ruleId: params.data.id }, "[egress-policy] Rule removed");
    return reply.status(204).send();
  });

  // POST /api/admin/egress/check — test a URL against the current policy
  app.post("/api/admin/egress/check", auth, async (request, reply) => {
    const parsed = CheckUrlBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
    const result = app.egressPolicyEngine.check(parsed.data.url);
    return result;
  });
};
