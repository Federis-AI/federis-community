import type {
  GuardModelMode,
  ModelCapability,
  ModelRegisterRequest,
  ModelRoleAssignment,
  ModelRoleAssignmentUpdateRequest,
  ModelUpdateRequest,
  RegisteredModel
} from "@federis/contracts";
import type { ModelRegistryRepository } from "./model-registry-repository.js";
import type { ModelRoleAssignmentRepository } from "./model-role-assignment-repository.js";

export type ModelRole = "intent_classification" | "embedding" | "search" | "guard";

// Intent classification and search/reranking are both text-completion
// tasks — any chat_completion model works for either, per the explicit
// requirement: "any model can work except the embedding models." Only the
// embedding role requires an embedding-capable model.
//
// Deliberately no "vision" role here: per explicit product direction, an
// admin never picks/assigns a vision model the way they do for these three
// internal roles. Vision deployment and selection works like an ordinary
// chat model — the difference shows up only in the end-user chat UI (image
// upload/generation options appear or are hidden per the conversation's own
// selected model's capability profile — see chat.ts and
// chat-capabilities.ts) rather than through a platform-wide role
// assignment.
const REQUIRED_CAPABILITY: Record<ModelRole, ModelCapability> = {
  intent_classification: "chat_completion",
  embedding: "embedding",
  search: "chat_completion",
  // A chat model as judge or a guard model (Granite Guardian): both generate.
  guard: "chat_completion"
};

const ROLE_FIELD: Record<ModelRole, keyof ModelRoleAssignmentUpdateRequest> = {
  intent_classification: "intentClassificationModelId",
  embedding: "embeddingModelId",
  search: "searchModelId",
  guard: "guardModelId"
};

export type RoleAssignmentResult =
  | { ok: true; assignment: ModelRoleAssignment }
  | { ok: false; errors: string[] };

// Looks up whether a model id is a real, deployed (APPROVED + ACTIVE) entry
// in the platform's own governed model catalog AND matches the required
// capability (chat_completion vs embedding, from the catalog model's own
// `task` field) — the same catalog the Model Registry admin UI displays for
// "deployed models" (spec: no separate manual-registration flow, since every
// assignable model — chat or embedding — is already tracked there). Optional:
// role assignment falls back to checking federis_model_registry alone when
// this isn't wired (e.g. a unit test with no real catalog).
export type DeployedModelLookup = (tenantId: string, modelId: string, capability: ModelCapability) => Promise<boolean>;

// Whether a model is a native guard model (its chat template takes a
// guardian_config) — the only kind the "guard" role takes; with none chosen,
// the answering model judges its own answers (guard-model.ts). "judge" when
// the template can't be read.
export type GuardModeLookup = (tenantId: string, modelId: string) => Promise<GuardModelMode>;

export class ModelRegistryService {
  constructor(
    private readonly registryRepository: ModelRegistryRepository,
    private readonly roleAssignmentRepository: ModelRoleAssignmentRepository,
    private readonly deployedModelLookup?: DeployedModelLookup,
    private readonly guardModeLookup?: GuardModeLookup
  ) {}

  async registerModel(tenantId: string, request: ModelRegisterRequest, actorId?: string): Promise<RegisteredModel> {
    return this.registryRepository.register(tenantId, request, actorId);
  }

  async updateModel(
    tenantId: string,
    modelId: string,
    patch: ModelUpdateRequest,
    actorId?: string
  ): Promise<RegisteredModel | undefined> {
    return this.registryRepository.update(tenantId, modelId, patch, actorId);
  }

  async deactivateModel(tenantId: string, modelId: string, actorId?: string): Promise<void> {
    return this.registryRepository.deactivate(tenantId, modelId, actorId);
  }

  async listModels(tenantId: string, filters?: { capability?: string; status?: string }): Promise<RegisteredModel[]> {
    return this.registryRepository.list(tenantId, filters);
  }

  /** The deployed models that can fill the guard role (guard models only). */
  async listGuardModels(tenantId: string, candidates: string[]): Promise<string[]> {
    if (!this.guardModeLookup) return [];
    const kinds = await Promise.all(
      candidates.map(async (modelId) => ((await this.guardModeLookup!(tenantId, modelId).catch(() => "judge")) === "guard" ? modelId : undefined))
    );
    return kinds.filter((modelId): modelId is string => Boolean(modelId));
  }

  async getRoleAssignment(tenantId: string): Promise<ModelRoleAssignment | undefined> {
    return this.roleAssignmentRepository.get(tenantId);
  }

  // Never lets a role be assigned a capability-incompatible or inactive
  // model — the API layer's own schema validation only checks shape, not
  // "does this model exist and can it actually do this job," so that check
  // has to happen here.
  async setRoleAssignment(
    tenantId: string,
    patch: ModelRoleAssignmentUpdateRequest,
    actorId?: string
  ): Promise<RoleAssignmentResult> {
    const errors: string[] = [];

    for (const role of ["intent_classification", "embedding", "search", "guard"] as const) {
      const field = ROLE_FIELD[role];
      const modelId = patch[field];
      if (!modelId) continue; // undefined (untouched) or null (clearing) — nothing to validate

      const required = REQUIRED_CAPABILITY[role];

      // Every role accepts a model straight from the platform's real
      // deployed model catalog — that's the platform's actual source of
      // truth for "what's deployed" (chat and embedding models alike), so a
      // model doesn't need a separate manual federis_model_registry entry
      // just to be assignable here.
      if (await this.deployedModelLookup?.(tenantId, modelId, required)) {
        continue;
      }

      const model = await this.registryRepository.getByModelId(tenantId, modelId);
      if (!model) {
        errors.push(`Model "${modelId}" is not deployed.`);
        continue;
      }
      if (model.status !== "active") {
        errors.push(`Model "${modelId}" is inactive and cannot be assigned.`);
        continue;
      }
      if (model.capability !== required) {
        errors.push(
          `Model "${modelId}" has capability "${model.capability}", but the ${role.replace("_", " ")} role requires "${required}".`
        );
      }
    }

    if (errors.length > 0) return { ok: false, errors };

    // Only a guard model fills the guard role; a chat model already judges
    // its own answers when none is chosen.
    let guardModelMode: GuardModelMode | null | undefined = patch.guardModelId === null ? null : undefined;
    if (patch.guardModelId) {
      const kind = (await this.guardModeLookup?.(tenantId, patch.guardModelId).catch(() => "judge" as const)) ?? "judge";
      if (kind !== "guard") {
        return {
          ok: false,
          errors: [`Model "${patch.guardModelId}" isn't a guard model (its chat template takes no guardian_config). Without a guard model, each answer is judged by the model that wrote it.`]
        };
      }
      guardModelMode = "guard";
    }
    const assignment = await this.roleAssignmentRepository.upsert(
      tenantId,
      { ...patch, ...(guardModelMode !== undefined ? { guardModelMode } : {}) },
      actorId
    );
    return { ok: true, assignment };
  }

  // Used by the internal LLM/embedding call sites themselves — resolves to
  // the tenant's explicitly assigned model for this role, or undefined when
  // nothing is assigned. There is no static/platform-default fallback: a
  // role with nothing assigned is simply unconfigured, and callers must
  // treat that as "this capability isn't available" (e.g. QueryRouter falls
  // back to its deterministic heuristic classifier) rather than silently
  // substituting some other model. Never throws: a misconfigured or
  // unavailable model registry resolves to undefined, same as "nothing
  // assigned" — it must degrade, not break the request.
  async resolveModelForRole(tenantId: string | undefined, role: ModelRole): Promise<string | undefined> {
    if (!tenantId) return undefined;
    try {
      const assignment = await this.roleAssignmentRepository.get(tenantId);
      if (!assignment) return undefined;
      const field = ROLE_FIELD[role];
      return assignment[field] as string | undefined;
    } catch {
      return undefined;
    }
  }
}
