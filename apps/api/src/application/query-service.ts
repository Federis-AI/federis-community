import {
  AuditEventSchema,
  type AuditEvent,
  type HallucinationShieldDecision,
  RequestContextSchema,
  QueryRequestSchema,
  type QueryRequest,
  type QueryResponse,
  type RetrievalResult,
  type SourceCitation,
  type InferenceResult,
  type ToolConversation,
  type InferenceImage,
  type ChatIntent,
  type ImageIntent,
  type ConversationTurn,
  type ResponseLanguage,
  detectResponseLanguage,
  extractLatestUserTurn,
  isConversationalMessage,
  isEnglish,
  requiresGroundedEvidence,
  type PreGuardrailResult
} from "@federis/contracts";
import { apiKeyModelEntitled } from "../middleware/api-key-manager.js";
import { createHash, randomUUID } from "node:crypto";

import type {
  AuditVault,
  GuardrailsEngine,
  HallucinationShield,
  InferenceProvider,
  LlmObservabilitySink,
  MetricsRegistry,
  PolicyEngine,
  RetrievalEngine,
  SovereigntyEngine,
  UserDirectory
} from "../domain/ports.js";
import {
  estimateTokens,
  type ApprovalDecision,
  type HumanApprovalGate,
  type ModelRouter,
  type RoutingDecision,
  type TokenBudgetDecision,
  type TokenBudgetGovernor
} from "../infrastructure/execution-governance.js";
import { defaultTenantId, DEFAULT_WORKSPACE_ID, systemTenantId } from "../domain/defaults.js";
import type { AIHypervisor } from "../infrastructure/ai-hypervisor.js";
import type { AdminRegistry } from "../infrastructure/admin-registry.js";
import { getMrmfRuntimeGate } from "../infrastructure/mrmf-runtime-gate.js";
import type { ResponseReviewPort } from "../infrastructure/response-review-gate.js";
import { mayHoldAnswers, reviewHoldReason, toCatalogTier } from "../domain/mrmf/policy/index.js";
import { ErrorCatalogue } from "../infrastructure/error-catalogue.js";
import type { AuditAnchorSigner } from "../infrastructure/audit-archive.js";
import {
  generateInferenceReceipt,
  type InferenceReceipt
} from "../infrastructure/inference-receipt.js";
import type { InferenceReceiptRepository } from "../infrastructure/inference-receipt-repository.js";
import {
  applyEnrichment,
  type UserEnrichmentProvider
} from "../infrastructure/user-enrichment.js";
import {
  checkAutomationBias,
  humanReviewThreshold,
  evaluateModelDeploymentEligibility,
  type ModelDeploymentEligibility
} from "../infrastructure/model-governance.js";
import type { ServiceHealthChecker } from "../infrastructure/service-health.js";
import type { ModelOutputMonitor } from "../infrastructure/model-output-monitor.js";
import type { SemanticCache } from "../infrastructure/semantic-cache.js";
import { containsDevanagari } from "../infrastructure/language-detector.js";
import { ChatIntentRouter, fallbackChatIntent } from "./chat-intent-router.js";
import { fallbackImageIntent, ImageIntentRouter } from "./image-intent-router.js";
import { maskDevanagariPii } from "../infrastructure/transliteration-pii-masker.js";

const makeAuditEvent = (
  requestId: string,
  traceId: string,
  sequence: number,
  actorUserId: string,
  type: AuditEvent["type"],
  summary: string,
  detail: AuditEvent["detail"]
): AuditEvent =>
  AuditEventSchema.parse({
    id: `audit_${randomUUID()}`,
    requestId,
    traceId,
    sequence,
    actorUserId,
    type,
    occurredAt: new Date().toISOString(),
    summary,
    detail,
    integrity: {
      algorithm: "sha256",
      previousHash: "",
      eventHash: ""
    }
  });

const buildSkippedHallucination = (
  reason: string
): HallucinationShieldDecision => ({
  action: "REFUSE",
  reasons: [reason],
  overallConfidence: 0,
  supportThreshold: 0.45,
  unsupportedClaims: [],
  explainability: []
});

const cleanCitationExcerpt = (excerpt: string): string =>
  excerpt.replace(/\s+/gu, " ").replace(/[.。]+$/u, "").trim();

const ANSWER_STOPWORDS = new Set([
  "what",
  "which",
  "when",
  "where",
  "who",
  "why",
  "how",
  "are",
  "was",
  "were",
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "current",
  "today",
  "latest",
  "please",
  "tell",
  "about"
]);

const answerTokens = (value: string): string[] =>
  value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 2 && !ANSWER_STOPWORDS.has(token));

const isShortFactualQuestion = (question: string): boolean => {
  const normalized = question.trim().toLowerCase();
  const tokenCount = answerTokens(normalized).length;
  return (
    tokenCount > 0 &&
    tokenCount <= 6 &&
    /^(what|which|when|where|who|how)\b|\b(rate|ratio|limit|amount|date|status)\b/iu.test(normalized)
  );
};

// Plain small talk ("hello", "thanks", "how are you") carries no factual
// assertion for the hallucination shield to ground — but without this,
// splitClaims() in hallucination-shield.ts treats every sentence of the
// model's reply (including its own "Hello." and any disclaimer it adds
// about having no evidence) as an unsupported claim, since retrieval
// legitimately returns zero citations for a greeting. That refuses every
// greeting with "N of N claims were not supported by retrieved evidence."
// Shared with the inference gateway's prompt builder (see
// buildVllmPrompt in apps/inference-gateway/src/runtime.ts) so the model
// is never told to "answer only from grounded evidence" for a greeting in
// the first place — see @federis/contracts' conversational.ts for why this
// needs to be the same classifier in both places.
const isConversational = isConversationalMessage;

const hasSpecificCitationSupport = (
  question: string,
  retrieval: RetrievalResult
): boolean => {
  const tokens = answerTokens(question);
  if (tokens.length === 0) return true;

  const evidence = retrieval.citations
    .map((citation) => `${citation.title} ${citation.excerpt}`)
    .join(" ")
    .toLowerCase();
  const matched = tokens.filter((token) => evidence.includes(token));
  const requiredMatches = Math.min(tokens.length, tokens.length <= 2 ? 2 : 3);

  return matched.length >= requiredMatches;
};

const buildUnsupportedEvidenceAnswer = (question: string): string | undefined =>
  isShortFactualQuestion(question)
    ? "I do not have approved evidence for that fact in the connected BankHQ knowledge sources. I can answer once the relevant RBI rate or market-data source is connected and indexed."
    : undefined;

const sentenceFromCitation = (
  citationText: string,
  pattern: RegExp
): string | undefined =>
  citationText
    .replace(/\s+/gu, " ")
    .split(/(?<=[.!?])\s+/u)
    .map((sentence) => cleanCitationExcerpt(sentence))
    .find((sentence) => pattern.test(sentence));

const buildShortFactualGroundedAnswer = (
  question: string,
  retrieval: RetrievalResult
): string | undefined => {
  if (!isShortFactualQuestion(question) || retrieval.citations.length === 0) {
    return undefined;
  }

  const lowerQuestion = question.toLowerCase();
  const wantsRepoRate =
    /\b(repo|policy rate|monetary policy|mpc|rbi)\b/iu.test(lowerQuestion) &&
    /\b(rate|repo)\b/iu.test(lowerQuestion);
  if (!wantsRepoRate) {
    return undefined;
  }

  const citation = retrieval.citations.find((item) =>
    /\b(repo rate|policy repo|monetary policy|mpc|liquidity adjustment facility)\b/iu.test(
      `${item.title} ${item.excerpt}`
    )
  );
  if (!citation) {
    return undefined;
  }

  const citationText = `${citation.title}. ${citation.excerpt}`.replace(/\s+/gu, " ");
  const rateStatement = citationText.match(
    /\b(?:as of\s+.+?,\s*)?the policy repo rate\b[\s\S]{0,180}?\b\d+(?:\.\d+)?\s*(?:percent|%)\b/iu
  )?.[0];
  const sentence =
    rateStatement ??
    sentenceFromCitation(
      citationText,
      /\b(policy\s+)?repo rate\b.*\b(\d+(?:\.\d+)?)\s*(?:percent|%)\b/iu
    );

  return sentence ? `${sentence}.` : cleanCitationExcerpt(citation.excerpt);
};

const buildExtractiveGroundedAnswer = (
  question: string,
  retrieval: RetrievalResult
): string | undefined => {
  if (retrieval.evidenceScore < 0.6 || retrieval.citations.length === 0) {
    return undefined;
  }

  const lowerQuestion = question.toLowerCase();
  const wantsPracticalSummary =
    lowerQuestion.includes("summarize") ||
    lowerQuestion.includes("practical") ||
    lowerQuestion.includes("governance") ||
    lowerQuestion.includes("branch");

  if (!wantsPracticalSummary) {
    return undefined;
  }

  const ordered = [...retrieval.citations].sort(
    (left, right) => right.score - left.score
  );
  const byText = (pattern: RegExp) =>
    ordered.find(
      (citation) => pattern.test(citation.title) || pattern.test(citation.excerpt)
    );
  const byTitle = (pattern: RegExp) =>
    ordered.find((citation) => pattern.test(citation.title));
  const controls =
    byTitle(/storage of payment system data circular|storage requirement|payment system data circular/iu) ??
    byText(/store the entire|payment workflow|india-resident storage/iu) ??
    ordered[0];
  const foreignProcessing =
    byTitle(/foreign processing|return window|faq/iu) ??
    byText(/foreign|24 hours|business day|abroad|return window|deletion-return/iu) ??
    ordered[1];
  const governance =
    byTitle(/governance|audit/iu) ??
    byText(/governance|audit|tenant|domain|trust status/iu) ??
    ordered[2];

  const lines = [
    controls
      ? `RBI data localization controls: ${cleanCitationExcerpt(controls.excerpt)}.`
      : undefined,
    foreignProcessing
      ? `Foreign processing control: ${cleanCitationExcerpt(foreignProcessing.excerpt)}.`
      : undefined,
    governance
      ? `Governance trail: ${cleanCitationExcerpt(governance.excerpt)}.`
      : undefined
  ].filter((line): line is string => Boolean(line));

  return lines.length > 0 ? lines.join(" ") : undefined;
};

const DEFAULT_DATA_DOMAIN_ID = "domain_fraud_risk";
const DEFAULT_MISSION_ID = "mission_default";

const defaultDataDomainForRegion = (
  targetRegion: ReturnType<typeof QueryRequestSchema.parse>["targetRegion"]
): string =>
  targetRegion === "US" || targetRegion === "GLOBAL"
    ? "domain_coalition_intel"
    : DEFAULT_DATA_DOMAIN_ID;

const inferDataDomainForQuestion = (
  question: string,
  allowedDataDomains: string[] | undefined,
  fallback: string
): string => {
  const lower = question.toLowerCase();
  const wantsRegulatory =
    /\b(rbi|repo|reverse repo|bank rate|msf|sdf|mpc|monetary policy|policy rate)\b/iu.test(lower);

  if (wantsRegulatory && allowedDataDomains?.includes("domain_regulatory")) {
    return "domain_regulatory";
  }

  return fallback;
};

const buildRequestContext = (
  requestId: string,
  traceId: string,
  rawRequest: ReturnType<typeof QueryRequestSchema.parse>,
  user: ReturnType<UserDirectory["getUserById"]>,
  // Set only when this request was authenticated with an API key that has
  // its own tenant. That tenant outranks even the resolved user's — a
  // tenant-scoped key must never be able to reach another tenant's
  // documents by naming a userId whose profile happens to carry a
  // different tenant.
  apiKeyTenantId?: string
) => {
  if (!user) {
    throw new Error("Cannot build request context without a user.");
  }

  // Precedence, most to least authoritative:
  //  1. the authenticating API key's own tenant (when the request came in
  //     under one) — a credential's tenant binding must never be bypassed
  //     by anything else in the request;
  //  2. the resolved user's own directory-assigned tenant;
  //  3. defaultTenantId().
  // rawRequest.tenantId — a client-supplied field on the request body —
  // deliberately never appears in this chain: it used to take priority,
  // which meant any authenticated caller could retrieve another tenant's
  // ingested documents through RAG retrieval by simply setting `tenantId`
  // in the query request, no impersonation of another user needed.
  const tenantId = apiKeyTenantId ?? user.tenantId ?? defaultTenantId();
  // A user with no workspace has none on the request either: the empty
  // DEFAULT_WORKSPACE_ID is a comparison value (policy-engine.ts, which
  // CONSTRAINs a zero-workspace user to answers without retrieval), not a
  // workspace id — sent as one it failed the request schema (min 1), so
  // every chat turn of such a user was a 400, live.
  const workspaceId = rawRequest.workspaceId ?? user.workspaceIds?.[0] ?? (DEFAULT_WORKSPACE_ID || undefined);
  const regionalDataDomain = defaultDataDomainForRegion(
    rawRequest.targetRegion
  );
  const dataDomainId =
    rawRequest.dataDomainId ??
    inferDataDomainForQuestion(
      rawRequest.question,
      user.allowedDataDomains,
      (user.allowedDataDomains?.includes(regionalDataDomain)
        ? regionalDataDomain
        : undefined) ??
        user.allowedDataDomains?.[0] ??
        DEFAULT_DATA_DOMAIN_ID
    );
  const missionId = rawRequest.missionId ?? DEFAULT_MISSION_ID;

  return RequestContextSchema.parse({
    ...rawRequest,
    tenantId,
    ...(workspaceId ? { workspaceId } : {}),
    dataDomainId,
    missionId,
    requestId,
    // Deliberately NOT backfilled from workspaceId/dataDomainId (the
    // resolved *resource* selection above, partly client-supplied via
    // rawRequest). This used to default an unassigned user's entitlement
    // set to "whatever this specific request asked for" — which made the
    // policy engine's workspace_allowed/data_domain_allowed containment
    // check (below, and in the OPA control-plane bundle) pass vacuously:
    // subjectWorkspaceIds.includes(workspaceId) is trivially true when
    // subjectWorkspaceIds was just defined as [workspaceId]. A user with no
    // explicit workspace/data-domain assignment (the default for every
    // freshly JIT-provisioned employee — see employee-directory.ts) must
    // have zero access until an admin grants some, not access to whatever
    // they ask for. Left as undefined (not []) when the user record has
    // none — RequestContextSchema's workspaceIds/allowedDataDomains are
    // .min(1) when present, so an empty array fails validation; policy-
    // engine.ts's own `user.workspaceIds ?? []` at evaluation time is what
    // actually turns "undefined" into "empty set, denies by default".
    user: {
      ...user,
      workspaceIds: user.workspaceIds,
      allowedDataDomains: user.allowedDataDomains
    },
    subject: {
      userId: user.id,
      role: user.role,
      tenantId,
      organizationId: user.organizationId ?? "org_default",
      workspaceIds: user.workspaceIds,
      allowedDataDomains: user.allowedDataDomains,
      primaryRegion: user.region,
      assignedRegions: user.assignedRegions,
      department: user.department,
      clearance: user.clearance,
      allowedModels: user.allowedModels
    },
    resource: {
      question: rawRequest.question,
      tenantId,
      workspaceId,
      dataDomainId,
      missionId,
      targetRegion: rawRequest.targetRegion,
      requestedClassification: rawRequest.requestedClassification,
      requestedModel: rawRequest.requestedModel,
      requestedTokens:
        estimateTokens(rawRequest.question) + (rawRequest.maxOutputTokens ?? 1024)
    },
    environment: (() => {
      const now = new Date();
      return {
        stage: "STAGE_9",
        secureProcessing: true,
        requestOrigin: `operator-console:${traceId}`,
        evaluatedAt: now.toISOString(),
        requestHourUTC: now.getUTCHours(),
        requestDayOfWeek: now.getUTCDay(),
        requestOriginRegion: user.region ?? undefined
      };
    })()
  });
};

type QueryExecutionMetadata = {
  apiKeyPrincipal?: {
    keyId: string;
    keyPrefix: string;
    kind: "platform" | "developer";
    actorId: string;
    scopes: string[];
    // The key's own tenant (undefined = platform-wide key). Authoritative
    // for retrieval scoping when the request is made under an API key —
    // see buildRequestContext's tenantId precedence below.
    tenantId?: string;
    // The models this key may invoke (null/undefined = any) — enforced
    // after routing, below, since the router may pick the model.
    allowedModels?: string[] | null;
  };
  // The calling app's own end user, as it named them (OpenAI's `user`
  // field). Recorded with the key's audit event; never an identity.
  endUser?: string;
  // Set only by executeStream()'s bridge — when present (and the resolved
  // inference provider implements generateStream), the one inference call
  // site inside execute() streams tokens through this callback as they
  // arrive instead of awaiting one buffered InferenceResult. Every other
  // stage of the pipeline (retrieval, guardrails, hallucination shield,
  // policy, receipts, audit) is completely unaffected — this only changes
  // how the single inference call is made, not what happens around it.
  onToken?: (token: string) => void;
  // Governs a prompt the caller sends to a non-text generator itself (chat
  // image generation on a diffusion model): routing, policy, sovereignty,
  // approval, budget and the input guardrail all run and are audited, then
  // execute() returns before retrieval and inference. ANSWERED carries the
  // guardrail-sanitized prompt as finalAnswer — the only text the caller
  // may send on. Without this, governing the prompt meant a full query
  // against the same model: a diffusion model rendered a throwaway image.
  governanceOnly?: boolean;
  // The current turn's images, for an answering model that reads images
  // itself (pass-through vision). Kept out of the request so the bytes are
  // never part of what the pipeline records; the question still carries
  // what was read from them.
  images?: InferenceImage[];
};

/** Workload identity context stamped into every audit event produced by this service. */
export type WorkloadIdentityContext = {
  workloadSpiffeId?: string;
  identityIssuer?: string;
};

// Keywords that indicate the user is asking about live platform state
const PLATFORM_INTENT_PATTERNS = [
  /guardrail/iu, /policy|policies/iu, /audit\s*(log|event|trail)/iu,
  /model\s*catalog/iu, /active\s*rule/iu, /pii\s*mask/iu,
  /denied\s*request/iu, /refused\s*request/iu, /blocked\s*request/iu,
  /configure|setup|create|add|enable|disable|update/iu,
  /what\s*(is|are|rules|active|running|configured|live)/iu,
  /show\s*(me)?\s*(the)?\s*(guardrail|policy|rule|log|audit|config)/iu,
  /how\s*(many|is|are|do)/iu
];

const needsPlatformContext = (question: string): boolean =>
  PLATFORM_INTENT_PATTERNS.some((re) => re.test(question));

// Same patterns inference-provider.ts's buildGeneralKnowledgeAnswer() uses to
// special-case weather and current date/time — those answers are only ever
// correct at the moment they're generated, so they must never be served
// from a semantic cache no matter how similar a later question looks.
const LIVE_DATA_PATTERNS = [
  /\b(weather|temperature|forecast|rain|humidity)\b/iu,
  /\btime now|current time|date today|today's date\b/iu
];

const isLiveDataQuestion = (question: string): boolean =>
  LIVE_DATA_PATTERNS.some((re) => re.test(question));

// Semantic-cache eligibility: platform-context questions read live,
// mutating admin state (never cache-safe) and live-data questions are only
// ever correct at generation time (never cache-safe either way). Everything
// else — RAG/document Q&A and general-knowledge questions — is eligible,
// per the explicit scoping decision this cache was built against.
const isSemanticCacheEligible = (question: string): boolean =>
  !needsPlatformContext(question) && !isLiveDataQuestion(question);

// isSemanticCacheEligible above is a pre-retrieval, question-text-only
// check — it has no way to know a query actually resolved to CBS
// (core-banking) records, or to a live structured-database query, until
// after retrieval runs. Those records are queried live on every request
// (see CBSRetrievalProvider.search() and
// DatabaseQueryRetrievalProvider.search()) and are never "ingested" — there
// is no document-set-changed event for them, so ingestion-worker's
// invalidateForDataDomain() (which correctly invalidates file-ingested
// content when it's re-indexed) never fires for this data. Caching a
// credit-score/KYC-status/loan-status answer, or a live SQL/Mongo query
// result, for up to the cache's TTL with no way to invalidate it early
// would mean serving stale data after the underlying record changes. So:
// never STORE an answer whose evidence includes such a document — checked
// here, post-retrieval, using the id prefix each provider assigns
// (`cbs_${connectorId}_${idx}`, `dbq_${databaseId}_${idx}`), unique to that
// provider. Exported for a direct unit test — standing up a full
// CBS/database-backed retrieval fixture through the e2e app just to
// exercise this one predicate isn't worth the setup; the same pattern as
// semantic-cache.ts's own exported cosineSimilarity.
export const hasUncachableLiveSource = (retrieval: RetrievalResult): boolean =>
  retrieval.documents.some(
    (document) =>
      document.id.startsWith("cbs_") || document.id.startsWith("dbq_") || document.id.startsWith(WEB_EVIDENCE_ID_PREFIX)
  );

const WEB_EVIDENCE_ID_PREFIX = "web_";

// Public-web results as first-class PUBLIC evidence: every runtime then
// sees them in its evidence section (rather than pasted into the question,
// where a small model reads "Evidence: (none)" and refuses), the
// hallucination shield verifies the answer against them, and they come
// back as citations — the same way whichever engine serves the model.
/** The user's attachments as evidence documents the answer is given (see the call site). */
export const mergeAttachmentEvidence = (
  retrieval: RetrievalResult,
  attachmentEvidence: NonNullable<QueryRequest["attachmentEvidence"]>,
  now: string,
  scope: { region: SourceCitation["region"]; classification: SourceCitation["classification"] }
): RetrievalResult => {
  const entries = attachmentEvidence.map((attachment, index) => ({
    id: `${ATTACHMENT_EVIDENCE_ID_PREFIX}${index}`,
    title: attachment.name,
    body: attachment.text
  }));
  const known = new Set(retrieval.documents.map((document) => document.id));
  const fresh = entries.filter((entry) => !known.has(entry.id));
  if (fresh.length === 0) return retrieval;
  return {
    ...retrieval,
    documents: [
      ...fresh.map((entry) => ({
        id: entry.id,
        title: entry.title,
        body: entry.body,
        region: scope.region,
        classification: scope.classification,
        sourceType: "user_attachment",
        createdAt: now,
        tags: ["attachment"],
        reliabilityScore: 1
      })),
      ...retrieval.documents
    ],
    citations: [
      ...fresh.map((entry) => ({
        documentId: entry.id,
        title: entry.title,
        excerpt: entry.body.slice(0, 600),
        region: scope.region,
        classification: scope.classification,
        score: 1
      })),
      ...retrieval.citations
    ]
  };
};

export const mergeWebEvidence = (
  retrieval: RetrievalResult,
  webEvidence: NonNullable<QueryRequest["webEvidence"]>,
  now: string
): RetrievalResult => {
  if (webEvidence.length === 0) return retrieval;
  const entries = webEvidence.map((result) => ({
    id: `${WEB_EVIDENCE_ID_PREFIX}${createHash("sha256").update(result.url).digest("hex").slice(0, 20)}`,
    title: `${result.title} (${result.url})`,
    body: result.excerpt,
    score: result.score
  }));
  const known = new Set(retrieval.documents.map((document) => document.id));
  const fresh = entries.filter((entry) => !known.has(entry.id));
  return {
    ...retrieval,
    documents: [
      ...retrieval.documents,
      ...fresh.map((entry) => ({
        id: entry.id,
        title: entry.title,
        body: entry.body,
        region: "GLOBAL" as const,
        classification: "PUBLIC" as const,
        sourceType: "public_web",
        createdAt: now,
        tags: ["public-web"],
        reliabilityScore: 0.6
      }))
    ],
    citations: [
      ...retrieval.citations,
      ...fresh.map((entry) => ({
        documentId: entry.id,
        title: entry.title,
        excerpt: entry.body.slice(0, 600),
        region: "GLOBAL" as const,
        classification: "PUBLIC" as const,
        score: entry.score
      }))
    ],
    reasoning: [...retrieval.reasoning, `Added ${fresh.length} public-web search result(s) as PUBLIC evidence.`],
    evidenceScore: Math.max(retrieval.evidenceScore, ...fresh.map((entry) => entry.score))
  };
};

const ATTACHMENT_EVIDENCE_ID_PREFIX = "attachment_";

// The user's own attachments as evidence for the grounding checks only: an
// answer about an attached image or document is grounded in that file, not
// in the knowledge base (live, "tell me about this image" was refused
// because the image's own description matched no retrieved document). Kept
// out of the prompt's evidence and the response citations — the question
// already carries the text.
export const withAttachmentEvidence = (
  retrieval: RetrievalResult,
  attachmentEvidence: NonNullable<QueryRequest["attachmentEvidence"]>,
  scope: { region: SourceCitation["region"]; classification: SourceCitation["classification"] }
): RetrievalResult => {
  if (attachmentEvidence.length === 0) return retrieval;
  return {
    ...retrieval,
    citations: [
      ...retrieval.citations,
      ...attachmentEvidence.map((attachment, index) => ({
        documentId: `${ATTACHMENT_EVIDENCE_ID_PREFIX}${index}`,
        title: attachment.name,
        excerpt: attachment.text,
        region: scope.region,
        classification: scope.classification,
        score: 1
      }))
    ]
  };
};

const skippedRetrieval = (query: string, reason: string): RetrievalResult => ({
  query,
  documents: [],
  citations: [],
  reasoning: [reason],
  searchedRegions: [],
  excludedDocumentIds: [],
  evidenceScore: 0
});

/** A tool turn's input is governed in chunks of at most this many characters… */
export const TOOL_INPUT_CHUNK_CHARS = 3_500;
/** …packed into passes within the pipeline's question limit (QueryRequestSchema.question). */
const TOOL_INPUT_QUESTION_CHARS = 4_000;

/** RBI MRMF kill switch: the model was suspended while it was answering. */
export class ModelSuspendedError extends Error {
  readonly federisCode = "MODEL_SUSPENDED";
  constructor(readonly model: string) {
    super(`Model ${model} was suspended by its governance kill switch while answering.`);
    this.name = "ModelSuspendedError";
  }
}

/**
 * Whether a model's kill switch has been thrown since a stream started:
 * re-reads the catalog at most once per `intervalMs` (the registry's own
 * read, no extra cache), so a long stream sees a suspension within that
 * interval without a read per chunk.
 */
const suspensionWatch = (adminRegistry: AdminRegistry | undefined, modelId: string, intervalMs: number) => {
  let checkedAt = Date.now();
  return async (): Promise<boolean> => {
    if (!adminRegistry || Date.now() - checkedAt < intervalMs) return false;
    checkedAt = Date.now();
    const model = (await adminRegistry.getModelCatalog()).models.find((entry) => entry.id === modelId);
    return Boolean(model?.mrmf?.productionSuspended);
  };
};

/** The model behind a tool turn could not answer (the provider fell back). */
export class ToolTurnUnavailableError extends Error {
  constructor(readonly model: string, detail: string) {
    super(`The model ${model} could not answer this tool turn${detail ? `: ${detail}` : "."}`);
    this.name = "ToolTurnUnavailableError";
  }
}

export class QueryService {
  private readonly workloadSpiffeId: string | undefined;
  private readonly identityIssuer: string | undefined;
  private readonly aiHypervisor: AIHypervisor | undefined;
  // Injected after construction by app.ts once the health checker is ready
  serviceHealth: ServiceHealthChecker | undefined = undefined;
  // Injected after construction by platform.ts for post-inference anomaly monitoring
  modelOutputMonitor: ModelOutputMonitor | undefined = undefined;
  // Injected after construction by platform.ts for cryptographic inference receipts
  auditAnchorSigner: AuditAnchorSigner | undefined = undefined;
  // Injected after construction by platform.ts. Disabled (undefined) unless
  // FEDERIS_SEMANTIC_CACHE_ENABLED=true — see infrastructure/semantic-cache.ts.
  semanticCache: SemanticCache | undefined = undefined;
  private readonly intentRouter: ChatIntentRouter;
  private readonly imageIntentRouter: ImageIntentRouter;
  // Receipt store — receiptId → receipt; populated when auditAnchorSigner is set
  readonly inferenceReceipts = new Map<string, InferenceReceipt>();
  readonly receiptByRequestId = new Map<string, string>();

  constructor(
    private readonly users: UserDirectory,
    private readonly policyEngine: PolicyEngine,
    private readonly sovereigntyEngine: SovereigntyEngine,
    private readonly retrievalEngine: RetrievalEngine,
    private readonly inferenceProvider: InferenceProvider,
    private readonly guardrailsEngine: GuardrailsEngine,
    private readonly hallucinationShield: HallucinationShield,
    private readonly auditVault: AuditVault,
    private readonly metricsRegistry: MetricsRegistry,
    private readonly llmObservabilitySink: LlmObservabilitySink,
    private readonly modelRouter: ModelRouter,
    private readonly tokenBudgetGovernor: TokenBudgetGovernor,
    private readonly humanApprovalGate: HumanApprovalGate,
    workloadIdentity?: WorkloadIdentityContext,
    aiHypervisor?: AIHypervisor,
    private readonly adminRegistry?: AdminRegistry,
    private readonly userEnrichmentProvider?: UserEnrichmentProvider,
    private readonly inferenceReceiptRepository?: InferenceReceiptRepository,
    /** RBI MRMF §§60-61 answer review holds; absent without the durable ledger. */
    private readonly responseReview?: ResponseReviewPort
  ) {
    this.workloadSpiffeId = workloadIdentity?.workloadSpiffeId;
    this.identityIssuer = workloadIdentity?.identityIssuer;
    this.aiHypervisor = aiHypervisor;
    // Delegates to the service's current provider rather than capturing
    // this one, so the router always calls what execute() calls.
    this.intentRouter = new ChatIntentRouter({ generate: (input) => this.inferenceProvider.generate(input) });
    this.imageIntentRouter = new ImageIntentRouter({ generate: (input) => this.inferenceProvider.generate(input) });
  }

  // Untrusted text that isn't the user's current turn — conversation
  // history, public-web results — goes through the same pre-processing
  // guardrail as the question: PII masked, and injection/jailbreak checks
  // applied. Inspected in ONE batched call (segments joined on a delimiter
  // no masker rewrites; the guardrail may be an external provider). Only
  // when that call rejects, or its output doesn't split back cleanly, is
  // each segment inspected on its own, so a flagged segment is dropped
  // instead of the whole set (or none of it). Fails closed per segment: a
  // segment whose inspection errors is dropped, never passed on raw.
  private async inspectUntrustedSegments(
    segments: string[],
    requestContext: Parameters<GuardrailsEngine["inspectInput"]>[0]["requestContext"]
  ): Promise<Array<string | undefined>> {
    if (segments.length === 0) return [];
    const rejected = (action: string) => action === "REFUSE" || action === "REJECT";
    const delimiter = `\n\n[[federis-segment-${randomUUID().slice(0, 8)}]]\n\n`;
    try {
      const batch = await this.guardrailsEngine.inspectInput({ question: segments.join(delimiter), requestContext });
      const parts = batch.sanitizedQuestion.split(delimiter);
      if (!rejected(batch.action) && parts.length === segments.length) {
        return parts.map((part) => part.trim());
      }
    } catch {
      // fall through to per-segment inspection
    }
    return Promise.all(
      segments.map(async (segment) => {
        try {
          const result = await this.guardrailsEngine.inspectInput({ question: segment, requestContext });
          return rejected(result.action) ? undefined : result.sanitizedQuestion.trim();
        } catch {
          return undefined;
        }
      })
    );
  }

  // History: PII-masked, and any exchange whose user or assistant turn trips
  // the injection checks is left out whole — the rest of the conversation
  // is kept. (Each turn passed when it was sent; this catches injection
  // that was answered, or that only matches with today's rules.)
  /**
   * Runs the input guardrails over a text, as a user of the directory would be
   * screened, and nothing else: no policy, retrieval, model or audit trail.
   * For readiness checks that must prove masking without making a request.
   */
  async probeInputGuardrails(question: string, userId: string): Promise<PreGuardrailResult> {
    const user = this.users.getUserById(userId);
    if (!user) throw new Error(`Unknown user: ${userId}`);
    const request = QueryRequestSchema.parse({ userId, question, targetRegion: "IN", requestedClassification: "CONFIDENTIAL", requestedModel: user.allowedModels[0] ?? "federis-secure-mini" });
    const requestContext = buildRequestContext(`probe_${randomUUID()}`, `probe_${randomUUID()}`, request, user);
    return this.guardrailsEngine.inspectInput({ question, requestContext });
  }

  private async sanitizeConversationHistory(
    history: ConversationTurn[],
    requestContext: Parameters<GuardrailsEngine["inspectInput"]>[0]["requestContext"]
  ): Promise<{ turns: ConversationTurn[]; excludedTurns: number }> {
    if (history.length === 0) return { turns: [], excludedTurns: 0 };
    const sanitized = await this.inspectUntrustedSegments(
      history.map((turn) => turn.content),
      requestContext
    );
    const excluded = new Set<number>();
    sanitized.forEach((content, index) => {
      if (content !== undefined) return;
      excluded.add(index);
      // Drop the rest of that exchange too: a flagged user turn's reply, or
      // the user turn a flagged reply answered.
      if (history[index]!.role === "user" && history[index + 1]?.role === "assistant") excluded.add(index + 1);
      if (history[index]!.role === "assistant" && history[index - 1]?.role === "user") excluded.add(index - 1);
    });
    if (excluded.size > 0) {
      this.metricsRegistry.incrementCounter("conversation_history_turns_excluded_total", excluded.size);
    }
    const turns = history
      .map((turn, index) => ({ role: turn.role, content: sanitized[index] ?? "" }))
      .filter((turn, index) => !excluded.has(index) && turn.content.length > 0);
    return { turns, excludedTurns: excluded.size };
  }

  // Public-web results are untrusted third-party text — the classic
  // indirect prompt-injection vector — so each result's title, URL and
  // excerpt go through the input guardrail before becoming evidence. A
  // result that trips it is dropped; PII in the rest is masked.
  private async sanitizeWebEvidence(
    webEvidence: NonNullable<QueryRequest["webEvidence"]>,
    requestContext: Parameters<GuardrailsEngine["inspectInput"]>[0]["requestContext"]
  ): Promise<{ evidence: NonNullable<QueryRequest["webEvidence"]>; droppedResults: number }> {
    if (webEvidence.length === 0) return { evidence: [], droppedResults: 0 };
    const sanitized = await this.inspectUntrustedSegments(
      webEvidence.flatMap((result) => [result.title, result.url, result.excerpt]),
      requestContext
    );
    const evidence: NonNullable<QueryRequest["webEvidence"]> = [];
    webEvidence.forEach((result, index) => {
      const [title, url, excerpt] = sanitized.slice(index * 3, index * 3 + 3);
      if (!title || !url || !excerpt) return;
      evidence.push({ ...result, title, url, excerpt });
    });
    const droppedResults = webEvidence.length - evidence.length;
    if (droppedResults > 0) {
      this.metricsRegistry.incrementCounter("web_evidence_results_dropped_total", droppedResults);
    }
    return { evidence, droppedResults };
  }

  /**
   * LLM routing decision for one chat turn — conversational, general
   * knowledge, live web data, or internal (RAG) — plus the follow-up
   * rewrite and the user's language. Runs on PII-sanitized text, on the
   * model the user is chatting with (already approved and entitled for this
   * user, so no governance boundary is crossed).
   */
  async classifyChatIntent(rawRequest: unknown, metadata: Pick<QueryExecutionMetadata, "apiKeyPrincipal"> = {}): Promise<ChatIntent> {
    const prepared = await this.prepareClassification(rawRequest, metadata);
    if (!prepared.allowed) {
      return fallbackChatIntent(prepared.question, [], prepared.reason);
    }
    return this.routeIntent({
      sanitizedCurrentTurn: prepared.current,
      rawCurrentTurn: prepared.request.question,
      history: prepared.history,
      user: prepared.user,
      tenantId: prepared.tenantId,
      requestedModel: prepared.request.requestedModel,
      targetRegion: prepared.request.targetRegion,
      attachments: prepared.request.conversationAttachments ?? []
    });
  }

  /**
   * Image-turn intent (ImageIntentRouter): whether the prompt edits the
   * conversation's previous image, and any aspect ratio it asks for. Same
   * governance as classifyChatIntent — policy for the conversation's
   * classification, guardrail-sanitized text, run on `requestedModel` (the
   * caller passes a text model: an image model can't classify).
   */
  async classifyImageIntent(
    rawRequest: unknown,
    options: { hasPreviousImage: boolean },
    metadata: Pick<QueryExecutionMetadata, "apiKeyPrincipal"> = {}
  ): Promise<ImageIntent> {
    const prepared = await this.prepareClassification(rawRequest, metadata);
    if (!prepared.allowed) return fallbackImageIntent(prepared.question, prepared.reason);
    if (!prepared.current) {
      return fallbackImageIntent(
        prepared.request.question,
        "Current turn was rejected by input guardrails or policy; not sent to the intent model."
      );
    }
    return this.imageIntentRouter.classify({
      currentTurn: prepared.current,
      history: prepared.history,
      hasPreviousImage: options.hasPreviousImage,
      user: prepared.user,
      model: prepared.request.requestedModel,
      ...(prepared.request.targetRegion ? { targetRegion: prepared.request.targetRegion } : {})
    });
  }

  // The classification call is an inference call like any other: it may
  // only send this conversation to a model policy allows for it. The caller
  // sets requestedClassification to the highest classification of the
  // context it passes. Denied -> rules only, nothing leaves.
  private async prepareClassification(
    rawRequest: unknown,
    metadata: Pick<QueryExecutionMetadata, "apiKeyPrincipal">
  ): Promise<
    | { allowed: false; question: string; reason: string }
    | {
        allowed: true;
        request: QueryRequest;
        user: NonNullable<ReturnType<UserDirectory["getUserById"]>>;
        tenantId: string;
        current: string | undefined;
        history: ConversationTurn[];
      }
  > {
    const request = QueryRequestSchema.parse(rawRequest);
    const user = this.users.getUserById(request.userId);
    if (!user) {
      throw new Error(`Unknown user: ${request.userId}`);
    }
    const requestContext = buildRequestContext(
      `req_${randomUUID()}`,
      `trace_${randomUUID()}`,
      request,
      user,
      metadata.apiKeyPrincipal?.tenantId
    );
    const policy = await this.policyEngine.evaluate(requestContext);
    if (policy.outcome === "DENY") {
      return {
        allowed: false,
        question: request.question,
        reason: `Policy did not allow sending this conversation to an intent model: ${policy.reasons?.join(" ") ?? "denied"}`
      };
    }
    const [current, history] = await Promise.all([
      Promise.resolve()
        .then(() => this.guardrailsEngine.inspectInput({ question: request.question, requestContext }))
        .then((result) => (result.action === "REFUSE" || result.action === "REJECT" ? undefined : result.sanitizedQuestion))
        .catch(() => undefined),
      this.sanitizeConversationHistory(request.conversationHistory ?? [], requestContext).then((result) => result.turns)
    ]);
    return {
      allowed: true,
      request,
      user,
      tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
      current,
      history
    };
  }

  // Classification on already-sanitized text.
  private async routeIntent(input: {
    sanitizedCurrentTurn: string | undefined;
    rawCurrentTurn: string;
    history: ConversationTurn[];
    user: NonNullable<ReturnType<UserDirectory["getUserById"]>>;
    tenantId: string;
    requestedModel: string;
    targetRegion?: string | undefined;
    attachments?: string[];
  }): Promise<ChatIntent> {
    // A turn the guardrail rejects is refused by execute() anyway; classify
    // it with rules only rather than send it to a model.
    if (!input.sanitizedCurrentTurn) {
      return fallbackChatIntent(
        input.rawCurrentTurn,
        input.history,
        "Current turn was rejected by input guardrails or policy; not sent to the intent model."
      );
    }
    return this.intentRouter.classify({
      currentTurn: input.sanitizedCurrentTurn,
      history: input.history,
      user: input.user,
      model: input.requestedModel,
      ...(input.targetRegion ? { targetRegion: input.targetRegion } : {}),
      ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {})
    });
  }

  // Translates already-verified text into the user's language through the
  // same governed model. Language is presentation, not content: when the
  // translation call fails the verified text is delivered as-is (in the
  // evidence's language) rather than refusing an answer that passed every
  // check.
  private async translateVerifiedAnswer(input: {
    text: string;
    language: ResponseLanguage;
    requestedModel: string;
    user: NonNullable<ReturnType<UserDirectory["getUserById"]>>;
    targetRegion?: string | undefined;
    audit: (summary: string, payload: Record<string, unknown>) => void;
  }): Promise<string> {
    try {
      const result = await this.inferenceProvider.generate({
        question: input.text,
        requestedModel: input.requestedModel,
        retrieval: skippedRetrieval(input.text, "Translation of an already-verified answer; no retrieval."),
        user: input.user,
        task: "translate",
        responseLanguage: input.language,
        ...(input.targetRegion ? { targetRegion: input.targetRegion } : {})
      });
      // A degraded result is the governed fallback's canned answer, not a
      // translation of this text.
      if (result.degraded) throw new Error(`translation served by degraded fallback ${result.provider}`);
      const translated = result.answer.trim();
      if (!translated) throw new Error("empty translation");
      input.audit(`Response translated to ${input.language.name}`, {
        language: input.language,
        provider: result.provider,
        model: result.model
      });
      return translated;
    } catch (error) {
      this.metricsRegistry.incrementCounter("response_translation_failures_total");
      input.audit(`Response translation to ${input.language.name} failed; delivered untranslated`, {
        language: input.language,
        error: error instanceof Error ? error.message : String(error)
      });
      return input.text;
    }
  }

  hasUser(userId: string): boolean {
    return this.users.getUserById(userId) !== undefined;
  }

  getUser(userId: string) {
    return this.users.getUserById(userId);
  }

  // Meters a non-query token-consuming operation (e.g. embeddings) against
  // the same department/user monthly budgets the governed query path
  // enforces, so every user-accessible API that spends tokens is subject to
  // one quota ledger rather than only the ones that happen to call execute().
  // Reserve and finalize happen back-to-back because these operations are
  // single-shot: there is no separate "actual" beyond the estimate unless
  // the caller's provider integration surfaces real usage.
  async meterAncillaryUsage(input: {
    userId: string;
    department: string;
    tenantId: string;
    estimatedTokens: number;
    requestId: string;
    workspaceId?: string | null;
  }): Promise<{ allowed: boolean; reason: string }> {
    const decision = await this.tokenBudgetGovernor.reserve({
      tenantId: input.tenantId,
      department: input.department,
      estimatedTokens: input.estimatedTokens,
      requestId: input.requestId,
      userId: input.userId,
      workspaceId: input.workspaceId ?? null
    });
    if (decision.outcome === "DENIED") {
      return { allowed: false, reason: decision.reason };
    }
    await this.tokenBudgetGovernor.finalize(decision, input.estimatedTokens);
    return { allowed: true, reason: decision.reason };
  }

  /**
   * Moderation of caller-supplied text (/v1/moderations): each text through
   * the input guardrail the pipeline applies to every question — PII
   * detection, prompt-injection / jailbreak checks, the tenant's guardrail
   * rules and any external guardrail — without running a model. A text is
   * flagged when the guardrail would refuse it; the decision is audited.
   */
  async moderateText(
    rawRequest: unknown,
    texts: string[],
    metadata: Pick<QueryExecutionMetadata, "apiKeyPrincipal" | "endUser"> = {}
  ): Promise<Array<{ flagged: boolean; categories: Record<string, boolean>; reasons: string[] }>> {
    const request = QueryRequestSchema.parse(rawRequest);
    const user = this.users.getUserById(request.userId);
    if (!user) throw new Error(`Unknown user: ${request.userId}`);
    const requestId = `req_${randomUUID()}`;
    const traceId = `trace_${randomUUID()}`;
    const requestContext = buildRequestContext(requestId, traceId, request, user, metadata.apiKeyPrincipal?.tenantId);
    const results = await Promise.all(
      texts.map(async (text) => {
        const decision = await this.guardrailsEngine.inspectInput({ question: text, requestContext });
        const types = new Set(decision.interventions.map((intervention) => intervention.type));
        const flagged = decision.action === "REFUSE" || decision.action === "REJECT";
        return {
          flagged,
          categories: {
            "federis/prompt-injection": types.has("PROMPT_INJECTION"),
            "federis/pii": types.has("PII_MASK") || types.has("PII_TOKENIZE"),
            "federis/policy": flagged && !types.has("PROMPT_INJECTION")
          },
          reasons: decision.reasons
        };
      })
    );
    this.auditVault.append({
      ...makeAuditEvent(requestId, traceId, 1, user.id, "guardrail_decided", `Moderation of ${texts.length} text(s): ${results.filter((result) => result.flagged).length} flagged`, {
        route: "/v1/moderations",
        inputs: texts.length,
        flagged: results.filter((result) => result.flagged).length,
        ...(metadata.endUser ? { endUser: metadata.endUser } : {}),
        ...(metadata.apiKeyPrincipal ? { apiKeyId: metadata.apiKeyPrincipal.keyId } : {})
      }),
      tenantId: request.tenantId ?? user.tenantId ?? systemTenantId()
    });
    return results;
  }

  /**
   * Text a model produced outside the answer pipeline (a tool turn's reply,
   * a transcript) through the output guardrail, against the governance pass
   * that admitted the request: the text, possibly modified (redacted), or
   * the refusal that withholds it.
   */
  async reviewModelOutput(
    governance: QueryResponse,
    question: string,
    result: InferenceResult
  ): Promise<{ text: string; refusal?: string }> {
    if (!result.answer.trim()) return { text: result.answer };
    const review = await this.guardrailsEngine.reviewOutput({
      question,
      sanitizedQuestion: governance.finalAnswer,
      retrieval: skippedRetrieval(question, "Model output reviewed outside the answer pipeline."),
      inference: result,
      preProcessing: governance.trace.guardrail.preProcessing
    });
    if (review.action === "REFUSE") {
      return { text: "", refusal: review.modifiedAnswer ?? "Federis AI withheld the model's output under output guardrail policy." };
    }
    return { text: review.modifiedAnswer ?? result.answer };
  }

  /**
   * A tool turn (OpenAI function calling). The caller's newest input — the
   * user text and tool results since the model last spoke, as `inputChunks`
   * of at most TOOL_INPUT_CHUNK_CHARS — is governed like any request
   * (routing, policy, sovereignty, approval, budget, input guardrail,
   * audit), in as many passes as the question limit needs; none of it
   * reaches the model unread. The caller's conversation and tools then go
   * to the routed model as given, with the sanitized chunks mapped back
   * onto the caller's messages by `applyGovernedInput` (undefined when they
   * can't be: the turn is refused). There is no retrieval or answer
   * verification — the model either asks the caller to run a tool or
   * replies to the caller's own agent — but text it writes passes the
   * output guardrail, and the call is metered and audited.
   */
  async executeToolTurn(
    baseRequest: Record<string, unknown>,
    inputChunks: string[],
    toolConversation: ToolConversation,
    applyGovernedInput: (sanitizedChunks: string[]) => ToolConversation["messages"] | undefined,
    metadata: Pick<QueryExecutionMetadata, "apiKeyPrincipal" | "endUser"> = {}
  ): Promise<{ governance: QueryResponse; result?: InferenceResult; refusal?: string }> {
    const marker = (index: number) => `[[federis-input-${index}]] `;
    const passes: number[][] = [];
    for (const [index, chunk] of inputChunks.entries()) {
      const current = passes.at(-1);
      const length = (current ?? []).reduce((total, i) => total + marker(i).length + inputChunks[i]!.length + 2, 0);
      if (current && length + marker(index).length + chunk.length <= TOOL_INPUT_QUESTION_CHARS) current.push(index);
      else passes.push([index]);
    }
    const sanitized: string[] = [...inputChunks];
    let governance: QueryResponse | undefined;
    for (const pass of passes) {
      const question = pass.map((index) => `${marker(index)}${inputChunks[index]}`).join("\n\n");
      const decided = await this.execute({ ...baseRequest, question }, { ...metadata, governanceOnly: true });
      if (decided.finalStatus !== "ANSWERED") return { governance: decided };
      governance ??= decided;
      if (decided.finalAnswer === question) continue;
      const parts = decided.finalAnswer.split(/\[\[federis-input-(\d+)\]\] /u).slice(1);
      const found = new Map<number, string>();
      for (let i = 0; i + 1 < parts.length; i += 2) found.set(Number(parts[i]), parts[i + 1]!.replace(/\n\n$/u, ""));
      if (found.size !== pass.length || pass.some((index) => !found.has(index))) {
        return { governance: decided, refusal: "Federis AI withheld this request: the input guardrail changed it in a way that could not be applied to the conversation." };
      }
      for (const index of pass) sanitized[index] = found.get(index)!;
    }
    if (!governance) throw new Error("A tool turn needs input to govern.");

    const request = QueryRequestSchema.parse({ ...baseRequest, question: inputChunks.join("\n\n").slice(0, TOOL_INPUT_QUESTION_CHARS) || "[tool turn]" });
    const user = this.users.getUserById(request.userId);
    if (!user) throw new Error(`Unknown Federis AI user: ${request.userId}`);
    const changed = sanitized.some((chunk, index) => chunk !== inputChunks[index]);
    const messages = changed ? applyGovernedInput(sanitized) : toolConversation.messages;
    if (!messages) {
      return { governance, refusal: "Federis AI withheld this request: the input guardrail changed it in a way that could not be applied to the conversation." };
    }

    const model = governance.trace.routingDecision.selectedModel;
    const retrieval = skippedRetrieval(request.question, "Tool turn: the caller's own conversation and tools; no retrieval.");
    const result = await this.inferenceProvider.generate({
      task: "tools",
      question: sanitized.join("\n\n"),
      requestedModel: model,
      retrieval,
      user,
      toolConversation: { ...toolConversation, messages },
      ...(request.sampling || request.maxOutputTokens
        ? { sampling: { ...request.sampling, ...(request.maxOutputTokens ? { maxTokens: request.maxOutputTokens } : {}) } }
        : {})
    });
    // A fallback answer is no reply to an agent's tool turn.
    if (result.degraded) throw new ToolTurnUnavailableError(model, result.notes.join(" "));

    const reviewed = await this.reviewModelOutput(governance, request.question, result);
    const answer = reviewed.text;
    const refusal = reviewed.refusal;

    const totalTokens = result.usage?.totalTokens ?? estimateTokens(`${request.question}\n${answer}`);
    await this.meterAncillaryUsage({
      userId: user.id,
      department: user.department,
      tenantId: request.tenantId ?? user.tenantId ?? defaultTenantId(),
      estimatedTokens: totalTokens,
      // The governance pass already holds governance.requestId's reservation
      // (finalized at 0 tokens); the tool turn's usage is its own entry —
      // reusing the id hit the reservations' unique request_id (a 500 on
      // every tool turn with token budgets enforced, live).
      requestId: `${governance.requestId}:tool-turn`
    });
    this.auditVault.append({
      ...makeAuditEvent(
        governance.requestId,
        governance.traceId,
        governance.auditEvents.length + 1,
        user.id,
        "inference_executed",
        `Tool turn on ${model}: ${result.toolCalls?.length ?? 0} tool call(s)${refusal ? ", reply withheld" : ""}`,
        {
          model,
          toolTurn: true,
          tools: toolConversation.tools.map((tool) => tool.function.name),
          toolCalls: (result.toolCalls ?? []).map((call) => call.function.name),
          usage: result.usage ?? { totalTokens, reported: false },
          ...(refusal ? { withheld: true } : {}),
          ...(metadata.endUser ? { endUser: metadata.endUser } : {})
        }
      ),
      tenantId: request.tenantId ?? user.tenantId ?? systemTenantId()
    });

    return { governance, result: { ...result, answer }, ...(refusal ? { refusal } : {}) };
  }

  firstUserId(): string | undefined {
    return this.users.listUsers()[0]?.id;
  }

  listUsers() {
    return this.users.listUsers();
  }

  async execute(
    rawRequest: unknown,
    metadata: QueryExecutionMetadata = {}
  ): Promise<QueryResponse> {
    const startedAt = Date.now();
    const parsedRequest = QueryRequestSchema.parse(rawRequest);
    const user = this.users.getUserById(parsedRequest.userId);
    this.metricsRegistry.incrementCounter("requests_total");

    if (!user) {
      throw new Error(`Unknown user: ${parsedRequest.userId}`);
    }

    const enrichedAttrs = await this.userEnrichmentProvider?.enrich(user.id, parsedRequest.tenantId ?? defaultTenantId());
    const enrichedUser = applyEnrichment(user, enrichedAttrs ?? null);

    const requestId = `req_${randomUUID()}`;
    const traceId = `trace_${randomUUID()}`;
    const auditEvents: AuditEvent[] = [];
    let auditSequence = 0;

    const appendAudit = (event: Omit<AuditEvent, "integrity">): void => {
      const stamped: Omit<AuditEvent, "integrity"> = {
        ...event,
        // Single choke point for every audit event this pipeline records —
        // stamping tenantId here (rather than at each of the ~18 call
        // sites below) is what makes GET /api/audit's server-enforced
        // tenant scoping actually work for query/chat traffic. Falls back
        // to the system tenant (systemTenantId(), as every other
        // audit.append() call site does), not the pipeline's defaultTenantId().
        tenantId: event.tenantId ?? parsedRequest.tenantId ?? systemTenantId(),
        ...(this.workloadSpiffeId !== undefined
          ? { workloadSpiffeId: this.workloadSpiffeId }
          : {}),
        ...(this.identityIssuer !== undefined
          ? { identityIssuer: this.identityIssuer }
          : {})
      };
      const sealedEvent = this.auditVault.append(stamped);
      auditEvents.push(sealedEvent);
      this.metricsRegistry.incrementCounter("audit_events_total");
    };

    const finalizeResponse = async (
      response: QueryResponse
    ): Promise<QueryResponse> => {
      try {
        await this.llmObservabilitySink.recordQuery(response);
      } catch {
        this.metricsRegistry.incrementCounter(
          "llm_observability_unhandled_failures_total"
        );
      }

      // Generate a cryptographic inference receipt for ANSWERED responses
      if (response.finalStatus === "ANSWERED" && this.auditAnchorSigner) {
        try {
          const receipt = await generateInferenceReceipt(response, this.auditAnchorSigner);
          if (this.inferenceReceiptRepository) {
            await this.inferenceReceiptRepository.save(receipt);
          } else {
            this.inferenceReceipts.set(receipt.receiptId, receipt);
            this.receiptByRequestId.set(response.requestId, receipt.receiptId);
          }
        } catch (error) {
          this.metricsRegistry.incrementCounter("inference_receipt_persistence_failures_total");
          if (this.inferenceReceiptRepository) {
            throw error;
          }
        }
      }

      return response;
    };

    const routingDecision: RoutingDecision = await this.modelRouter.route(
      QueryRequestSchema.parse({
        ...parsedRequest,
        routingMode: parsedRequest.routingMode ?? "PINNED",
        costSensitivity: parsedRequest.costSensitivity ?? "MEDIUM",
        maxOutputTokens: parsedRequest.maxOutputTokens ?? 1024,
        releaseMode: parsedRequest.releaseMode ?? "INTERNAL"
      }),
      enrichedUser
    );
    const request = QueryRequestSchema.parse({
      ...parsedRequest,
      routingMode: parsedRequest.routingMode ?? "PINNED",
      costSensitivity: parsedRequest.costSensitivity ?? "MEDIUM",
      maxOutputTokens: parsedRequest.maxOutputTokens ?? 1024,
      releaseMode: parsedRequest.releaseMode ?? "INTERNAL",
      requestedModel: routingDecision.selectedModel
    });

    const requestContext = buildRequestContext(
      requestId,
      traceId,
      request,
      enrichedUser,
      metadata.apiKeyPrincipal?.tenantId
    );

    // Kicked off here, NOT awaited yet — policyEngine.evaluate() is a pure
    // function of requestContext (built above, never mutated afterward),
    // so it doesn't need to wait on the guardrail check, the model
    // governance/catalog lookup, or the human approval gate that all run
    // between here and where the result is actually consumed below. It
    // used to be a plain `await this.policyEngine.evaluate(requestContext)`
    // sitting right before that consumption point, making it purely
    // sequential latency on top of everything ahead of it for no reason —
    // starting the promise here lets it run concurrently with that other
    // work instead. Audit-event ordering is unaffected: "policy_evaluated"
    // is still appended at the exact same point in the code, only the
    // network/compute time behind it is now overlapped rather than
    // additive. Timed from here (not from the later await) so the
    // "policy" metric still reflects evaluate()'s real duration instead of
    // reading ~0ms once the promise is already settled by the time it's
    // awaited.
    const policyStartedAt = Date.now();
    const policyDecisionPromise = this.policyEngine.evaluate(requestContext);

    const preGuardrailStartedAt = Date.now();
    const preGuardrail: PreGuardrailResult = await this.guardrailsEngine.inspectInput({
      question: request.question,
      requestContext,
      answeringModel: request.requestedModel,
      ...(request.attachmentEvidence?.length ? { attachments: request.attachmentEvidence } : {})
    });
    this.metricsRegistry.recordTiming(
      "guardrail_pre",
      Date.now() - preGuardrailStartedAt
    );

    // request.retrievalQuestion (when the caller supplies one — chat.ts
    // does, for a conversation with history) is the CURRENT turn only, with
    // no prior-turn text prefixed. Sanitize it the same way as the main
    // question so retrieval never sees raw PII, but keep it a SEPARATE call
    // whose action/reasons are not otherwise consulted — a substring being
    // independently flagged never overrides the primary allow/deny decision
    // already made against the full question above. Falls back to the
    // already-sanitized full question when there's nothing narrower to use,
    // or if this call somehow rejects a substring of an already-approved
    // question (sanitizedQuestion would then be a "[REJECTED_...]"
    // placeholder, unusable as a search query).
    // The LLM intent router's standalone rewrite (follow-ups resolved from
    // the conversation, in English — the language the governed corpus is
    // indexed in) is the best retrieval query when there is one.
    const narrowerRetrievalQuestion =
      request.intent?.source === "llm" ? request.intent.standaloneQuery : request.retrievalQuestion;
    const retrievalQuery =
      narrowerRetrievalQuestion && narrowerRetrievalQuestion !== request.question
        ? await (async () => {
            const result = await this.guardrailsEngine.inspectInput({
              question: narrowerRetrievalQuestion,
              requestContext
            });
            return result.action === "REFUSE" || result.action === "REJECT"
              ? preGuardrail.sanitizedQuestion
              : result.sanitizedQuestion;
          })()
        : preGuardrail.sanitizedQuestion;

    // Indic language support: apply Devanagari PII masking as a second pass
    // after the main guardrail (which handles ASCII PII).
    if (containsDevanagari(preGuardrail.sanitizedQuestion)) {
      const devResult = maskDevanagariPii(preGuardrail.sanitizedQuestion);
      if (devResult.aadhaarCount > 0 || devResult.phoneCount > 0) {
        preGuardrail.sanitizedQuestion = devResult.masked;
      }
    }

    // Conversation memory (PII-sanitized) and the routing decision. A
    // caller that sends history without an intent (the OpenAI-compatible
    // API, a direct query client) gets the same LLM routing chat does.
    const { turns: conversationHistory, excludedTurns: excludedHistoryTurns } = await this.sanitizeConversationHistory(
      request.conversationHistory ?? [],
      requestContext
    );
    const intent: ChatIntent | undefined =
      request.intent ??
      (conversationHistory.length > 0 || request.conversationHistory !== undefined
        ? await this.routeIntent({
            // Only a request policy allows reaches any model — this one
            // included; a denied request is classified by rules only.
            sanitizedCurrentTurn:
              preGuardrail.action === "REFUSE" ||
              preGuardrail.action === "REJECT" ||
              (await policyDecisionPromise).outcome === "DENY"
                ? undefined
                : preGuardrail.sanitizedQuestion,
            rawCurrentTurn: request.question,
            history: conversationHistory,
            user: enrichedUser,
            tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
            requestedModel: request.requestedModel,
            targetRegion: request.targetRegion
          })
        : undefined);
    // Language of the CURRENT turn (never the history-laden prompt), with
    // the conversation's language carried into turns that have no signal.
    const responseLanguage: ResponseLanguage =
      intent?.language ??
      detectResponseLanguage(
        extractLatestUserTurn(preGuardrail.sanitizedQuestion),
        conversationHistory.filter((turn) => turn.role === "user").map((turn) => turn.content)
      );
    // Question text the grounding checks compare evidence against: the
    // English standalone rewrite when the LLM produced one, so a Hindi
    // question over English documents isn't judged by zero token overlap.
    const groundingQuestion = intent?.source === "llm" ? intent.standaloneQuery : request.question;
    const turnIsConversational = intent
      ? intent.route === "CONVERSATIONAL"
      : isConversational(preGuardrail.sanitizedQuestion);
    const turnRequiresGrounding = intent ? intent.requiresGrounding : requiresGroundedEvidence(request.question);

    appendAudit(
      makeAuditEvent(
        requestId,
        traceId,
        ++auditSequence,
        user.id,
        "request_received",
        "Request accepted",
        {
          requestContext: {
            ...requestContext,
            question: preGuardrail.sanitizedQuestion
          }
        }
      )
    );

    appendAudit(
      makeAuditEvent(
        requestId,
        traceId,
        ++auditSequence,
        user.id,
        "routing_decided",
        `Routing selected ${routingDecision.selectedModel}`,
        routingDecision
      )
    );

    if (excludedHistoryTurns > 0) {
      appendAudit(
        makeAuditEvent(requestId, traceId, ++auditSequence, user.id, "guardrail_decided",
          `Input guardrail excluded ${excludedHistoryTurns} conversation-history turn(s)`,
          { phase: "PRE_PROCESSING", scope: "conversation_history", excludedTurns: excludedHistoryTurns })
      );
    }
    if (intent) {
      appendAudit(
        makeAuditEvent(requestId, traceId, ++auditSequence, user.id, "intent_classified",
          `Turn routed ${intent.route} (${intent.source})`,
          { intent, responseLanguage, historyTurns: conversationHistory.length })
      );
    }

    let modelEligibility: ModelDeploymentEligibility = {
      eligible: false,
      reasons: ["Model governance registry is not configured."],
      governanceState: "NOT_APPROVED",
      deploymentState: "UNKNOWN",
      operationalHealthState: "UNKNOWN"
    };
    let modelRecord: Awaited<ReturnType<NonNullable<typeof this.adminRegistry>["getModelCatalog"]>>["models"][number] | undefined;
    try {
      const catalog = await this.adminRegistry?.getModelCatalog();
      modelRecord = catalog?.models.find(
        (model) => model.id === routingDecision.selectedModel
      );
      modelEligibility = modelRecord
        ? evaluateModelDeploymentEligibility(modelRecord)
        : {
            eligible: false,
            reasons: [
              `Model ${routingDecision.selectedModel} is not registered in the governed model ledger.`
            ],
            governanceState: "NOT_APPROVED",
            deploymentState: "UNKNOWN",
            operationalHealthState: "UNKNOWN"
          };
    } catch (error) {
      modelEligibility = {
        eligible: false,
        reasons: [
          error instanceof Error
            ? `Model governance registry unavailable: ${error.message}`
            : "Model governance registry unavailable."
        ],
        governanceState: "NOT_APPROVED",
        deploymentState: "UNKNOWN",
        operationalHealthState: "UNKNOWN"
      };
    }
    // A key restricted to models may only reach those, whichever way the
    // model was chosen (named, or picked by the router).
    if (
      modelEligibility.eligible &&
      metadata.apiKeyPrincipal &&
      !apiKeyModelEntitled(metadata.apiKeyPrincipal, routingDecision.selectedModel)
    ) {
      modelEligibility = {
        ...modelEligibility,
        eligible: false,
        reasons: [`This API key is not entitled to model ${routingDecision.selectedModel}.`]
      };
    }
    // An ACTIVE model no configured runtime serves is refused here, before
    // retrieval, rather than failing at inference with an unhandled error.
    if (
      modelEligibility.eligible &&
      this.inferenceProvider.supportsModel &&
      !this.inferenceProvider.supportsModel(routingDecision.selectedModel)
    ) {
      modelEligibility = {
        ...modelEligibility,
        eligible: false,
        reasons: [`No inference runtime is configured for model ${routingDecision.selectedModel}.`]
      };
    }

    appendAudit(
      makeAuditEvent(
        requestId,
        traceId,
        ++auditSequence,
        user.id,
        "model_governance_evaluated",
        modelEligibility.eligible
          ? `Model governance allowed ${routingDecision.selectedModel}`
          : `Model governance denied ${routingDecision.selectedModel}`,
        {
          modelId: routingDecision.selectedModel,
          ...modelEligibility
        }
      )
    );

    if (!modelEligibility.eligible) {
      this.metricsRegistry.incrementCounter("responses_denied_total");
      this.metricsRegistry.incrementCounter("model_governance_denied_total");
      this.metricsRegistry.recordTiming("query_total", Date.now() - startedAt);
      const denialReason = modelEligibility.reasons.join(" ");
      const governanceApprovalDecision: ApprovalDecision = {
        outcome: "DENIED",
        releaseMode: request.releaseMode ?? "INTERNAL",
        reason: `Model governance deployment gate failed: ${denialReason}`
      };
      appendAudit(
        makeAuditEvent(
          requestId,
          traceId,
          ++auditSequence,
          user.id,
          "request_denied",
          "Request denied by model governance before retrieval",
          {
            modelId: routingDecision.selectedModel,
            modelEligibility
          }
        )
      );

      return finalizeResponse({
        requestId,
        traceId,
        finalStatus: "DENIED",
        finalAnswer: `Federis AI denied this request because the selected model is not deployable under the governed model ledger. ${denialReason}`,
        trace: {
          traceId,
          requestId,
          policyDecision: {
            decisionId: `policy_${randomUUID()}`,
            outcome: "ALLOW",
            reasons: ["Policy evaluation was skipped because model governance denied deployment."],
            appliedPolicyIds: ["model_governance_no_record_no_deployment"],
            constraints: {
              allowedRegions: [request.targetRegion],
              maxClassification: request.requestedClassification,
              allowedModels: [],
              effectiveRegion: request.targetRegion,
              effectiveClassification: request.requestedClassification,
              requiredControls: ["model_ledger_active_record"],
              governanceTags: ["rbi_mrmf"]
            },
            evaluatedAt: new Date().toISOString(),
            requestContext,
            ruleResults: [
              {
                policyId: "model_governance_no_record_no_deployment",
                title: "No Record, No Deployment",
                category: "MODEL",
                effect: "DENY",
                status: "PASSED",
                reason: "General policy evaluation was bypassed after model governance denied deployment."
              }
            ]
          },
          finalPolicyDecision: {
            decisionId: `policy_${randomUUID()}`,
            outcome: "DENY",
            reasons: [denialReason],
            appliedPolicyIds: ["model_governance_no_record_no_deployment"],
            constraints: {
              allowedRegions: [],
              maxClassification: request.requestedClassification,
              allowedModels: [],
              effectiveRegion: request.targetRegion,
              effectiveClassification: request.requestedClassification,
              requiredControls: ["model_ledger_active_record"],
              governanceTags: ["rbi_mrmf", "no_record_no_deployment"]
            },
            evaluatedAt: new Date().toISOString(),
            requestContext,
            ruleResults: [
              {
                policyId: "model_governance_no_record_no_deployment",
                title: "No Record, No Deployment",
                category: "MODEL",
                effect: "DENY",
                status: "FAILED",
                reason: denialReason
              }
            ]
          },
          routingDecision,
          tokenBudgetDecision: {
            outcome: "NOT_ENFORCED",
            tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
            department: enrichedUser.department,
            estimatedTokens:
              estimateTokens(request.question) + (request.maxOutputTokens ?? 1024),
            budgetTokens: null,
            consumedTokens: null,
            reason: "Budget evaluation was skipped because model governance denied deployment."
          },
          approvalDecision: governanceApprovalDecision,
          sovereigntyDecision: {
            decisionId: `sovereignty_${randomUUID()}`,
            outcome: "DENY",
            lane: "DENIED",
            route: "model-governance-denied",
            enforcedRegion: request.targetRegion,
            allowedRegions: [],
            blockedRegions: [request.targetRegion],
            blockedSourceTypes: [],
            appliedRuleIds: ["model_governance_no_record_no_deployment"],
            reasons: [denialReason],
            trace: [
              "Sovereignty routing skipped because model governance denied deployment."
            ]
          },
          retrieval: skippedRetrieval(
            preGuardrail.sanitizedQuestion,
            "Retrieval skipped because model governance denied deployment."
          ),
          inference: {
            provider: "federis-skipped",
            model: request.requestedModel,
            answer: "Inference was not executed.",
            confidence: 0,
            citations: [],
            notes: ["Inference skipped because model governance denied deployment."],
            latencyMs: 0,
            degraded: false
          },
          guardrail: {
            ...this.guardrailsEngine.buildSkippedDecision({
              question: preGuardrail.sanitizedQuestion,
              reason:
                "Inference was skipped because model governance denied deployment."
            }),
            preProcessing: preGuardrail
          },
          hallucinationShield: buildSkippedHallucination(
            "Hallucination shield was skipped because model governance denied deployment."
          ),
          explainability: [
            {
              claimId: "claim_model_governance_denied",
              claim:
                "The selected model was not deployable under the governed model ledger.",
              supportLevel: "SUPPORTED",
              supportingCitations: [],
              rationale: denialReason,
              confidence: 1
            }
          ],
          automationBiasCheck: null
        },
        auditEvents
      });
    }

    // §§60-61: the oversight the model's approved use case requires. Read
    // before inference: an answer that may be held is not streamed.
    const answerTenantId = requestContext.resource.tenantId ?? defaultTenantId();
    const governingOversight = this.responseReview
      ? await this.responseReview.oversightFor(answerTenantId, routingDecision.selectedModel)
      : null;
    const answersMayBeHeld = mayHoldAnswers(governingOversight?.oversight ?? null);

    const approvalDecision: ApprovalDecision =
      await this.humanApprovalGate.evaluate({
        tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
        userId: enrichedUser.id,
        request,
        selectedModel: routingDecision.selectedModel
      });
    appendAudit(
      makeAuditEvent(
        requestId,
        traceId,
        ++auditSequence,
        user.id,
        "approval_evaluated",
        `Release approval outcome: ${approvalDecision.outcome}`,
        approvalDecision
      )
    );

    let tokenBudgetDecision: TokenBudgetDecision = {
      outcome: "NOT_ENFORCED",
      tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
      department: enrichedUser.department,
      estimatedTokens:
        estimateTokens(request.question) + (request.maxOutputTokens ?? 1024),
      budgetTokens: null,
      consumedTokens: null,
      reason: "Budget evaluation has not yet been reached."
    };

    if (metadata.apiKeyPrincipal) {
      appendAudit(
        makeAuditEvent(
          requestId,
          traceId,
          ++auditSequence,
          user.id,
          "api_key_authenticated",
          "API key authenticated for query execution",
          {
            keyId: metadata.apiKeyPrincipal.keyId,
            keyPrefix: metadata.apiKeyPrincipal.keyPrefix,
            kind: metadata.apiKeyPrincipal.kind,
            actorId: metadata.apiKeyPrincipal.actorId,
            scopes: metadata.apiKeyPrincipal.scopes,
            ...(metadata.endUser ? { endUser: metadata.endUser } : {})
          }
        )
      );
    }

    const policyDecision = await policyDecisionPromise;
    this.metricsRegistry.recordTiming("policy", Date.now() - policyStartedAt);
    this.metricsRegistry.incrementCounter(
      `policy_outcome_${policyDecision.outcome.toLowerCase()}_total`
    );
    appendAudit(
      makeAuditEvent(
        requestId,
        traceId,
        ++auditSequence,
        user.id,
        "policy_evaluated",
        `Policy outcome: ${policyDecision.outcome}`,
        policyDecision
      )
    );

    const sovereigntyDecision = this.sovereigntyEngine.decide({
      user: enrichedUser,
      request,
      policyDecision
    });

    if (
      policyDecision.outcome !== "DENY" &&
      sovereigntyDecision.outcome !== "DENY" &&
      approvalDecision.outcome !== "DENIED"
    ) {
      // Charged to the workspace too only when the user is a member of it.
      const budgetWorkspaceId =
        requestContext.resource.workspaceId &&
        (enrichedUser.workspaceIds ?? []).includes(requestContext.resource.workspaceId)
          ? requestContext.resource.workspaceId
          : null;
      tokenBudgetDecision = await this.tokenBudgetGovernor.reserve({
        tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
        department: enrichedUser.department,
        estimatedTokens: tokenBudgetDecision.estimatedTokens,
        requestId,
        userId: enrichedUser.id,
        workspaceId: budgetWorkspaceId
      });
      appendAudit(
        makeAuditEvent(
          requestId,
          traceId,
          ++auditSequence,
          user.id,
          "token_budget_reserved",
          `Token budget outcome: ${tokenBudgetDecision.outcome}`,
          tokenBudgetDecision
        )
      );
    }

    if (
      policyDecision.outcome === "DENY" ||
      sovereigntyDecision.outcome === "DENY" ||
      approvalDecision.outcome === "DENIED" ||
      tokenBudgetDecision.outcome === "DENIED"
    ) {
      this.metricsRegistry.incrementCounter("responses_denied_total");
      this.metricsRegistry.recordTiming("query_total", Date.now() - startedAt);
      appendAudit(
        makeAuditEvent(
          requestId,
          traceId,
          ++auditSequence,
          user.id,
          "request_denied",
          "Request denied before retrieval",
          {
            policyDecision,
            sovereigntyDecision,
            approvalDecision,
            tokenBudgetDecision
          }
        )
      );

      return finalizeResponse({
        requestId,
        traceId,
        finalStatus: "DENIED",
        finalAnswer:
          approvalDecision.outcome === "DENIED"
            ? "Federis AI withheld this response because the required human release approval was not verified."
            : tokenBudgetDecision.outcome === "DENIED"
              ? "Federis AI denied this request because the department token budget was not available."
              : "Federis AI denied this request because the policy and sovereignty constraints were not satisfied.",
        trace: {
          traceId,
          requestId,
          policyDecision,
          finalPolicyDecision: policyDecision,
          routingDecision,
          tokenBudgetDecision,
          approvalDecision,
          sovereigntyDecision,
          retrieval: {
            query: preGuardrail.sanitizedQuestion,
            documents: [],
            citations: [],
            reasoning: ["Retrieval skipped due to policy denial."],
            searchedRegions: [],
            excludedDocumentIds: [],
            evidenceScore: 0
          },
          inference: {
            provider: "federis-skipped",
            model: request.requestedModel,
            answer: "Inference was not executed.",
            confidence: 0,
            citations: [],
            notes: ["Inference skipped due to policy denial."],
            latencyMs: 0,
            degraded: false
          },
          guardrail: {
            ...this.guardrailsEngine.buildSkippedDecision({
              question: preGuardrail.sanitizedQuestion,
              reason:
                "Inference was skipped because policy or sovereignty denied the request."
            }),
            preProcessing: preGuardrail
          },
          hallucinationShield: buildSkippedHallucination(
            "Hallucination shield was skipped because the request was denied."
          ),
          explainability: [
            {
              claimId: "claim_denied",
              claim:
                "No explainability record is available because the request was denied.",
              supportLevel: "UNSUPPORTED",
              supportingCitations: [],
              rationale:
                "No claims were evaluated because the request was denied.",
              confidence: 0
            }
          ],
          automationBiasCheck: null
        },
        auditEvents
      });
    }

    let budgetFinalized = false;

    try {
      if (preGuardrail.action === "REJECT") {
        this.metricsRegistry.incrementCounter("guardrail_interventions_total");
        const rejectedGuardrail = this.guardrailsEngine.buildRejectedDecision({
          preProcessing: preGuardrail
        });

        appendAudit(
          makeAuditEvent(
            requestId,
            traceId,
            ++auditSequence,
            user.id,
            "guardrail_decided",
            `Guardrail action: ${rejectedGuardrail.action}`,
            rejectedGuardrail
          )
        );

        appendAudit(
          makeAuditEvent(
            requestId,
            traceId,
            ++auditSequence,
            user.id,
            "response_delivered",
            "Response delivered with status REFUSED",
            {
              finalStatus: "REFUSED",
              finalAnswer: rejectedGuardrail.modifiedAnswer
            }
          )
        );

        this.metricsRegistry.incrementCounter("responses_refused_total");
        this.metricsRegistry.recordTiming(
          "query_total",
          Date.now() - startedAt
        );
        await this.tokenBudgetGovernor.finalize(tokenBudgetDecision, 0);
        budgetFinalized = true;
        return finalizeResponse({
          requestId,
          traceId,
          finalStatus: "REFUSED",
          finalAnswer:
            rejectedGuardrail.modifiedAnswer ??
            "Federis AI rejected this request due to input guardrail policy.",
          trace: {
            traceId,
            requestId,
            policyDecision,
            finalPolicyDecision: policyDecision,
            routingDecision,
            tokenBudgetDecision,
            approvalDecision,
            sovereigntyDecision,
            retrieval: {
              query: preGuardrail.sanitizedQuestion,
              documents: [],
              citations: [],
              reasoning: [
                "Retrieval skipped because the input was rejected by pre-guardrails."
              ],
              searchedRegions: [],
              excludedDocumentIds: [],
              evidenceScore: 0
            },
            inference: {
              provider: "federis-skipped",
              model: request.requestedModel,
              answer: "Inference was not executed.",
              confidence: 0,
              citations: [],
              notes: [
                "Inference skipped because pre-guardrails rejected the input."
              ],
              latencyMs: 0,
              degraded: false
            },
            guardrail: rejectedGuardrail,
            hallucinationShield: buildSkippedHallucination(
              "Hallucination shield was skipped because pre-guardrails rejected the request."
            ),
            explainability: [
              {
                claimId: "claim_rejected",
                claim:
                  "No explainability record is available because the request was rejected by pre-guardrails.",
                supportLevel: "UNSUPPORTED",
                supportingCitations: [],
                rationale:
                  "No claims were evaluated because the request was rejected before inference.",
                confidence: 0
              }
            ],
            automationBiasCheck: null
          },
          auditEvents
        });
      }

      if (metadata.governanceOnly) {
        const refused = preGuardrail.action === "REFUSE";
        const guardrail = refused
          ? this.guardrailsEngine.buildRejectedDecision({ preProcessing: preGuardrail })
          : {
              ...this.guardrailsEngine.buildSkippedDecision({
                question: preGuardrail.sanitizedQuestion,
                reason: "Governance-only request: the caller runs the generator and reviews its output."
              }),
              preProcessing: preGuardrail
            };
        const finalStatus = refused ? "REFUSED" : "ANSWERED";
        appendAudit(
          makeAuditEvent(requestId, traceId, ++auditSequence, user.id, "guardrail_decided", `Guardrail action: ${guardrail.action}`, guardrail)
        );
        appendAudit(
          makeAuditEvent(requestId, traceId, ++auditSequence, user.id, "response_delivered", `Governance-only request ${finalStatus}`, {
            finalStatus,
            governanceOnly: true
          })
        );
        this.metricsRegistry.recordTiming("query_total", Date.now() - startedAt);
        await this.tokenBudgetGovernor.finalize(tokenBudgetDecision, 0);
        budgetFinalized = true;
        return finalizeResponse({
          requestId,
          traceId,
          finalStatus,
          finalAnswer: refused
            ? guardrail.modifiedAnswer ?? "Federis AI rejected this request due to input guardrail policy."
            : preGuardrail.sanitizedQuestion,
          trace: {
            traceId,
            requestId,
            policyDecision,
            finalPolicyDecision: policyDecision,
            routingDecision,
            tokenBudgetDecision,
            approvalDecision,
            sovereigntyDecision,
            retrieval: {
              query: preGuardrail.sanitizedQuestion,
              documents: [],
              citations: [],
              reasoning: ["Retrieval skipped: governance-only request."],
              searchedRegions: [],
              excludedDocumentIds: [],
              evidenceScore: 0
            },
            inference: {
              provider: "federis-skipped",
              model: request.requestedModel,
              answer: "Inference was not executed.",
              confidence: 0,
              citations: [],
              notes: ["Governance-only request: the caller runs the generator."],
              latencyMs: 0,
              degraded: false
            },
            guardrail,
            hallucinationShield: buildSkippedHallucination("Hallucination shield was skipped: governance-only request."),
            explainability: [
              {
                claimId: "claim_governance_only",
                claim: "No claims were generated: governance-only request.",
                supportLevel: "UNSUPPORTED",
                supportingCitations: [],
                rationale: "No text answer was produced to evaluate.",
                confidence: 0
              }
            ],
            automationBiasCheck: null
          },
          auditEvents
        });
      }

      // Semantic cache: skip retrieval + inference entirely on a hit,
      // scoped to tenant+dataDomain+role (see semantic-cache.ts — retrieval
      // and policy outcomes depend on that context, not just the question
      // text). Disabled by default; excludes platform-context and
      // live-data questions regardless of config. Every guardrail/policy/
      // hallucination-shield check below this block still runs
      // unconditionally against whatever retrieval/inference ends up
      // populated here — a hit only skips the network calls, never the
      // safety checks, so a rule added after an entry was cached still
      // applies on every hit.
      const semanticCacheKey = {
        tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
        dataDomainId: requestContext.resource.dataDomainId ?? "unscoped",
        role: enrichedUser.role
      };
      // The cache key is the question text alone, so only a turn that means
      // the same thing in any conversation may use it: never a follow-up
      // ("explain more" depends on what came before) and never a
      // non-English turn (a cross-lingual embedding match would serve an
      // answer in the wrong language).
      const semanticCacheEligible =
        !!this.semanticCache?.enabled &&
        isSemanticCacheEligible(request.question) &&
        isEnglish(responseLanguage) &&
        !(intent ? intent.isFollowUp : conversationHistory.length > 0) &&
        !request.webEvidence?.length;
      const semanticCacheHit = semanticCacheEligible
        ? await this.semanticCache!.lookup(semanticCacheKey, preGuardrail.sanitizedQuestion)
        : null;

      let retrieval: RetrievalResult;
      let platformContext:
        | {
            guardrails?: unknown[]; policies?: unknown[];
            recentAuditEvents?: unknown[]; modelCatalog?: unknown;
          }
        | undefined;
      let inference: InferenceResult;
      let verifyThenTranslate = false;

      if (semanticCacheHit) {
        retrieval = semanticCacheHit.retrieval;
        platformContext = undefined; // cache-eligible questions never need it
        inference = {
          ...semanticCacheHit.inference,
          latencyMs: 0,
          notes: [
            ...semanticCacheHit.inference.notes,
            `Served from semantic cache (similarity ${semanticCacheHit.similarity.toFixed(3)}, cached ${new Date(semanticCacheHit.cachedAt).toISOString()}).`
          ]
        };
        this.metricsRegistry.incrementCounter("semantic_cache_hits_total");
        appendAudit(
          makeAuditEvent(
            requestId,
            traceId,
            ++auditSequence,
            user.id,
            "semantic_cache_hit",
            `Served from semantic cache (similarity ${semanticCacheHit.similarity.toFixed(3)})`,
            { similarity: semanticCacheHit.similarity, cachedAt: semanticCacheHit.cachedAt }
          )
        );
      } else {
        if (semanticCacheEligible) {
          this.metricsRegistry.incrementCounter("semantic_cache_misses_total");
        }

        // Fail-closed: check retrieval engine health before attempting
        if (this.serviceHealth && !this.serviceHealth.isAvailable("retrievalEngine")) {
          throw Object.assign(new Error("Retrieval engine unavailable"), { federisCode: "RETRIEVAL_SERVICE_UNAVAILABLE" });
        }

        const retrievalStartedAt = Date.now();
        // policyDecision.constraints.retrievalAllowed is false when the
        // workspace_entitlement/data_domain_isolation rules found no real
        // assignment (see policy-engine.ts) — CONSTRAIN, not DENY, so the
        // request still reaches here rather than being hard-stopped
        // earlier. Skip the real retrieval call entirely rather than let
        // it run against requestContext.resource.workspaceId/dataDomainId
        // (the resolved *default* ids, not a real grant) — retrieval-
        // engine.ts filters documents by matching those resolved ids, so
        // calling it here could surface content from whatever tenant/
        // workspace happens to own the default id, which this caller was
        // never actually granted access to. The rest of the pipeline
        // below already falls back to a general-knowledge (or explicit
        // no-evidence) answer when retrieval has nothing to offer.
        // A greeting/thanks/etc. carries no factual claim to ground — the
        // pipeline already knows this later (conversationalQuery, computed
        // after this point, forces hasCitationSupport=true and skips the
        // hallucination shield precisely because there's nothing to check
        // grounding against). Running real retrieval anyway wasted a full
        // search on every "hello", AND — for vector/BM25-backed providers
        // with no strong absolute relevance floor — a short, generic query
        // like "hello" can spuriously clear the score thresholds for up to
        // RETRIEVAL_OVERFETCH_LIMIT (40) unrelated documents by cosine-
        // similarity "hubness," which then rode along as real-looking
        // citations on a reply that never used them (chat.ts renders
        // whatever's in retrieval.citations as "N governed sources"
        // regardless of whether the answer was actually grounded in them).
        const isConversationalQuestion = turnIsConversational;
        // Answered from the attachment itself (the router's ATTACHMENT
        // route): searching the knowledge base would only bring unrelated
        // documents that the answer prompt then treats as the evidence.
        const answersFromAttachment = intent?.route === "ATTACHMENT" && (request.attachmentEvidence?.length ?? 0) > 0;
        retrieval = policyDecision.constraints.retrievalAllowed === false
          ? {
              query: preGuardrail.sanitizedQuestion,
              documents: [],
              citations: [],
              reasoning: [
                "Retrieval skipped — no workspace/data-domain has been assigned to this account yet, so there is nothing to search. Answered from general knowledge only; ask an administrator to grant workspace/data-domain access for document-grounded answers."
              ],
              searchedRegions: [],
              excludedDocumentIds: [],
              evidenceScore: 0
            }
          : isConversationalQuestion || answersFromAttachment
            ? {
                query: preGuardrail.sanitizedQuestion,
                documents: [],
                citations: [],
                reasoning: [
                  answersFromAttachment
                    ? "Retrieval skipped — the turn is answered from the user's attachment (routed ATTACHMENT)."
                    : "Retrieval skipped — the message is conversational (a greeting, thanks, or similar) with no factual claim to ground."
                ],
                searchedRegions: [],
                excludedDocumentIds: [],
                evidenceScore: 0
              }
            : await this.retrievalEngine.retrieve({
              question: retrievalQuery,
              tenantId: requestContext.resource.tenantId,
              dataDomainId: requestContext.resource.dataDomainId,
              workspaceId: requestContext.resource.workspaceId,
              requesterUserId: enrichedUser.id,
              requesterRoles: [enrichedUser.role],
              requesterDepartment: enrichedUser.department,
              asOf: new Date().toISOString(),
              targetRegion: request.targetRegion,
              requestedClassification: request.requestedClassification,
              policyDecision,
              sovereigntyDecision,
              requestedModel: request.requestedModel
            });
        this.metricsRegistry.recordTiming(
          "retrieval",
          Date.now() - retrievalStartedAt
        );
        if (request.webEvidence?.length) {
          const web = await this.sanitizeWebEvidence(request.webEvidence, requestContext);
          if (web.droppedResults > 0) {
            appendAudit(
              makeAuditEvent(requestId, traceId, ++auditSequence, user.id, "guardrail_decided",
                `Input guardrail dropped ${web.droppedResults} public-web result(s)`,
                { phase: "PRE_PROCESSING", scope: "web_evidence", droppedResults: web.droppedResults })
            );
          }
          retrieval = mergeWebEvidence(retrieval, web.evidence, new Date().toISOString());
        }
        // A turn about an attachment that also needs documents or the web
        // ("does this form meet our KYC policy?"): the attachment is evidence
        // the answer sees beside them, not only text in the question that a
        // grounded answer is told not to rely on.
        if (intent?.aboutAttachment && !answersFromAttachment && request.attachmentEvidence?.length) {
          retrieval = mergeAttachmentEvidence(retrieval, request.attachmentEvidence, new Date().toISOString(), {
            region: request.targetRegion,
            classification: request.requestedClassification
          });
        }
        this.metricsRegistry.incrementCounter(
          "retrieval_documents_total",
          retrieval.documents.length
        );
        appendAudit(
          makeAuditEvent(
            requestId,
            traceId,
            ++auditSequence,
            user.id,
            "retrieval_executed",
            `Retrieved ${retrieval.documents.length} approved documents`,
            retrieval
          )
        );

        // Fetch live platform context when the question is about guardrails,
        // policies, audit logs, or model catalog — not just RAG documents.
        if (this.adminRegistry && needsPlatformContext(request.question)) {
          try {
            const ops = await this.adminRegistry.getOperations();
            const catalog = await this.adminRegistry.getModelCatalog();
            const allAuditEvents = this.auditVault.listAll();
            const recentEvents = allAuditEvents.slice(-30);
            platformContext = {
              guardrails: ops?.guardrails ?? [],
              policies: ops?.policies ?? [],
              recentAuditEvents: recentEvents.map((e) => ({
                type: e.type,
                summary: e.summary,
                occurredAt: e.occurredAt,
                requestId: e.requestId
              })),
              modelCatalog: { models: catalog.models.map((m) => ({
                id: m.id, displayName: m.displayName, status: m.status,
                runtimeTarget: m.runtimeTarget, providerModelId: m.providerModelId
              })) }
            };
          } catch {
            // Platform context is best-effort — proceed without it if unavailable
          }
        }

        // Fail-closed: check inference gateway health before attempting
        if (this.serviceHealth && !this.serviceHealth.isAvailable("inferenceGateway")) {
          throw Object.assign(new Error("Inference gateway unavailable"), { federisCode: "INFERENCE_SERVICE_UNAVAILABLE" });
        }

        // Track queue depth for KEDA Prometheus autoscaler.
        const currentDepth = (this.metricsRegistry.snapshot().gauges["federis_inference_queue_depth"] ?? 0);
        this.metricsRegistry.setGauge("federis_inference_queue_depth", currentDepth + 1);

        // A grounded answer is generated in the evidence's language so the
        // hallucination shield can verify it against that evidence, then
        // translated (see translateVerifiedAnswer below). Small talk and
        // general-knowledge answers are generated in the user's language
        // directly — there is no evidence to verify them against.
        verifyThenTranslate =
          !isEnglish(responseLanguage) &&
          !turnIsConversational &&
          !platformContext &&
          (turnRequiresGrounding || hasSpecificCitationSupport(groundingQuestion, retrieval));

        const inferenceInput = {
          question: preGuardrail.sanitizedQuestion,
          requestedModel: request.requestedModel,
          retrieval,
          user: enrichedUser,
          ...(request.targetRegion ? { targetRegion: request.targetRegion } : {}),
          ...(platformContext ? { platformContext } : {}),
          ...(conversationHistory.length > 0 ? { history: conversationHistory } : {}),
          ...(!verifyThenTranslate && !isEnglish(responseLanguage) ? { responseLanguage } : {}),
          ...(intent ? { intent } : {}),
          ...(request.assistantCapabilities?.length ? { assistantCapabilities: request.assistantCapabilities } : {}),
          ...(request.assistantLimitations?.length ? { assistantLimitations: request.assistantLimitations } : {}),
          ...(request.sampling || request.maxOutputTokens
            ? { sampling: { ...request.sampling, ...(request.maxOutputTokens ? { maxTokens: request.maxOutputTokens } : {}) } }
            : {}),
          ...(metadata.images?.length ? { images: metadata.images } : {})
        };
        // executeStream()'s bridge sets metadata.onToken; when both it and
        // a real streaming adapter are available, relay tokens to it as
        // they arrive instead of awaiting one buffered result. Everything
        // downstream of this thunk (candidateAnswer, post-guardrail,
        // hallucination shield, receipts, audit) still runs against the
        // same InferenceResult shape either way — only how it's obtained
        // differs, so this is the only line that needs to know streaming
        // exists at all.
        const inferenceThunk = async (): Promise<InferenceResult> => {
          // No token relay when the answer will be translated (the client
          // would be shown English text that is then replaced) or may be held
          // for review (it must not reach the client before the decision).
          if (metadata.onToken && this.inferenceProvider.generateStream && !verifyThenTranslate && !answersMayBeHeld) {
            let streamedResult: InferenceResult | undefined;
            const suspended = suspensionWatch(this.adminRegistry, request.requestedModel, getMrmfRuntimeGate().streamRecheckIntervalMs);
            for await (const chunk of this.inferenceProvider.generateStream(inferenceInput)) {
              // Leaving the loop closes the upstream stream.
              if (await suspended()) throw new ModelSuspendedError(request.requestedModel);
              if (chunk.done) streamedResult = chunk.result;
              else metadata.onToken(chunk.token);
            }
            if (!streamedResult) {
              throw new Error("Inference stream ended without a result.");
            }
            return streamedResult;
          }
          return this.inferenceProvider.generate(inferenceInput);
        };
        inference = this.aiHypervisor
          ? await this.aiHypervisor.enforceExecutionBoundary(
              {
                requestId,
                traceId,
                userId: user.id,
                tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
                selectedModel: request.requestedModel
              },
              inferenceThunk
            )
          : await inferenceThunk();

        // Decrement queue depth now that this inference has completed.
        const postDepth = (this.metricsRegistry.snapshot().gauges["federis_inference_queue_depth"] ?? 1);
        this.metricsRegistry.setGauge("federis_inference_queue_depth", Math.max(0, postDepth - 1));

        this.metricsRegistry.recordTiming("inference", inference.latencyMs);
        if (inference.ttftMs !== undefined) {
          this.metricsRegistry.recordTiming("ttft", inference.ttftMs, requestId);
        }
        this.metricsRegistry.setCircuitState(
          inference.provider,
          inference.degraded ? "DEGRADED" : "CLOSED"
        );

        appendAudit(
          makeAuditEvent(
            requestId,
            traceId,
            ++auditSequence,
            user.id,
            "inference_executed",
            `Inference completed using ${inference.model}`,
            inference
          )
        );
      }

      const postGuardrailStartedAt = Date.now();
      const guardrail = await this.guardrailsEngine.reviewOutput({
        question: request.question,
        sanitizedQuestion: preGuardrail.sanitizedQuestion,
        retrieval,
        inference,
        preProcessing: preGuardrail,
        requestContext,
        ...(intent?.source === "llm" && intent.language ? { answerLanguage: intent.language.code } : {})
      });
      this.metricsRegistry.recordTiming(
        "guardrail_post",
        Date.now() - postGuardrailStartedAt
      );
      if (guardrail.action !== "ALLOW") {
        this.metricsRegistry.incrementCounter("guardrail_interventions_total");
      }
      appendAudit(
        makeAuditEvent(
          requestId,
          traceId,
          ++auditSequence,
          user.id,
          "guardrail_decided",
          `Guardrail action: ${guardrail.action}`,
          guardrail
        )
      );

      const conversationalQuery = turnIsConversational;
      // A trained LLM already knows what Kubernetes is, who wrote a given
      // book, general technical/world knowledge — it doesn't need a
      // retrieved document for that. Forcing "answer only from grounded
      // evidence" onto every non-conversational question meant the model
      // refused things it was fully capable of answering, any time
      // retrieval (correctly) found nothing relevant. Only require real
      // evidence when the question is actually about something regulated,
      // Federis-internal, account-specific, or time-sensitive — see
      // requiresGroundedEvidence — or when retrieval DID find something
      // (in which case use it, regardless of topic).
      // Uses !hasSpecificCitationSupport rather than a raw citations-length
      // check — the retrieval engine can return a handful of low-score,
      // coincidental token-overlap matches for almost any question, which
      // isn't real evidence; hasSpecificCitationSupport already exists to
      // tell that apart from a genuine specific match.
      // Grounding checks also count the user's own attachments as evidence.
      const groundingRetrieval = withAttachmentEvidence(retrieval, request.attachmentEvidence ?? [], {
        region: request.targetRegion,
        classification: request.requestedClassification
      });
      const hasRealCitationSupport = hasSpecificCitationSupport(groundingQuestion, groundingRetrieval);
      const generalKnowledgeQuery =
        !platformContext &&
        !conversationalQuery &&
        !hasRealCitationSupport &&
        !turnRequiresGrounding;
      const hasCitationSupport =
        platformContext ||
        conversationalQuery ||
        generalKnowledgeQuery ||
        hasRealCitationSupport;
      const unsupportedEvidenceAnswer =
        guardrail.action === "ALLOW" && !hasCitationSupport
          ? buildUnsupportedEvidenceAnswer(request.question)
          : undefined;
      const factualGroundedAnswer =
        guardrail.action === "ALLOW" && !unsupportedEvidenceAnswer
          ? buildShortFactualGroundedAnswer(groundingQuestion, retrieval)
          : undefined;
      const extractiveGroundedAnswer =
        guardrail.action === "ALLOW" && !unsupportedEvidenceAnswer && !factualGroundedAnswer
          ? buildExtractiveGroundedAnswer(groundingQuestion, retrieval)
          : undefined;
      const candidateAnswer =
        factualGroundedAnswer ??
        extractiveGroundedAnswer ??
        unsupportedEvidenceAnswer ??
        guardrail.modifiedAnswer ??
        inference.answer;
      // Regression: when the inference backend itself fails (upstream
      // rate-limited/overloaded/down), the queue worker's error handler
      // (see startWorkers() in inference-gateway/src/app.ts) stores a
      // well-formed InferenceFabricResponse whose `answer` field is just
      // the error text ("Federis AI inference worker refused the
      // request: vLLM upstream responded with status 429"), tagged with
      // provider "inference-gateway-worker-error". That error string then
      // flowed through candidateAnswer straight into the hallucination
      // shield as if it were a real generated claim — which of course had
      // zero overlap with the retrieved evidence, so the shield correctly
      // (but misleadingly) REFUSED it as "ungrounded", masking a plain
      // infra failure behind a confusing grounding-failure message.
      //
      // Deliberately checking the worker-error provider id, NOT the
      // broader `inference.degraded` flag — degraded is also set on
      // legitimate answers (e.g. ResilientInferenceProvider's circuit-
      // breaker fallback in inference-provider.ts, which still generates a
      // real, retrieval-grounded answer via the mock-secure adapter and
      // must still go through normal grounding checks like any other
      // answer).
      const inferenceFailureUngrounded =
        inference.provider === "inference-gateway-worker-error" &&
        candidateAnswer === inference.answer;
      const hallucinationStartedAt = Date.now();
      const hallucinationShield = await (guardrail.action === "REFUSE" ||
      guardrail.action === "REJECT"
        ? this.hallucinationShield.buildSkippedDecision({
            reason:
              "Hallucination shield was skipped because guardrails already blocked delivery."
          })
        : inferenceFailureUngrounded
          ? this.hallucinationShield.buildSkippedDecision({
              reason:
                "Hallucination shield was skipped because the inference backend failed before generating an answer to check — this is an infrastructure failure, not an ungrounded claim."
            })
        : unsupportedEvidenceAnswer
          ? Promise.resolve({
              action: "ALLOW" as const,
              reasons: [
                "Answered with an explicit no-evidence response because retrieved citations did not match the factual query."
              ],
              overallConfidence: 1,
              supportThreshold: 0,
              unsupportedClaims: [],
              explainability: [], automationBiasCheck: null
            })
        : platformContext
          ? Promise.resolve({
              action: "ALLOW" as const,
              reasons: ["Answer grounded in live platform state (guardrails, policies, audit log)."],
              overallConfidence: 1,
              supportThreshold: 0,
              unsupportedClaims: [],
              explainability: [], automationBiasCheck: null
            })
          : conversationalQuery
            ? Promise.resolve({
                action: "ALLOW" as const,
                reasons: ["Conversational message carries no factual claim that needs evidence grounding."],
                overallConfidence: 1,
                supportThreshold: 0,
                unsupportedClaims: [],
                explainability: [], automationBiasCheck: null
              })
            : generalKnowledgeQuery
              ? Promise.resolve({
                  action: "ALLOW" as const,
                  reasons: [
                    "General-knowledge answer — the question did not concern Federis-internal, regulated, or time-sensitive information, so no retrieved evidence was required. Not sourced from Federis-internal documents."
                  ],
                  // Deliberately not 1.0 — this was never checked against
                  // evidence (there wasn't any to check against), so it
                  // shouldn't read as "verified" the way a real grounded
                  // ALLOW does, and shouldn't suppress automation-bias
                  // review, which reads this value.
                  overallConfidence: 0.6,
                  supportThreshold: 0,
                  unsupportedClaims: [],
                  explainability: [], automationBiasCheck: null
                })
              : this.hallucinationShield.assess({
                  answer: candidateAnswer,
                  retrieval: groundingRetrieval
                }));
      this.metricsRegistry.recordTiming(
        "hallucination_shield",
        Date.now() - hallucinationStartedAt
      );
      appendAudit(
        makeAuditEvent(
          requestId,
          traceId,
          ++auditSequence,
          user.id,
          "hallucination_assessed",
          `Hallucination shield action: ${hallucinationShield.action}`,
          hallucinationShield
        )
      );

      const prePolicyFinalStatus =
        guardrail.action === "REFUSE" || guardrail.action === "REJECT"
          ? "REFUSED"
          : hallucinationShield.action === "REFUSE"
            ? "REFUSED"
            : "ANSWERED";
      const prePolicyFinalAnswer =
        guardrail.action === "REFUSE" || guardrail.action === "REJECT"
          ? candidateAnswer
          : inferenceFailureUngrounded
            ? "Federis AI could not generate a response because the inference backend is temporarily unavailable or rate-limited. Please retry the request in a moment."
            : hallucinationShield.action === "REFUSE"
              ? "Federis AI refuses to answer because one or more delivered claims could not be grounded to the retrieved evidence."
              : candidateAnswer;
      // Anything not generated in the user's language is translated here —
      // a verified grounded answer, a rule-based extractive answer, or a
      // Federis refusal/notice — BEFORE final-output policy, so policy
      // evaluates exactly the text that is delivered.
      const deliveredAnswer =
        !isEnglish(responseLanguage) && (verifyThenTranslate || prePolicyFinalAnswer !== inference.answer)
          ? await this.translateVerifiedAnswer({
              text: prePolicyFinalAnswer,
              language: responseLanguage,
              requestedModel: request.requestedModel,
              user: enrichedUser,
              targetRegion: request.targetRegion,
              audit: (summary, payload) =>
                appendAudit(makeAuditEvent(requestId, traceId, ++auditSequence, user.id, "response_translated", summary, payload))
            })
          : prePolicyFinalAnswer;
      const finalEnvNow = new Date();
      // The output check evaluates the answer as the context's text. The
      // context is validated as a request — whose question has a minimum
      // length a short answer ("Red", "Yes", "42") doesn't meet, and failed
      // every such reply with a 500 — so the answer goes in after validation.
      const validatedFinalContext = RequestContextSchema.parse({
        ...requestContext,
        environment: {
          ...requestContext.environment,
          evaluatedAt: finalEnvNow.toISOString(),
          requestHourUTC: finalEnvNow.getUTCHours(),
          requestDayOfWeek: finalEnvNow.getUTCDay()
        }
      });
      const finalRequestContext: typeof validatedFinalContext = {
        ...validatedFinalContext,
        question: deliveredAnswer,
        resource: { ...validatedFinalContext.resource, question: deliveredAnswer }
      };
      const finalPolicyDecision =
        await this.policyEngine.evaluate(finalRequestContext);
      appendAudit(
        makeAuditEvent(
          requestId,
          traceId,
          ++auditSequence,
          user.id,
          "final_policy_evaluated",
          `Final-output policy outcome: ${finalPolicyDecision.outcome}`,
          finalPolicyDecision
        )
      );
      // §61 — Automation-bias mitigation: check if confidence is below the
      // per-model threshold; if so, flag that human review is required before
      // acting on this output. The flag travels in the response trace so the
      // consuming application can render the appropriate UX gate.
      const tierControls = getMrmfRuntimeGate().tierControlsFor(answerTenantId, modelRecord?.mrmf?.riskTier);
      const automationBiasCheck =
        modelRecord?.mrmf
          ? checkAutomationBias(modelRecord.mrmf, hallucinationShield.overallConfidence, tierControls)
          : null;

      const releasable = finalPolicyDecision.outcome !== "DENY" && prePolicyFinalStatus === "ANSWERED";
      // §§60-61: under human-in-the-loop oversight the answer waits for a
      // reviewer instead of being returned; the requester receives it once
      // the review approves it (GET /api/review-holds/:id).
      const holdReason =
        releasable && this.responseReview && governingOversight
          ? reviewHoldReason(
              governingOversight.oversight,
              hallucinationShield.overallConfidence,
              modelRecord?.mrmf ? humanReviewThreshold(modelRecord.mrmf, tierControls) : tierControls.humanReviewConfidenceThreshold
            )
          : null;
      const reviewHold =
        holdReason && governingOversight?.oversight
          ? await this.responseReview!.hold(answerTenantId, {
              modelId: governingOversight.modelId,
              catalogModelId: routingDecision.selectedModel,
              useCase: governingOversight.oversight,
              tier: toCatalogTier(modelRecord?.mrmf?.riskTier ?? "CRITICAL"),
              requestId,
              requesterId: user.id,
              answer: deliveredAnswer,
              confidence: hallucinationShield.overallConfidence,
              reason: holdReason,
              slaHours: tierControls.responseReviewSlaHours
            }).then((held) => ({ reviewCaseId: held.id, reason: holdReason, dueAt: new Date(held.dueDate).toISOString() }))
          : undefined;
      if (reviewHold) {
        appendAudit(
          makeAuditEvent(requestId, traceId, ++auditSequence, user.id, "answer_held_for_review", `Answer held for human review: ${holdReason}`, reviewHold)
        );
      } else if (releasable && this.responseReview && governingOversight && tierControls.outputReviewSamplingRate > 0) {
        // §§60-61: a share of released answers is reviewed after the fact.
        await this.responseReview.sample(
          answerTenantId,
          {
            modelId: governingOversight.modelId,
            catalogModelId: routingDecision.selectedModel,
            tier: toCatalogTier(modelRecord?.mrmf?.riskTier ?? "CRITICAL"),
            requestId,
            requesterId: user.id,
            answer: deliveredAnswer,
            confidence: hallucinationShield.overallConfidence,
            reason: "random sample of released answers",
            slaHours: tierControls.responseReviewSlaHours
          },
          tierControls.outputReviewSamplingRate
        );
      }

      const finalStatus =
        finalPolicyDecision.outcome === "DENY"
          ? "DENIED"
          : reviewHold
            ? "HELD_FOR_REVIEW"
            : prePolicyFinalStatus;
      const finalAnswer =
        finalPolicyDecision.outcome === "DENY"
          ? "Federis AI withheld the generated response because final-output policy checks did not authorize its release."
          : reviewHold
            ? ErrorCatalogue.ANSWER_HELD_FOR_REVIEW.userMessage
            : deliveredAnswer;
      const explainability = hallucinationShield.explainability;
      // Prefer the real provider-reported token count over the character-count
      // estimate. Real usage reflects what was actually generated, so it is
      // used even when final-output policy withholds the answer from the
      // caller — the tokens were still spent.
      // What this request used: the engine's own count where it reports one.
      const usedPromptTokens = inference.usage?.promptTokens ?? estimateTokens(request.question);
      const usedCompletionTokens = inference.usage?.completionTokens ?? estimateTokens(finalAnswer);
      await this.tokenBudgetGovernor.finalize(
        tokenBudgetDecision,
        inference.usage?.totalTokens ??
          estimateTokens(request.question) + estimateTokens(finalAnswer),
        inference.usage
          ? { promptTokens: inference.usage.promptTokens, completionTokens: inference.usage.completionTokens }
          : undefined,
        routingDecision.selectedModel
      );
      budgetFinalized = true;

      appendAudit(
        makeAuditEvent(
          requestId,
          traceId,
          ++auditSequence,
          user.id,
          "response_delivered",
          `Response delivered with status ${finalStatus}`,
          {
            finalStatus,
            finalAnswer,
            // For usage analytics: the model that served it, how long it
            // took, and its tokens (reported by the engine, else estimated).
            model: routingDecision.selectedModel,
            latencyMs: inference.latencyMs,
            usage: {
              promptTokens: usedPromptTokens,
              completionTokens: usedCompletionTokens,
              totalTokens: inference.usage?.totalTokens ?? usedPromptTokens + usedCompletionTokens,
              reported: inference.usage !== undefined
            }
          }
        )
      );

      this.metricsRegistry.incrementCounter(
        finalStatus === "ANSWERED"
          ? "responses_answered_total"
          : finalStatus === "REFUSED"
            ? "responses_refused_total"
            : "responses_denied_total"
      );
      this.metricsRegistry.recordTiming("query_total", Date.now() - startedAt);

      if (this.modelOutputMonitor) {
        await this.modelOutputMonitor.record({
          modelId: inference.model,
          tenantId: requestContext.resource.tenantId ?? defaultTenantId(),
          requestId,
          recordedAt: Date.now(),
          latencyMs: inference.latencyMs,
          outputLengthChars: finalAnswer.length,
          refused: finalStatus !== "ANSWERED" || inference.degraded,
          confidence: hallucinationShield.overallConfidence
        });
      }

      // Only cache genuinely-fresh, fully-approved answers: a real miss
      // (never a hit — no point rewriting an unchanged entry) that made it
      // all the way through guardrails/hallucination-shield/final-policy
      // without being refused or denied. Fire-and-forget — a slow or failed
      // write should never add latency to this response; a future request
      // just sees a miss and calls the LLM again.
      if (
        semanticCacheEligible &&
        !semanticCacheHit &&
        finalStatus === "ANSWERED" &&
        this.semanticCache &&
        !hasUncachableLiveSource(retrieval)
      ) {
        void this.semanticCache.store(semanticCacheKey, preGuardrail.sanitizedQuestion, retrieval, inference);
      }

      return finalizeResponse({
        requestId,
        traceId,
        finalStatus,
        finalAnswer,
        trace: {
          traceId,
          requestId,
          policyDecision,
          finalPolicyDecision,
          routingDecision,
          tokenBudgetDecision,
          approvalDecision,
          sovereigntyDecision,
          retrieval,
          inference,
          guardrail,
          hallucinationShield,
          explainability,
          automationBiasCheck,
          ...(reviewHold ? { reviewHold } : {})
        },
        auditEvents
      });
    } catch (error) {
      if (!budgetFinalized) {
        await this.tokenBudgetGovernor.finalize(tokenBudgetDecision, 0);
      }
      throw error;
    }
  }

  async getInferenceReceipt(receiptId: string): Promise<InferenceReceipt | null> {
    return this.inferenceReceiptRepository
      ? this.inferenceReceiptRepository.getById(receiptId)
      : this.inferenceReceipts.get(receiptId) ?? null;
  }

  async getInferenceReceiptByRequestId(requestId: string): Promise<InferenceReceipt | null> {
    return this.inferenceReceiptRepository
      ? this.inferenceReceiptRepository.getByRequestId(requestId)
      : (() => {
          const receiptId = this.receiptByRequestId.get(requestId);
          return receiptId ? this.inferenceReceipts.get(receiptId) ?? null : null;
        })();
  }

  // ── Streaming execution ──────────────────────────────────────────────────
  // Runs the exact same pipeline as execute() — retrieval, guardrails,
  // policy, hallucination shield, receipts, audit — completely unchanged;
  // the only difference is that the single inference call inside it (see
  // the inferenceThunk built above) relays tokens through metadata.onToken
  // as they arrive, when a real streaming adapter is available. This
  // function's job is purely to bridge that synchronous callback into an
  // async generator: it doesn't duplicate or re-derive any pipeline logic,
  // so it can never drift out of sync with what execute() actually decides
  // is the final answer.
  //
  // Reconciliation, not a special "retract" event: many answers are never
  // literally `inference.answer` at all — a guardrail/hallucination REFUSE
  // replaces it with a safe refusal message, and even an ALLOWed answer can
  // be replaced by a rule-based extractive/factual/no-evidence answer (see
  // `candidateAnswer` in execute()). Rather than special-case each of those
  // reasons here, the "done" event always carries the true
  // `response.finalAnswer` and callers MUST treat it as the source of
  // truth for what to display — reconciling against it (not trusting the
  // concatenation of streamed tokens) is what makes every one of those
  // substitution cases display correctly with no extra event type needed.
  //
  // Fail-closed rules:
  //   - Pre-pipeline denial / no streaming adapter reachable → the whole
  //     pipeline still runs; if it fails, yields a single error chunk.
  //   - Connection/provider failure mid-stream → yields an error chunk
  //     (retract:true — tokens already sent must be discarded, nothing to
  //     reconcile against since the pipeline never produced a final answer).
  async *executeStream(
    rawRequest: unknown,
    metadata: QueryExecutionMetadata = {}
  ): AsyncGenerator<
    | { type: "token"; token: string }
    | { type: "done"; response: QueryResponse }
    | { type: "error"; errorCode: string; message: string; retract: boolean }
  > {
    // A minimal async channel bridging inferenceThunk's synchronous
    // onToken() calls (deep inside execute()) to this generator's `yield`
    // boundary. JS's single-threaded event loop makes this safe without
    // any external locking: pushToken only ever runs to completion before
    // the generator's own code resumes.
    const pending: string[] = [];
    let wake: (() => void) | undefined;
    const onToken = (token: string): void => {
      pending.push(token);
      wake?.();
      wake = undefined;
    };

    let outcome: { response: QueryResponse } | { error: unknown } | undefined;
    const execution = this.execute(rawRequest, { ...metadata, onToken })
      .then((response) => {
        outcome = { response };
      })
      .catch((error: unknown) => {
        outcome = { error };
      });

    while (!outcome || pending.length > 0) {
      if (pending.length > 0) {
        yield { type: "token", token: pending.shift()! };
        continue;
      }
      await Promise.race([new Promise<void>((resolve) => { wake = resolve; }), execution]);
    }

    if ("error" in outcome!) {
      const error = outcome.error;
      const federisCode = (error as { federisCode?: string })?.federisCode;
      // This branch used to be a dead end for observability: it only ever
      // yielded a generic SSE error chunk with no server-side trace at
      // all, so a real production failure here was invisible in logs —
      // only visible to the end user as "the AI processing service
      // encountered an error" with nothing to diagnose it by afterward.
      this.metricsRegistry.incrementCounter("stream_pipeline_failures_total");
      console.error("[query-service.executeStream] pipeline failed:", error);
      // Both known service-unavailable checks fire before the inference
      // call is ever reached (retrieval-service check during retrieval;
      // inference-gateway health check immediately before inferenceThunk),
      // so `pending` is guaranteed empty and nothing was ever streamed to
      // retract — retract:false here matches that, same as the pre-
      // streaming implementation.
      if (federisCode === "RETRIEVAL_SERVICE_UNAVAILABLE") {
        yield {
          type: "error",
          errorCode: "FEDERIS-5002",
          message: "The knowledge retrieval service is temporarily unavailable. Your request could not be completed. Please try again shortly.",
          retract: false
        };
        return;
      }
      // The kill switch stopped the answer mid-stream: withdraw what was shown.
      if (federisCode === "MODEL_SUSPENDED") {
        yield {
          type: "error",
          errorCode: ErrorCatalogue.MODEL_SUSPENDED.code,
          message: ErrorCatalogue.MODEL_SUSPENDED.userMessage,
          retract: true
        };
        return;
      }
      if (federisCode === "INFERENCE_SERVICE_UNAVAILABLE") {
        yield {
          type: "error",
          errorCode: "FEDERIS-5001",
          message: "The AI processing service is temporarily unavailable. Your request has not been processed. Please try again in a few minutes.",
          retract: false
        };
        return;
      }
      // Any other failure (including a streaming adapter dying mid-stream,
      // after some tokens may already have been relayed) — fail closed
      // with a generic message rather than leaking internal error text to
      // the browser, and retract:true since tokens may already be on the
      // client's screen with no final answer to reconcile them against.
      yield {
        type: "error",
        errorCode: "FEDERIS-5001",
        message: "The AI processing service encountered an error. Your request has not been processed. Please try again.",
        retract: true
      };
      return;
    }

    yield { type: "done", response: outcome!.response };
  }
}
