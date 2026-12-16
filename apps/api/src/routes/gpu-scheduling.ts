import { randomUUID } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod/v3";

import { countedGiB, GpuModeSchema, loadEtaSeconds, type GpuNodeSchedule } from "../infrastructure/gpu-scheduling.js";
import { requireRoles } from "./access-control.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";

// GPU scheduling admin API — the admin UI's Inference Providers → GPU
// Scheduling tab: each GPU's mode (shared / exclusive), the models placed
// on it, and running or stopping them. Every change is audited.

const ModeUpdateSchema = z.object({
  mode: GpuModeSchema,
  // EXCLUSIVE: the model that stays loaded.
  keepLoaded: z.string().min(1).optional(),
  // SHARED: exactly the models to run together.
  runModels: z.array(z.string().min(1)).max(64).optional()
});
const ScaleSchema = z.object({ replicas: z.union([z.literal(0), z.literal(1)]) });
const BudgetSchema = z.object({ gpuMemoryGiB: z.number().positive().max(1024) });

const view = (node: GpuNodeSchedule) => {
  const card = node.gpuMemoryGiB ?? 0;
  const running = node.residents.filter((resident) => resident.state !== "UNLOADED");
  return {
    ...node,
    runningGiB: running.reduce((sum, resident) => sum + countedGiB(resident, card), 0),
    residents: node.residents.map((resident) => ({
      ...resident,
      countedGiB: countedGiB(resident, card),
      ...(resident.state === "LOADING" ? { etaSeconds: loadEtaSeconds(resident) } : {})
    }))
  };
};

export const gpuSchedulingRoutes = async (app: FastifyInstance): Promise<void> => {
  app.addHook("preHandler", requireRoles(["PLATFORM_ADMIN", "DEVOPS"], "GPU scheduling"));

  const scheduler = (reply: FastifyReply) => {
    if (!app.gpuScheduler) {
      void reply.status(503).send({ error: "GPU scheduling needs Kubernetes model deployment (FEDERIS_MODEL_DEPLOYMENT_MODE=kubernetes)." });
      return undefined;
    }
    return app.gpuScheduler;
  };

  const audit = (request: FastifyRequest, summary: string, detail: Record<string, unknown>) => {
    const requestId = request.id || `gpu_${randomUUID()}`;
    app.platform.auditVault.append({
      id: `audit_${randomUUID()}`,
      requestId,
      traceId: requestId,
      sequence: app.platform.auditVault.listAll().length + 1,
      type: "admin_setting_changed",
      actorUserId: request.authPrincipal?.userId ?? "unknown",
      tenantId: request.authPrincipal?.tenantId ?? installationTenant(request.server.config),
      occurredAt: new Date().toISOString(),
      summary,
      detail
    });
  };

  app.get("/api/admin/gpu/scheduling", async (_request, reply) => {
    const gpu = scheduler(reply);
    if (!gpu) return;
    return { nodes: (await gpu.listNodes()).map(view) };
  });

  app.put("/api/admin/gpu/scheduling/nodes/:nodeName/mode", async (request, reply) => {
    const gpu = scheduler(reply);
    if (!gpu) return;
    const { nodeName } = z.object({ nodeName: z.string().min(1) }).parse(request.params);
    const input = ModeUpdateSchema.parse(request.body);
    const result = await gpu.setMode(nodeName, input.mode, request.authPrincipal?.userId ?? "unknown", {
      ...(input.keepLoaded ? { keepLoaded: input.keepLoaded } : {}),
      ...(input.runModels ? { runModels: input.runModels } : {})
    });
    if (!result.ok) return reply.status(409).send({ error: result.reason });
    audit(request, `GPU ${nodeName} set to ${input.mode.toLowerCase()} mode`, { nodeName, ...input });
    return { ...(result.warning ? { warning: result.warning } : {}), node: view((await gpu.node(nodeName))!) };
  });

  app.post("/api/admin/gpu/scheduling/models/:deployment/scale", async (request, reply) => {
    const gpu = scheduler(reply);
    if (!gpu) return;
    const { deployment } = z.object({ deployment: z.string().min(1) }).parse(request.params);
    const { replicas } = ScaleSchema.parse(request.body);
    const result = await gpu.scaleModel(deployment, replicas);
    if (!result.ok) return reply.status(409).send({ error: result.reason });
    audit(request, `GPU model ${deployment} ${replicas === 1 ? "started" : "stopped"}`, { deployment, replicas });
    return { ok: true };
  });

  app.put("/api/admin/gpu/scheduling/models/:deployment/budget", async (request, reply) => {
    const gpu = scheduler(reply);
    if (!gpu) return;
    const { deployment } = z.object({ deployment: z.string().min(1) }).parse(request.params);
    const { gpuMemoryGiB } = BudgetSchema.parse(request.body);
    const result = await gpu.setBudget(deployment, gpuMemoryGiB);
    if (!result.ok) return reply.status(result.notFound ? 404 : 409).send({ error: result.reason });
    audit(request, `GPU memory budget for ${deployment} set to ${gpuMemoryGiB} GiB`, { deployment, gpuMemoryGiB });
    return { ok: true };
  });
};
