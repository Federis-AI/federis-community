/**
 * Policy Simulation Routes
 *
 * Batch simulation endpoint that runs an array of RequestContext objects
 * through the RuleBasedPolicyEngine and returns per-item outcomes along
 * with aggregate allow/deny counts. Designed for pre-flight policy
 * impact analysis and compliance validation workflows.
 */

import type { FastifyPluginAsync } from "fastify";
import { RequestContextSchema, type RequestContext } from "@federis/contracts";
import { buildPolicyEngine } from "../infrastructure/policy-engine.js";
import { z } from "zod/v3";

const MAX_CONTEXTS = 1000;

const SimulateBodySchema = z.object({
  contexts: z.array(RequestContextSchema).min(1).max(MAX_CONTEXTS),
  dryRun: z.boolean().optional()
});

export const policySimulationRoutes: FastifyPluginAsync = async (app) => {
  // POST /api/admin/policy/simulate
  app.post(
    "/api/admin/policy/simulate",
    { preValidation: [app.authenticate] },
    async (request, reply) => {
      const parsed = SimulateBodySchema.safeParse(request.body);

      if (!parsed.success) {
        return reply.code(400).send({
          error: "INVALID_REQUEST_BODY",
          message: "Request body failed validation.",
          details: parsed.error.flatten()
        });
      }

      const { contexts, dryRun = false } = parsed.data;

      const engine = buildPolicyEngine(app.config, {
        adminRegistry: app.platform.adminRegistry
      });

      const decisions = await Promise.all(
        contexts.map((ctx: RequestContext) => engine.evaluate(ctx))
      );

      let allowed = 0;
      let denied = 0;
      let allowedWithConstraints = 0;

      const results = decisions.map((decision, index) => {
        switch (decision.outcome) {
          case "ALLOW":
            allowed++;
            break;
          case "ALLOW_WITH_CONSTRAINTS":
            allowedWithConstraints++;
            break;
          case "DENY":
            denied++;
            break;
        }

        return {
          index,
          outcome: decision.outcome,
          reasons: decision.reasons,
          appliedPolicyIds: decision.appliedPolicyIds
        };
      });

      return reply.code(200).send({
        total: contexts.length,
        allowed,
        denied,
        allowedWithConstraints,
        dryRun,
        simulatedAt: new Date().toISOString(),
        results
      });
    }
  );
};
