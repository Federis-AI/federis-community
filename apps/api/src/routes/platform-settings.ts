import type { FastifyPluginAsync } from "fastify";
import { z } from "zod/v3";

import { CONFIG_TARGETS, checkConfigTarget } from "../infrastructure/config-connectivity.js";
import { SandboxUnavailableError, sandboxPolicy } from "../infrastructure/policy-sandbox.js";
import { requireRoles } from "./access-control.js";

// The Settings page's live actions: test the endpoints this deployment is
// configured with, and try a Rego policy in a sandbox over its OPA.

const MAX_BODY_CHARS = 64_000;
const TestBodySchema = z.object({ target: z.enum(CONFIG_TARGETS) });
const SandboxBodySchema = z.object({ rego: z.string().min(1).max(MAX_BODY_CHARS) });
const EvaluateBodySchema = SandboxBodySchema.extend({ input: z.record(z.unknown()) });

const invalid = (request: { id: string }) => ({
  productName: "Federis AI",
  errorCode: "FEDERIS-4040",
  message: "One or more fields contain invalid values. Please check your input and try again.",
  suggestedAction: "Review and correct the highlighted fields",
  requestId: request.id,
  timestamp: new Date().toISOString()
});

export const platformSettingsRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    "/api/admin/config/test",
    { preHandler: requireRoles(["DEVOPS", "PLATFORM_ADMIN"], "admin-config") },
    async (request, reply) => {
      const parsed = TestBodySchema.safeParse(request.body);
      if (!parsed.success) return reply.status(400).send(invalid(request));
      const checks = await checkConfigTarget(parsed.data.target, { config: app.config, serviceHealth: app.serviceHealth });
      return {
        productName: "Federis AI",
        target: parsed.data.target,
        ok: checks.every((check) => check.status !== "FAIL"),
        checks,
        testedAt: new Date().toISOString()
      };
    }
  );

  const sandbox = (mode: "validate" | "evaluate") =>
    async (request: { id: string; body: unknown }, reply: { status: (code: number) => { send: (body: unknown) => unknown } }) => {
      const parsed = (mode === "evaluate" ? EvaluateBodySchema : SandboxBodySchema).safeParse(request.body);
      if (!parsed.success) return reply.status(400).send(invalid(request));
      try {
        const input = "input" in parsed.data ? (parsed.data.input as Record<string, unknown>) : undefined;
        return { productName: "Federis AI", ...(await sandboxPolicy(parsed.data.rego, input, { opaUrl: app.config.FEDERIS_OPA_URL })) };
      } catch (error) {
        if (error instanceof SandboxUnavailableError) {
          return reply.status(503).send({ productName: "Federis AI", error: error.message });
        }
        throw error;
      }
    };

  const gate = { preHandler: requireRoles(["PLATFORM_ADMIN"], "policy-sandbox") };
  app.post("/api/admin/policy-sandbox/validate", gate, sandbox("validate"));
  app.post("/api/admin/policy-sandbox/evaluate", gate, sandbox("evaluate"));
};
