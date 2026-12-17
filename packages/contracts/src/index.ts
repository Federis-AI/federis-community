import { z } from "zod/v3";

export * from "./governed-actions.js";
export * from "./mrmf-tiering.js";
export * from "./realtime.js";
export * from "./assessment.js";
export * from "./basic-schemas.js";
import { RegionSchema, ClassificationSchema, ApprovedModelRuntimeTargetSchema, TritonBackendSchema } from "./basic-schemas.js";
import type { Classification } from "./basic-schemas.js";
import { ConversationTurnSchema } from "./conversation.js";
import { ResponseLanguageSchema } from "./language.js";
import { ChatIntentSchema } from "./intent.js";

// Re-export status model
export * from "./status-model.js";

// Re-export tenant model
export * from "./tenant-model.js";

// Re-export source trust model
export * from "./source-trust-model.js";

// Re-export model signing types
export * from "./model-signing.js";

// Re-export incident management types
export * from "./incident-management.js";

// Re-export the shared password-strength policy (Keycloak user creation /
// password reset, and the login-update-password.ftl theme mirror it)
export * from "./password-policy.js";

// Re-export backup/DR types
export * from "./backup-dr.js";

// Re-export the real Triton KServe v2 protocol translator (request
// building + endpoint resolution) — shared by apps/inference-gateway's
// callTriton and apps/api's TritonInferenceAdapter.
export * from "./triton-protocol.js";
export * from "./model-modalities.js";
export * from "./assistant-identity.js";

// Re-export the multi-source database query architecture contracts
// (Database Catalog, Schema Catalog, Query Router, structured query spec)
export * from "./database-query.js";

// Re-export the model registry contracts (admin-configurable model roles:
// intent classification, embeddings generation, search/reranking)
export * from "./model-registry.js";

// Re-export basic schemas
export * from "./basic-schemas.js";

// Re-export authenticated employee chat contracts.
export * from "./chat.js";

// Re-export TaurusCloud Cloud Fabric contracts.
export * from "./cloud-fabric.js";

// Re-export the shared small-talk classifier (used by both the inference
// gateway's prompt builder and QueryService's hallucination-shield gating).
export * from "./conversational.js";

// Response-language detection and structured conversation memory, shared
// by apps/api and every runtime in apps/inference-gateway.
export * from "./language.js";
export * from "./conversation.js";
export * from "./intent.js";

export const RoleSchema = z.enum([
  "ANALYST_L2",
  "COMMANDER_OPS",
  "POLICY_ADMIN",
  "AUDIT_OFFICER",
  "INTELLIGENCE_REVIEWER",
  // RBI MRMF committee decisions (Risk Management Committee of the Board).
  "RMCB_ADMIN"
]);
export type Role = z.infer<typeof RoleSchema>;

export const PolicyCategorySchema = z.enum([
  "RBAC",
  "ABAC",
  "MODEL",
  "CLASSIFICATION",
  "SOVEREIGNTY"
]);
export type PolicyCategory = z.infer<typeof PolicyCategorySchema>;

export const PolicyRuleEffectSchema = z.enum(["ALLOW", "DENY", "CONSTRAIN"]);
export type PolicyRuleEffect = z.infer<typeof PolicyRuleEffectSchema>;

export const PolicyRuleStatusSchema = z.enum([
  "PASSED",
  "FAILED",
  "CONSTRAINED"
]);
export type PolicyRuleStatus = z.infer<typeof PolicyRuleStatusSchema>;

export const PolicyOutcomeSchema = z.enum([
  "ALLOW",
  "DENY",
  "ALLOW_WITH_CONSTRAINTS"
]);
export type PolicyOutcome = z.infer<typeof PolicyOutcomeSchema>;

export const GuardrailActionSchema = z.enum([
  "ALLOW",
  "MODIFY",
  "REFUSE",
  "REJECT"
]);
export type GuardrailAction = z.infer<typeof GuardrailActionSchema>;

export const GuardrailPhaseSchema = z.enum([
  "PRE_PROCESSING",
  "POST_PROCESSING"
]);
export type GuardrailPhase = z.infer<typeof GuardrailPhaseSchema>;

export const GuardrailInterventionTypeSchema = z.enum([
  "PII_MASK",
  "PII_TOKENIZE",
  "PROMPT_INJECTION",
  "UNSUPPORTED_CLAIM",
  "UNSAFE_CLAIM",
  "SCHEMA_VALIDATION",
  "EXTERNAL_GUARDRAIL"
]);
export type GuardrailInterventionType = z.infer<
  typeof GuardrailInterventionTypeSchema
>;

export const SupportLevelSchema = z.enum([
  "SUPPORTED",
  "PARTIAL",
  "UNSUPPORTED"
]);
export type SupportLevel = z.infer<typeof SupportLevelSchema>;

export const HallucinationActionSchema = z.enum(["ALLOW", "REFUSE"]);
export type HallucinationAction = z.infer<typeof HallucinationActionSchema>;

// The built-in document types every tenant sees by default in the
// "Document Type" picker (see apps/admin's Add/Edit Document modals) —
// kept as a plain const array (not the schema itself) so a tenant's custom
// types (see CustomDocumentTypeSchema below) can be appended to it for
// display without widening what's "known"/built-in.
export const KNOWN_SOURCE_TYPES = [
  "RADAR_REPORT",
  "INTELLIGENCE_NOTE",
  "POLICY_CIRCULAR",
  "INCIDENT_SUMMARY",
  "MISSION_NOTE",
  "INTERNAL_REVIEW_MEMO",
  "PARTNER_FEED"
] as const;
// Freeform, not a strict enum — a tenant can register its own custom
// document types (see CustomDocumentTypeSchema/POST /api/admin/document-types)
// and use them here, so this has to accept any non-empty string rather than
// just the KNOWN_SOURCE_TYPES above. Nothing downstream (retrieval
// filtering, guardrails' blockedSourceTypes) assumes exhaustiveness over a
// fixed set — they only ever do string membership/equality checks.
export const SourceTypeSchema = z.string().min(1);
export type SourceType = z.infer<typeof SourceTypeSchema>;

// A tenant-defined addition to the document-type picker, persisted so it's
// offered again on future document adds — see "add a custom document type
// entry button which will be saved in db for that tenant for future also".
export const CustomDocumentTypeSchema = z.object({
  id: z.string(),
  label: z.string().min(1).max(64),
  // null = platform-wide (offered to every tenant); set = only that
  // tenant's picker offers it. Same "unset = global" convention
  // DocumentSourceRegistration.tenantId already uses.
  tenantId: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string()
});
export type CustomDocumentType = z.infer<typeof CustomDocumentTypeSchema>;

export const CustomDocumentTypeCreateRequestSchema = z.object({
  label: z.string().min(1).max(64)
});
export type CustomDocumentTypeCreateRequest = z.infer<
  typeof CustomDocumentTypeCreateRequestSchema
>;

export const CustomDocumentTypeResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  types: z.array(CustomDocumentTypeSchema)
});
export type CustomDocumentTypeResponse = z.infer<
  typeof CustomDocumentTypeResponseSchema
>;

export const AuditEventTypeSchema = z.enum([
  "request_received",
  "api_key_authenticated",
  "routing_decided",
  "model_governance_evaluated",
  "token_budget_reserved",
  "approval_evaluated",
  "policy_evaluated",
  "final_policy_evaluated",
  "retrieval_executed",
  "intent_classified",
  "inference_executed",
  "response_translated",
  "semantic_cache_hit",
  "guardrail_decided",
  "token_unmask_requested",
  "token_unmask_revealed",
  "hallucination_assessed",
  "response_delivered",
  "request_denied",
  "action_requested",
  "action_policy_evaluated",
  "action_approval_decided",
  "action_execution_started",
  "action_executed",
  "action_failed",
  "action_blocked",
  "action_kill_switch_changed",
  "evidence_pack_generated",
  "chat_event",
  "admin_setting_changed",
  // RBI MRMF §§60-61: an answer held for a human reviewer.
  "answer_held_for_review"
]);
export type AuditEventType = z.infer<typeof AuditEventTypeSchema>;

export const classificationRank: Record<Classification, number> = {
  PUBLIC: 0,
  CONFIDENTIAL: 1,
  SECRET: 2,
  TOP_SECRET: 3
};

export const compareClassification = (
  left: Classification,
  right: Classification
): number => classificationRank[left] - classificationRank[right];

export const isClassificationAtMost = (
  candidate: Classification,
  ceiling: Classification
): boolean => compareClassification(candidate, ceiling) <= 0;

export const UserSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  role: RoleSchema,
  tenantId: z.string().min(1).optional(),
  organizationId: z.string().min(1).optional(),
  workspaceIds: z.array(z.string().min(1)).min(1).optional(),
  allowedDataDomains: z.array(z.string().min(1)).min(1).optional(),
  region: RegionSchema,
  assignedRegions: z.array(RegionSchema).min(1),
  department: z.string(),
  clearance: ClassificationSchema,
  // Zero models is a legitimate state — a fully revoked user, or one not
  // yet granted anything — not a malformed record. Enforcement already
  // treats "not in this list" as denied, so there's no separate invariant
  // requiring at least one entry.
  allowedModels: z.array(z.string()),
  /**
   * Identity verification state, derived from the platform user account's
   * provisioning status (PENDING accounts are UNVERIFIED). Optional because
   * not every caller of RequestContext resolves it; the policy engine
   * defaults missing values to VERIFIED to avoid over-restricting principals
   * that predate this field.
   */
  verificationStatus: z.enum(["VERIFIED", "UNVERIFIED"]).optional()
});
export type User = z.infer<typeof UserSchema>;

export const DocumentRecordSchema = z.object({
  id: z.string(),
  tenantId: z.string().min(1).optional(),
  dataDomainId: z.string().min(1).optional(),
  // Which workspace this document belongs to — enforced the same way as
  // tenantId/dataDomainId in RetrievalEngine.retrieve() (see
  // apps/api/src/infrastructure/retrieval-engine.ts). Absent on documents
  // ingested before this field existed; those are treated as belonging to
  // the platform default workspace.
  workspaceId: z.string().min(1).optional(),
  title: z.string(),
  body: z.string(),
  region: RegionSchema,
  classification: ClassificationSchema,
  // Optional — a document with no department set carries no
  // allowedDepartments ACL (see ingestion-scheduler.ts/connector-sync.ts)
  // and is therefore groundable by any authenticated tenant user, the
  // same "unset = global" semantics dataDomainId/workspaceId above
  // already have (see isDocumentEntitled() in retrieval-engine.ts).
  department: z.string().optional(),
  sourceType: SourceTypeSchema,
  createdAt: z.string(),
  effectiveFrom: z.string().datetime().optional(),
  effectiveUntil: z.string().datetime().optional(),
  supersededById: z.string().min(1).optional(),
  allowedUserIds: z.array(z.string().min(1)).optional(),
  allowedRoles: z.array(z.string().min(1)).optional(),
  allowedDepartments: z.array(z.string().min(1)).optional(),
  tags: z.array(z.string()),
  reliabilityScore: z.number().min(0).max(1),
  // The DocumentSourceRegistration.id this was ingested from — lets
  // retrieval check the source's *current* trust status (quarantined/
  // rejected/revoked) at query time, not just at ingestion time, so
  // revoking a source actually stops its already-indexed content from
  // being retrieved instead of leaving it searchable forever. Absent on
  // documents not tied to a registered source (e.g. synthetic/seed data).
  sourceId: z.string().optional()
});
export type DocumentRecord = z.infer<typeof DocumentRecordSchema>;

export const PolicyRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"])
});
export type PolicyRecord = z.infer<typeof PolicyRecordSchema>;

// A caller's own sampling settings for an answer (OpenAI-compatible
// temperature / top_p / stop / max_tokens). Absent fields keep the
// platform's defaults; never applied to internal calls (routing,
// translation).
export const SamplingSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().gt(0).max(1).optional(),
  stop: z.array(z.string().min(1).max(200)).max(4).optional(),
  maxTokens: z.number().int().min(1).max(32768).optional()
});
export type Sampling = z.infer<typeof SamplingSchema>;

export const QueryRequestSchema = z.object({
  userId: z.string().min(1),
  tenantId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  dataDomainId: z.string().min(1).optional(),
  missionId: z.string().min(1).optional(),
  question: z.string().min(5).max(4000),
  // Optional narrower query used ONLY for document retrieval, when the
  // caller has one available (e.g. chat.ts, which builds `question` by
  // prefixing up to 8 prior conversation turns onto the current one for the
  // LLM's benefit). Without this, retrieval scores the whole history-laden
  // blob, so a short new follow-up question gets swamped by leftover
  // vocabulary from the previous turn and keeps matching its documents
  // instead of its own. Callers with no conversation history (e.g. the
  // direct query API) can omit it; retrieval then falls back to `question`
  // unchanged.
  retrievalQuestion: z.string().min(1).max(4000).optional(),
  // Prior conversation turns, oldest first, as structured turns (chat.ts).
  // `question` is then the current turn only.
  conversationHistory: z.array(ConversationTurnSchema).max(40).optional(),
  // The files attached in the conversation, oldest first ("screenshot.png
  // (image)") — names only, so intent routing knows they exist beyond its
  // history window.
  conversationAttachments: z.array(z.string().min(1).max(300)).max(40).optional(),
  // Routing decision already made for this turn (QueryService.classifyChatIntent).
  intent: ChatIntentSchema.optional(),
  // What the assistant can do on this turn, in plain words (see
  // assistant-identity.ts) — the answer prompt tells the model.
  assistantCapabilities: z.array(z.string().min(1).max(200)).max(12).optional(),
  // …and what it can't (said outright; see assistant-identity.ts).
  assistantLimitations: z.array(z.string().min(1).max(300)).max(12).optional(),
  // Public-web search results fetched for this turn (chat, /api/query and
  // the OpenAI-compatible API run the search). QueryService merges them
  // into retrieval as PUBLIC evidence, so every runtime sees them in its
  // evidence section and the hallucination shield verifies against them.
  webEvidence: z
    .array(
      z.object({
        title: z.string().min(1).max(500),
        url: z.string().min(1).max(2000),
        excerpt: z.string().min(1).max(4000),
        score: z.number().min(0).max(1)
      })
    )
    .max(10)
    .optional(),
  // The attachment text this turn's question carries (a document excerpt, or
  // an image read for this question). An answer about the user's own file
  // is grounded in that file: the hallucination shield verifies against it
  // alongside retrieval. Not added to the prompt — the question already
  // carries it.
  attachmentEvidence: z
    .array(
      z.object({
        name: z.string().min(1).max(300),
        text: z.string().min(1).max(12000)
      })
    )
    .max(10)
    .optional(),
  targetRegion: RegionSchema,
  requestedClassification: ClassificationSchema,
  requestedModel: z.string().min(1),
  routingMode: z.enum(["PINNED", "AUTO"]).optional(),
  costSensitivity: z.enum(["LOW", "MEDIUM", "HIGH"]).optional(),
  maxOutputTokens: z.number().int().min(1).max(32768).optional(),
  // temperature / top_p / stop from the caller (OpenAI-compatible routes);
  // maxOutputTokens above is the answer's token limit.
  sampling: SamplingSchema.omit({ maxTokens: true }).optional(),
  releaseMode: z
    .enum(["INTERNAL", "CUSTOMER_FACING", "REGULATED_ACTION"])
    .optional(),
  approvalId: z.string().min(8).optional(),
  // Reuses chat.ts's public web search capability (see routes/query.ts) —
  // restricted to PUBLIC-classified requests, same context-leakage rule
  // chat.ts already enforces for a manual toggle. Plain .optional() (no
  // .default()) deliberately — a schema-level default makes z.infer's
  // output type require the field on every literal typed as QueryRequest,
  // breaking every existing call site across the codebase that doesn't
  // set it. Callers that omit it treat it as false; see query.ts.
  webSearch: z.boolean().optional()
});
export type QueryRequest = z.infer<typeof QueryRequestSchema>;

export const RequestSubjectSchema = z.object({
  userId: z.string(),
  role: RoleSchema,
  tenantId: z.string().optional(),
  organizationId: z.string().optional(),
  workspaceIds: z.array(z.string()).min(1).optional(),
  allowedDataDomains: z.array(z.string()).min(1).optional(),
  primaryRegion: RegionSchema,
  assignedRegions: z.array(RegionSchema).min(1),
  department: z.string(),
  clearance: ClassificationSchema,
  allowedModels: z.array(z.string())
});
export type RequestSubject = z.infer<typeof RequestSubjectSchema>;

export const RequestResourceSchema = z.object({
  question: z.string(),
  tenantId: z.string().optional(),
  workspaceId: z.string().optional(),
  dataDomainId: z.string().optional(),
  missionId: z.string().optional(),
  targetRegion: RegionSchema,
  requestedClassification: ClassificationSchema,
  requestedModel: z.string(),
  /** Estimated prompt + completion tokens for this request, used by token-limit policies. */
  requestedTokens: z.number().int().nonnegative().optional()
});
export type RequestResource = z.infer<typeof RequestResourceSchema>;

export const RequestEnvironmentSchema = z.object({
  stage: z.enum([
    "STAGE_1",
    "STAGE_2",
    "STAGE_3",
    "STAGE_4",
    "STAGE_5",
    "STAGE_6",
    "STAGE_7",
    "STAGE_8",
    "STAGE_9"
  ]),
  secureProcessing: z.boolean(),
  requestOrigin: z.string(),
  evaluatedAt: z.string(),
  requestHourUTC: z.number().int().min(0).max(23).optional(),
  requestDayOfWeek: z.number().int().min(0).max(6).optional(),
  requestOriginRegion: z.string().optional()
});
export type RequestEnvironment = z.infer<typeof RequestEnvironmentSchema>;

export const RequestContextSchema = QueryRequestSchema.extend({
  requestId: z.string(),
  user: UserSchema,
  subject: RequestSubjectSchema,
  resource: RequestResourceSchema,
  environment: RequestEnvironmentSchema
});
export type RequestContext = z.infer<typeof RequestContextSchema>;

export const PolicyConstraintSchema = z.object({
  allowedRegions: z.array(RegionSchema),
  maxClassification: ClassificationSchema,
  allowedModels: z.array(z.string()),
  effectiveRegion: RegionSchema,
  effectiveClassification: ClassificationSchema,
  requiredControls: z.array(z.string()),
  governanceTags: z.array(z.string()),
  // False when the subject has no real workspace/data-domain entitlement
  // (a freshly JIT-provisioned employee, before an admin grants any) — the
  // policy_workspace_entitlement/policy_data_domain_isolation rules are
  // CONSTRAIN, not DENY, so the request still proceeds to a general-
  // knowledge answer; this flag tells query-service.ts to skip the real
  // retrieval call rather than let it run against the resolved default
  // workspace/data-domain id, which would either return nothing useful or
  // — if that default id happens to have indexed content — leak documents
  // the caller was never actually granted access to.
  retrievalAllowed: z.boolean().optional()
});
export type PolicyConstraint = z.infer<typeof PolicyConstraintSchema>;

export const PolicyRuleResultSchema = z.object({
  policyId: z.string(),
  title: z.string(),
  category: PolicyCategorySchema,
  effect: PolicyRuleEffectSchema,
  status: PolicyRuleStatusSchema,
  reason: z.string()
});
export type PolicyRuleResult = z.infer<typeof PolicyRuleResultSchema>;

export const PolicyDecisionSchema = z.object({
  decisionId: z.string(),
  outcome: PolicyOutcomeSchema,
  reasons: z.array(z.string()).min(1),
  appliedPolicyIds: z.array(z.string()),
  constraints: PolicyConstraintSchema,
  evaluatedAt: z.string(),
  // The context the decision evaluated: a request's, or — for the
  // final-output check — the delivered answer as its text, which a request's
  // question limits (5–4000 characters) don't apply to ("Red", "Yes", or a
  // long report failed the whole reply, live).
  requestContext: RequestContextSchema.extend({ question: z.string() }),
  ruleResults: z.array(PolicyRuleResultSchema).min(1)
});
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export const SovereigntyDecisionSchema = z.object({
  decisionId: z.string(),
  outcome: z.enum(["ALLOW", "DENY"]),
  lane: z.enum(["SOVEREIGN_LOCAL", "SOVEREIGN_CONSTRAINED", "DENIED"]),
  route: z.string(),
  enforcedRegion: RegionSchema,
  allowedRegions: z.array(RegionSchema),
  blockedRegions: z.array(RegionSchema),
  blockedSourceTypes: z.array(SourceTypeSchema),
  appliedRuleIds: z.array(z.string()),
  reasons: z.array(z.string()),
  trace: z.array(z.string())
});
export type SovereigntyDecision = z.infer<typeof SovereigntyDecisionSchema>;

export const SourceCitationSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  excerpt: z.string(),
  region: RegionSchema,
  classification: ClassificationSchema,
  score: z.number().min(0).max(1)
});
export type SourceCitation = z.infer<typeof SourceCitationSchema>;

export const RetrievalResultSchema = z.object({
  query: z.string(),
  // Set when retrieval ran in a reduced mode, e.g. keyword search only
  // because the tenant has no embedding model selected (knowledge-embedding.ts).
  degraded: z.object({ reasons: z.array(z.string()).min(1) }).optional(),
  documents: z.array(DocumentRecordSchema),
  citations: z.array(SourceCitationSchema),
  reasoning: z.array(z.string()),
  searchedRegions: z.array(RegionSchema),
  excludedDocumentIds: z.array(z.string()),
  evidenceScore: z.number().min(0).max(1),
  // Optional — set by ProviderBackedRetrievalEngine (retrieval-engine.ts).
  // A specific-record question can name its target by a structured ID
  // (applicationId/loanId/caseId) OR by attributes like a person's name
  // plus an account type — "detect an ID" generalizes to "detect the
  // entity/attributes that pin down a minimum set of records":
  //   "specific_record_lookup" — every named entity resolved to exactly
  //     one record after applying every constraint the question gave —
  //     documents is exactly those exact matches, not a fuzzy selection.
  //   "specific_record_ambiguous" — a named entity resolved to more than
  //     one candidate record even after applying every constraint (e.g.
  //     a person's name alone matching several accounts) — documents is
  //     every candidate, preserved for disambiguation rather than one
  //     being picked arbitrarily.
  //   "specific_record_fallback_no_match" — an entity was named but
  //     matched no indexed record, so the normal relevance-ranked
  //     pipeline ran as a fallback rather than returning nothing (never
  //     the whole collection).
  //   "multi_record" — explicit enumeration/list/threshold intent
  //     ("list all", "which customers have balances above ₹1 lakh") —
  //     the normal relevance-ranked pipeline ran, no entity to filter by.
  //   "analytical" — reasoning-over-evidence intent ("why", "what
  //     patterns") — same broad pipeline, genuinely needs broad evidence.
  //   "semantic" — none of the above; the default broad pipeline ran.
  // Absent for callers/fixtures built before this distinction existed
  // (e.g. hand-built RetrievalResults in tests).
  retrievalStrategy: z
    .enum([
      "specific_record_lookup",
      "specific_record_ambiguous",
      "specific_record_fallback_no_match",
      "multi_record",
      "analytical",
      "semantic"
    ])
    .optional(),
  // How many candidates were actually considered before final-evidence
  // selection narrowed them down to `documents` — for a specific-record
  // strategy, the combined size of the per-entity search pools;
  // otherwise the overfetched-and-filtered pool selectByRelevance chose
  // from. Exists so "documents.length is small" can be told apart from
  // "candidateCount was also small" (nothing wasteful happened) vs
  // "candidateCount was large and got narrowed down" (the fix this field
  // exists to make visible).
  candidateCount: z.number().int().nonnegative().optional(),
  // How many sibling chunks of an already-identified relevant parent
  // record were pulled in alongside the chunk(s) that actually matched
  // the search — a chunked source document can split a customer/account
  // record's fields across multiple chunks, and the field the question
  // asked for (e.g. "balance") can live in a chunk that shares no tokens
  // at all with the question (e.g. "Rajesh Sharma"). 0 when nothing was
  // recovered (no chunking involved, or a broad/multi-record/analytical
  // strategy, which doesn't do sibling recovery at all).
  siblingChunksRecovered: z.number().int().nonnegative().optional()
});
export type RetrievalResult = z.infer<typeof RetrievalResultSchema>;

// Real per-request token accounting reported by the upstream model provider
// (vLLM/NIM/Bedrock/OpenAI-compatible `usage` object). Optional because several
// in-process/simulated adapters have no real provider usage to report; callers
// must fall back to a character-count estimate when this is absent.
export const InferenceUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  source: z.enum(["provider", "estimated"]),
  // Provider-native prompt caching (Bedrock/Anthropic cachePoint) accounting.
  // Present only when the provider actually reports it; absence doesn't mean
  // caching wasn't attempted, just that this call didn't hit/write a cache
  // (or the provider doesn't report it).
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional()
});
export type InferenceUsage = z.infer<typeof InferenceUsageSchema>;

export const InferenceResultSchema = z.object({
  provider: z.string(),
  model: z.string(),
  answer: z.string(),
  confidence: z.number().min(0).max(1),
  citations: z.array(SourceCitationSchema),
  notes: z.array(z.string()),
  latencyMs: z.number().int().nonnegative(),
  degraded: z.boolean(),
  usage: InferenceUsageSchema.optional(),
  // Time-to-first-token, in ms — only set on results produced by a
  // streaming adapter's generateStream(); absent on buffered generate()
  // results, where "first token" and "full answer" arrive at the same
  // instant so the distinction is meaningless.
  ttftMs: z.number().int().nonnegative().optional(),
  // Present only on a degraded/worker-error result: the real upstream HTTP
  // status (e.g. 429, 503) that caused the failure, and how long the
  // provider asked callers to wait before trying again, if it said. Purely
  // additive/optional so existing consumers that never look at these fields
  // are unaffected; lets the gateway's own HTTP response (and any retry
  // logic reading it) distinguish "rate limited" from "outage" from
  // "timeout" instead of every failure looking like the same 200 answer.
  errorStatus: z.number().int().optional(),
  retryAfterMs: z.number().int().nonnegative().optional(),
  // A tool turn's answer (task "tools"): the functions the model asks the
  // caller to run, in OpenAI's shape. `answer` is then whatever text the
  // model wrote alongside them, possibly empty.
  toolCalls: z.lazy(() => z.array(ToolCallSchema)).optional()
});
export type InferenceResult = z.infer<typeof InferenceResultSchema>;

// An image the answering model reads itself (pass-through vision), as the
// caller sent it. Base64, never a URL.
export const InferenceImageSchema = z.object({
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  dataBase64: z.string().min(1)
});
export type InferenceImage = z.infer<typeof InferenceImageSchema>;

// OpenAI function calling: a tool the caller offers, a call the model makes,
// and the conversation a tool turn carries (the caller's own messages,
// including earlier tool calls and their results).
export const ToolDefinitionSchema = z
  .object({
    type: z.literal("function"),
    function: z
      .object({
        name: z.string().min(1).max(64),
        description: z.string().max(4000).optional(),
        parameters: z.record(z.unknown()).optional()
      })
      .passthrough()
  })
  .passthrough();
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export const ToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal("function"),
  function: z.object({ name: z.string().min(1), arguments: z.string() })
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const ToolConversationMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.union([z.string(), z.array(z.record(z.unknown())), z.null()]),
  tool_calls: z.array(ToolCallSchema).optional(),
  tool_call_id: z.string().optional(),
  name: z.string().optional()
});
export type ToolConversationMessage = z.infer<typeof ToolConversationMessageSchema>;

export const ToolConversationSchema = z.object({
  messages: z.array(ToolConversationMessageSchema).min(1).max(200),
  tools: z.array(ToolDefinitionSchema).max(128),
  toolChoice: z
    .union([z.enum(["auto", "none", "required"]), z.object({ type: z.literal("function"), function: z.object({ name: z.string() }) })])
    .optional()
});
export type ToolConversation = z.infer<typeof ToolConversationSchema>;

export const InferenceFabricRequestSchema = z.object({
  // The current turn only (plus any attachment/web context). Prior turns
  // travel in `history` as real chat turns, never prefixed onto this.
  question: z.string(),
  requestedModel: z.string(),
  retrieval: RetrievalResultSchema,
  user: UserSchema,
  history: z.array(ConversationTurnSchema).max(40).optional(),
  // Language the answer must be written in; absent means English.
  responseLanguage: ResponseLanguageSchema.optional(),
  // "translate": `question` is an already-verified answer to render in
  // `responseLanguage` (see query-service.ts's translation step); retrieval
  // and history are ignored.
  // "instruction": `question` is a complete prompt run as-is, with no
  // Federis answer framing (internal LLM calls such as intent routing).
  // "guard": a guard model checks `guardTarget` (the user's prompt and the
  // answer to it) as a real two-turn conversation, with `chatTemplateKwargs`
  // naming the risk (e.g. Granite Guardian's guardian_config).
  task: z.enum(["answer", "translate", "instruction", "tools", "guard"]).optional(),
  // No response: the guard model checks the prompt itself (e.g. an attachment's text).
  guardTarget: z.object({ prompt: z.string(), response: z.string().optional() }).optional(),
  // Extra chat-template arguments for an OpenAI-compatible engine
  // (vLLM's chat_template_kwargs).
  chatTemplateKwargs: z.record(z.unknown()).optional(),
  // JSON Schema the answer must conform to (internal instruction tasks).
  // Runtimes that support constrained decoding enforce it (OpenAI-style
  // response_format, vLLM structured outputs); the rest ignore it and the
  // caller still validates the output.
  responseSchema: z.record(z.unknown()).optional(),
  sampling: SamplingSchema.optional(),
  // Images for the answering model to read itself, added to the current
  // turn (models that read images). The question still carries what was
  // read from them, as evidence for verification.
  images: z.array(InferenceImageSchema).max(5).optional(),
  // task "tools": the caller's own conversation and tools, sent as given
  // after governance (no Federis answer framing, no retrieval).
  toolConversation: ToolConversationSchema.optional(),
  // The LLM routing decision for this turn; when present it replaces the
  // keyword classifiers for prompt mode and grounding.
  intent: ChatIntentSchema.optional(),
  // What the assistant can do on this turn (assistant-identity.ts).
  assistantCapabilities: z.array(z.string().min(1).max(200)).max(12).optional(),
  assistantLimitations: z.array(z.string().min(1).max(300)).max(12).optional(),
  // Opt-in: when true, the inference gateway serves this request over its
  // streaming SSE path (bypassing the Redis job queue, which has no
  // per-token channel) instead of the buffered request/response path.
  // Absent/false preserves today's fully-buffered behavior unchanged.
  stream: z.boolean().optional()
});
export type InferenceFabricRequest = z.infer<
  typeof InferenceFabricRequestSchema
>;

export const InferenceFabricResponseSchema = InferenceResultSchema;
export type InferenceFabricResponse = z.infer<
  typeof InferenceFabricResponseSchema
>;

// A vLLM deployment serves one "task" for its whole process lifetime — set
// once at pod startup via vLLM's own `--task` flag, not switchable
// per-request the way runtimeTarget/model selection are. "generate" is the
// existing chat/completion behavior every model in this catalog has used
// until now; "embed" launches vLLM in pooling/embedding mode (a Sentence-
// Transformers/BGE/e5/gte-style encoder model) and serves POST
// /v1/embeddings instead of /v1/chat/completions. LoRA attachment
// (--enable-lora) has no meaning for an embedding model, so the deploy
// provider skips it whenever task is "embed" — see
// model-deployment-provider.ts's deployBaseModelFromHuggingFace.
// "detect": an object-detection model (owlv2) — served through
// /v1/detections, never as a chat or vision-description model.
// "transcribe": a speech-to-text model (whisper) — served through
// /v1/audio/transcriptions.
export const ApprovedModelTaskSchema = z.enum(["generate", "embed", "detect", "transcribe"]);

// One detected object, the shape every Federis detector returns: a label
// from the request's queries, a confidence, and a box in the image's own
// pixels [x0, y0, x1, y1].
export const DetectionSchema = z.object({
  label: z.string(),
  score: z.number().min(0).max(1),
  box: z.tuple([z.number(), z.number(), z.number(), z.number()])
});
export type Detection = z.infer<typeof DetectionSchema>;
export type ApprovedModelTask = z.infer<typeof ApprovedModelTaskSchema>;
// Deliberately `.optional()` (not `.default("generate")`) on every record
// that embeds this schema below: `.default()` would make `task` a required
// field on the inferred ApprovedModelRecord/ApprovedModelUpsertInput TS
// types, breaking every existing object-literal caller across this
// codebase (admin.ts, ai-studio-model-catalog-writer.ts, model-builds.ts,
// tests) that predates this field and never sets it — none of which needs
// to change, since every read site below already treats a missing/undefined
// task as "generate" (the only task that existed before this feature).

// POST /api/admin/models/discover-capabilities — a real, live, pre-deploy
// capability/reachability check (see capability-discovery.ts's
// buildCapabilityProfile/buildProviderCapabilityProfile, which this route
// calls; nothing new is invented here, this just exposes real discovery
// results to the admin UI *before* a deploy/register request is submitted,
// instead of only as a post-deploy audit record). Real, confirmed-live
// incident this addresses: a model was registered with `task` silently
// defaulting to "generate" (a chat completions model) when it was actually
// an embedding endpoint, because nothing checked the source model's own
// declared metadata before asking the admin to pick.
export const DiscoverCapabilitiesRequestSchema = z
  .object({
    runtimeTarget: z.enum(["vllm", "triton", "ollama", "external_openai", "external_anthropic", "bedrock"]),
    // vllm/triton: the HF repo id to inspect (config.json/pipeline_tag);
    // ollama: the Ollama model name (e.g. "llama3:8b").
    sourceModelId: z.string().trim().min(1).optional(),
    // external_openai/bedrock: the provider-side model/deployment id.
    providerModelId: z.string().trim().min(1).optional(),
    // external_openai/external_anthropic: the endpoint to probe.
    endpointUrl: z.string().url().optional(),
    apiKey: z.string().optional()
  })
  .superRefine((value, ctx) => {
    if ((value.runtimeTarget === "vllm" || value.runtimeTarget === "triton" || value.runtimeTarget === "ollama") && !value.sourceModelId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["sourceModelId"], message: "sourceModelId is required for vllm/triton/ollama discovery." });
    }
    if (
      (value.runtimeTarget === "external_openai" || value.runtimeTarget === "external_anthropic") &&
      !value.endpointUrl
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endpointUrl"], message: "endpointUrl is required for external endpoint discovery." });
    }
  });
export type DiscoverCapabilitiesRequest = z.infer<typeof DiscoverCapabilitiesRequestSchema>;

export const DiscoverCapabilitiesResponseSchema = z.object({
  // Absent when discovery couldn't confidently resolve a task (no
  // pipeline_tag/recognized architecture, or genuinely conflicting
  // evidence) — the caller must fail closed to a required manual choice in
  // that case, never guess. See `ambiguous` below, which is the explicit
  // signal for this rather than callers having to infer it from absence.
  resolvedTask: ApprovedModelTaskSchema.optional(),
  inputModalities: z.array(z.enum(["text", "image", "video", "audio"])),
  outputModalities: z.array(z.enum(["text", "image", "video", "audio"])),
  // Only meaningful for external_openai/external_anthropic/bedrock — a real
  // HTTP response (even an auth-rejected 401/403) counts as reachable; a
  // network-level failure (DNS, connection refused, timeout) does not.
  // Always `true` for vllm/triton, where "reachability" isn't a pre-deploy
  // concept (there's no existing endpoint to reach yet).
  reachable: z.boolean(),
  reachabilityError: z.string().optional(),
  // Ollama only: the license the model ships with (normalized id, e.g.
  // "apache-2.0", "llama3.1", "gemma"; "other" when unrecognized) and its
  // trained context length — read from Ollama or its registry.
  license: z.string().optional(),
  contextLength: z.number().int().positive().optional(),
  // Human-readable evidence lines for the UI's "Auto-detected from ..."
  // badge — never the raw CapabilityEvidenceItem[] shape (that's an
  // apps/api-internal type this package doesn't depend on).
  evidenceSummary: z.array(z.string()),
  ambiguous: z.boolean()
});
export type DiscoverCapabilitiesResponse = z.infer<typeof DiscoverCapabilitiesResponseSchema>;

// POST /v1/embeddings request/response, mirroring the OpenAI-compatible
// shape vLLM's embedding task serves (`{model, input}` ->
// `{data: [{embedding, index}], usage}`) — a genuinely different wire
// contract from InferenceFabricRequestSchema/InferenceFabricResponseSchema
// above (those carry a chat "question" + grounded retrieval evidence, which
// an embedding call has no use for: it takes raw text in, vectors out, with
// no admission-catalog-driven prompt building at all).
export const EmbeddingsRequestSchema = z.object({
  requestedModel: z.string(),
  // A single string or a batch — matches OpenAI's own `input` field, which
  // vLLM's embeddings endpoint accepts identically.
  input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(256)])
});
export type EmbeddingsRequest = z.infer<typeof EmbeddingsRequestSchema>;

export const EmbeddingsResponseSchema = z.object({
  provider: z.string(),
  model: z.string(),
  data: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      embedding: z.array(z.number())
    })
  ),
  usage: z
    .object({
      promptTokens: z.number().int().nonnegative(),
      totalTokens: z.number().int().nonnegative()
    })
    .optional(),
  latencyMs: z.number().int().nonnegative()
});
export type EmbeddingsResponse = z.infer<typeof EmbeddingsResponseSchema>;

// Shared shape for a single event on the inference gateway's SSE stream
// (POST /v1/generate with stream:true) and, one layer up, on the chat API's
// own SSE endpoint (POST /api/chat/conversations/:id/messages/stream) — the
// same three event kinds carry through both hops so apps/api's
// InferenceGatewayAdapter can parse the gateway's stream and query-service
// can re-emit an equivalent shape to the browser without inventing a
// second vocabulary at each hop.
export const InferenceFabricStreamChunkSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("token"), token: z.string() }),
  z.object({ type: z.literal("done"), result: InferenceResultSchema }),
  z.object({ type: z.literal("error"), message: z.string() })
]);
export type InferenceFabricStreamChunk = z.infer<
  typeof InferenceFabricStreamChunkSchema
>;

export const ApprovedModelStatusSchema = z.enum([
  "APPROVED",
  "CANDIDATE",
  "RETIRED"
]);
export type ApprovedModelStatus = z.infer<typeof ApprovedModelStatusSchema>;

// Deliberately NOT named "classification" — that word is already taken on
// this same record (minClearance, a Classification value) for a completely
// different concept: the data-sensitivity ceiling a user's own clearance
// must meet. This is an access-list toggle, unrelated to clearance, that
// happens to also want the value "PUBLIC" — giving it its own name avoids
// two same-named, different-meaning "PUBLIC"s living on one record.
//
// RESTRICTED (default): today's only behavior — an admin manually grants
// this model to specific users' User.allowedModels.
// PUBLIC: the model is granted to every user in scope (see
// grantModelToAllTenantUsers in admin-registry.ts) the moment it reaches
// status APPROVED with this scope, and to every new user created
// afterward (see createPlatformUser) — not just a one-time batch grant.
export const ModelAccessScopeSchema = z.enum(["RESTRICTED", "PUBLIC"]);
export type ModelAccessScope = z.infer<typeof ModelAccessScopeSchema>;

export const ModelLifecycleStateSchema = z.enum([
  // Step 11: a Model Factory request now gets a catalog stub the moment
  // it's submitted (model-builds.ts's create handler), before any build
  // work starts and before UNDER_DEVELOPMENT would apply — giving the
  // inventory ledger visibility into what's been proposed, not only what
  // has already been built. Distinct from UNDER_DEVELOPMENT itself, which
  // remains for models entering the catalog by some other route (e.g.
  // registered directly via PUT) with no maker-checker request behind them.
  "PROPOSED",
  "UNDER_DEVELOPMENT",
  "VALIDATION_PENDING",
  "OVERSIGHT_PENDING",
  "ACTIVE",
  "MATERIAL_CHANGE_PENDING",
  "INACTIVE",
  "DECOMMISSIONED"
]);
export type ModelLifecycleState = z.infer<typeof ModelLifecycleStateSchema>;

export const ModelOriginSchema = z.enum(["INTERNAL", "THIRD_PARTY", "HYBRID"]);
export type ModelOrigin = z.infer<typeof ModelOriginSchema>;

export const ModelRiskTierSchema = z.enum([
  "LOW",
  "MEDIUM",
  "HIGH",
  "CRITICAL"
]);
export type ModelRiskTier = z.infer<typeof ModelRiskTierSchema>;

export const ModelRiskFactorLevelSchema = z.enum([
  "LOW",
  "MEDIUM",
  "HIGH",
  "CRITICAL"
]);
export type ModelRiskFactorLevel = z.infer<typeof ModelRiskFactorLevelSchema>;

export const ModelOversightApprovalStatusSchema = z.enum([
  "NOT_REQUIRED",
  "PENDING",
  "APPROVED",
  "REJECTED",
  "OVERDUE"
]);
export type ModelOversightApprovalStatus = z.infer<
  typeof ModelOversightApprovalStatusSchema
>;

export const ModelControlStatusSchema = z.enum([
  "NOT_ASSESSED",
  "PASS",
  "WATCH",
  "FAIL"
]);
export type ModelControlStatus = z.infer<typeof ModelControlStatusSchema>;

// A cleared hold is kept (active: false) so the record shows who released it.
export const ModelLegalHoldSchema = z.object({
  active: z.boolean(),
  reason: z.string().min(1),
  setBy: z.string().min(1),
  setAt: z.string()
});
export type ModelLegalHold = z.infer<typeof ModelLegalHoldSchema>;

export const ModelMrmfMetadataSchema = z
  .object({
    origin: ModelOriginSchema.default("INTERNAL"),
    lifecycleState: ModelLifecycleStateSchema.default("UNDER_DEVELOPMENT"),
    riskTier: ModelRiskTierSchema.default("MEDIUM"),
    materiality: ModelRiskFactorLevelSchema.default("MEDIUM"),
    complexity: ModelRiskFactorLevelSchema.default("MEDIUM"),
    autonomy: ModelRiskFactorLevelSchema.default("LOW"),
    // MRM-076: how far the decision relies on the model's output. Joins the
    // non-diluting tier calculation; LOW keeps existing tiers unchanged.
    reliance: ModelRiskFactorLevelSchema.default("LOW"),
    tierRationale: z
      .string()
      .default("Initial risk tier pending formal MRMF assessment."),
    businessOwner: z.string().default("Unassigned"),
    // From the Model Factory request that brought the model in: what it is
    // for and what was asked for. Optional with no default, so a later
    // ModelMrmfMetadataSchema.parse({...}) merged over the stored record
    // never blanks them.
    intendedUse: z.string().min(1).max(2000).optional(),
    description: z.string().max(4000).optional(),
    // The training/evaluation dataset the request named (its datasetRef),
    // so Lifecycle Gates can start the model's §28 dataset lineage from it.
    // A reference only, not a lineage record. No default, as above.
    datasetRef: z.string().min(1).max(1000).optional(),
    modelDeveloper: z.string().default("Unassigned"),
    // Real multi-contributor tracking, additive to modelDeveloper above
    // (kept as-is for back-compat with every existing reader — PDF export,
    // governance checks, admin UI). A fine-tune genuinely has more than one
    // contributor to disclose: the third-party base model it was built on
    // (e.g. "meta-llama/Meta-Llama-3-8B-Instruct") and the internal person
    // who ran the fine-tune — set automatically by
    // AdminRegistryModelCatalogWriter, never hand-entered.
    contributors: z
      .array(z.object({ name: z.string(), role: z.enum(["THIRD_PARTY", "INTERNAL"]) }))
      .default([]),
    independentValidator: z.string().default("Unassigned"),
    approver: z.string().default("Unassigned"),
    developerId: z.string().nullable().default(null),
    validatorId: z.string().nullable().default(null),
    approverId: z.string().nullable().default(null),
    // Pre-deployment checkbox: confirms the model's MRMF passport data
    // (owner, developer, intended use, limitations, dataset lineage) is
    // complete and reviewed — a factual completeness check, not a
    // statistical test, so it doesn't need computed evidence and can
    // genuinely happen before a model is ever deployed. Deliberately
    // separate from independentValidator/validationReportFinalizedAt
    // below (POST_deployment "Final Validation Report"), which requires
    // real fairness/hallucination evidence that can only exist once
    // something is actually running to test — see auto-validation.ts.
    mrmfDataValidated: z.boolean().default(false),
    mrmfDataValidatedBy: z.string().nullable().default(null),
    mrmfDataValidatedAt: z.string().nullable().default(null),
    upstreamDependencies: z.array(z.string()).default([]),
    downstreamConsumers: z.array(z.string()).default([]),
    annualReviewDueAt: z.string().nullable().default(null),
    validationReportFinalizedAt: z.string().nullable().default(null),
    // The Final Validation Report's outcome and summary (recorded with it;
    // null on reports finalized before they were kept on the record).
    validationReportPassed: z.boolean().nullable().default(null),
    validationReportSummary: z.string().nullable().default(null),
    oversightSubmissionDueAt: z.string().nullable().default(null),
    // §33: when the validation report went to the committee, and the
    // committee's acknowledgement of receipt (its reference, e.g. a minute
    // or agenda item). The submission is on time only if acknowledged by
    // the deadline. Set only by .../oversight-submission[/acknowledgement].
    oversightSubmittedAt: z.string().nullable().default(null),
    oversightSubmissionAckRef: z.string().nullable().default(null),
    oversightSubmissionAckAt: z.string().nullable().default(null),
    oversightApprovalStatus: ModelOversightApprovalStatusSchema.default("NOT_REQUIRED"),
    // Who on the RMCB (or its delegate) actually signed off, and when — set
    // only via POST /api/models/:modelId/governance/oversight-approval
    // (RMCB_ADMIN/PLATFORM_ADMIN only), not the generic model-edit path.
    oversightApprovedBy: z.string().nullable().default(null),
    oversightApprovedAt: z.string().nullable().default(null),
    oversightApprovalNote: z.string().nullable().default(null),
    decommissionedAt: z.string().nullable().default(null),
    archivalRetainUntil: z.string().nullable().default(null),
    // RBI MRMF §§23-24: retention runs from the later of decommissioning and
    // the end of any backup/benchmark use. While retainedAsBackupReference is
    // true and backupReferenceEndedAt is null, retention has not started.
    // These and legalHold change only through the dedicated retention
    // endpoints (model-risk-governance.ts), never the generic model edit.
    retainedAsBackupReference: z.boolean().default(false),
    backupReferenceEndedAt: z.string().nullable().default(null),
    legalHold: ModelLegalHoldSchema.nullable().default(null),
    // Statutory minimum for this model when longer than the policy minimum.
    legalRetentionYears: z.number().int().min(10).nullable().default(null),
    explainabilityScore: z.number().min(0).max(1).nullable().default(null),
    xaiMethods: z.array(z.string()).default([]),
    driftStatus: ModelControlStatusSchema.default("NOT_ASSESSED"),
    // §54 robustness (automated assessment): share of probe questions answered
    // the same when asked again, and when irrelevant context is added.
    repeatabilityScore: z.number().min(0).max(1).nullable().default(null),
    perturbationStabilityScore: z.number().min(0).max(1).nullable().default(null),
    robustnessLastEvaluatedAt: z.string().nullable().default(null),
    redTeamStatus: ModelControlStatusSchema.default("NOT_ASSESSED"),
    autoUpdateGuardrailStatus: ModelControlStatusSchema.default("NOT_ASSESSED"),
    killSwitchEnabled: z.boolean().default(false),
    productionSuspended: z.boolean().default(false),
    humanOverrideRatePercent: z.number().min(0).max(100).nullable().default(null),
    // RBI MRMF §§47-51 third-party models. Set only by an independent
    // review of the submitted due-diligence evidence
    // (POST /api/models/:modelId/governance/vendor-due-diligence/review),
    // never by attaching evidence or the generic model edit.
    vendorDueDiligenceStatus: ModelControlStatusSchema.default("NOT_ASSESSED"),
    contractualAuditRights: z.boolean().default(false),
    // §48: the supervisor's right to audit the provider, alongside the RE's own.
    supervisorAuditRights: z.boolean().default(false),
    exitStrategyDocumented: z.boolean().default(false),
    vendorDueDiligenceReviewedBy: z.string().nullable().default(null),
    vendorDueDiligenceReviewedAt: z.string().nullable().default(null),
    /** The review stops counting after this time; a fresh review is required. */
    vendorDueDiligenceExpiresAt: z.string().nullable().default(null),
    /** §51: what the provider discloses about the model; null until reviewed. */
    providerTransparency: z.enum(["ADEQUATE", "LIMITED", "OPAQUE"]).nullable().default(null),
    // archival retention on decommission
    archivalRetentionYears: z.number().int().min(10).max(30).default(10),
    // oversight committee submission SLA tracking
    oversightSubmissionSlaBreached: z.boolean().default(false),
    // material change threshold and re-validation trigger
    materialChangeThreshold: z
      .enum(["MINOR", "MODERATE", "MAJOR"])
      .default("MODERATE"),
    materialChangePendingRevalidation: z.boolean().default(false),
    lastMaterialChangeAt: z.string().nullable().default(null),
    // BCM plan fields
    bcmFallbackModelId: z.string().nullable().default(null),
    bcmManualProcedureRef: z.string().nullable().default(null),
    bcmLastTestedAt: z.string().nullable().default(null),
    // per-model explainability threshold override
    explainabilityThresholdOverride: z.number().min(0).max(1).nullable().default(null),
    // statistical fairness evaluation; binds runtime eligibility per the
    // tier's MRMF control profile (model-governance.ts)
    fairnessEvaluationStatus: ModelControlStatusSchema.default("NOT_ASSESSED"),
    fairnessScore: z.number().nullable().default(null),
    // The assessment dataset version the score was measured on (automated
    // runs); null for a manually entered result. §36 stability compares
    // scores only when measured on the same dataset version.
    fairnessDatasetVersion: z.string().nullable().default(null),
    fairnessDisagreementRate: z.number().nullable().default(null),
    fairnessLastEvaluatedAt: z.string().nullable().default(null),
    // Who actually submitted the result — set only via POST
    // .../governance/fairness-evaluation (PLATFORM_ADMIN/COMPLIANCE/
    // MODEL_VALIDATOR only). Lets evaluateSegregationOfDuties catch an RMCB
    // member who validated a model then also signed its own oversight
    // approval.
    fairnessEvaluatedBy: z.string().nullable().default(null),
    // True while an async /auto-validate/start run is in flight for this
    // model (see auto-validate-runner.ts) — lets the admin listing show a
    // real "Assessing…" state and lets the deploy flow return immediately
    // instead of blocking the HTTP response on up to ~280 model calls.
    fairnessAssessmentInProgress: z.boolean().default(false),
    fairnessAssessmentStartedAt: z.string().nullable().default(null),
    fairnessThresholdDemographicParity: z.number().min(0).max(1).nullable().default(null),
    fairnessThresholdEqualizedOdds: z.number().min(0).max(1).nullable().default(null),
    // hallucination/claim-verification benchmark evaluation; binds runtime
    // eligibility per the tier's MRMF control profile
    hallucinationEvaluationStatus: ModelControlStatusSchema.default("NOT_ASSESSED"),
    hallucinationRate: z.number().nullable().default(null),
    // Same as fairnessDatasetVersion above.
    hallucinationDatasetVersion: z.string().nullable().default(null),
    hallucinationAccuracy: z.number().nullable().default(null),
    hallucinationLastEvaluatedAt: z.string().nullable().default(null),
    // Same reasoning as fairnessEvaluatedBy above.
    hallucinationEvaluatedBy: z.string().nullable().default(null),
    // Same reasoning as fairnessAssessmentInProgress above.
    hallucinationAssessmentInProgress: z.boolean().default(false),
    hallucinationAssessmentStartedAt: z.string().nullable().default(null),
    hallucinationRateThreshold: z.number().min(0).max(1).nullable().default(null),
    // red-team test tracking
    redTeamLastRunAt: z.string().nullable().default(null),
    // When the scheduled drift monitor last produced a PASS/WATCH/FAIL for
    // driftStatus; a sweep that cannot assess leaves both unchanged.
    driftLastAssessedAt: z.string().nullable().default(null),
    // RBI MRMF §§29-31, 36: the independent validation run against a staging
    // or sandbox deployment before production, bound to the artifact it
    // validated. Its scores are the reference for production output stability.
    preProductionValidation: z
      .object({
        status: z.enum(["RUNNING", "COMPLETED", "FAILED"]),
        environment: z.enum(["STAGING", "SANDBOX"]),
        endpointUrl: z.string().url(),
        artifactIdentity: z.string().min(1),
        configHash: z.string().min(1),
        validatorId: z.string().min(1),
        validatorName: z.string().min(1),
        summary: z.string().min(1),
        startedAt: z.string(),
        completedAt: z.string().nullable().default(null),
        // INCONCLUSIVE: too few sampled items got a usable answer to judge.
        fairnessStatus: z.enum(["PASS", "FAIL", "INCONCLUSIVE"]).nullable().default(null),
        fairnessScore: z.number().nullable().default(null),
        hallucinationStatus: z.enum(["PASS", "FAIL", "INCONCLUSIVE"]).nullable().default(null),
        hallucinationRate: z.number().nullable().default(null),
        // The assessment dataset version it ran on (stability compares like with like).
        datasetVersion: z.string().nullable().default(null),
        error: z.string().nullable().default(null),
        // The answers received so far are kept under this id; a run
        // interrupted mid-way (a restart) resumes from them.
        checkpointId: z.string().min(1).optional()
      })
      .nullable()
      .default(null),
    redTeamRequiredBeforeDeployment: z.boolean().default(false),
    redTeamFindingsCritical: z.number().int().nonnegative().default(0),
    // out-of-sample / overfitting evaluation
    oosEvaluationStatus: ModelControlStatusSchema.default("NOT_ASSESSED"),
    oosLastEvaluatedAt: z.string().nullable().default(null),
    oosAccuracyDelta: z.number().nullable().default(null),
    // automation-bias mitigation
    automationBiasReviewThreshold: z.number().min(0).max(1).nullable().default(null),
    // The Board's risk appetite is set once, in the framework, not per model.
    // Stress tests: these three fields hold the latest one performed (and
    // stressTestHistory below every one); set only via
    // POST .../governance/stress-test.
    stressTestLastPerformedAt: z.string().nullable().default(null),
    stressTestPerformedBy: z.string().nullable().default(null),
    stressTestOutcome: ModelControlStatusSchema.default("NOT_ASSESSED"),
    // Every stress test recorded (RMCB admin), newest first; the three
    // fields above are the latest of these.
    stressTestHistory: z
      .array(
        z.object({
          outcome: z.enum(["PASS", "WATCH", "FAIL"]),
          note: z.string(),
          performedBy: z.string(),
          performedAt: z.string()
        })
      )
      .default([]),
    // Why a fairness / hallucination result was entered by hand instead of
    // by an assessment run (required for a manual entry, audited).
    fairnessOverrideReason: z.string().nullable().default(null),
    hallucinationOverrideReason: z.string().nullable().default(null),
    // §55 red-team. redTeamFindingsCritical is the open critical count the
    // framework is held to: the scheduled run's open critical findings
    // (redTeamScheduledFindingsCritical, null before the first run) plus the
    // unmitigated CRITICAL findings recorded by hand below.
    redTeamScheduledFindingsCritical: z.number().int().nonnegative().nullable().default(null),
    redTeamManualFindings: z
      .array(
        z.object({
          id: z.string().min(1),
          severity: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]),
          description: z.string(),
          recordedBy: z.string(),
          recordedAt: z.string(),
          mitigated: z.boolean(),
          mitigatedBy: z.string().nullable().default(null),
          mitigatedAt: z.string().nullable().default(null),
          mitigationNote: z.string().nullable().default(null)
        })
      )
      .default([]),
    // A decommissioning waiting for its approval step (maker-checker): the
    // requester and the person they chose to approve it are user ids; the
    // approval is decided by that person's own signed-in session.
    pendingDecommission: z
      .object({
        approvalRequestId: z.string().min(1),
        requestedBy: z.string().min(1),
        approverId: z.string().min(1),
        requestedAt: z.string(),
        reason: z.string(),
        evidenceNote: z.string().optional(),
        successorModelId: z.string().optional(),
        archiveRef: z.string().optional(),
        retainedAsBackupReference: z.boolean().default(false)
      })
      .nullable()
      .default(null)
  })
  .default({});
export type ModelMrmfMetadata = z.infer<typeof ModelMrmfMetadataSchema>;

// The ten-year floor (RBI MRMF §23) is enforced on every write through
// ModelMrmfMetadataSchema. Records stored before the floor existed may
// still hold 1-9 years; reading them must not fail the whole catalog, so
// the stored-record schema raises such values to the floor. Readers that
// need to report the clamp use storedRetentionYearsBelowFloor.
export const RETENTION_YEARS_FLOOR = 10;

export const storedRetentionYearsBelowFloor = (mrmf: unknown): number | null => {
  if (!mrmf || typeof mrmf !== "object") return null;
  const years = (mrmf as { archivalRetentionYears?: unknown }).archivalRetentionYears;
  return typeof years === "number" && years < RETENTION_YEARS_FLOOR ? years : null;
};

export const StoredModelMrmfMetadataSchema = z.preprocess(
  (value) =>
    storedRetentionYearsBelowFloor(value) === null
      ? value
      : { ...(value as Record<string, unknown>), archivalRetentionYears: RETENTION_YEARS_FLOOR },
  ModelMrmfMetadataSchema
);

export const ApprovedModelRecordSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  status: ApprovedModelStatusSchema,
  runtimeTarget: ApprovedModelRuntimeTargetSchema,
  // The model's license as its source publishes it (the Hugging Face model
  // card's license id, e.g. "apache-2.0", "llama3.2"), else what the
  // operator declared at deploy. licensePolicyFor() maps it to the
  // platform's license policy.
  license: z.string().min(1).max(160).optional(),
  // See ApprovedModelTaskSchema above. Defaults to "generate" so every
  // existing catalog record (all of them chat/completion models, written
  // before this field existed) keeps its current behavior with no
  // migration needed.
  task: ApprovedModelTaskSchema.optional(),
  // Orthogonal to `task`: vLLM has no separate `--task vision` mode — a
  // vision-language model still serves with `--task generate` (or is
  // auto-detected). Replaces the old single `visionCapable` boolean: a chat
  // model can independently accept image/video input and/or (via a
  // different runtime target) produce image/video output — two independent
  // capabilities, not one flag. Unset means text-only-in, text-only-out,
  // same as every model in the catalog before these fields existed.
  // `inputModalities` drives real deploy-time vLLM flags
  // (--limit-mm-per-prompt, --trust-remote-code — see
  // model-deployment-provider.ts); `outputModalities` was descriptive-only
  // when this field was added (no runtime target generated image/video
  // output) — the "pytorch_diffusion" Triton backend
  // (triton-deployment-provider.ts) is the first real exception, and
  // covers both: it wraps diffusers.DiffusionPipeline, which loads
  // whichever real pipeline class the deployed HF repo declares (an image
  // model or a real text-to-video model) and detects which one it
  // actually produced at generation time — so a catalog entry deployed
  // that way declares both "image" and "video" here rather than guessing
  // which one the specific deployed repo will turn out to be.
  inputModalities: z.array(z.enum(["text", "image", "video", "audio"])).optional(),
  outputModalities: z.array(z.enum(["text", "image", "video", "audio"])).optional(),
  // Set only when runtimeTarget === "triton" — which of the three real
  // Triton backends (triton-deployment-provider.ts,
  // in the Triton serving image) this catalog entry is deployed as. Not
  // meaningful for any other runtimeTarget. Persisted (not just a
  // deploy-time-only field) so later operations — LoRA-attach eligibility
  // in particular, only implemented for the "vllm" flavor — can check it
  // without re-deriving from the live Deployment object.
  tritonBackend: TritonBackendSchema.optional(),
  // Links this catalog entry to its federis_model_versions row (migration
  // 0021, apps/api/src/routes/model-lifecycle.ts) — the normalized
  // version/artifact/deployment/rollback history for this model. The
  // catalog stays the governance source of truth (status/lifecycleState/
  // MRMF/risk); this is a pointer into the separate, already-live version
  // history system rather than a duplicate of it.
  modelVersionId: z.string().optional(),
  providerModelId: z.string(),
  // Per-model routable upstream URL, set directly on the governed catalog
  // record. When present, the inference gateway routes to this URL instead
  // of falling back to its single static FEDERIS_INFERENCE_GATEWAY_VLLM_URL
  // (or the legacy FEDERIS_INFERENCE_GATEWAY_VLLM_MODEL_URLS map) — this is
  // what makes adding a new model a live admin-catalog edit instead of a
  // ConfigMap change + redeploy. Optional/back-compat: models with no
  // endpointUrl still resolve through the old static fallback chain.
  endpointUrl: z.string().url().optional(),
  // Credential for `endpointUrl`, for runtimeTarget "external_openai" targets
  // that require one (e.g. Azure AI Foundry/Azure OpenAI deployments, which
  // 401 without an `api-key` header — self-hosted vllm/triton/ray_serve
  // targets have no equivalent and leave this unset). Sent by both the
  // inference gateway's external_openai call path and the post-deploy
  // auto-validation check (auto-validation.ts) — neither had any way to
  // authenticate to a credentialed external endpoint before this field
  // existed, so any such model 401'd on every call. Stored on the catalog
  // record itself (same as endpointUrl) rather than as a separate secret
  // reference to keep deploy a single admin-catalog write; callers that
  // surface the catalog to a browser (GET /api/admin/models and friends)
  // are responsible for redacting this before responding.
  apiKey: z.string().optional(),
  // This model's own upstream quota, as configured with the provider —
  // e.g. an Azure AI Foundry deployment's actual RPM/TPM cap. Used to pace
  // post-deploy automated fairness/hallucination validation calls
  // (auto-validation.ts) at a safe fraction of the real limit instead of
  // one hardcoded global default shared by every model regardless of its
  // real quota. Null/unset falls back to that global default
  // (FEDERIS_AUTO_VALIDATION_MAX_RPM or 120 RPM; no TPM pacing at all).
  rateLimitRpm: z.number().int().positive().nullable().optional(),
  rateLimitTokensPerMin: z.number().int().positive().nullable().optional(),
  tensorParallelSize: z.number().int().positive().default(1),
  pipelineParallelSize: z.number().int().positive().default(1),
  minClearance: ClassificationSchema.default("SECRET"),
  approvedBy: z.string(),
  // Display name at the moment of approval (from the Keycloak principal's
  // claims.name), alongside the raw approvedBy actor id — added because
  // the UI/PDF had no way to show anything but the bare id (a UUID or
  // service-account string like "policy_admin"), even though a human name
  // was available on the authenticated principal the whole time. Optional:
  // local-demo/bypass principals and pre-existing records have none.
  approvedByName: z.string().optional(),
  approvedAt: z.string(),
  // Optional: only populated for a model that reached the catalog through
  // the Model Factory maker-checker-deployer queue (model-builds.ts) — a
  // record added by editing the catalog directly (PUT /api/admin/models/:id,
  // or a static bootstrap/ops file like Kimi's) has no maker-checker
  // request behind it at all, so these stay unset rather than a
  // misleading placeholder. Lets the approvals view show the full
  // requested -> approved -> deployed chain for one model in one place
  // instead of joining three separately-timed records by hand.
  requestedBy: z.string().optional(),
  requestedByName: z.string().optional(),
  requestedAt: z.string().optional(),
  deployedBy: z.string().optional(),
  deployedByName: z.string().optional(),
  deployedAt: z.string().optional(),
  // Which system actually produced this catalog record — Model Factory's
  // maker-checker-deployer queue (model-builds.ts) sets MODEL_FACTORY, AI
  // Studio's training write-back (ai-studio-model-catalog-writer.ts) sets
  // AI_STUDIO. Optional/unset for anything else (a static bootstrap file,
  // a direct PUT /api/admin/models/:id edit) — there's no reliable way to
  // infer origin for those, so they stay unmarked rather than guessed at.
  // Added specifically so the Model Approvals UI can show a real "pending
  // AI Studio approvals" list instead of pattern-matching free-text notes.
  sourceSystem: z.enum(["MODEL_FACTORY", "AI_STUDIO"]).optional(),
  // A training system's model-catalog write-back — where the training container actually uploaded this model's
  // artifact, and its checksum. Structured (not just freeform in `notes`)
  // specifically so the Phase 5 serving step can read them back directly
  // rather than parsing note text.
  artifactUri: z.string().min(1).max(2_000).optional(),
  artifactDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u).optional(),
  // Defaults to RESTRICTED so every model that existed before this field
  // was added keeps exactly its current (manual-grant-only) behavior with
  // no migration needed.
  accessScope: ModelAccessScopeSchema.default("RESTRICTED"),
  accessScopeSetBy: z.string().optional(),
  accessScopeSetAt: z.string().optional(),
  // Serving a fine-tune (POST .../models/:id/serve) can take minutes — the
  // lora-attach path waits through a real Kubernetes pod redeploy
  // (ModelDeploymentProvider.attachStaticLoraModule). Persisted here (not
  // just local admin-console React state) specifically so an admin who
  // refreshes mid-attach still sees it's in progress, instead of the UI
  // looking idle/reset — the route sets ATTACHING synchronously before the
  // slow work starts, then ATTACHED/FAILED once it actually finishes.
  servingState: z.enum(["ATTACHING", "ATTACHED", "FAILED"]).optional(),
  servingStartedAt: z.string().optional(),
  servingError: z.string().optional(),
  notes: z.array(z.string()).default([]),
  // Not `.optional()`: ModelMrmfMetadataSchema already defaults to `{}` (which
  // itself expands to conservative per-field defaults) when omitted. Wrapping
  // it in `.optional()` short-circuits that default on `undefined`, which is
  // how records used to end up with `mrmf` entirely missing ("no record, no
  // deployment" would then reject them, and the Model Risk Register would
  // render an "MRMF METADATA MISSING" row instead of real lifecycle data).
  // Stored-record schema: tolerant of pre-floor retention years (see above).
  mrmf: StoredModelMrmfMetadataSchema
});
export type ApprovedModelRecord = z.infer<typeof ApprovedModelRecordSchema>;

// OpenAI's chat-completions API (Azure OpenAI mirrors it exactly) reports
// an unsupported request field with a stable, self-describing error shape:
// {"error": {"param": "<field>", "code": "unsupported_parameter" |
// "unsupported_value", ...}}. Confirmed against a live Azure gpt-5-mini
// deployment (a plain chat-completion model in Azure AI Foundry's own
// catalog, not a distinct "reasoning API" product) rejecting both
// `max_tokens` (must use `max_completion_tokens` instead) and any
// non-default `temperature`. Deliberately NOT keyed off a model-name
// pattern or a model "family" guess (breaks the moment a provider changes
// which specific models this applies to, and there's no reliable way to
// tell from the outside which chat-completion models will vs. won't
// enforce this) and NOT a manually-set flag on the catalog record (same
// brittleness, just moved to a human who has to already know before
// deploying) — this reacts directly to what the API itself says is wrong
// with the exact request that was actually sent, so it adapts to any
// model with this restriction, present or future, with no code change
// here at all.
//
// Returns an adjusted copy of `body` to retry with, or null if this error
// doesn't match a known-adjustable case (the caller should treat that as a
// real failure, not retry).
export const adjustChatCompletionBodyForUnsupportedParamError = (
  body: Record<string, unknown>,
  errorResponseJson: unknown
): Record<string, unknown> | null => {
  const err = (errorResponseJson as { error?: { param?: unknown; code?: unknown } } | undefined)
    ?.error;
  if (!err || typeof err.param !== "string") return null;
  if (err.code === "unsupported_parameter" && err.param === "max_tokens" && "max_tokens" in body) {
    const { max_tokens, ...rest } = body;
    return { ...rest, max_completion_tokens: max_tokens };
  }
  // A provider without structured-output support: send the same request
  // without the constraint (the caller validates the output anyway).
  if (err.param === "response_format" && "response_format" in body) {
    const rest = { ...body };
    delete rest.response_format;
    return rest;
  }
  if (err.code === "unsupported_value" && err.param === "temperature" && "temperature" in body) {
    const rest = { ...body };
    delete rest.temperature;
    return rest;
  }
  // An engine without reasoning control answers as it would by default.
  if (err.param === "reasoning_effort" && "reasoning_effort" in body) {
    const rest = { ...body };
    delete rest.reasoning_effort;
    return rest;
  }
  return null;
};

export const ApprovedModelCatalogSchema = z.object({
  catalogVersion: z.string(),
  updatedAt: z.string(),
  // No minimum: an empty catalog is a legitimate state (fresh install
  // before any model is approved, or every model has been decommissioned
  // and purged) — nothing in this codebase treats "at least one model" as
  // an invariant. The old `.min(1)` here wasn't just unnecessary, it threw
  // a ZodError in two real paths: first boot with no models configured
  // (the bootstrap default is `models: []`), and deleting the last model
  // through the normal decommission -> delete flow.
  models: z.array(ApprovedModelRecordSchema)
});
export type ApprovedModelCatalog = z.infer<typeof ApprovedModelCatalogSchema>;

export const ModelCatalogMutationSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  status: ApprovedModelStatusSchema,
  runtimeTarget: ApprovedModelRuntimeTargetSchema,
  task: ApprovedModelTaskSchema.optional(),
  // See ApprovedModelRecordSchema.inputModalities/outputModalities — same
  // fields, same purpose, on the incoming mutation payload.
  inputModalities: z.array(z.enum(["text", "image", "video", "audio"])).optional(),
  outputModalities: z.array(z.enum(["text", "image", "video", "audio"])).optional(),
  // See ApprovedModelRecordSchema.tritonBackend — same field, same
  // purpose, on the incoming mutation payload.
  tritonBackend: TritonBackendSchema.optional(),
  modelVersionId: z.string().optional(),
  providerModelId: z.string().min(1),
  endpointUrl: z.string().url().optional(),
  // See ApprovedModelRecordSchema.apiKey — same field, same purpose, on the
  // incoming mutation payload.
  apiKey: z.string().optional(),
  // See ApprovedModelRecordSchema.rateLimitRpm/rateLimitTokensPerMin — same
  // fields, same purpose, on the incoming mutation payload.
  rateLimitRpm: z.number().int().positive().nullable().optional(),
  rateLimitTokensPerMin: z.number().int().positive().nullable().optional(),
  tensorParallelSize: z.number().int().positive().default(1),
  pipelineParallelSize: z.number().int().positive().default(1),
  minClearance: ClassificationSchema.default("SECRET"),
  approvedBy: z.string().min(1),
  // Optional here (unlike the stored record, which always has a value via
  // its default): lets an edit that isn't touching access at all omit this
  // entirely and leave the model's current accessScope untouched, the same
  // partial-update convention `mrmf` below already uses.
  accessScope: ModelAccessScopeSchema.optional(),
  sourceSystem: z.enum(["MODEL_FACTORY", "AI_STUDIO"]).optional(),
  servingState: z.enum(["ATTACHING", "ATTACHED", "FAILED"]).optional(),
  servingStartedAt: z.string().optional(),
  servingError: z.string().optional(),
  notes: z.array(z.string()).default([]),
  // Deliberately `.optional()` here (unlike ApprovedModelRecordSchema.mrmf):
  // this is the incoming mutation payload, and the registry needs to be able
  // to tell "caller genuinely sent no mrmf" apart from "caller sent one" so it
  // can merge onto (not clobber) an existing model's mrmf on partial updates.
  // Creating a brand-new model with no mrmf is rejected server-side (see
  // admin.ts) rather than silently defaulted, so an admin can't skip MRMF.
  mrmf: ModelMrmfMetadataSchema.optional()
});
export type ModelCatalogMutation = z.input<typeof ModelCatalogMutationSchema>;

// Reports whether the just-written catalog actually reached the live
// inference gateway (it runs as a separate process with its own in-memory
// catalog, only refreshed via this reload call) — without this, a PUT could
// return 200 while the gateway keeps rejecting the model as unregistered.
export const ModelCatalogGatewaySyncResultSchema = z.object({
  synced: z.boolean(),
  reason: z.enum(["not_configured", "gateway_error", "unreachable"]).optional(),
  detail: z.string().optional()
});
export type ModelCatalogGatewaySyncResult = z.infer<typeof ModelCatalogGatewaySyncResultSchema>;

export const ModelCatalogResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  catalog: ApprovedModelCatalogSchema,
  gatewaySync: ModelCatalogGatewaySyncResultSchema.optional()
});
export type ModelCatalogResponse = z.infer<typeof ModelCatalogResponseSchema>;

export const RuntimeModelRecordSchema = z.object({
  id: z.string(),
  providerModelId: z.string(),
  displayName: z.string(),
  ownedBy: z.string().optional(),
  maxModelLen: z.number().int().positive().optional(),
  root: z.string().optional()
});
export type RuntimeModelRecord = z.infer<typeof RuntimeModelRecordSchema>;

export const VllmRuntimeModelsResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  runtime: z.object({
    id: z.literal("vllm"),
    name: z.literal("vLLM OpenAI-compatible runtime"),
    baseUrl: z.string(),
    status: z.enum([
      "Demo",
      "Configured",
      "Connected",
      "Verified",
      "Degraded",
      "Unavailable"
    ]),
    license: z.literal("Apache-2.0"),
    lifecycleMode: z.literal("EXTERNAL_INTEGRATION")
  }),
  discoveredAt: z.string(),
  models: z.array(RuntimeModelRecordSchema)
});
export type VllmRuntimeModelsResponse = z.infer<
  typeof VllmRuntimeModelsResponseSchema
>;

export const IngestionJobStatusSchema = z.enum([
  "QUEUED",
  "RUNNING",
  "SUCCEEDED",
  "FAILED"
]);
export type IngestionJobStatus = z.infer<typeof IngestionJobStatusSchema>;

export const IngestionArtifactTypeSchema = z.enum([
  "DOCUMENT_CORPUS",
  "MODEL_CACHE",
  "EMBEDDINGS"
]);
export type IngestionArtifactType = z.infer<typeof IngestionArtifactTypeSchema>;

export const IngestionJobSchema = z.object({
  id: z.string(),
  status: IngestionJobStatusSchema,
  artifactType: IngestionArtifactTypeSchema,
  requestedBy: z.string(),
  summary: z.string(),
  targetRegion: RegionSchema.optional(),
  sourceId: z.string().optional(),
  // Restricts a DOCUMENT_CORPUS job to only these documents inside the
  // source directory instead of the whole directory — undefined/omitted
  // means "every document currently in the source", same as before this
  // field existed.
  documentIds: z.array(z.string()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  notes: z.array(z.string()).default([])
});
export type IngestionJob = z.infer<typeof IngestionJobSchema>;

export const IngestionJobCreateRequestSchema = z.object({
  artifactType: IngestionArtifactTypeSchema,
  requestedBy: z.string().min(1),
  summary: z.string().min(5),
  targetRegion: RegionSchema.optional(),
  sourceId: z.string().optional(),
  documentIds: z.array(z.string()).optional(),
  notes: z.array(z.string()).default([])
});
export type IngestionJobCreateRequest = z.infer<
  typeof IngestionJobCreateRequestSchema
>;

export const VllmModelCacheJobRequestSchema = z.object({
  providerModelId: z.string().min(1),
  requestedBy: z.string().min(1),
  targetRegion: RegionSchema.optional(),
  notes: z.array(z.string()).default([])
});
export type VllmModelCacheJobRequest = z.infer<
  typeof VllmModelCacheJobRequestSchema
>;

export const IngestionJobResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  jobs: z.array(IngestionJobSchema)
});
export type IngestionJobResponse = z.infer<typeof IngestionJobResponseSchema>;

export const VllmModelCacheJobResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  job: IngestionJobSchema,
  installCommand: z.string()
});
export type VllmModelCacheJobResponse = z.infer<
  typeof VllmModelCacheJobResponseSchema
>;

export const IngestionWorkerRunResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  status: z.enum(["idle", "succeeded", "failed"]),
  message: z.string(),
  job: IngestionJobSchema.optional(),
  indexedDocumentIds: z.array(z.string()).default([]),
  retrievalProvider: z.object({
    id: z.string(),
    mode: z.enum([
      "in-memory",
      "opensearch",
      "solr",
      "vector",
      "milvus",
      "hybrid"
    ]),
    indexedDocuments: z.number().int().nonnegative(),
    capabilities: z.array(z.string())
  }),
  jobs: z.array(IngestionJobSchema)
});
export type IngestionWorkerRunResponse = z.infer<
  typeof IngestionWorkerRunResponseSchema
>;

export const DocumentSourceRegistrationStatusSchema = z.enum([
  "REGISTERED",
  "INDEXED",
  "FAILED"
]);
export type DocumentSourceRegistrationStatus = z.infer<
  typeof DocumentSourceRegistrationStatusSchema
>;

// Where a document's bytes actually came from — shown in the admin UI so a
// directory's file listing can distinguish a direct upload from a file
// pulled in by one of the remote connectors (mirrors
// DocumentSourceConnectionSchema's discriminant below, plus "upload" for
// the direct-file-attach path that schema doesn't cover).
export const DocumentSourceDocumentOriginSchema = z.enum([
  "upload",
  "remote:local_directory",
  "remote:s3_blob",
  "remote:sftp"
]);
export type DocumentSourceDocumentOrigin = z.infer<
  typeof DocumentSourceDocumentOriginSchema
>;

export const DocumentSourceDocumentSchema = z.object({
  id: z.string(),
  // The actual uploaded/fetched file name — e.g. "Q3_AML_Policy.pdf", not
  // the directory's title. See "for the uploaded documents show their real
  // file name" — this is that field. There is deliberately no separate
  // "title" for a document — the real file name is the title.
  fileName: z.string().min(1),
  mimeType: z.string().optional(),
  content: z.string(),
  origin: DocumentSourceDocumentOriginSchema,
  // region/classification are NOT overridable per document — they're fixed
  // at the parent directory and every document in it inherits them
  // unconditionally (see buildDocumentsFromSource in ingestion-scheduler.ts
  // and buildDocumentFromSourceDocument in ingestion-worker.ts). department/
  // dataDomainId/workspaceId/sourceType, by contrast, are set per document
  // (asked in the "Add Document" step, not directory creation) — unset here
  // means "inherit the parent directory's value", same "unset = inherited/
  // global" convention the directory itself uses for these same fields.
  department: z.string().min(1).optional(),
  dataDomainId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  sourceType: SourceTypeSchema.optional(),
  uploadedAt: z.string(),
  uploadedBy: z.string()
});
export type DocumentSourceDocument = z.infer<
  typeof DocumentSourceDocumentSchema
>;

export const DocumentSourceRegistrationSchema = z.object({
  id: z.string(),
  title: z.string(),
  // Optional, same "unset = global" treatment as dataDomainId/workspaceId
  // below — a source registered with no department, no dataDomainId, and
  // no workspaceId is visible/groundable by any authenticated user of the
  // tenant it belongs to (see DocumentRecordSchema.department and
  // isDocumentEntitled() in retrieval-engine.ts).
  department: z.string().min(1).optional(),
  // Which retrieval isolation domain documents from this source belong to
  // (see DataDomainSchema/DocumentRecordSchema.dataDomainId) — mirrors the
  // required `dataDomain` field data connectors have always had. Optional
  // for schema back-compat with sources registered before this field
  // existed; those fall back to the platform default at ingestion time
  // (see sourceDataDomainId() in ingestion-scheduler.ts/connector-sync.ts).
  dataDomainId: z.string().min(1).optional(),
  // Which workspace this source's documents are scoped to. Optional for
  // the same back-compat reason as dataDomainId above.
  workspaceId: z.string().min(1).optional(),
  region: RegionSchema,
  classification: ClassificationSchema,
  sourceType: SourceTypeSchema,
  tags: z.array(z.string()).default([]),
  ingestionMode: z.enum(["batch", "airgap-import"]),
  status: DocumentSourceRegistrationStatusSchema,
  registeredBy: z.string(),
  registeredAt: z.string(),
  retentionDays: z.number().int().positive().optional(),
  notes: z.array(z.string()).default([]),
  // Stamped server-side from the registering caller's request principal at
  // creation time — never accepted from client input (see
  // DocumentSourceRegistrationRequestSchema below). null means a
  // platform-wide source (only a true platform admin with no tenant of
  // their own can create one); anything else scopes it to that tenant.
  // Older records predate this field and default to null on read.
  tenantId: z.string().nullable().default(null),
  // Legacy single-file fields — a source registered before `documents`
  // (below) existed carries its one uploaded/fetched file here instead.
  // Still read as a fallback at ingestion time (see resolveSourceDocuments()
  // in ingestion-scheduler.ts) when `documents` is empty; new
  // uploads/remote-fetches only ever append to `documents` now.
  content: z.string().optional(),
  contentFileName: z.string().optional(),
  contentMimeType: z.string().optional(),
  // The real per-file contents of this directory — one entry per uploaded
  // file or per file pulled from a remote connector (S3/SFTP/local
  // directory). This is what makes a "document source" an actual directory
  // of many documents rather than a single blob; each entry keeps its own
  // real file name and can override the directory's region/classification/
  // department (falls back to the directory's own values when unset — see
  // resolveDocumentMetadata() in ingestion-scheduler.ts).
  documents: z.array(DocumentSourceDocumentSchema).default([])
});
export type DocumentSourceRegistration = z.infer<
  typeof DocumentSourceRegistrationSchema
>;

// Partial edit of a directory's own metadata — every field optional so a
// PATCH only touches what the admin actually changed. Content/documents are
// never edited here; use the content-upload / document-update endpoints for
// those.
export const DocumentSourceUpdateRequestSchema = z.object({
  title: z.string().min(1).optional(),
  department: z.string().min(1).optional(),
  dataDomainId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  region: RegionSchema.optional(),
  classification: ClassificationSchema.optional(),
  sourceType: SourceTypeSchema.optional()
});
export type DocumentSourceUpdateRequest = z.infer<
  typeof DocumentSourceUpdateRequestSchema
>;

// Partial edit of one document's own metadata (region/classification/
// department) — leaving a field out keeps its current value (which may
// itself be "unset", i.e. inherited from the parent directory).
export const DocumentSourceDocumentUpdateRequestSchema = z.object({
  department: z.string().min(1).optional(),
  dataDomainId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  sourceType: SourceTypeSchema.optional()
});
export type DocumentSourceDocumentUpdateRequest = z.infer<
  typeof DocumentSourceDocumentUpdateRequestSchema
>;

export const DocumentSourceRegistrationRequestSchema =
  DocumentSourceRegistrationSchema.omit({
    id: true,
    status: true,
    registeredAt: true,
    tenantId: true,
    // `documents` is only ever populated server-side, via the dedicated
    // content-upload/ingest-remote/document-update endpoints below — never
    // accepted as part of the initial registration payload.
    documents: true
  });
export type DocumentSourceRegistrationRequest = z.infer<
  typeof DocumentSourceRegistrationRequestSchema
>;

export const DocumentSourceResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  sources: z.array(DocumentSourceRegistrationSchema)
});
export type DocumentSourceResponse = z.infer<
  typeof DocumentSourceResponseSchema
>;

export const DocumentSourceContentUploadRequestSchema = z.object({
  fileName: z.string().min(1),
  // Declared browser/client mime type — best-effort; the server also falls
  // back to the file extension since browsers are inconsistent about what
  // they report for .md/.csv.
  mimeType: z.string().optional(),
  contentBase64: z.string().min(1),
  // Per-document governance, set in the "Add Document" step — see
  // DocumentSourceDocumentSchema's comment for why these (not region/
  // classification) are the fields that live on a document.
  department: z.string().min(1).optional(),
  dataDomainId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  sourceType: SourceTypeSchema.optional()
});
export type DocumentSourceContentUploadRequest = z.infer<
  typeof DocumentSourceContentUploadRequestSchema
>;

export const DocumentSourceContentUploadResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  source: DocumentSourceRegistrationSchema,
  extractedCharacterCount: z.number().int().nonnegative(),
  // Whether the auto-created ingestion job actually finished indexing this
  // content synchronously in the same request. false doesn't mean failure —
  // it can also mean "queued, a racing scheduler poll claimed it first" (see
  // indexingMessage); check the source's own `status` field for the
  // authoritative outcome once it settles.
  indexed: z.boolean().default(false),
  indexingMessage: z.string().default(""),
  indexedDocumentIds: z.array(z.string()).default([])
});
export type DocumentSourceContentUploadResponse = z.infer<
  typeof DocumentSourceContentUploadResponseSchema
>;

// Connection parameters for the three "remote" ingestion connectors —
// direct file upload (see DocumentSourceContentUploadRequestSchema above)
// covers the fourth. Each is a one-time pull-then-store operation, not a
// persisted live-sync connector: credentials are supplied fresh on every
// request (there is no stored/named-credential lookup) and are used
// transiently for a single test/fetch call — never written to the document
// source record or persisted anywhere server-side.
// `uri` (e.g. "s3://bucket/prefix" or "sftp://user@host:port/path") is
// parsed server-side into the structured fields below it, so the caller can
// supply either a single connection string or the broken-out fields
// directly — whichever it has; explicit fields always win over the parsed
// ones.
// Each branch below only requires the discriminant + optional fields —
// "must have either a uri or the explicit fields" is enforced by
// resolveDocumentSourceConnection() at resolution time (with a clear,
// field-specific error) rather than here, since Zod's discriminatedUnion
// requires every branch to be a plain object schema, not a `.refine()`d one.
export const DocumentSourceConnectionSchema = z.discriminatedUnion("sourceType", [
  z.object({
    sourceType: z.literal("local_directory"),
    path: z.string().min(1)
  }),
  z.object({
    sourceType: z.literal("s3_blob"),
    uri: z.string().optional(),
    bucket: z.string().min(1).optional(),
    region: z.string().optional(),
    endpoint: z.string().optional(),
    prefix: z.string().optional(),
    accessKeyId: z.string().optional(),
    secretAccessKey: z.string().optional()
  }),
  z.object({
    sourceType: z.literal("sftp"),
    uri: z.string().optional(),
    host: z.string().min(1).optional(),
    port: z.number().int().positive().optional(),
    username: z.string().min(1).optional(),
    password: z.string().optional(),
    privateKey: z.string().optional(),
    remotePath: z.string().min(1).optional()
  })
]);
export type DocumentSourceConnection = z.infer<typeof DocumentSourceConnectionSchema>;

export const DocumentSourceTestConnectionResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  success: z.boolean(),
  message: z.string(),
  matchedFileCount: z.number().int().nonnegative().optional()
});
export type DocumentSourceTestConnectionResponse = z.infer<
  typeof DocumentSourceTestConnectionResponseSchema
>;

export const DocumentSourceRemoteIngestResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  source: DocumentSourceRegistrationSchema,
  extractedCharacterCount: z.number().int().nonnegative(),
  fileNames: z.array(z.string()),
  // See DocumentSourceContentUploadResponseSchema.indexed above — same
  // synchronous-indexing outcome, same caveat.
  indexed: z.boolean().default(false),
  indexingMessage: z.string().default(""),
  indexedDocumentIds: z.array(z.string()).default([])
});
export type DocumentSourceRemoteIngestResponse = z.infer<
  typeof DocumentSourceRemoteIngestResponseSchema
>;


export const PlatformIntegrationCategorySchema = z.enum([
  "IDENTITY",
  "MESH",
  "OBSERVABILITY",
  "LOGGING",
  "STORAGE",
  "MODEL_GOVERNANCE",
  "RETRIEVAL"
]);
export type PlatformIntegrationCategory = z.infer<
  typeof PlatformIntegrationCategorySchema
>;

export const RuntimeOperationalStatusSchema = z.enum([
  "Demo",
  "Configured",
  "Connected",
  "Verified",
  "Degraded",
  "Unavailable"
]);
export type RuntimeOperationalStatus = z.infer<
  typeof RuntimeOperationalStatusSchema
>;

export const PlatformIntegrationStatusSchema = z.enum([
  "READY",
  "PARTIAL",
  "PLANNED"
]);
export type PlatformIntegrationStatus = z.infer<
  typeof PlatformIntegrationStatusSchema
>;

export const PlatformIntegrationComponentSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: PlatformIntegrationCategorySchema,
  status: PlatformIntegrationStatusSchema,
  runtimeStatus: RuntimeOperationalStatusSchema.default("Demo"),
  statusDetail: z.string().optional(),
  managementPlane: z.enum(["GITOPS", "MANUAL", "RUNTIME"]),
  summary: z.string(),
  endpoint: z.string().optional(),
  evidence: z.array(z.string()),
  nextSteps: z.array(z.string())
});
export type PlatformIntegrationComponent = z.infer<
  typeof PlatformIntegrationComponentSchema
>;

export const AiFactoryComponentCategorySchema = z.enum([
  "CLUSTER_RUNTIME",
  "GPU_OPERATOR",
  "QUEUEING",
  "BATCH_SCHEDULING",
  "DISTRIBUTED_COMPUTE",
  "INFERENCE_RUNTIME",
  "GITOPS_GUARDRAIL"
]);
export type AiFactoryComponentCategory = z.infer<
  typeof AiFactoryComponentCategorySchema
>;

export const AiFactoryComponentStatusSchema = z.enum([
  "READY",
  "DEGRADED",
  "PLANNED",
  "BLOCKED"
]);
export type AiFactoryComponentStatus = z.infer<
  typeof AiFactoryComponentStatusSchema
>;

export const AiFactoryLifecycleModeSchema = z.enum([
  "EXTERNAL_INTEGRATION",
  "GITOPS_MANAGED",
  "DISCOVERED_RUNTIME"
]);
export type AiFactoryLifecycleMode = z.infer<
  typeof AiFactoryLifecycleModeSchema
>;

export const AiFactoryComponentSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: AiFactoryComponentCategorySchema,
  provider: z.string(),
  license: z.string(),
  status: AiFactoryComponentStatusSchema,
  runtimeStatus: RuntimeOperationalStatusSchema.default("Demo"),
  statusDetail: z.string().optional(),
  lifecycleMode: AiFactoryLifecycleModeSchema,
  managedBy: z.enum([
    "Argo CD",
    "RKE2",
    "Kubernetes",
    "Federis API",
    "External"
  ]),
  namespace: z.string().optional(),
  endpoint: z.string().optional(),
  version: z.string().optional(),
  dependencies: z.array(z.string()).default([]),
  governanceControls: z.array(z.string()).default([]),
  evidence: z.array(z.string()).default([]),
  nextActions: z.array(z.string()).default([]),
  lastCheckedAt: z.string()
});
export type AiFactoryComponent = z.infer<typeof AiFactoryComponentSchema>;

export const AiFactoryStackSchema = z.object({
  generatedAt: z.string(),
  targetProfile: z.enum(["single-site", "multi-cluster", "air-gapped"]),
  orchestrationMode: z.enum(["gitops", "runtime-api", "hybrid"]),
  summary: z.string(),
  components: z.array(AiFactoryComponentSchema),
  governanceBoundaries: z.array(z.string()),
  replacementGuidance: z.array(z.string())
});
export type AiFactoryStack = z.infer<typeof AiFactoryStackSchema>;

export const AiFactoryStackResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  stack: AiFactoryStackSchema
});
export type AiFactoryStackResponse = z.infer<
  typeof AiFactoryStackResponseSchema
>;

// Where an operational evidence record came from: "baseline" — the platform's
// built-in example data, never measured on this deployment — or "recorded"
// (supplied by the operator's data file or written by the platform itself).
export const OperationalEvidenceSourceSchema = z.enum(["baseline", "recorded"]);
export type OperationalEvidenceSource = z.infer<typeof OperationalEvidenceSourceSchema>;

export const BackupTargetStatusSchema = z.object({
  id: z.string(),
  target: z.string(),
  status: z.enum(["HEALTHY", "WARNING", "FAILED"]),
  schedule: z.string(),
  retention: z.string(),
  lastSuccessAt: z.string().optional(),
  lastRestoreDrillAt: z.string().optional(),
  summary: z.string(),
  source: OperationalEvidenceSourceSchema.optional()
});
export type BackupTargetStatus = z.infer<typeof BackupTargetStatusSchema>;

export const DisasterRecoveryDrillSchema = z.object({
  id: z.string(),
  system: z.string(),
  status: z.enum(["PASSED", "ATTENTION", "FAILED"]),
  executedAt: z.string(),
  recoveryTimeObjectiveMinutes: z.number().int().positive(),
  recoveryPointObjectiveMinutes: z.number().int().nonnegative(),
  findings: z.array(z.string()),
  source: OperationalEvidenceSourceSchema.optional()
});
export type DisasterRecoveryDrill = z.infer<typeof DisasterRecoveryDrillSchema>;

export const ServiceLevelObjectiveSchema = z.object({
  id: z.string(),
  service: z.string(),
  objective: z.string(),
  target: z.string(),
  current: z.string(),
  status: z.enum(["HEALTHY", "WARNING", "BREACH"]),
  summary: z.string(),
  source: OperationalEvidenceSourceSchema.optional()
});
export type ServiceLevelObjective = z.infer<typeof ServiceLevelObjectiveSchema>;

export const OperationsActorRoleSchema = z.enum([
  "DEVOPS",
  "PLATFORM_ADMIN",
  "DEVELOPER",
  "AUDITOR"
]);
export type OperationsActorRole = z.infer<typeof OperationsActorRoleSchema>;

export const OperationActionRequestSchema = z.object({
  actorId: z.string().min(1),
  reason: z.string().min(3)
});
export type OperationActionRequest = z.infer<
  typeof OperationActionRequestSchema
>;

export const AiFactoryComponentPostureMutationSchema =
  OperationActionRequestSchema.extend({
    status: AiFactoryComponentStatusSchema,
    evidenceNote: z.string().min(3).optional(),
    nextAction: z.string().min(3).optional()
  });
export type AiFactoryComponentPostureMutation = z.infer<
  typeof AiFactoryComponentPostureMutationSchema
>;

export const PlatformUserAccountStatusSchema = z.enum([
  "ACTIVE",
  "PENDING",
  "SUSPENDED",
  "DEPROVISIONED"
]);
export type PlatformUserAccountStatus = z.infer<
  typeof PlatformUserAccountStatusSchema
>;

export const PlatformPermissionSchema = z.string().min(1);
export type PlatformPermission = z.infer<typeof PlatformPermissionSchema>;

export const PlatformRoleStatusSchema = z.enum(["ACTIVE", "DISABLED"]);
export type PlatformRoleStatus = z.infer<typeof PlatformRoleStatusSchema>;

export const PlatformRoleSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  status: PlatformRoleStatusSchema,
  permissions: z.array(PlatformPermissionSchema),
  clearanceCeiling: ClassificationSchema,
  assignable: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type PlatformRole = z.infer<typeof PlatformRoleSchema>;

export const PlatformRoleCreateRequestSchema =
  OperationActionRequestSchema.extend({
    name: z.string().min(1),
    description: z.string().min(1),
    permissions: z.array(PlatformPermissionSchema).default([]),
    clearanceCeiling: ClassificationSchema.default("SECRET"),
    assignable: z.boolean().default(true)
  });
export type PlatformRoleCreateRequest = z.infer<
  typeof PlatformRoleCreateRequestSchema
>;

export const PlatformRoleMutationSchema = OperationActionRequestSchema.extend({
  name: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  status: PlatformRoleStatusSchema.optional(),
  permissions: z.array(PlatformPermissionSchema).optional(),
  clearanceCeiling: ClassificationSchema.optional(),
  assignable: z.boolean().optional()
});
export type PlatformRoleMutation = z.infer<typeof PlatformRoleMutationSchema>;

export const PlatformUserAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  identityEmail: z.string().optional(),
  provisioningSource: z.string().optional(),
  role: z.string(),
  roleId: z.string().optional(),
  department: z.string(),
  status: PlatformUserAccountStatusSchema,
  access: z.array(z.string()),
  permissions: z.array(PlatformPermissionSchema).default([]),
  clearance: ClassificationSchema.default("SECRET"),
  rateLimit: z.number().int().nonnegative().optional(),
  allowedModels: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type PlatformUserAccount = z.infer<typeof PlatformUserAccountSchema>;

export const PlatformUserCreateRequestSchema =
  OperationActionRequestSchema.extend({
    name: z.string().min(1),
    role: z.string().min(1).optional(),
    roleId: z.string().min(1).optional(),
    department: z.string().min(1),
    access: z.array(z.string()).default([]),
    permissions: z.array(PlatformPermissionSchema).optional(),
    clearance: ClassificationSchema.optional(),
    rateLimit: z.number().int().nonnegative().optional(),
    allowedModels: z.array(z.string()).optional()
  });
export type PlatformUserCreateRequest = z.infer<
  typeof PlatformUserCreateRequestSchema
>;

export const PlatformUserMutationSchema = OperationActionRequestSchema.extend({
  action: z.enum(["suspend", "activate", "update_rate_limit", "update_profile"]),
  name: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  roleId: z.string().min(1).optional(),
  department: z.string().min(1).optional(),
  access: z.array(z.string()).optional(),
  permissions: z.array(PlatformPermissionSchema).optional(),
  clearance: ClassificationSchema.optional(),
  rateLimit: z.number().int().nonnegative().optional(),
  // The single source of truth for which models a user may invoke — a model
  // not present here is already inaccessible, so there's no separate
  // "revoked" concept to track. Grant/revoke both resolve to sending the
  // full replacement list with `update_profile`.
  allowedModels: z.array(z.string()).optional()
});
export type PlatformUserMutation = z.infer<typeof PlatformUserMutationSchema>;

export const PlatformApplicationStatusSchema = z.enum([
  "ACTIVE",
  "PENDING_REVIEW",
  "SUSPENDED"
]);
export type PlatformApplicationStatus = z.infer<
  typeof PlatformApplicationStatusSchema
>;

export const PlatformApplicationSchema = z.object({
  id: z.string(),
  name: z.string(),
  owner: z.string(),
  environment: z.enum(["sandbox", "production"]),
  status: PlatformApplicationStatusSchema,
  monthlyLimit: z.number().int().nonnegative(),
  monthlyUsage: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type PlatformApplication = z.infer<typeof PlatformApplicationSchema>;

export const PlatformApplicationCreateRequestSchema =
  OperationActionRequestSchema.extend({
    name: z.string().min(1),
    owner: z.string().min(1),
    environment: z.enum(["sandbox", "production"]).default("sandbox"),
    monthlyLimit: z.number().int().positive().default(10_000)
  });
export type PlatformApplicationCreateRequest = z.infer<
  typeof PlatformApplicationCreateRequestSchema
>;

export const PlatformApiKeyStatusSchema = z.enum([
  "ACTIVE",
  "ROTATION_DUE",
  "REVOKED"
]);
export type PlatformApiKeyStatus = z.infer<typeof PlatformApiKeyStatusSchema>;

export const PlatformApiKeySchema = z.object({
  id: z.string(),
  label: z.string(),
  keyPrefix: z.string().optional(),
  applicationId: z.string(),
  owner: z.string(),
  // Tenant the issuing admin belonged to at creation time — stamped
  // server-side, never client-supplied (see PlatformApiKeyCreateRequestSchema).
  // Undefined means a platform-wide key, visible/usable across every
  // tenant, same convention as a document source's null tenantId.
  tenantId: z.string().optional(),
  status: PlatformApiKeyStatusSchema,
  monthlyLimit: z.number().int().nonnegative(),
  monthlyUsage: z.number().int().nonnegative(),
  scopes: z.array(z.string()),
  // Per-key rate and quota limits — override the application/department defaults when set
  rateLimitRpm: z.number().int().positive().nullable().optional(),
  rateLimitTokensPerMin: z.number().int().positive().nullable().optional(),
  maxConcurrentRequests: z.number().int().positive().nullable().optional(),
  // true = agent/workflow key; surfaced in quota reports and audit log
  isServiceAccount: z.boolean().optional(),
  // Free-text label for what workflow/agent this key belongs to
  workflowLabel: z.string().nullable().optional(),
  // The real, governed user id this key acts as when a caller omits `user`
  // on the OpenAI-compatible routes (/v1/chat/completions, /v1/embeddings)
  // — see resolveUserId in openai-compatible.ts. Binding identity to the
  // key itself (rather than one global default for every key) means only
  // keys bound to a since-removed user break if that user is deleted, not
  // every public/service integration on the platform at once.
  actingUserId: z.string().min(1).optional(),
  // Entitlements — null/undefined means not restricted. A key restricted to
  // models can only invoke those models; one restricted to workspaces must
  // name one of them on every request (middleware/api-key-manager.ts).
  allowedModels: z.array(z.string().min(1)).nullable().optional(),
  allowedWorkspaceIds: z.array(z.string().min(1)).nullable().optional(),
  // PLATFORM = issued by an admin; PERSONAL = a user's own key, acting only
  // as that user (ownerUserId). Personal keys are listed only to their owner.
  kind: z.enum(["PLATFORM", "PERSONAL"]).optional(),
  ownerUserId: z.string().min(1).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().optional(),
  expiresAt: z.string().optional(),
  lastRotatedAt: z.string().optional()
});
export type PlatformApiKey = z.infer<typeof PlatformApiKeySchema>;

export const ApiKeyEntitlementsSchema = z.object({
  allowedModels: z.array(z.string().min(1)).max(200).nullable().optional(),
  allowedWorkspaceIds: z.array(z.string().min(1)).max(200).nullable().optional(),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional()
});
export type ApiKeyEntitlements = z.infer<typeof ApiKeyEntitlementsSchema>;

export const PlatformApiKeyCreateRequestSchema =
  OperationActionRequestSchema.extend({
    label: z.string().min(1),
    applicationId: z.string().min(1),
    owner: z.string().min(1),
    monthlyLimit: z.number().int().positive().default(10_000),
    scopes: z.array(z.string()).default(["query:run"]),
    rateLimitRpm: z.number().int().positive().nullable().optional(),
    rateLimitTokensPerMin: z.number().int().positive().nullable().optional(),
    maxConcurrentRequests: z.number().int().positive().nullable().optional(),
    isServiceAccount: z.boolean().optional(),
    workflowLabel: z.string().nullable().optional(),
    actingUserId: z.string().min(1).optional()
  }).merge(ApiKeyEntitlementsSchema);
export type PlatformApiKeyCreateRequest = z.infer<
  typeof PlatformApiKeyCreateRequestSchema
>;

export const PlatformApiKeyMutationSchema = OperationActionRequestSchema.extend(
  {
    // set_acting_user rebinds the key to the user it acts as (actingUserId).
    // update_entitlements replaces allowedModels / allowedWorkspaceIds /
    // expiresAt with the values given (null clears a restriction).
    action: z.enum(["rotate", "increase_limit", "revoke", "update_quota", "set_acting_user", "update_entitlements"]),
    monthlyLimit: z.number().int().positive().optional(),
    rateLimitRpm: z.number().int().positive().nullable().optional(),
    rateLimitTokensPerMin: z.number().int().positive().nullable().optional(),
    maxConcurrentRequests: z.number().int().positive().nullable().optional(),
    isServiceAccount: z.boolean().optional(),
    workflowLabel: z.string().nullable().optional(),
    actingUserId: z.string().min(1).optional()
  }
).merge(ApiKeyEntitlementsSchema).refine((value) => value.action !== "set_acting_user" || Boolean(value.actingUserId), {
  message: "set_acting_user needs actingUserId.",
  path: ["actingUserId"]
});
export type PlatformApiKeyMutation = z.infer<
  typeof PlatformApiKeyMutationSchema
>;

export const DeveloperApiKeyStatusSchema = z.enum([
  "ACTIVE",
  "RESET",
  "DELETED"
]);
export type DeveloperApiKeyStatus = z.infer<typeof DeveloperApiKeyStatusSchema>;

export const DeveloperApiKeySchema = z.object({
  id: z.string(),
  label: z.string(),
  keyPrefix: z.string().optional(),
  ownerDeveloperId: z.string(),
  scope: z.string(),
  // The user this key acts as on the OpenAI-compatible routes — the
  // developer who created it (stamped server-side), as PlatformApiKey.actingUserId.
  actingUserId: z.string().min(1).optional(),
  // Tenant the issuing caller belonged to at creation time — stamped
  // server-side, never client-supplied. Undefined means a platform-wide
  // key, same convention as PlatformApiKeySchema.tenantId.
  tenantId: z.string().optional(),
  status: DeveloperApiKeyStatusSchema,
  requestsToday: z.number().int().nonnegative(),
  monthlyUsage: z.number().int().nonnegative(),
  monthlyLimit: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().optional(),
  lastResetAt: z.string().optional()
});
export type DeveloperApiKey = z.infer<typeof DeveloperApiKeySchema>;

export const DeveloperApiKeyCreateRequestSchema =
  OperationActionRequestSchema.extend({
    label: z.string().min(1),
    ownerDeveloperId: z.string().min(1),
    scope: z.string().min(1).default("query:run model:invoke embedding:create"),
    monthlyLimit: z.number().int().positive().default(5_000),
    // Set by the API from the creating developer's own identity; a value a
    // client sends is replaced.
    actingUserId: z.string().min(1).optional()
  });
export type DeveloperApiKeyCreateRequest = z.infer<
  typeof DeveloperApiKeyCreateRequestSchema
>;

export const DeveloperApiKeyMutationSchema =
  OperationActionRequestSchema.extend({
    action: z.enum(["reset", "delete"])
  });
export type DeveloperApiKeyMutation = z.infer<
  typeof DeveloperApiKeyMutationSchema
>;

export const DeveloperModelInstanceStatusSchema = z.enum([
  "RUNNING",
  "PAUSED",
  "PROVISIONING"
]);
export type DeveloperModelInstanceStatus = z.infer<
  typeof DeveloperModelInstanceStatusSchema
>;

export const DeveloperModelInstanceSchema = z.object({
  id: z.string(),
  ownerDeveloperId: z.string(),
  model: z.string(),
  size: z.string(),
  status: DeveloperModelInstanceStatusSchema,
  endpoint: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type DeveloperModelInstance = z.infer<
  typeof DeveloperModelInstanceSchema
>;

export const DeveloperModelInstanceCreateRequestSchema =
  OperationActionRequestSchema.extend({
    ownerDeveloperId: z.string().min(1),
    model: z.string().min(1),
    size: z.string().min(1).default("sandbox lane")
  });
export type DeveloperModelInstanceCreateRequest = z.infer<
  typeof DeveloperModelInstanceCreateRequestSchema
>;

export const DeveloperApplicationUploadStatusSchema = z.enum([
  "READY",
  "SCANNING",
  "FAILED"
]);
export type DeveloperApplicationUploadStatus = z.infer<
  typeof DeveloperApplicationUploadStatusSchema
>;

export const DeveloperApplicationUploadSchema = z.object({
  id: z.string(),
  ownerDeveloperId: z.string(),
  name: z.string(),
  runtime: z.string(),
  status: DeveloperApplicationUploadStatusSchema,
  lastUpdated: z.string()
});
export type DeveloperApplicationUpload = z.infer<
  typeof DeveloperApplicationUploadSchema
>;

export const DeveloperApplicationUploadCreateRequestSchema =
  OperationActionRequestSchema.extend({
    ownerDeveloperId: z.string().min(1),
    name: z.string().min(1),
    runtime: z.string().min(1).default("container")
  });
export type DeveloperApplicationUploadCreateRequest = z.infer<
  typeof DeveloperApplicationUploadCreateRequestSchema
>;

export const LlmProviderTypeSchema = z.enum([
  "openai_compatible_api",
  "open_weight_gpu",
  "mock"
]);
export type LlmProviderType = z.infer<typeof LlmProviderTypeSchema>;

export const LlmProviderStatusSchema = z.enum([
  "CONFIGURED",
  "VERIFIED",
  "DEGRADED",
  "DISABLED"
]);
export type LlmProviderStatus = z.infer<typeof LlmProviderStatusSchema>;

export const LlmProviderCredentialModeSchema = z.enum([
  "none",
  "mounted_secret",
  "platform_api_key",
  "developer_api_key"
]);
export type LlmProviderCredentialMode = z.infer<
  typeof LlmProviderCredentialModeSchema
>;

export const LlmProviderProfileSchema = z.object({
  id: z.string(),
  label: z.string(),
  providerType: LlmProviderTypeSchema,
  status: LlmProviderStatusSchema,
  baseUrl: z.string(),
  modelIds: z.array(z.string()).min(1),
  credentialMode: LlmProviderCredentialModeSchema,
  apiKey: z.string().optional(),
  secretName: z.string().optional(),
  defaultMinClearance: ClassificationSchema.optional(),
  autoRegisterModels: z.boolean().default(true).optional(),
  // Set on the one provider per self-hosted runtime engine (Triton, vLLM, Ollama):
  // it lists every model that engine serves, each at its own endpoint (the
  // model record's endpointUrl — one server per model), so its baseUrl is a
  // descriptive pattern, never a routable address. Absent on per-endpoint
  // providers (external APIs, admin-registered endpoints).
  runtimeEngine: z.enum(["vllm", "triton", "ollama"]).optional(),
  lifecycleMode: z.literal("EXTERNAL_INTEGRATION"),
  licensePolicy: z.enum(["ALLOWED", "EXTERNAL_ONLY", "REVIEW_REQUIRED"]),
  sovereigntyMode: z.enum(["private_network", "external_api", "demo"]),
  notes: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type LlmProviderProfile = z.infer<typeof LlmProviderProfileSchema>;

export const LlmProviderProfileCreateRequestSchema =
  OperationActionRequestSchema.extend({
    label: z.string().min(1),
    providerType: LlmProviderTypeSchema,
    status: LlmProviderStatusSchema.default("CONFIGURED"),
    baseUrl: z.string().min(1),
    modelIds: z.array(z.string().min(1)).min(1),
    credentialMode: LlmProviderCredentialModeSchema.default("none"),
    apiKey: z.string().optional(),
    secretName: z.string().optional(),
    defaultMinClearance: ClassificationSchema.default("SECRET"),
    autoRegisterModels: z.boolean().default(true),
    runtimeEngine: z.enum(["vllm", "triton", "ollama"]).optional(),
    licensePolicy: z
      .enum(["ALLOWED", "EXTERNAL_ONLY", "REVIEW_REQUIRED"])
      .default("ALLOWED"),
    sovereigntyMode: z
      .enum(["private_network", "external_api", "demo"])
      .default("private_network"),
    notes: z.array(z.string()).default([])
  });
export type LlmProviderProfileCreateRequest = z.infer<
  typeof LlmProviderProfileCreateRequestSchema
>;

export const LlmProviderProfileMutationSchema =
  OperationActionRequestSchema.extend({
    action: z.enum(["verify", "disable", "mark_degraded", "reconfigure", "edit"]),
    label: z.string().min(1).optional(),
    baseUrl: z.string().min(1).optional(),
    modelIds: z.array(z.string().min(1)).optional(),
    credentialMode: LlmProviderCredentialModeSchema.optional(),
    apiKey: z.string().optional(),
    secretName: z.string().optional(),
    defaultMinClearance: ClassificationSchema.optional(),
    autoRegisterModels: z.boolean().optional(),
    licensePolicy: z.enum(["ALLOWED", "EXTERNAL_ONLY", "REVIEW_REQUIRED"]).optional(),
    sovereigntyMode: z.enum(["private_network", "external_api", "demo"]).optional(),
    providerType: LlmProviderTypeSchema.optional()
  });
export type LlmProviderProfileMutation = z.infer<
  typeof LlmProviderProfileMutationSchema
>;

export const LlmProviderListResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  providers: z.array(LlmProviderProfileSchema),
  // Measured health of each model an engine provider serves (runtimeEngine
  // providers), keyed by model id — the engine's status is derived from it.
  modelHealth: z
    .record(
      z.object({
        state: z.enum(["READY", "STARTING", "SCALED_DOWN", "DOWN"]),
        checkedAt: z.string(),
        detail: z.string().optional()
      })
    )
    .optional()
});
export type LlmProviderListResponse = z.infer<
  typeof LlmProviderListResponseSchema
>;


export const OperationAuditEventSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  actorRole: OperationsActorRoleSchema,
  action: z.string(),
  targetType: z.string(),
  targetId: z.string(),
  reason: z.string(),
  createdAt: z.string()
});
export type OperationAuditEvent = z.infer<typeof OperationAuditEventSchema>;

export const ReadinessRemediationStatusSchema = z.enum([
  "PLANNED",
  "IN_PROGRESS",
  "READY_FOR_REVIEW",
  "ACCEPTED_RISK",
  "RESOLVED",
  "BLOCKED"
]);
export type ReadinessRemediationStatus = z.infer<
  typeof ReadinessRemediationStatusSchema
>;

export const ReadinessRemediationSchema = z.object({
  id: z.string(),
  gapId: z.string(),
  owner: z.string(),
  status: ReadinessRemediationStatusSchema,
  changeRequestId: z.string(),
  ticketUrl: z.string().optional(),
  targetDate: z.string().optional(),
  riskAcceptance: z.string().optional(),
  evidence: z.array(z.string()).default([]),
  nextAction: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ReadinessRemediation = z.infer<
  typeof ReadinessRemediationSchema
>;

export const ReadinessRemediationUpsertRequestSchema =
  OperationActionRequestSchema.extend({
    gapId: z.string().min(1),
    owner: z.string().min(1),
    status: ReadinessRemediationStatusSchema.default("IN_PROGRESS"),
    changeRequestId: z.string().min(1),
    ticketUrl: z.string().url().optional(),
    targetDate: z.string().optional(),
    riskAcceptance: z.string().optional(),
    evidenceNote: z.string().optional(),
    nextAction: z.string().min(1)
  });
export type ReadinessRemediationUpsertRequest = z.infer<
  typeof ReadinessRemediationUpsertRequestSchema
>;

export const DevopsRunCheckCategorySchema = z.enum([
  "preflight",
  "gitops_sync",
  "service_trust",
  "secret_rotation",
  "backup_restore",
  "dr_drill",
  "slo_burn_rate",
  "support_bundle"
]);
export type DevopsRunCheckCategory = z.infer<
  typeof DevopsRunCheckCategorySchema
>;

export const DevopsRunCheckStatusSchema = z.enum(["PASS", "WARN", "FAIL"]);
export type DevopsRunCheckStatus = z.infer<typeof DevopsRunCheckStatusSchema>;

export const DevopsRunCheckSchema = z.object({
  id: z.string(),
  category: DevopsRunCheckCategorySchema,
  target: z.string(),
  status: DevopsRunCheckStatusSchema,
  summary: z.string(),
  evidence: z.array(z.string()).default([]),
  nextAction: z.string().optional(),
  checkedAt: z.string(),
  actorId: z.string()
});
export type DevopsRunCheck = z.infer<typeof DevopsRunCheckSchema>;

export const DevopsRunCheckRequestSchema = OperationActionRequestSchema.extend({
  category: DevopsRunCheckCategorySchema,
  target: z.string().min(1),
  status: DevopsRunCheckStatusSchema,
  summary: z.string().min(1),
  evidenceNote: z.string().min(1),
  nextAction: z.string().optional()
});
export type DevopsRunCheckRequest = z.infer<
  typeof DevopsRunCheckRequestSchema
>;

export const ModelReleasePlanStatusSchema = z.enum([
  "REGISTERED",
  "EVALUATING",
  "APPROVED",
  "CANARY",
  "PROMOTED",
  "ROLLED_BACK",
  "RETIRED",
  "BLOCKED"
]);
export type ModelReleasePlanStatus = z.infer<
  typeof ModelReleasePlanStatusSchema
>;

export const ModelReleasePlanSchema = z.object({
  id: z.string(),
  modelId: z.string(),
  displayName: z.string().optional(),
  version: z.string(),
  artifactDigest: z.string(),
  signatureRef: z.string(),
  sbomRef: z.string(),
  runtimeTarget: ApprovedModelRuntimeTargetSchema.default("vllm"),
  providerModelId: z.string().optional(),
  minClearance: ClassificationSchema.default("SECRET"),
  status: ModelReleasePlanStatusSchema,
  rolloutStrategy: z.enum(["manual", "canary", "blue_green"]),
  canaryPercent: z.number().int().min(0).max(100),
  approver: z.string().optional(),
  rollbackPlan: z.string(),
  evidence: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ModelReleasePlan = z.infer<typeof ModelReleasePlanSchema>;

export const ModelReleasePlanCreateRequestSchema =
  OperationActionRequestSchema.extend({
    modelId: z.string().min(1),
    displayName: z.string().min(1).optional(),
    version: z.string().min(1),
    artifactDigest: z.string().min(1),
    signatureRef: z.string().min(1),
    sbomRef: z.string().min(1),
    runtimeTarget: ApprovedModelRuntimeTargetSchema.default("vllm"),
    providerModelId: z.string().min(1).optional(),
    minClearance: ClassificationSchema.default("SECRET"),
    rolloutStrategy: z.enum(["manual", "canary", "blue_green"]).default("canary"),
    canaryPercent: z.number().int().min(0).max(100).default(5),
    approver: z.string().optional(),
    rollbackPlan: z.string().min(1),
    evidenceNote: z.string().optional()
  });
export type ModelReleasePlanCreateRequest = z.infer<
  typeof ModelReleasePlanCreateRequestSchema
>;

export const ModelReleasePlanMutationSchema =
  OperationActionRequestSchema.extend({
    action: z.enum([
      "start_evaluation",
      "approve",
      "start_canary",
      "promote",
      "rollback",
      "block",
      "retire"
    ]),
    canaryPercent: z.number().int().min(0).max(100).optional(),
    approver: z.string().optional(),
    evidenceNote: z.string().optional()
  });
export type ModelReleasePlanMutation = z.infer<
  typeof ModelReleasePlanMutationSchema
>;

// Decommissioning is maker-checker (RBI MRMF §§21-24): the signed-in
// requester proposes it, and it is carried out only when a different person
// holding the approving role completes the DECOMMISSIONING approval step.
// Who asks and who approves come from the authenticated principals, never
// from the request body.
export const ModelDecommissionRequestSchema = z
  .object({
    reason: z.string().trim().min(10).max(2000),
    // The person the requester chose (by name, from the directory) to
    // approve it; must hold the approval authority for the model's tier.
    approverId: z.string().trim().min(1),
    evidenceNote: z.string().min(1).optional(),
    successorModelId: z.string().min(1).optional(),
    archiveRef: z.string().min(1).optional(),
    // Kept as a backup/benchmark after decommissioning: retention starts only
    // when that use is recorded as ended.
    retainedAsBackupReference: z.boolean().optional()
  })
  .strict();
export type ModelDecommissionRequest = z.infer<typeof ModelDecommissionRequestSchema>;

// The approver's decision on a pending decommissioning: chosen explicitly
// (no default), with a note; the decider is the signed-in principal.
export const ModelDecommissionDecisionSchema = z
  .object({
    outcome: z.enum(["APPROVED", "REJECTED"]),
    note: z.string().trim().min(10).max(2000)
  })
  .strict();
export type ModelDecommissionDecision = z.infer<typeof ModelDecommissionDecisionSchema>;

// Step 10 (retention purge-guard): the route layer requires
// evaluatePurgeEligibility to pass (decommissioned + past the archival
// retention window). Maker-checker (a required separate approver) was
// removed from purge by direct instruction. The actor is the authenticated
// principal; only the reason comes from the request, and it is audited.
export const ModelPurgeRequestSchema = z
  .object({
    reason: z.string().trim().min(10).max(2000)
  })
  .strict();
export type ModelPurgeRequest = z.infer<typeof ModelPurgeRequestSchema>;

export const GuardrailConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  stage: z.enum(["PRE", "POST"]),
  type: z.string(),
  status: z.enum(["ENABLED", "DISABLED"]),
  description: z.string().optional(),
  enforcementAction: z
    .enum(["ALLOW", "MASK", "BLOCK", "REFUSE", "REVIEW"])
    .optional(),
  severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
  safeguardCategories: z
    .array(
      z.enum([
        "CONTENT_FILTER",
        "DENIED_TOPICS",
        "WORD_FILTER",
        "SENSITIVE_INFORMATION",
        "CONTEXTUAL_GROUNDING",
        "AUTOMATED_REASONING",
        "PROMPT_ATTACK"
      ])
    )
    .optional(),
  thresholds: z
    .record(
      z.string(),
      z.enum(["OFF", "LOW", "MEDIUM", "HIGH", "BLOCK"])
    )
    .optional(),
  deniedTopics: z.array(z.string().min(1)).optional(),
  blockedTerms: z.array(z.string().min(1)).optional(),
  sensitiveInfoTypes: z
    .array(
      z.enum([
        "EMAIL",
        "PHONE",
        "ACCOUNT",
        "AADHAAR",
        "PAN",
        "PASSPORT",
        "API_KEY",
        "SECRET_MARKER",
        "CUSTOM_REGEX"
      ])
    )
    .optional(),
  groundingRequired: z.boolean().optional(),
  automatedReasoningRequired: z.boolean().optional(),
  promptAttackDetection: z.boolean().optional(),
  tokenizationEnabled: z.boolean().optional(),
  scope: z
    .object({
      tenantIds: z.array(z.string().min(1)).default([]),
      workspaceIds: z.array(z.string().min(1)).default([]),
      modelIds: z.array(z.string().min(1)).default([]),
      regions: z.array(RegionSchema).default([]),
      classificationCeiling: ClassificationSchema.optional()
    })
    .optional(),
  responseMessage: z.string().optional(),
  testPrompt: z.string().optional(),
  tags: z.array(z.string().min(1)).optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type GuardrailConfig = z.infer<typeof GuardrailConfigSchema>;

export const GuardrailCreateRequestSchema = OperationActionRequestSchema.extend({
  name: z.string().min(1),
  stage: z.enum(["PRE", "POST"]),
  type: z.string().min(1),
  status: z.enum(["ENABLED", "DISABLED"]).default("ENABLED"),
  description: z.string().optional(),
  enforcementAction: z
    .enum(["ALLOW", "MASK", "BLOCK", "REFUSE", "REVIEW"])
    .default("BLOCK"),
  severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("HIGH"),
  safeguardCategories: z
    .array(
      z.enum([
        "CONTENT_FILTER",
        "DENIED_TOPICS",
        "WORD_FILTER",
        "SENSITIVE_INFORMATION",
        "CONTEXTUAL_GROUNDING",
        "AUTOMATED_REASONING",
        "PROMPT_ATTACK"
      ])
    )
    .default([]),
  thresholds: z
    .record(
      z.string(),
      z.enum(["OFF", "LOW", "MEDIUM", "HIGH", "BLOCK"])
    )
    .default({}),
  deniedTopics: z.array(z.string().min(1)).default([]),
  blockedTerms: z.array(z.string().min(1)).default([]),
  sensitiveInfoTypes: z
    .array(
      z.enum([
        "EMAIL",
        "PHONE",
        "ACCOUNT",
        "AADHAAR",
        "PAN",
        "PASSPORT",
        "API_KEY",
        "SECRET_MARKER",
        "CUSTOM_REGEX"
      ])
    )
    .default([]),
  groundingRequired: z.boolean().default(false),
  automatedReasoningRequired: z.boolean().default(false),
  promptAttackDetection: z.boolean().default(false),
  tokenizationEnabled: z.boolean().default(false),
  scope: z
    .object({
      tenantIds: z.array(z.string().min(1)).default([]),
      workspaceIds: z.array(z.string().min(1)).default([]),
      modelIds: z.array(z.string().min(1)).default([]),
      regions: z.array(RegionSchema).default([]),
      classificationCeiling: ClassificationSchema.optional()
    })
    .default({}),
  responseMessage: z.string().optional(),
  testPrompt: z.string().optional(),
  tags: z.array(z.string().min(1)).default([])
});
export type GuardrailCreateRequest = z.infer<typeof GuardrailCreateRequestSchema>;

export const GuardrailMutationSchema = OperationActionRequestSchema.extend({
  action: z.enum(["toggle_status", "update_details"]),
  status: z.enum(["ENABLED", "DISABLED"]).optional(),
  name: z.string().optional(),
  stage: z.enum(["PRE", "POST"]).optional(),
  type: z.string().optional(),
  description: z.string().optional(),
  enforcementAction: z
    .enum(["ALLOW", "MASK", "BLOCK", "REFUSE", "REVIEW"])
    .optional(),
  severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
  safeguardCategories: z
    .array(
      z.enum([
        "CONTENT_FILTER",
        "DENIED_TOPICS",
        "WORD_FILTER",
        "SENSITIVE_INFORMATION",
        "CONTEXTUAL_GROUNDING",
        "AUTOMATED_REASONING",
        "PROMPT_ATTACK"
      ])
    )
    .optional(),
  thresholds: z
    .record(
      z.string(),
      z.enum(["OFF", "LOW", "MEDIUM", "HIGH", "BLOCK"])
    )
    .optional(),
  deniedTopics: z.array(z.string().min(1)).optional(),
  blockedTerms: z.array(z.string().min(1)).optional(),
  sensitiveInfoTypes: z
    .array(
      z.enum([
        "EMAIL",
        "PHONE",
        "ACCOUNT",
        "AADHAAR",
        "PAN",
        "PASSPORT",
        "API_KEY",
        "SECRET_MARKER",
        "CUSTOM_REGEX"
      ])
    )
    .optional(),
  groundingRequired: z.boolean().optional(),
  automatedReasoningRequired: z.boolean().optional(),
  promptAttackDetection: z.boolean().optional(),
  tokenizationEnabled: z.boolean().optional(),
  scope: z
    .object({
      tenantIds: z.array(z.string().min(1)).default([]),
      workspaceIds: z.array(z.string().min(1)).default([]),
      modelIds: z.array(z.string().min(1)).default([]),
      regions: z.array(RegionSchema).default([]),
      classificationCeiling: ClassificationSchema.optional()
    })
    .optional(),
  responseMessage: z.string().optional(),
  testPrompt: z.string().optional(),
  tags: z.array(z.string().min(1)).optional()
});
export type GuardrailMutation = z.infer<typeof GuardrailMutationSchema>;

export const SovereignPolicyConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  status: z.enum(["ENABLED", "DISABLED"]),
  defaultRegion: z.enum(["IN", "US", "EU"]),
  clearanceCeiling: z.enum(["CONFIDENTIAL", "SECRET", "TOP_SECRET"]),
  tenantIsolation: z.boolean(),
  workspaceEntitlement: z.boolean(),
  dataDomainIsolation: z.boolean(),
  roleBasedModelAccess: z.boolean(),
  updatedAt: z.string()
});
export type SovereignPolicyConfig = z.infer<typeof SovereignPolicyConfigSchema>;

export const SovereignPolicyMutationSchema = OperationActionRequestSchema.extend({
  defaultRegion: z.enum(["IN", "US", "EU"]),
  clearanceCeiling: z.enum(["CONFIDENTIAL", "SECRET", "TOP_SECRET"]),
  tenantIsolation: z.boolean(),
  workspaceEntitlement: z.boolean(),
  dataDomainIsolation: z.boolean(),
  roleBasedModelAccess: z.boolean()
});
export type SovereignPolicyMutation = z.infer<typeof SovereignPolicyMutationSchema>;

export const OperationsCatalogSchema = z.object({
  roles: z.array(PlatformRoleSchema).default([]),
  users: z.array(PlatformUserAccountSchema),
  applications: z.array(PlatformApplicationSchema),
  apiKeys: z.array(PlatformApiKeySchema),
  developerKeys: z.array(DeveloperApiKeySchema),
  llmProviderProfiles: z.array(LlmProviderProfileSchema).default([]),
  developerModelInstances: z.array(DeveloperModelInstanceSchema),
  developerApplicationUploads: z.array(DeveloperApplicationUploadSchema),
  readinessRemediations: z.array(ReadinessRemediationSchema).default([]),
  devopsRunChecks: z.array(DevopsRunCheckSchema).default([]),
  modelReleasePlans: z.array(ModelReleasePlanSchema).default([]),
  operationEvents: z.array(OperationAuditEventSchema),
  guardrails: z.array(GuardrailConfigSchema).default([]),
  policies: z.array(SovereignPolicyConfigSchema).default([])
});
export type OperationsCatalog = z.infer<typeof OperationsCatalogSchema>;

export const DeveloperPortalResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  generatedAt: z.string(),
  onboardingChecklist: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      status: z.enum(["complete", "pending", "blocked"])
    })
  ),
  apiCompatibility: z.array(
    z.object({
      endpoint: z.string(),
      status: z.enum(["supported", "partial", "planned"]),
      notes: z.string()
    })
  ),
  sdkSnippets: z.array(
    z.object({
      language: z.string(),
      packageName: z.string(),
      snippet: z.string()
    })
  ),
  developerKeys: z.array(DeveloperApiKeySchema),
  modelInstances: z.array(DeveloperModelInstanceSchema),
  applicationUploads: z.array(DeveloperApplicationUploadSchema),
  llmProviderProfiles: z.array(LlmProviderProfileSchema),
  recentEvents: z.array(OperationAuditEventSchema)
});
export type DeveloperPortalResponse = z.infer<
  typeof DeveloperPortalResponseSchema
>;

export const OperationsResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  operations: OperationsCatalogSchema,
  // A role change's sync to the identity provider: SYNCED (Keycloak updated),
  // NOT_CONFIGURED (no Keycloak admin login; the role can revert at the next
  // sign-in), NOT_LINKED (no Keycloak account recorded for the user).
  identityProviderSync: z.enum(["SYNCED", "NOT_CONFIGURED", "NOT_LINKED"]).optional(),
  issuedCredential: z
    .object({
      keyId: z.string(),
      keyPrefix: z.string(),
      rawKey: z.string(),
      issuedAt: z.string(),
      expiresAt: z.string().optional(),
      warning: z.string()
    })
    .optional(),
  // Set by the llm-provider create/edit/delete routes, which re-sync the
  // model catalog to the inference gateway on every mutation — see
  // ModelCatalogGatewaySyncResultSchema for why this can't just be assumed.
  gatewaySync: ModelCatalogGatewaySyncResultSchema.optional()
});
export type OperationsResponse = z.infer<typeof OperationsResponseSchema>;

export const AdminOverviewSchema = z.object({
  productName: z.literal("Federis AI"),
  generatedAt: z.string(),
  modelCatalog: ApprovedModelCatalogSchema,
  ingestionJobs: z.array(IngestionJobSchema),
  documentSources: z.array(DocumentSourceRegistrationSchema),
  integrations: z.array(PlatformIntegrationComponentSchema),
  aiFactoryStack: AiFactoryStackSchema,
  backupTargets: z.array(BackupTargetStatusSchema),
  drDrills: z.array(DisasterRecoveryDrillSchema),
  sloStatus: z.array(ServiceLevelObjectiveSchema),
  operations: OperationsCatalogSchema
});
export type AdminOverview = z.infer<typeof AdminOverviewSchema>;

export const ProductionReadinessGapPrioritySchema = z.enum([
  "P0",
  "P1",
  "P2",
  "P3"
]);
export type ProductionReadinessGapPriority = z.infer<
  typeof ProductionReadinessGapPrioritySchema
>;

export const ProductionReadinessGapSeveritySchema = z.enum([
  "CRITICAL",
  "HIGH",
  "MEDIUM",
  "LOW"
]);
export type ProductionReadinessGapSeverity = z.infer<
  typeof ProductionReadinessGapSeveritySchema
>;

export const ProductionReadinessGapStatusSchema = z.enum([
  "OPEN",
  "IN_PROGRESS",
  "BLOCKED",
  "RESOLVED"
]);
export type ProductionReadinessGapStatus = z.infer<
  typeof ProductionReadinessGapStatusSchema
>;

export const ProductionReadinessGapSchema = z.object({
  id: z.string(),
  domain: z.string(),
  title: z.string(),
  priority: ProductionReadinessGapPrioritySchema,
  severity: ProductionReadinessGapSeveritySchema,
  status: ProductionReadinessGapStatusSchema,
  owner: z.string(),
  phase: z.string(),
  summary: z.string(),
  currentGap: z.string(),
  requiredCapability: z.string(),
  uiRequirement: z.string(),
  evidence: z.array(z.string()),
  source: z.string()
});
export type ProductionReadinessGap = z.infer<
  typeof ProductionReadinessGapSchema
>;

export const ProductionReadinessGapResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  generatedAt: z.string(),
  summary: z.object({
    total: z.number().int().nonnegative(),
    open: z.number().int().nonnegative(),
    inProgress: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    critical: z.number().int().nonnegative(),
    p0: z.number().int().nonnegative()
  }),
  gaps: z.array(ProductionReadinessGapSchema)
});
export type ProductionReadinessGapResponse = z.infer<
  typeof ProductionReadinessGapResponseSchema
>;

export const GuardrailInterventionSchema = z.object({
  phase: GuardrailPhaseSchema,
  type: GuardrailInterventionTypeSchema,
  summary: z.string(),
  before: z.string().optional(),
  after: z.string().optional()
});
export type GuardrailIntervention = z.infer<typeof GuardrailInterventionSchema>;

export const PreGuardrailResultSchema = z.object({
  action: GuardrailActionSchema,
  sanitizedQuestion: z.string(),
  reasons: z.array(z.string()),
  interventions: z.array(GuardrailInterventionSchema)
});
export type PreGuardrailResult = z.infer<typeof PreGuardrailResultSchema>;

export const PostGuardrailResultSchema = z.object({
  action: GuardrailActionSchema,
  reasons: z.array(z.string()),
  interventions: z.array(GuardrailInterventionSchema),
  schemaValid: z.boolean(),
  unsupportedClaims: z.array(z.string()),
  unsafeClaims: z.array(z.string())
});
export type PostGuardrailResult = z.infer<typeof PostGuardrailResultSchema>;

export const GuardrailDecisionSchema = z.object({
  action: GuardrailActionSchema,
  reasons: z.array(z.string()),
  modifiedAnswer: z.string().optional(),
  evidenceCoverage: z.number().min(0).max(1),
  preProcessing: PreGuardrailResultSchema,
  postProcessing: PostGuardrailResultSchema
});
export type GuardrailDecision = z.infer<typeof GuardrailDecisionSchema>;

export const TokenUnmaskRequestSchema = z.object({
  token: z.string().min(8),
  purpose: z.string().min(10),
  changeRequestId: z.string().min(3),
  approvalId: z.string().min(3),
  approvedBy: z.string().min(3)
});
export type TokenUnmaskRequest = z.infer<typeof TokenUnmaskRequestSchema>;

export const TokenUnmaskResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  token: z.string(),
  label: z.string(),
  unmaskedValue: z.string(),
  requesterUserId: z.string(),
  approvedBy: z.string(),
  purpose: z.string(),
  changeRequestId: z.string(),
  approvalId: z.string(),
  revealedAt: z.string(),
  auditEventId: z.string()
});
export type TokenUnmaskResponse = z.infer<typeof TokenUnmaskResponseSchema>;

export const AuditEventSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  traceId: z.string(),
  sequence: z.number().int().nonnegative(),
  type: AuditEventTypeSchema,
  actorUserId: z.string(),
  /** The tenant this event belongs to — optional only for events recorded
   * before this field existed; every route recording a new event should
   * set it from the acting principal's tenantId. Enforced (not just an
   * optional filter) on GET /api/audit and /api/audit/export so one
   * tenant's AUDITOR/PLATFORM_ADMIN can never see another tenant's trail. */
  tenantId: z.string().optional(),
  occurredAt: z.string(),
  summary: z.string(),
  detail: z.record(z.unknown()),
  /** SPIFFE ID of the workload that produced this audit event (e.g. spiffe://federis.local/ns/federis-system/sa/federis-api). */
  workloadSpiffeId: z.string().optional(),
  /** Trust domain issuer for the workload identity (e.g. federis.local). */
  identityIssuer: z.string().optional(),
  integrity: z.object({
    algorithm: z.literal("sha256"),
    previousHash: z.string(),
    eventHash: z.string()
  })
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const ModelLifecycleStageEvidenceSchema = z.object({
  id: z.enum([
    "inventory",
    "risk_tiering",
    "validation",
    "oversight_approval",
    "commissioning",
    "monitoring",
    "change_management",
    "decommissioning",
    "archive_retention"
  ]),
  label: z.string(),
  status: z.enum(["PASS", "WATCH", "BLOCKED", "NOT_APPLICABLE"]),
  summary: z.string(),
  evidence: z.array(z.string()).default([]),
  regulationMapping: z.array(z.string()).default([])
});
export type ModelLifecycleStageEvidence = z.infer<typeof ModelLifecycleStageEvidenceSchema>;

export const ModelRegulatoryCoverageSchema = z.object({
  controlId: z.string(),
  area: z.string(),
  requirement: z.string(),
  evidenceStatus: z.enum(["PASS", "WATCH", "BLOCKED", "NOT_APPLICABLE"]),
  evidence: z.array(z.string()).default([])
});
export type ModelRegulatoryCoverage = z.infer<typeof ModelRegulatoryCoverageSchema>;

export const ModelLifecycleProofResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  generatedAt: z.string(),
  model: ApprovedModelRecordSchema,
  calculatedRiskTier: ModelRiskTierSchema,
  deploymentGate: z.object({
    eligible: z.boolean(),
    reasons: z.array(z.string()).default([])
  }),
  lifecycleStages: z.array(ModelLifecycleStageEvidenceSchema),
  regulatoryCoverage: z.array(ModelRegulatoryCoverageSchema).default([]),
  releasePlans: z.array(ModelReleasePlanSchema).default([]),
  approvalTrail: z.array(OperationAuditEventSchema).default([]),
  auditTrail: z.array(AuditEventSchema).default([]),
  archiveEvidence: z.object({
    lifecycleState: ModelLifecycleStateSchema,
    decommissionedAt: z.string().nullable(),
    retainUntil: z.string().nullable(),
    retentionYears: z.number().int().min(10),
    purgeAllowed: z.boolean(),
    archiveRef: z.string().nullable(),
    retainedAsBackupReference: z.boolean().default(false),
    backupReferenceEndedAt: z.string().nullable().default(null),
    legalHold: ModelLegalHoldSchema.nullable().default(null)
  }),
  proof: z.object({
    proofId: z.string(),
    requestId: z.string(),
    traceId: z.string(),
    eventHash: z.string().optional(),
    checklistPassed: z.boolean()
  })
});
export type ModelLifecycleProofResponse = z.infer<typeof ModelLifecycleProofResponseSchema>;

export const ExplainabilityRecordSchema = z.object({
  claimId: z.string(),
  claim: z.string(),
  supportLevel: SupportLevelSchema,
  supportingCitations: z.array(SourceCitationSchema),
  rationale: z.string(),
  confidence: z.number().min(0).max(1)
});
export type ExplainabilityRecord = z.infer<typeof ExplainabilityRecordSchema>;

export const HallucinationShieldDecisionSchema = z.object({
  action: HallucinationActionSchema,
  reasons: z.array(z.string()).min(1),
  overallConfidence: z.number().min(0).max(1),
  supportThreshold: z.number().min(0).max(1),
  unsupportedClaims: z.array(z.string()),
  explainability: z.array(ExplainabilityRecordSchema)
});
export type HallucinationShieldDecision = z.infer<
  typeof HallucinationShieldDecisionSchema
>;

export const ResponseTraceSchema = z.object({
  traceId: z.string(),
  requestId: z.string(),
  policyDecision: PolicyDecisionSchema,
  finalPolicyDecision: PolicyDecisionSchema,
  routingDecision: z.object({
    mode: z.enum(["PINNED", "AUTO"]),
    requestedModel: z.string(),
    selectedModel: z.string(),
    complexity: z.enum(["SIMPLE", "MEDIUM", "COMPLEX", "EXPERT"]),
    reason: z.string(),
    candidateModels: z.array(z.string())
  }),
  tokenBudgetDecision: z.object({
    outcome: z.enum(["RESERVED", "DENIED", "NOT_ENFORCED"]),
    tenantId: z.string(),
    department: z.string(),
    estimatedTokens: z.number().int().nonnegative(),
    budgetTokens: z.number().int().nonnegative().nullable(),
    consumedTokens: z.number().int().nonnegative().nullable(),
    reservationId: z.string().optional(),
    reason: z.string()
  }),
  approvalDecision: z.object({
    outcome: z.enum(["NOT_REQUIRED", "APPROVED", "DENIED"]),
    releaseMode: z.enum(["INTERNAL", "CUSTOMER_FACING", "REGULATED_ACTION"]),
    approvalId: z.string().optional(),
    approverUserId: z.string().optional(),
    reason: z.string()
  }),
  sovereigntyDecision: SovereigntyDecisionSchema,
  retrieval: RetrievalResultSchema,
  inference: InferenceResultSchema,
  guardrail: GuardrailDecisionSchema,
  hallucinationShield: HallucinationShieldDecisionSchema,
  explainability: z.array(ExplainabilityRecordSchema),
  automationBiasCheck: z
    .object({
      requiresHumanReview: z.boolean(),
      confidenceScore: z.number(),
      threshold: z.number(),
      reason: z.string()
    })
    .nullable()
    .optional()
    .default(null),
  // RBI MRMF §§60-61: the answer was held for a human reviewer (finalStatus
  // HELD_FOR_REVIEW); the requester receives it once the review approves it.
  reviewHold: z
    .object({
      reviewCaseId: z.string(),
      reason: z.string(),
      dueAt: z.string()
    })
    .optional()
});
export type ResponseTrace = z.infer<typeof ResponseTraceSchema>;

export const QueryResponseSchema = z.object({
  requestId: z.string(),
  traceId: z.string(),
  finalStatus: z.enum(["ANSWERED", "DENIED", "REFUSED", "HELD_FOR_REVIEW"]),
  finalAnswer: z.string(),
  trace: ResponseTraceSchema,
  auditEvents: z.array(AuditEventSchema)
});
export type QueryResponse = z.infer<typeof QueryResponseSchema>;

export const InferenceProviderDescriptorSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum([
    "mock",
    "simulated_local",
    "vllm_compatible",
    "external_openai_compatible",
    "inference_gateway"
  ]),
  resilience: z.object({
    retries: z.number().int().nonnegative(),
    timeoutMs: z.number().int().positive(),
    circuitBreakerThreshold: z.number().int().positive()
  })
});
export type InferenceProviderDescriptor = z.infer<
  typeof InferenceProviderDescriptorSchema
>;

export const RetrievalFabricSummarySchema = z.object({
  indexedDocuments: z.number().int().nonnegative(),
  supportedRegions: z.array(RegionSchema),
  searchableFields: z.array(z.string()),
  rankingMode: z.string()
});
export type RetrievalFabricSummary = z.infer<
  typeof RetrievalFabricSummarySchema
>;

export const MetricsSnapshotSchema = z.object({
  productName: z.literal("Federis AI"),
  counters: z.record(z.number()),
  // Last-observed value per metric name only — kept for backward
  // compatibility with existing dashboards/consumers. Concurrent requests
  // recording the same metric name overwrite each other here; use
  // timingSamples below for a per-request-attributable, percentile-capable
  // view of the same data.
  timingsMs: z.record(z.number()),
  // Recent per-request timing samples per metric name, newest last, capped
  // per metric so this stays bounded. Optional/defaulted so existing
  // snapshot consumers that don't know about it are unaffected.
  timingSamples: z
    .record(
      z.array(
        z.object({
          durationMs: z.number(),
          requestId: z.string().optional(),
          recordedAt: z.string()
        })
      )
    )
    .default({}),
  circuitState: z.record(z.string()),
  gauges: z.record(z.number()).default({}),
  generatedAt: z.string()
});
export type MetricsSnapshot = z.infer<typeof MetricsSnapshotSchema>;

export const ControlPlaneAnalyticsRangeSchema = z.enum(["24h", "7d", "30d", "90d"]);
export const ControlPlaneAnalyticsBucketSchema = z.enum(["hour", "day", "week"]);
export const ControlPlaneAnalyticsGroupSchema = z.enum(["department", "user"]);

export const ControlPlaneAnalyticsQuerySchema = z.object({
  range: ControlPlaneAnalyticsRangeSchema.default("30d"),
  bucket: ControlPlaneAnalyticsBucketSchema.default("day"),
  groupBy: ControlPlaneAnalyticsGroupSchema.default("department"),
  // An explicit window (ISO timestamps) — "today", "yesterday", "this
  // month", a custom range — instead of the rolling `range`.
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional()
});
export type ControlPlaneAnalyticsQuery = z.infer<typeof ControlPlaneAnalyticsQuerySchema>;

const ControlPlaneUsageValuesSchema = z.object({
  requests: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative(),
  reportedTokens: z.number().int().nonnegative(),
  estimatedGpuSeconds: z.number().nonnegative(),
  reportedGpuSeconds: z.number().nonnegative(),
  policyViolations: z.number().int().nonnegative(),
  guardrailInterventions: z.number().int().nonnegative(),
  // Prompt / completion split of the tokens above (reported by the engine
  // where it reports usage, estimated otherwise).
  promptTokens: z.number().int().nonnegative().default(0),
  completionTokens: z.number().int().nonnegative().default(0),
  // GPU time x the department's configured cost rate per GPU hour; 0 where
  // no rate applies (external APIs, departments without a rate).
  costINR: z.number().nonnegative().default(0)
});

export const ControlPlaneAnalyticsSeriesPointSchema = ControlPlaneUsageValuesSchema.extend({
  bucketStart: z.string()
});

export const ControlPlaneAnalyticsBreakdownSchema = ControlPlaneUsageValuesSchema.extend({
  key: z.string(),
  label: z.string(),
  department: z.string(),
  userId: z.string().optional(),
  // The user's name from the directory (groupBy "user").
  displayName: z.string().optional(),
  // Tokens in the same-length window before this one (for the trend).
  previousTokens: z.number().int().nonnegative().default(0),
  // The model used most, and the latest request in the window.
  topModel: z.string().optional(),
  lastActiveAt: z.string().optional()
});

// Usage per model in the window, from the audit trail, with the catalog's
// view of the model.
export const ControlPlaneModelUsageSchema = ControlPlaneUsageValuesSchema.extend({
  modelId: z.string(),
  displayName: z.string(),
  runtimeTarget: z.string(),
  lifecycleState: z.string().optional(),
  status: z.string().optional(),
  avgLatencyMs: z.number().nonnegative()
});

// A department's usage against its configured budgets and cost rate
// (federis_departments).
export const ControlPlaneDepartmentCostSchema = ControlPlaneUsageValuesSchema.extend({
  department: z.string(),
  code: z.string().optional(),
  costCenter: z.string().optional(),
  owner: z.string().optional(),
  tokenBudgetMonthly: z.number().nonnegative().optional(),
  gpuHoursBudgetMonthly: z.number().nonnegative().optional(),
  costRatePerGpuHourINR: z.number().nonnegative().optional(),
  users: z.number().int().nonnegative()
});

export const ControlPlaneAnalyticsActivitySchema = z.object({
  key: z.string(),
  label: z.string(),
  requests: z.number().int().nonnegative(),
  successfulRequests: z.number().int().nonnegative(),
  failedRequests: z.number().int().nonnegative()
});

export const ControlPlaneControlIncidentSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  traceId: z.string(),
  occurredAt: z.string(),
  userId: z.string(),
  department: z.string(),
  kind: z.enum(["policy", "guardrail"]),
  outcome: z.string(),
  summary: z.string()
});

export const ControlPlaneAnalyticsResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  generatedAt: z.string(),
  source: z.literal("audit-vault"),
  window: z.object({
    range: ControlPlaneAnalyticsRangeSchema,
    bucket: ControlPlaneAnalyticsBucketSchema,
    groupBy: ControlPlaneAnalyticsGroupSchema,
    from: z.string(),
    to: z.string()
  }),
  measurement: z.object({
    tokens: z.enum(["reported", "estimated", "mixed", "unavailable"]),
    gpu: z.enum(["reported", "estimated", "mixed", "unavailable"]),
    note: z.string()
  }),
  totals: ControlPlaneUsageValuesSchema,
  series: z.array(ControlPlaneAnalyticsSeriesPointSchema),
  breakdown: z.array(ControlPlaneAnalyticsBreakdownSchema),
  activity: z.object({
    auditedOperations: z.number().int().nonnegative(),
    governedAiRequests: z.number().int().nonnegative(),
    channels: z.array(ControlPlaneAnalyticsActivitySchema),
    features: z.array(ControlPlaneAnalyticsActivitySchema)
  }).default({ auditedOperations: 0, governedAiRequests: 0, channels: [], features: [] }),
  controlOutcomes: z.object({
    policy: z.record(z.number().int().nonnegative()),
    guardrail: z.record(z.number().int().nonnegative())
  }),
  recentIncidents: z.array(ControlPlaneControlIncidentSchema),
  // The same-length window before this one, for growth.
  previousWindow: z
    .object({ requests: z.number().int().nonnegative(), tokens: z.number().int().nonnegative(), activeKeys: z.number().int().nonnegative() })
    .default({ requests: 0, tokens: 0, activeKeys: 0 }),
  models: z.array(ControlPlaneModelUsageSchema).default([]),
  departments: z.array(ControlPlaneDepartmentCostSchema).default([]),
  cost: z
    .object({
      method: z.string(),
      // Requests with GPU time and a department rate, vs. those with no rate to apply.
      ratedRequests: z.number().int().nonnegative(),
      unratedRequests: z.number().int().nonnegative()
    })
    .default({ method: "", ratedRequests: 0, unratedRequests: 0 }),
  // Response time of the window's governed AI requests (request received to
  // response delivered), from the audit trail.
  latency: z
    .object({
      samples: z.number().int().nonnegative(),
      p50Ms: z.number().nonnegative(),
      p95Ms: z.number().nonnegative()
    })
    .default({ samples: 0, p50Ms: 0, p95Ms: 0 }),
  auditIntegrity: z.object({
    verified: z.boolean(),
    chainHeadHash: z.string(),
    eventCount: z.number().int().nonnegative()
  })
});
export type ControlPlaneAnalyticsResponse = z.infer<typeof ControlPlaneAnalyticsResponseSchema>;
export type ControlPlaneModelUsage = z.infer<typeof ControlPlaneModelUsageSchema>;
export type ControlPlaneDepartmentCost = z.infer<typeof ControlPlaneDepartmentCostSchema>;

// Observability for the analytics page: where telemetry goes, recent
// request traces from the audit trail, and the metrics the platform exports.
export const ObservabilityExporterSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.enum(["PROMETHEUS", "OTLP_HTTP"]),
  endpoint: z.string(),
  status: z.enum(["HEALTHY", "DEGRADED", "DOWN", "DISABLED"]),
  detail: z.string()
});
export const ObservabilityTraceSchema = z.object({
  traceId: z.string(),
  requestId: z.string(),
  operation: z.string(),
  service: z.string(),
  startedAt: z.string(),
  durationMs: z.number().nonnegative(),
  spanCount: z.number().int().nonnegative(),
  status: z.enum(["OK", "ERROR", "UNSET"]),
  statusCode: z.number().int().optional(),
  actorUserId: z.string()
});
export const ObservabilityMetricSchema = z.object({
  name: z.string(),
  type: z.enum(["counter", "gauge", "summary"]),
  value: z.number(),
  labels: z.array(z.string())
});
export const ObservabilityOverviewSchema = z.object({
  productName: z.literal("Federis AI"),
  generatedAt: z.string(),
  exporters: z.array(ObservabilityExporterSchema),
  traces: z.array(ObservabilityTraceSchema),
  metrics: z.array(ObservabilityMetricSchema)
});
export type ObservabilityOverview = z.infer<typeof ObservabilityOverviewSchema>;

export const AuditEventFiltersSchema = z.object({
  requestId: z.string().optional(),
  traceId: z.string().optional(),
  userId: z.string().optional(),
  policyOutcome: z.string().optional(),
  region: z.string().optional(),
  interventionType: z.string().optional(),
  tenantId: z.string().optional(),
  /** Only events of this type. */
  eventType: z.string().optional(),
  /** Only events at or after this time (ISO 8601). */
  from: z.string().datetime({ offset: true }).optional(),
  /** Only events at or before this time (ISO 8601). */
  to: z.string().datetime({ offset: true }).optional(),
  /** Only events whose actor id contains this text, ignoring case. */
  actorContains: z.string().optional()
});
export type AuditEventFilters = z.infer<typeof AuditEventFiltersSchema>;

export const ObservabilityCorrelationLinkSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["trace", "logs", "metrics"]),
  url: z.string().url().optional(),
  query: z.string().optional()
});
export type ObservabilityCorrelationLink = z.infer<
  typeof ObservabilityCorrelationLinkSchema
>;

export const ObservabilityCorrelationSchema = z.object({
  mode: z.enum(["disabled", "configured"]),
  traceSearchEnabled: z.boolean(),
  logSearchEnabled: z.boolean(),
  metricsSearchEnabled: z.boolean(),
  llmTraceExportEnabled: z.boolean(),
  logIndex: z.string().optional(),
  links: z.array(ObservabilityCorrelationLinkSchema)
});
export type ObservabilityCorrelation = z.infer<
  typeof ObservabilityCorrelationSchema
>;

export const AuditLogResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  filters: AuditEventFiltersSchema,
  verification: z.object({
    verified: z.boolean(),
    chainHeadHash: z.string(),
    eventCount: z.number().int().nonnegative()
  }),
  correlation: ObservabilityCorrelationSchema,
  // `events` is just the requested page (see limit/offset below) — GET
  // /api/audit paginates server-side so the client never has to download
  // the entire trail to show a page of it. `total` is the count of every
  // event matching the filters (across all event types — pagination never
  // narrows by type), letting the UI compute total pages without ever
  // fetching more than one page's worth of events. All three are optional
  // so callers that don't paginate (export, mock fixtures) still validate.
  events: z.array(AuditEventSchema),
  total: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
  /** Every event type the caller can see, sorted, whatever the filters are. */
  eventTypes: z.array(z.string()).optional()
});
export type AuditLogResponse = z.infer<typeof AuditLogResponseSchema>;

export const AuditExportQuerySchema = AuditEventFiltersSchema.extend({
  format: z.enum(["json", "ndjson"]).default("json")
});
export type AuditExportQuery = z.infer<typeof AuditExportQuerySchema>;

export const AuditExportResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  exportId: z.string(),
  exportedAt: z.string(),
  format: z.enum(["json", "ndjson"]),
  fileName: z.string(),
  contentType: z.string(),
  filters: AuditEventFiltersSchema,
  verification: z.object({
    verified: z.boolean(),
    chainHeadHash: z.string(),
    eventCount: z.number().int().nonnegative()
  }),
  correlation: ObservabilityCorrelationSchema,
  payload: z.string()
});
export type AuditExportResponse = z.infer<typeof AuditExportResponseSchema>;

export const BootstrapResponseSchema = z.object({
  productName: z.literal("Federis AI"),
  users: z.array(UserSchema),
  documents: z.array(DocumentRecordSchema),
  policies: z.array(PolicyRecordSchema),
  models: z.array(z.string()),
  providers: z.array(InferenceProviderDescriptorSchema),
  retrievalFabric: RetrievalFabricSummarySchema
});
export type BootstrapResponse = z.infer<typeof BootstrapResponseSchema>;

export const DashboardHealthStatusSchema = z.enum([
  "HEALTHY",
  "DEGRADED",
  "ATTENTION"
]);
export type DashboardHealthStatus = z.infer<typeof DashboardHealthStatusSchema>;

export const DashboardAlertSeveritySchema = z.enum([
  "INFO",
  "WARNING",
  "CRITICAL"
]);
export type DashboardAlertSeverity = z.infer<
  typeof DashboardAlertSeveritySchema
>;

export const ControlCenterAlertSchema = z.object({
  id: z.string(),
  severity: DashboardAlertSeveritySchema,
  summary: z.string()
});
export type ControlCenterAlert = z.infer<typeof ControlCenterAlertSchema>;

export const CountBreakdownItemSchema = z.object({
  label: z.string(),
  count: z.number().int().nonnegative()
});
export type CountBreakdownItem = z.infer<typeof CountBreakdownItemSchema>;

export const RegionCoverageSummarySchema = z.object({
  region: RegionSchema,
  documentCount: z.number().int().nonnegative(),
  operatorCount: z.number().int().nonnegative()
});
export type RegionCoverageSummary = z.infer<typeof RegionCoverageSummarySchema>;

export const ProviderRuntimeStatusSchema =
  InferenceProviderDescriptorSchema.extend({
    state: z.string(),
    degraded: z.boolean()
  });
export type ProviderRuntimeStatus = z.infer<typeof ProviderRuntimeStatusSchema>;

export const ProductionIntegrationStatusSchema = z.object({
  authMode: z.enum(["disabled", "keycloak"]),
  policyEngineMode: z.enum(["local", "opa"]),
  llmObservabilityMode: z.enum(["disabled", "otlp"]),
  secretProviderMode: z.enum(["direct", "mounted"]),
  workloadIdentityMode: z.enum(["disabled", "spiffe"]),
  workloadIdentityDocumentSource: z.enum([
    "absent",
    "config",
    "file",
    "workload-api"
  ]),
  serviceMtlsMode: z.enum(["disabled", "permissive", "strict"]),
  serviceMtlsBundleSource: z.enum(["absent", "mounted"]),
  meshAuthorizationPolicyMode: z.enum([
    "disabled",
    "namespace",
    "identity-bound"
  ]),
  auditSigningKeySource: z.enum(["absent", "inline", "mounted"]),
  runtimeStatus: RuntimeOperationalStatusSchema,
  runtimeStatusReasons: z.array(z.string()),
  workloadSpiffeId: z.string().optional(),
  workloadTrustDomain: z.string().optional(),
  spireWorkloadApiSocketPath: z.string().optional(),
  spireWorkloadApiSocketAvailable: z.boolean(),
  spireWorkloadApiSvidLifecycleVerified: z.boolean(),
  spireWorkloadApiSvidRotationStatus: z.enum([
    "absent",
    "valid",
    "expiring",
    "expired",
    "unparseable"
  ]),
  authEnforced: z.boolean(),
  externalPolicyRuntime: z.boolean(),
  llmTraceExportEnabled: z.boolean(),
  productionSecretsConstrained: z.boolean(),
  serviceTrustReady: z.boolean(),
  configuredForProduction: z.boolean()
});
export type ProductionIntegrationStatus = z.infer<
  typeof ProductionIntegrationStatusSchema
>;

export const ServiceTrustPostureSchema = z.object({
  status: RuntimeOperationalStatusSchema,
  workloadIdentityMode: z.enum(["disabled", "spiffe"]),
  workloadIdentityDocumentSource: z.enum([
    "absent",
    "config",
    "file",
    "workload-api"
  ]),
  serviceMtlsMode: z.enum(["disabled", "permissive", "strict"]),
  serviceMtlsBundleSource: z.enum(["absent", "mounted"]),
  meshAuthorizationPolicyMode: z.enum([
    "disabled",
    "namespace",
    "identity-bound"
  ]),
  spiffeId: z.string().optional(),
  trustDomain: z.string().optional(),
  workloadApiSocketPath: z.string().optional(),
  workloadApiSocketAvailable: z.boolean(),
  workloadApiSvidLifecycleVerified: z.boolean(),
  workloadApiSvidRotationStatus: z.enum([
    "absent",
    "valid",
    "expiring",
    "expired",
    "unparseable"
  ]),
  identityConfigured: z.boolean(),
  mtlsConfigured: z.boolean(),
  identityBoundAuthorization: z.boolean(),
  liveCertificateVerified: z.boolean(),
  certificate: z.object({
    present: z.boolean(),
    parseable: z.boolean(),
    subject: z.string().optional(),
    issuer: z.string().optional(),
    validFrom: z.string().optional(),
    validTo: z.string().optional(),
    ageSeconds: z.number().int().nonnegative().optional(),
    expiresInSeconds: z.number().int().optional(),
    spiffeUris: z.array(z.string()),
    matchesConfiguredIdentity: z.boolean(),
    rotationStatus: z.enum([
      "absent",
      "valid",
      "expiring",
      "expired",
      "unparseable"
    ])
  }),
  reasons: z.array(z.string())
});
export type ServiceTrustPosture = z.infer<typeof ServiceTrustPostureSchema>;

export const DeploymentProfileSchema = z.enum([
  "local-demo",
  "air-gapped",
  "on-prem",
  "private-cloud"
]);
export type DeploymentProfile = z.infer<typeof DeploymentProfileSchema>;

export const ClaimReadinessStatusSchema = z.enum([
  "READY",
  "PARTIAL",
  "PLANNED"
]);
export type ClaimReadinessStatus = z.infer<typeof ClaimReadinessStatusSchema>;

export const ClaimReadinessItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: ClaimReadinessStatusSchema,
  summary: z.string(),
  evidence: z.array(z.string()),
  gaps: z.array(z.string())
});
export type ClaimReadinessItem = z.infer<typeof ClaimReadinessItemSchema>;

export const DeploymentPostureSchema = z.object({
  profile: DeploymentProfileSchema,
  privateNetworkOnly: z.boolean(),
  sovereignReady: z.boolean()
});
export type DeploymentPosture = z.infer<typeof DeploymentPostureSchema>;

export const AuditVaultModeSchema = z.enum(["memory", "filesystem"]);
export type AuditVaultMode = z.infer<typeof AuditVaultModeSchema>;

export const AuditVaultAnchorTypeSchema = z.enum(["none", "manifest"]);
export type AuditVaultAnchorType = z.infer<typeof AuditVaultAnchorTypeSchema>;

export const AuditAnchorSignatureModeSchema = z.enum([
  "disabled",
  "hmac-sha256"
]);
export type AuditAnchorSignatureMode = z.infer<
  typeof AuditAnchorSignatureModeSchema
>;

export const AuditAnchorMirrorModeSchema = z.enum(["disabled", "file"]);
export type AuditAnchorMirrorMode = z.infer<typeof AuditAnchorMirrorModeSchema>;

export const AuditVaultPostureSchema = z.object({
  mode: AuditVaultModeSchema,
  durable: z.boolean(),
  appendOnly: z.boolean(),
  anchored: z.boolean(),
  anchorType: AuditVaultAnchorTypeSchema,
  signatureMode: AuditAnchorSignatureModeSchema,
  signed: z.boolean(),
  mirrorMode: AuditAnchorMirrorModeSchema,
  mirrored: z.boolean(),
  mirroredAnchorCount: z.number().int().nonnegative(),
  anchorCount: z.number().int().nonnegative(),
  storagePath: z.string().optional(),
  mirrorPath: z.string().optional(),
  lastAnchorAt: z.string().optional()
});
export type AuditVaultPosture = z.infer<typeof AuditVaultPostureSchema>;

export const RecentAuditEventSummarySchema = AuditEventSchema.pick({
  id: true,
  requestId: true,
  traceId: true,
  type: true,
  summary: true,
  occurredAt: true
});
export type RecentAuditEventSummary = z.infer<
  typeof RecentAuditEventSummarySchema
>;

export const ControlCenterSnapshotSchema = z.object({
  productName: z.literal("Federis AI"),
  generatedAt: z.string(),
  posture: z.object({
    overallStatus: DashboardHealthStatusSchema,
    secureBootstrap: z.boolean(),
    retrievalReady: z.boolean(),
    providersReady: z.boolean(),
    auditIntegrityVerified: z.boolean(),
    chainHeadHash: z.string(),
    activeAlerts: z.array(ControlCenterAlertSchema)
  }),
  operations: z.object({
    requestsTotal: z.number().int().nonnegative(),
    answeredTotal: z.number().int().nonnegative(),
    deniedTotal: z.number().int().nonnegative(),
    refusedTotal: z.number().int().nonnegative(),
    guardrailInterventionsTotal: z.number().int().nonnegative(),
    auditEventsTotal: z.number().int().nonnegative(),
    rateLimitRejectionsTotal: z.number().int().nonnegative()
  }),
  performance: z.object({
    timingsMs: z.record(z.number()),
    slowestStage: z
      .object({
        name: z.string(),
        durationMs: z.number()
      })
      .nullable()
  }),
  deployment: DeploymentPostureSchema,
  auditVault: AuditVaultPostureSchema,
  observability: ObservabilityCorrelationSchema,
  serviceTrust: ServiceTrustPostureSchema,
  integrations: ProductionIntegrationStatusSchema,
  claimReadiness: z.array(ClaimReadinessItemSchema),
  // The platform's own inference lanes (the gateway adapter) and their
  // circuit-breaker state.
  providers: z.array(ProviderRuntimeStatusSchema),
  // The inference providers an administrator registered (Inference
  // Providers page): engines (vLLM, Triton, Ollama) and external APIs, with
  // their measured status and how many models each serves.
  registeredProviders: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        type: z.string(),
        status: z.string(),
        modelCount: z.number().int().nonnegative()
      })
    )
    .default([]),
  regionalCoverage: z.array(RegionCoverageSummarySchema),
  classificationCoverage: z.array(CountBreakdownItemSchema),
  userRoleCoverage: z.array(CountBreakdownItemSchema),
  policySeverityCoverage: z.array(CountBreakdownItemSchema),
  modelCoverage: z.array(CountBreakdownItemSchema),
  recentAuditEvents: z.array(RecentAuditEventSummarySchema)
});
export type ControlCenterSnapshot = z.infer<typeof ControlCenterSnapshotSchema>;

export const WorkflowLifecycleStatusSchema = z.enum([
  "DRAFT",
  "VALIDATED",
  "APPROVED",
  "DEPLOYED",
  "RETIRED"
]);
export type WorkflowLifecycleStatus = z.infer<typeof WorkflowLifecycleStatusSchema>;

export const AgentWorkflowNodeSchema = z.object({
  id: z.string(),
  title: z.string(),
  type: z.string(),
  status: z.string(),
  position: z.object({ x: z.number(), y: z.number() }),
  description: z.string(),
  config: z.record(z.unknown()).default({})
});

export const AgentWorkflowEdgeSchema = z.object({
  from: z.string(),
  to: z.string()
});

export const ApprovalEvidenceSchema = z.object({
  action: z.string(),
  actorId: z.string(),
  approver: z.string().optional(),
  reason: z.string(),
  decidedAt: z.string()
});
export type ApprovalEvidence = z.infer<typeof ApprovalEvidenceSchema>;

export const AgentWorkflowSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.number(),
  tenant: z.string().min(1).default("tenant_federis_internal"),
  workspace: z.string().min(1).default("workspace_mission_ops"),
  lifecycleStatus: WorkflowLifecycleStatusSchema,
  trigger: z.string(),
  dataDomains: z.array(z.string()),
  connector: z.string(),
  retrievalPolicy: z.string(),
  guardrailPolicy: z.string(),
  modelRoute: z.string(),
  approver: z.string(),
  auditExport: z.string(),
  sla: z.string(),
  purpose: z.string().min(1).default("Governed workflow execution"),
  consentBasis: z.string().min(1).default("approved_internal_use"),
  riskTier: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("HIGH"),
  ownerDepartment: z.string().min(1).default("AI Governance"),
  retention: z.string().min(1).default("7 Years"),
  classification: ClassificationSchema.default("CONFIDENTIAL"),
  mrmEvidence: z.array(z.string().min(1)).default([]),
  nodes: z.array(AgentWorkflowNodeSchema),
  edges: z.array(AgentWorkflowEdgeSchema),
  approvalHistory: z.array(ApprovalEvidenceSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type AgentWorkflow = z.infer<typeof AgentWorkflowSchema>;

export const WorkflowPromotionRequestSchema = z.object({
  action: z.enum(["validate", "approve", "deploy", "retire"]),
  actorId: z.string().min(2),
  reason: z.string().min(5),
  approver: z.string().min(2).optional()
});
export type WorkflowPromotionRequest = z.infer<typeof WorkflowPromotionRequestSchema>;

export const DataConnectorTypeSchema = z.enum([
  "document_store",
  "ticketing_case",
  "core_banking",
  "aml",
  "policy_repo",
  "data_warehouse",
  "geospatial",
  "isr_radar",
  "partner_intel",
  "incident_management",
  "helpline_case",
  "emergency_resource",
  "public_source_monitor"
]);
export type DataConnectorType = z.infer<typeof DataConnectorTypeSchema>;

export const DataConnectorSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: DataConnectorTypeSchema,
  config: z.record(z.unknown()),
  // EXPIRED is set by the automatic retention-purge job (see
  // purgeExpiredConnectors) when retentionDays elapses — a governance-state
  // transition on the catalog record, not a deletion, so the maker-checker
  // approval history is preserved for audit.
  status: z.enum(["ACTIVE", "INACTIVE", "DEGRADED", "EXPIRED"]),
  approvalStatus: z.enum(["PENDING", "APPROVED", "REJECTED"]),
  registeredBy: z.string(),
  registeredAt: z.string(),
  lastFreshnessCheck: z.string(),
  tenant: z.string(),
  // Optional, same "unset = global" retrieval semantics document sources
  // have for workspaceId/dataDomainId (see DocumentSourceRegistrationSchema
  // above) — a connector registered with no workspace, no dataDomain, and
  // no department is groundable by any authenticated user of its tenant.
  // Previously defaulted to "workspace_mission_ops", which meant a
  // connector could never actually be tenant-global.
  workspace: z.string().min(1).optional(),
  dataDomain: z.string().min(1).optional(),
  // Optional — mirrors DocumentSourceRegistrationSchema.department. Data
  // connectors never had this field at all before; when set it becomes a
  // real allowedDepartments ACL on synced documents (see connector-sync.ts).
  department: z.string().min(1).optional(),
  purpose: z.string(),
  // Human-readable label (e.g. "7 Years") shown in the UI — retentionDays
  // below is the actual value the purge job enforces. Kept alongside
  // retentionDays (not derived from it) since older records predate the
  // structured field and only have this string.
  retention: z.string(),
  // Undefined/absent means indefinite (never expires). Computed from the
  // registration form's TTL selection the same way document sources'
  // retentionDays is (see retentionDaysFor in ConfigPages.tsx).
  retentionDays: z.number().int().positive().optional(),
  sourceOwner: z.string(),
  approvalHistory: z.array(ApprovalEvidenceSchema).optional(),
  // Set by the real sync pipeline (connector-sync.ts) — absent means this
  // connector has never actually pulled data into the retrieval index,
  // regardless of how long it's been registered/approved.
  lastSyncedAt: z.string().optional(),
  lastSyncResult: z
    .object({
      success: z.boolean(),
      message: z.string(),
      recordsIndexed: z.number().int().nonnegative()
    })
    .optional()
});
export type DataConnector = z.infer<typeof DataConnectorSchema>;

export const DataConnectorCreateRequestSchema = z.object({
  name: z.string().min(3),
  type: DataConnectorTypeSchema,
  config: z.record(z.unknown()).default({}),
  tenant: z.string().min(2),
  workspace: z.string().min(2).optional(),
  dataDomain: z.string().min(2).optional(),
  department: z.string().min(1).optional(),
  purpose: z.string().min(5),
  retention: z.string().min(2),
  retentionDays: z.number().int().positive().optional(),
  sourceOwner: z.string().min(2),
  registeredBy: z.string().min(2)
});
export type DataConnectorCreateRequest = z.infer<typeof DataConnectorCreateRequestSchema>;

export const DataConnectorApprovalRequestSchema = z.object({
  approved: z.boolean(),
  actorId: z.string().min(2),
  reason: z.string().min(5)
});
export type DataConnectorApprovalRequest = z.infer<typeof DataConnectorApprovalRequestSchema>;

// ── Governed Prompt Template Registry ────────────────────────────────────────

export const PromptTemplateCategorySchema = z.enum([
  "CREDIT", "COMPLIANCE", "TREASURY", "OPERATIONS", "REGULATORY_FILING", "RISK"
]);
export type PromptTemplateCategory = z.infer<typeof PromptTemplateCategorySchema>;

export const PromptTemplateStatusSchema = z.enum([
  "DRAFT", "PENDING_APPROVAL", "APPROVED", "DEPRECATED"
]);
export type PromptTemplateStatus = z.infer<typeof PromptTemplateStatusSchema>;

export const PromptTemplateVariableSchema = z.object({
  name: z.string().min(1).max(50),
  type: z.enum(["string", "number", "date"]),
  required: z.boolean().default(true),
  description: z.string().max(200).optional()
});

export const PromptTemplateSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(200),
  category: PromptTemplateCategorySchema,
  systemPrompt: z.string().max(4000),
  userPromptTemplate: z.string().max(2000),
  variables: z.array(PromptTemplateVariableSchema).default([]),
  allowedModels: z.array(z.string()).default([]),
  minClearance: z.enum(["PUBLIC", "CONFIDENTIAL", "SECRET", "TOP_SECRET"]).default("CONFIDENTIAL"),
  approvedBy: z.string().nullable().default(null),
  approvedAt: z.string().datetime().nullable().default(null),
  status: PromptTemplateStatusSchema.default("DRAFT"),
  version: z.number().int().positive().default(1),
  usageCount: z.number().int().nonnegative().default(0),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type PromptTemplate = z.infer<typeof PromptTemplateSchema>;

// ── DPDP Act 2023 Consent Management ─────────────────────────────────────────

export const ConsentPurposeSchema = z.enum([
  "LOAN_ORIGINATION",
  "CREDIT_ASSESSMENT",
  "KYC_VERIFICATION",
  "FRAUD_DETECTION",
  "CUSTOMER_SUPPORT",
  "MARKETING",
  "ANALYTICS",
  "REGULATORY_COMPLIANCE",
  "INTERNAL_OPERATIONS"
]);
export type ConsentPurpose = z.infer<typeof ConsentPurposeSchema>;

export const ConsentStatusSchema = z.enum(["ACTIVE", "WITHDRAWN", "EXPIRED"]);
export type ConsentStatus = z.infer<typeof ConsentStatusSchema>;

export const ConsentRecordSchema = z.object({
  consentId: z.string(),
  customerId: z.string(),
  tenantId: z.string(),
  purposes: z.array(ConsentPurposeSchema),
  grantedAt: z.string().datetime(),
  expiresAt: z.string().datetime().nullable(),
  withdrawnAt: z.string().datetime().nullable(),
  status: ConsentStatusSchema,
  lawfulBasis: z.enum([
    "CONSENT",
    "CONTRACT",
    "LEGAL_OBLIGATION",
    "VITAL_INTERESTS",
    "PUBLIC_TASK",
    "LEGITIMATE_INTERESTS"
  ]),
  dataCategories: z.array(z.string()),
  processorId: z.string(),
  consentToken: z.string(),
  version: z.number().int().positive()
});
export type ConsentRecord = z.infer<typeof ConsentRecordSchema>;

/**
 * What Model Factory records as the approver of the catalog record it creates
 * when a request is submitted. A record still carrying it is a request that
 * was never approved, not an inventory model (RBI MRMF §§13-16).
 */
export const MODEL_FACTORY_REQUEST_APPROVER = "PENDING_REQUEST_APPROVAL";

/** True when the catalog record is an inventory model, not a Model Factory request awaiting approval. */
export const isInventoryModel = (model: { approvedBy?: string | null }): boolean =>
  model.approvedBy !== MODEL_FACTORY_REQUEST_APPROVER;

export type KnowledgeEmbeddingState = {
  tenantId: string;
  selectedModelId: string | null;
  activeModelId: string | null;
  activeDimensions: number | null;
  activeIndex: string | null;
  targetModelId: string | null;
  targetDimensions: number | null;
  targetIndex: string | null;
  switchStatus: "IDLE" | "REINDEXING" | "READY" | "FAILED";
  sourceDocuments: number | null;
  sourceChunks: number | null;
  indexedDocuments: number | null;
  indexedChunks: number | null;
  switchError: string | null;
  switchStartedAt: string | null;
  switchFinishedAt: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
};
