import { z } from "zod/v3";
import { ApprovedModelRuntimeTargetSchema } from "./basic-schemas.js";

/**
 * A catalog model id as Model Factory records it: every run of characters
 * other than letters and digits becomes one hyphen ("federis-qwen3.5-4b" →
 * "federis-qwen3-5-4b"), so the id is the same everywhere it's used —
 * Kubernetes names, Triton model names, served paths. `typing: true` keeps a
 * trailing hyphen (the form normalises as the id is typed); otherwise leading
 * and trailing hyphens are dropped.
 */
export const normalizeCatalogModelId = (id: string, options: { typing?: boolean } = {}): string => {
  const hyphenated = id.replace(/[^A-Za-z0-9]+/gu, "-").replace(/^-+/u, "");
  if (options.typing) return hyphenated;
  let end = hyphenated.length;
  while (end > 0 && hyphenated.charCodeAt(end - 1) === 45) end -= 1;
  return hyphenated.slice(0, end);
};

// Model Registry: lets an admin register which models exist and what each
// one is capable of, then assign one model per role to the three internal,
// non-user-facing LLM/embedding calls the multi-source query architecture
// makes: intent classification (any chat_completion model), embeddings
// generation (only embedding-capable models), and search/reranking (any
// chat_completion model, scoring retrieved candidates before they reach the
// final answer step). This is deliberately separate from the platform's
// existing ApprovedModelRecord/ApprovedModelCatalog (packages/contracts/src/
// index.ts) — that catalog has no capability/task field at all (it's scoped
// to chat/completion serving+governance) and is not extended here to avoid
// touching its MRMF risk/approval machinery for an unrelated concept.
//
// No "vision" role: per explicit product direction, an admin never
// picks/assigns a vision model here the way they do for these three roles.
// Vision deployment/selection works like an ordinary chat model — the
// capability only changes what the end-user chat UI shows (image upload/
// generation options gated per the conversation's own selected model's
// capability profile — see ApprovedModelRecordSchema.inputModalities/
// outputModalities and the capability-discovery infrastructure), never a
// separate role assignment surface.

export const ModelCapabilitySchema = z.enum(["chat_completion", "embedding"]);
export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

export const ModelRegistryStatusSchema = z.enum(["active", "inactive"]);
export type ModelRegistryStatus = z.infer<typeof ModelRegistryStatusSchema>;

export const RegisteredModelSchema = z.object({
  id: z.string(),
  tenantId: z.string().min(1),
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  capability: ModelCapabilitySchema,
  // Informational only (which backend actually serves this model id) —
  // never used to route a request, that's InferenceProvider's job.
  runtimeTarget: ApprovedModelRuntimeTargetSchema.optional(),
  // Only meaningful when capability === "embedding".
  embeddingDimensions: z.number().int().positive().optional(),
  description: z.string().default(""),
  status: ModelRegistryStatusSchema.default("active"),
  rowVersion: z.number().int().positive().default(1),
  createdBy: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type RegisteredModel = z.infer<typeof RegisteredModelSchema>;

export const ModelRegisterRequestSchema = z.object({
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  capability: ModelCapabilitySchema,
  runtimeTarget: ApprovedModelRuntimeTargetSchema.optional(),
  embeddingDimensions: z.number().int().positive().optional(),
  description: z.string().default("")
});
export type ModelRegisterRequest = z.infer<typeof ModelRegisterRequestSchema>;

export const ModelUpdateRequestSchema = z.object({
  displayName: z.string().min(1).optional(),
  runtimeTarget: ApprovedModelRuntimeTargetSchema.optional(),
  embeddingDimensions: z.number().int().positive().optional(),
  description: z.string().optional(),
  status: ModelRegistryStatusSchema.optional()
});
export type ModelUpdateRequest = z.infer<typeof ModelUpdateRequestSchema>;

// How the guard model is asked — worked out from the model when it's
// assigned, never chosen: "guard" when its chat template takes a
// guardian_config (IBM Granite Guardian, which answers natively for a named
// risk), else "judge" (a chat model rates the text and answers in JSON).
export const GuardModelModeSchema = z.enum(["judge", "guard"]);
export type GuardModelMode = z.infer<typeof GuardModelModeSchema>;

// One row per tenant: which registered model (by modelId) currently fills
// each role. Any field may be unset — there is no platform-default model
// to fall back to; an unconfigured role simply isn't available (e.g. the
// intent-classification role then uses the deterministic heuristic
// classifier instead of an LLM call, and the search/reranking role is off).
export const ModelRoleAssignmentSchema = z.object({
  tenantId: z.string().min(1),
  intentClassificationModelId: z.string().min(1).optional(),
  embeddingModelId: z.string().min(1).optional(),
  // The "search" role: reranks retrieved candidates before they reach
  // evidence selection. Unset means reranking is off (identity pass-through).
  searchModelId: z.string().min(1).optional(),
  // The "guard" role: the model bias guardrail rules ask (guard-model.ts),
  // either a chat model as judge or a dedicated guard model. Unset means
  // bias rules flag for review instead of evaluating.
  guardModelId: z.string().min(1).optional(),
  guardModelMode: GuardModelModeSchema.optional(),
  updatedBy: z.string().optional(),
  updatedAt: z.string().datetime()
});
export type ModelRoleAssignment = z.infer<typeof ModelRoleAssignmentSchema>;

// null (not undefined) clears a role back to "unconfigured" — omitting a
// field leaves that role's current assignment untouched.
export const ModelRoleAssignmentUpdateRequestSchema = z.object({
  intentClassificationModelId: z.string().min(1).nullable().optional(),
  embeddingModelId: z.string().min(1).nullable().optional(),
  searchModelId: z.string().min(1).nullable().optional(),
  guardModelId: z.string().min(1).nullable().optional()
});
export type ModelRoleAssignmentUpdateRequest = z.infer<typeof ModelRoleAssignmentUpdateRequestSchema>;
