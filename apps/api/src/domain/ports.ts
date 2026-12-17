import type {
  AuditEventFilters,
  AuditEvent,
  AuditVaultPosture,
  ChatIntent,
  ConversationTurn,
  DocumentRecord,
  GuardrailDecision,
  HallucinationShieldDecision,
  PreGuardrailResult,
  InferenceResult,
  PolicyDecision,
  QueryResponse,
  RequestContext,
  QueryRequest,
  ResponseLanguage,
  RetrievalResult,
  SourceType,
  SovereigntyDecision,
  User,
  MetricsSnapshot,
  Sampling,
  InferenceImage,
  ToolConversation
} from "@federis/contracts";

type MaybePromise<T> = T | Promise<T>;

export interface UserDirectory {
  getUserById(userId: string): User | undefined;
  listUsers(): User[];
}

export type AuthPrincipal = {
  subject: string;
  userId: string;
  displayName?: string;
  issuer?: string;
  audience?: string | string[];
  roles: string[];
  tenantId?: string;
  tenantName?: string;
  department?: string;
  claims?: Record<string, unknown>;
};

export interface AuthVerifier {
  verifyAuthorizationHeader(header: string | undefined): Promise<AuthPrincipal>;
}

export interface PolicyEngine {
  evaluate(
    requestContext: RequestContext
  ): PolicyDecision | Promise<PolicyDecision>;
}

export interface SovereigntyEngine {
  decide(input: {
    user: User;
    request: QueryRequest;
    policyDecision: PolicyDecision;
  }): SovereigntyDecision;
}

export interface RetrievalEngine {
  retrieve(input: {
    question: string;
    tenantId?: QueryRequest["tenantId"];
    dataDomainId?: QueryRequest["dataDomainId"];
    workspaceId?: QueryRequest["workspaceId"];
    requesterUserId?: string;
    requesterRoles?: string[];
    requesterDepartment?: string;
    asOf?: string;
    targetRegion: QueryRequest["targetRegion"];
    requestedClassification: QueryRequest["requestedClassification"];
    policyDecision: PolicyDecision;
    sovereigntyDecision: SovereigntyDecision;
    requestedModel?: string;
  }): MaybePromise<RetrievalResult>;

  listDocuments(): MaybePromise<DocumentRecord[]>;
}

export type RetrievalSearchInput = {
  question: string;
  tenantId?: QueryRequest["tenantId"];
  dataDomainId?: QueryRequest["dataDomainId"];
  requesterUserId?: string;
  requesterRoles?: string[];
  requesterDepartment?: string;
  asOf?: string;
  allowedRegions: QueryRequest["targetRegion"][];
  maxClassification: QueryRequest["requestedClassification"];
  blockedSourceTypes: SourceType[];
  limit: number;
  /** The model the request runs on — also the model that classifies it (database routing). */
  requestedModel?: string;
  /**
   * "audit": a cheap keyword-only lookup used to record which matching
   * documents sovereignty rules excluded — providers that would embed the
   * question or call a live system (vector stores, live database query,
   * core banking) return nothing for it. Defaults to "answer".
   */
  purpose?: "answer" | "audit";
  /**
   * Called when the search had to fall back (e.g. keyword search only, no
   * embedding model selected), so the result can be marked degraded.
   */
  onDegraded?: (reason: string) => void;
};

export type RetrievalSearchMatch = {
  document: DocumentRecord;
  score: number;
  excerpt: string;
};

export interface RetrievalProvider {
  search(input: RetrievalSearchInput): MaybePromise<RetrievalSearchMatch[]>;
  listDocuments(): MaybePromise<DocumentRecord[]>;
  upsertDocuments(documents: DocumentRecord[]): MaybePromise<void>;
  describe(): MaybePromise<{
    id: string;
    mode: "in-memory" | "opensearch" | "solr" | "vector" | "milvus" | "hybrid" | "iceberg";
    indexedDocuments: number;
    capabilities: string[];
  }>;
  // Purges every indexed document carrying this sourceId — used when a
  // document source or data connector is deleted, so removing the
  // control-plane record also removes what it indexed instead of leaving
  // orphaned, still-retrievable content behind. Optional because not every
  // provider implementation has caught up yet; callers should treat a
  // missing implementation as "nothing to purge" rather than fail the
  // delete outright.
  deleteBySourceId?(sourceId: string): MaybePromise<void>;
  // The other chunks of one parent document (ids "<parent>-chunk-N") in a
  // tenant — a targeted lookup used to recover a matched chunk's siblings
  // without scanning the whole corpus. Optional: callers fall back to
  // listDocuments() when a provider doesn't implement it.
  listDocumentsByParent?(input: { tenantId: string; parentDocumentId: string; limit: number }): MaybePromise<DocumentRecord[]>;
  // Patches only the tenantId field on already-indexed documents, in place
  // — no re-chunking, no re-embedding (tenantId is metadata, never part of
  // the embedded text). Exists for the tenant-id backfill script
  // (scripts/backfill-document-tenant-ids.ts): correcting a document's
  // tenant after the fact via upsertDocuments() would force a full,
  // unnecessary (and, at real corpus size, costly/rate-limited) re-embed of
  // every document just to change one metadata field. Optional because not
  // every provider implementation has caught up yet — the backfill script
  // falls back to the slower upsertDocuments() re-embed path when this is
  // absent, logging that it's doing so.
  updateDocumentTenantIds?(
    updates: Array<{ id: string; tenantId: string | undefined }>
  ): MaybePromise<void>;
}

// Optional post-retrieval, pre-evidence-selection re-scoring stage (the
// "search" model role in the admin-configurable Model Registry). Takes
// whatever RetrievalSearchMatch[] the provider(s) returned and hands back
// the same shape, re-scored/re-ordered — selectEvidenceForContext()
// downstream is completely unaware a reranker ran at all, since it just
// sorts by .score like it always has. No implementation is wired in by
// default (ProviderBackedRetrievalEngine's reranker constructor param is
// optional): retrieval behaves exactly as before unless one is configured.
export interface Reranker {
  rerank(input: {
    question: string;
    candidates: RetrievalSearchMatch[];
    tenantId?: string;
    requesterUserId?: string;
  }): MaybePromise<RetrievalSearchMatch[]>;
}

export type InferenceStreamChunk =
  | { done: false; token: string }
  | { done: true; result: InferenceResult };

// One inference call. `question` is the current turn only; prior turns
// travel in `history`. See @federis/contracts' InferenceFabricRequestSchema
// for `responseLanguage`/`task`/`intent`.
export type InferenceCallInput = {
  question: string;
  requestedModel: string;
  retrieval: RetrievalResult;
  user: User;
  targetRegion?: string;
  platformContext?: Record<string, unknown>;
  history?: ConversationTurn[];
  responseLanguage?: ResponseLanguage;
  task?: "answer" | "translate" | "instruction" | "tools" | "guard";
  /** task "guard": the prompt and the answer the guard model checks. */
  guardTarget?: { prompt: string; response?: string };
  /** Chat-template arguments for an OpenAI-compatible engine (vLLM chat_template_kwargs). */
  chatTemplateKwargs?: Record<string, unknown>;
  intent?: ChatIntent;
  /** What the assistant can do on this turn (@federis/contracts assistant-identity.ts). */
  assistantCapabilities?: string[];
  /** …and what it can't. */
  assistantLimitations?: string[];
  /** JSON Schema the output must follow, enforced where the runtime supports it. */
  responseSchema?: Record<string, unknown>;
  /** The caller's own sampling settings for this answer (@federis/contracts Sampling). */
  sampling?: Sampling;
  /** The current turn's images, for an answering model that reads them itself. */
  images?: InferenceImage[];
  /** task "tools": the caller's conversation and tools, sent as given. */
  toolConversation?: ToolConversation;
};

export interface InferenceProvider {
  generate(input: InferenceCallInput): InferenceResult | Promise<InferenceResult>;

  // Optional streaming interface — adapters implement this when the backend
  // supports token-by-token delivery (vLLM, ExternalOpenAI, Bedrock).
  // Falls back to generate() if not implemented.
  generateStream?(input: InferenceCallInput): AsyncGenerator<InferenceStreamChunk>;

  // Whether a configured runtime can serve this model: the same adapter choice
  // generate() makes. Optional; a provider without it is asked at generate().
  supportsModel?(model: string): boolean;
}

export interface GuardrailsEngine {
  inspectInput(input: {
    question: string;
    requestContext: RequestContext;
    /** The turn's attachments (their extracted or read text), screened before the answer model sees them. */
    attachments?: Array<{ name: string; text: string }>;
    /** The model that will answer — the judge when no guard model is chosen. */
    answeringModel?: string;
  }): MaybePromise<PreGuardrailResult>;

  reviewOutput(input: {
    question: string;
    sanitizedQuestion: string;
    retrieval: RetrievalResult;
    inference: InferenceResult;
    preProcessing: PreGuardrailResult;
    requestContext?: RequestContext;
    /** The answer's language as the intent model read the turn (ISO 639-1), for language-specific checkers. */
    answerLanguage?: string;
  }): MaybePromise<GuardrailDecision>;

  buildRejectedDecision(input: {
    preProcessing: PreGuardrailResult;
  }): GuardrailDecision;

  buildSkippedDecision(input: {
    question: string;
    reason: string;
  }): GuardrailDecision;
}

export type SensitiveValueTokenizeInput = {
  label: string;
  value: string;
  requestContext?: RequestContext;
};

export type SensitiveValueTokenizeResult = {
  token: string;
  label: string;
  createdAt: string;
  expiresAt?: string;
};

export type SensitiveValueUnmaskInput = {
  token: string;
  requesterUserId: string;
  approvedBy: string;
  purpose: string;
  changeRequestId: string;
  approvalId: string;
};

export type SensitiveValueUnmaskResult = {
  token: string;
  label: string;
  value: string;
  createdAt: string;
  revealedAt: string;
};

export interface TokenVault {
  tokenize(input: SensitiveValueTokenizeInput): MaybePromise<SensitiveValueTokenizeResult>;
  unmask(input: SensitiveValueUnmaskInput): MaybePromise<SensitiveValueUnmaskResult>;
  describe(): {
    mode: "file" | "http";
    reversible: true;
    externalized: boolean;
  };
}

export interface HallucinationShield {
  assess(input: {
    answer: string;
    retrieval: RetrievalResult;
  }): MaybePromise<HallucinationShieldDecision>;

  buildSkippedDecision(input: {
    reason: string;
  }): MaybePromise<HallucinationShieldDecision>;
}

export interface AuditVault {
  append(event: Omit<AuditEvent, "integrity">): AuditEvent;
  listAll(): AuditEvent[];
  listByRequestId(requestId: string): AuditEvent[];
  listFiltered(filters: AuditEventFilters): AuditEvent[];
  describePosture(): AuditVaultPosture;
  verifyIntegrity(events?: AuditEvent[]): {
    verified: boolean;
    chainHeadHash: string;
    eventCount: number;
  };
}

export interface MetricsRegistry {
  incrementCounter(name: string, value?: number): void;
  // requestId is optional and purely additive — implementations that ignore
  // it keep today's "last value per name" behavior; InMemoryMetricsRegistry
  // uses it to keep timings attributable to the request that produced them
  // instead of one shared value concurrent requests overwrite.
  recordTiming(name: string, durationMs: number, requestId?: string): void;
  setCircuitState(name: string, state: string): void;
  setGauge(name: string, value: number): void;
  snapshot(): MetricsSnapshot;
}

export interface LlmObservabilitySink {
  recordQuery(response: QueryResponse): void | Promise<void>;
}

export interface EmbeddingAdapter {
  generateEmbeddings(texts: string[]): MaybePromise<number[][]>;
}
