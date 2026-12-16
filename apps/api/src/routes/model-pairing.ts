import type { FastifyInstance } from "fastify";
import type { ChatModelStatus, User } from "@federis/contracts";

import { autoCandidates, resolveModelPairing, type ModelPairing } from "../application/smart-model-pairing.js";
import { resolveChatModalitySupport } from "../infrastructure/capability-discovery.js";
import { ChatModelStatusCache, probesItsEndpoint, resolveChatModelStatuses } from "../infrastructure/chat-model-status.js";
import { K8sClient } from "../infrastructure/k8s-client.js";
import { probeModelHealth, type HealthProbeModel } from "../infrastructure/runtime-engine-health.js";
import { getApprovedModelIds } from "./model-approval.js";

// One status cache per app, shared by the chat's model picker
// (GET /api/chat/models/status) and Auto, so both see the same state and
// neither storms the model servers.
const statusState = new WeakMap<FastifyInstance, { cache: ChatModelStatusCache; k8s?: K8sClient }>();

/** Whether each model can answer right now (chat-model-status.ts). Never starts a model. */
export const chatModelStatuses = async (app: FastifyInstance, models: HealthProbeModel[]): Promise<Record<string, ChatModelStatus>> => {
  let state = statusState.get(app);
  if (!state) {
    state = {
      cache: new ChatModelStatusCache(),
      ...(app.config.FEDERIS_MODEL_DEPLOYMENT_MODE === "kubernetes" ? { k8s: new K8sClient() } : {})
    };
    statusState.set(app, state);
  }
  const { cache, k8s } = state;
  const operations = await app.platform.adminRegistry.getOperations();
  return cache.get(models, (stale) =>
    resolveChatModelStatuses(stale, {
      ...(app.gpuScheduler ? { scheduler: app.gpuScheduler } : {}),
      providers: operations.llmProviderProfiles,
      probe: (model) =>
        probeModelHealth(model, {
          fetcher: app.platform.integrationFetcher,
          timeoutMs: 2_500,
          ...(k8s ? { k8s } : {}),
          ...(app.gpuSite ? { gpuSite: app.gpuSite } : {})
        })
    })
  );
};

// The Auto pairing for this user right now: candidates are the models the
// user is assigned that are deployable and usable for chat (autoCandidates:
// no embedding/detection/transcription or guard model, none down or turned
// off), capability-checked the same way the chat UI gates image
// upload/generation (declared or discovered support, capped by the serving
// runtime).
export const pairModelsForUser = async (
  app: FastifyInstance,
  user: Pick<User, "allowedModels"> & { tenantId?: string | undefined }
): Promise<ModelPairing> => {
  const [catalog, approved, unavailable] = await Promise.all([
    app.platform.adminRegistry.getModelCatalog(),
    getApprovedModelIds(app),
    app.gpuScheduler?.unavailableModelIds() ?? Promise.resolve(new Set<string>())
  ]);
  const assigned = catalog.models.filter((model) => user.allowedModels.includes(model.id) && approved.has(model.id));
  const registry = app.platform.modelRegistryModule;
  const [guardModels, statuses] = await Promise.all([
    registry
      ? registry.service.listGuardModels(user.tenantId ?? "", assigned.map((model) => model.id)).then((ids) => new Set(ids)).catch(() => new Set<string>())
      : Promise.resolve(new Set<string>()),
    chatModelStatuses(
      app,
      assigned.map((model) => ({ id: model.id, runtimeTarget: model.runtimeTarget, ...(model.endpointUrl ? { endpointUrl: model.endpointUrl } : {}) }))
    ).catch((): Record<string, ChatModelStatus> => ({}))
  ]);
  // A self-hosted model with no endpoint recorded has nothing to probe: its
  // status says nothing about whether the gateway can serve it, so Auto
  // doesn't drop it on that.
  const known = Object.fromEntries(
    Object.entries(statuses).filter(([id]) => {
      const model = assigned.find((entry) => entry.id === id);
      return !(model && !model.endpointUrl && probesItsEndpoint(model));
    })
  );
  const { candidates, notReady } = autoCandidates(assigned, guardModels, known);
  return resolveModelPairing(
    candidates,
    async (model, modality, direction) => (await resolveChatModalitySupport(app.pg?.pool, model, modality, direction)).supported,
    new Set([...unavailable, ...notReady])
  );
};
