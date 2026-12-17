import {
  compareClassification,
  isClassificationAtMost,
  RegionSchema,
  type DocumentRecord,
  type PolicyDecision,
  type QueryRequest,
  type RetrievalResult,
  type SovereigntyDecision
} from "@federis/contracts";

import { DEFAULT_WORKSPACE_ID } from "../domain/defaults.js";

import type {
  Reranker,
  RetrievalEngine,
  RetrievalProvider,
  RetrievalSearchInput,
  RetrievalSearchMatch
} from "../domain/ports.js";

import { registerRetrievalPurgeExtension } from "./session-context-store.js";
import { estimateTokens } from "./execution-governance.js";

// Looks up a document source's CURRENT trust status at query time — used to
// stop already-indexed content from a since-quarantined/rejected/revoked
// source from continuing to be retrieved. Trust-status transitions
// previously only touched an audit-trail column; nothing ever re-checked it
// at retrieval time, so revoking a source had zero effect on what queries
// could still cite.
export type SourceTrustLookup = (
  sourceId: string
) => Promise<{ trustStatus: string } | undefined>;

const RETRIEVAL_BLOCKED_TRUST_STATUSES = new Set(["QUARANTINED", "REJECTED", "REVOKED"]);

// A flat "always take the top N" cutoff doesn't fit every question — a
// single chunk can fully answer a narrow factual question (score falls off
// a cliff right after it), while a broad or multi-hop question can have a
// dozen-plus genuinely relevant chunks spread across a document (scores
// stay close together for a while). So there's no separate fixed ceiling
// here at all — keep adding scored-descending candidates while they're
// still relevant, and stop once relevance actually drops off.
// RETRIEVAL_OVERFETCH_LIMIT below is the only remaining outer bound (how
// many candidates exist to select from in the first place), not a second
// redundant cap layered on top of relevance filtering.
//
//   MIN_RESULT_COUNT — always include at least this many candidates (if
//     that many exist at all), even if relevance drops off fast, so a
//     borderline-relevant follow-up chunk isn't excluded outright.
//   MIN_RELEVANCE_SCORE — absolute floor (on the normalized [0,1) scale
//     from normalizeOpenSearchScore in retrieval-providers.ts) below which
//     a candidate isn't worth citing at all, regardless of how few results
//     there are so far.
//   RELEVANCE_DROPOFF_RATIO — relative floor: once a candidate's score
//     falls below this fraction of the top match's score, later candidates
//     are "clearly worse" rather than "roughly as relevant", so stop there
//     instead of padding the citation list with weaker matches.
const MIN_RESULT_COUNT = 2;
const MIN_RELEVANCE_SCORE = 0.35;
const RELEVANCE_DROPOFF_RATIO = 0.5;

// candidates must already be sorted by score descending.
const selectByRelevance = <T extends { score: number }>(candidates: T[]): T[] => {
  if (candidates.length === 0) return [];
  const topScore = candidates[0]!.score;
  const selected: T[] = [];
  for (const candidate of candidates) {
    if (selected.length >= MIN_RESULT_COUNT) {
      if (candidate.score < MIN_RELEVANCE_SCORE) break;
      if (candidate.score < topScore * RELEVANCE_DROPOFF_RATIO) break;
    }
    selected.push(candidate);
  }
  return selected;
};

// Dynamic evidence selection ("retrieve wide, send narrow") — a SECOND,
// separate narrowing pass that runs on the final matched+sibling-recovered
// set, right before it becomes the LLM's evidence, distinct from
// selectByRelevance above (which governs the broader candidate pool and,
// for the entity/exact-match strategies, is bypassed entirely — see
// specific_record_lookup/specific_record_ambiguous below, which is exactly
// how a single query previously reached ~80 recovered sibling chunks and a
// ~7.7k-token prompt with nothing downstream ever narrowing it back down).
// candidates must be RetrievalSearchMatch-shaped but need not be pre-sorted.
export interface EvidenceSelectionConfig {
  maxEvidenceTokens: number;
  minRelevanceScore: number;
  scoreGapThreshold: number;
  maxEvidenceChunks: number;
}

export const DEFAULT_EVIDENCE_SELECTION_CONFIG: EvidenceSelectionConfig = {
  maxEvidenceTokens: 3_000,
  minRelevanceScore: MIN_RELEVANCE_SCORE,
  scoreGapThreshold: 0.75,
  maxEvidenceChunks: 12
};

export interface EvidenceSelectionMetrics {
  retrievedCount: number;
  dedupedCount: number;
  selectedCount: number;
  retrievedTokens: number;
  selectedTokens: number;
  siblingChunksFound: number;
  siblingChunksSelected: number;
}

// Sibling chunks inherit their parent match's exact score (see
// recoverSiblingChunks below) rather than being independently scored, so
// they naturally sit right next to their parent in the sorted list and pass
// the score-gap test as a unit along with it — the token budget, not the
// score gap, is what ultimately bounds a runaway sibling set (e.g. the
// observed 80-sibling case), while genuinely necessary continuation chunks
// for a single relevant record are never excluded purely for having "only"
// the same score as an already-included match.
// Live structured-database answers (database-query-retrieval-provider.ts
// prefixes their ids "dbq_").
const isLiveQueryResult = (candidate: RetrievalSearchMatch): boolean =>
  candidate.document.sourceType === "STRUCTURED_DATABASE" && candidate.document.id.startsWith("dbq_");

export const selectEvidenceForContext = (
  candidates: RetrievalSearchMatch[],
  config: EvidenceSelectionConfig = DEFAULT_EVIDENCE_SELECTION_CONFIG,
  siblingDocumentIds: ReadonlySet<string> = new Set()
): { selected: RetrievalSearchMatch[]; metrics: EvidenceSelectionMetrics } => {
  const sorted = [...candidates].sort((a, b) => b.score - a.score);

  // Collapse exact/near-identical bodies (whitespace/case-normalized)
  // before scoring selection — a repeated enumeration entry or duplicate
  // ingested copy (the same source record re-appearing via two ingestion
  // paths, or two overlapping chunk windows landing on identical text)
  // shouldn't consume two slots of the evidence budget when one carries the
  // same information. Scoped to the SAME derived parent document — two
  // chunks that happen to share identical text but belong to genuinely
  // different records (e.g. two customers whose account-type field both
  // say "savings") must never be collapsed into one, since that would
  // silently drop a distinct governed record from the citation list rather
  // than merely trim redundant prompt text.
  const seenKeys = new Set<string>();
  const deduped: RetrievalSearchMatch[] = [];
  for (const candidate of sorted) {
    const normalizedBody = candidate.document.body.trim().toLowerCase().replace(/\s+/gu, " ");
    const key = `${deriveParentDocumentId(candidate.document)}::${normalizedBody}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(candidate);
  }

  // Always include at least the single best match (when one exists) —
  // never return zero evidence for a genuinely relevant candidate. Unlike
  // selectByRelevance's own MIN_RESULT_COUNT=2 (tuned for broad candidate
  // retention), this floor is deliberately 1: a single dominant match with
  // a real score gap below it (a simple lookup question) should reach the
  // LLM as exactly one chunk, not be padded to two just to hit a count.
  // Every other candidate still gets a fair chance via the score-gap test
  // below — an equally strong second match (same score, e.g. a sibling)
  // passes that test on its own merits, not because of this floor.
  const floor = deduped.length > 0 ? 1 : 0;
  const topScore = deduped[0]?.score ?? 0;

  // Live database query results are always kept: each is the exact answer
  // from one database (a question can span several — one per loan book),
  // the provider already bounds their combined size, and a reranker that
  // scored a table of figures below a prose chunk must not drop it.
  const live = deduped.filter(isLiveQueryResult);
  const selected: RetrievalSearchMatch[] = [...live];
  let selectedTokens = live.reduce((sum, candidate) => sum + estimateTokens(candidate.document.body), 0);
  // The best document is kept next to them: a question that needs figures
  // and a policy needs both.
  let documentsSelected = 0;
  for (const candidate of deduped) {
    if (isLiveQueryResult(candidate)) continue;
    if (selected.length >= config.maxEvidenceChunks) break;
    if (documentsSelected < floor) {
      // Floor items are included regardless of the token budget — never
      // return zero evidence when at least one relevant candidate exists.
      selected.push(candidate);
      selectedTokens += estimateTokens(candidate.document.body);
      documentsSelected += 1;
      continue;
    }
    const passesScoreGap =
      candidate.score >= topScore * config.scoreGapThreshold &&
      candidate.score >= config.minRelevanceScore;
    if (!passesScoreGap) break;
    const candidateTokens = estimateTokens(candidate.document.body);
    if (selectedTokens + candidateTokens > config.maxEvidenceTokens) break;
    selected.push(candidate);
    selectedTokens += candidateTokens;
    documentsSelected += 1;
  }

  selected.sort((a, b) => b.score - a.score);

  const retrievedTokens = sorted.reduce(
    (sum, candidate) => sum + estimateTokens(candidate.document.body),
    0
  );

  return {
    selected,
    metrics: {
      retrievedCount: sorted.length,
      dedupedCount: sorted.length - deduped.length,
      selectedCount: selected.length,
      retrievedTokens,
      selectedTokens,
      siblingChunksFound: sorted.filter((candidate) => siblingDocumentIds.has(candidate.document.id))
        .length,
      siblingChunksSelected: selected.filter((candidate) => siblingDocumentIds.has(candidate.document.id))
        .length
    }
  };
};

// How many raw candidates to ask the provider for before that post-fetch
// filtering (and the relevance selection above) runs. Previously the
// provider was asked for exactly the final result count and the filters
// ran on that already-truncated set — so if even one top match got
// excluded (wrong workspace, expired, source since quarantined, etc.) the
// caller silently lost a citation instead of the next-best match
// backfilling it. Over-fetch a wide candidate pool, then filter, then let
// selectByRelevance decide how many of the survivors are actually worth
// keeping — this is now the only real ceiling on how many documents a
// single query can ever cite.
const RETRIEVAL_OVERFETCH_LIMIT = 40;

// A single source record can itself be split across multiple chunks by
// ingestion (a wide customer/account record with many fields can easily
// exceed one chunk's size) — the field a question needs (e.g. "balance")
// can land in a different chunk than the one whose text actually matched
// the question (e.g. the chunk with the customer's name). A chunk
// produced by either of the project's real chunking implementations
// (ingestion-worker.ts's splitTextRecursive, ingestion-scheduler.ts's
// DocumentChunker) always carries BOTH a `chunk-<index>` tag and an id
// ending `-chunk-<index>` — the only unambiguous chunk signal in the
// project today. DocumentRecord has no explicit parentDocumentId/
// chunkIndex field of its own (ingestion-scheduler.ts's ChunkMetadata
// computes both but never persists them past the id/tags string it
// builds) — this derives the same relationship back out of that existing
// convention rather than adding a new field that would duplicate it.
//
// Deliberately NOT keyed off connector-sync.ts's `-sync-<N>` id suffix:
// that suffix is reused there for an unrelated purpose for most connector
// types — the Nth independent Mongo/Postgres ROW, not a chunk of one
// shared document — and blindly stripping it would incorrectly group
// entirely different customers' records under one fake shared parent. A
// document with no chunk tag is trivially its own parent (nothing to
// recover siblings for).
const CHUNK_TAG_PATTERN = /^chunk-\d+$/u;
const CHUNK_ID_SUFFIX_PATTERN = /-chunk-\d+$/u;

const deriveParentDocumentId = (document: DocumentRecord): string =>
  document.tags.some((tag) => CHUNK_TAG_PATTERN.test(tag))
    ? document.id.replace(CHUNK_ID_SUFFIX_PATTERN, "")
    : document.id;

// The numeric N out of a "chunk-N" tag, if the document has one — undefined
// for a document with no chunk tag at all. Used to bias sibling recovery
// toward chunks physically near an already-matched one (see
// recoverSiblingChunks) rather than an arbitrary slice of the parent's
// chunks, which is the only thing "sibling" can mean once the parent is a
// large multi-page document (a 162-chunk regulatory PDF, say) rather than
// a short structured record (a customer's 3-chunk profile) — every chunk
// of a 162-chunk PDF shares one deriveParentDocumentId, but chunk 1 (a
// table of contents) is not remotely "the same record" as chunk 153 (an
// annexure form) just because they came from the same file.
const extractChunkIndex = (document: DocumentRecord): number | undefined => {
  const tag = document.tags.find((candidate) => CHUNK_TAG_PATTERN.test(candidate));
  if (!tag) return undefined;
  const value = Number.parseInt(tag.slice("chunk-".length), 10);
  return Number.isNaN(value) ? undefined : value;
};

// Defensive ceiling on how many sibling chunks of one already-identified
// relevant parent get recovered. A real single record's chunk count is
// normally tiny (a handful at most) — this only bounds worst-case
// pathological data, it isn't meant to bind in the normal case.
const MAX_SIBLING_CHUNKS_PER_PARENT = 20;

// Defensive ceiling on how many named-entity bundles a single question can
// fan out into. Each bundle triggers its own provider search (and, for a
// vector-backed provider, its own embedding call) run in parallel via
// Promise.all — this bounds worst-case concurrent embedding-provider load
// (rate limits/quota) per request; it isn't meant to bind for the normal
// 1-3 entity case.
const MAX_ENTITY_BUNDLES = 5;

// Structured-record identifier detection (applicationId/loanId/customerId/
// caseId/transaction ID/etc.). A single question that names one of these —
// "What is the status of LN-2026-1000?" — has exactly one correct answer
// document, but fuzzy BM25/vector scoring over a collection of
// similarly-shaped records (30 loan applications with near-identical
// schema, say) often can't discriminate which one that is, so scores
// cluster together and selectByRelevance keeps most or all of them —
// every one of which then gets its full body sent to the LLM (see
// buildEvidenceText in inference-provider.ts). For a query that only ever
// needed the one record this names explicitly, that's pure waste, and a
// real contributor to exhausting a shared per-minute token budget in just
// a couple of questions.
//
// Deliberately generic — not tied to "LN-" or any one tenant's naming
// convention: a short alphabetic prefix (a record-type code) followed by
// one or more digit groups, optionally hyphen/underscore-separated.
// Matches LN-2026-1000, AL-2026-500, CASE-2026-042, TXN-000123, CUST00098,
// EMP12345, etc. A false-positive "identifier" costs one extra retrieval
// query (see extractStructuredIdentifiers's caller) that simply finds no
// exact match and falls back to normal retrieval — never a wrong answer —
// so this pattern is deliberately permissive rather than narrowly tuned.
const IDENTIFIER_PATTERN = /\b[A-Za-z]{1,8}[-_]?\d{2,}(?:[-_]\d+)*\b/gu;
// Filters out short/low-entropy tokens that happen to match the shape
// above but aren't really record identifiers — "Q3", "COVID-19" (2 digits),
// a bare "V2" — without excluding genuine short codes like "EMP12345".
const MIN_IDENTIFIER_LENGTH = 5;
const MIN_IDENTIFIER_DIGITS = 4;

export const extractStructuredIdentifiers = (question: string): string[] => {
  const matches = question.match(IDENTIFIER_PATTERN) ?? [];
  const digitCount = (value: string): number => (value.match(/\d/gu) ?? []).length;
  return [
    ...new Set(
      matches.filter(
        (candidate) =>
          candidate.length >= MIN_IDENTIFIER_LENGTH && digitCount(candidate) >= MIN_IDENTIFIER_DIGITS
      )
    )
  ];
};

const escapeForRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// Whole-token containment, not a raw substring test — "LN-2026-100" must
// not match inside "LN-2026-1000", and matching is case-insensitive since
// identifiers are typically written consistently but a user's question
// might not preserve the exact case an upstream system stored it in.
export const identifierAppearsIn = (haystack: string, identifier: string): boolean => {
  const pattern = new RegExp(`(?<![a-z0-9])${escapeForRegExp(identifier.toLowerCase())}(?![a-z0-9])`, "u");
  return pattern.test(haystack.toLowerCase());
};

// Generalizes the identifier case above to ANY specific-record lookup, not
// just ones naming an explicit ID — "What is Rajesh Sharma's current
// savings account balance?" is just as much a single-record question as
// "What is the status of LN-2026-1000?", it just names its target record
// by person name + account type instead of by ID. The goal in both cases
// is the same: "determine the minimum set of records required to answer
// the question", not "detect an ID and retrieve one document".
//
// Deliberately generic — 2-4 consecutive Title-Case words, not any
// particular name list. A lone capitalized word (almost always the
// question's own leading word — "What"/"Show"/"List") never matches on
// its own, since the pattern requires at least 2 consecutive capitalized
// tokens.
const PERSON_NAME_PATTERN = /\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3}\b/gu;

// Generic banking product/account-type vocabulary — domain vocabulary
// (like IDENTIFIER_PATTERN's alphabetic prefixes), not tied to any one
// customer or record. Extend as new product types come up. Longer phrases
// listed first so e.g. "savings account" is matched as one thing, not
// found twice by "savings" and then again by nothing.
const ACCOUNT_TYPE_KEYWORDS: Array<[phrase: string, canonical: string]> = [
  ["fixed deposit", "fixed_deposit"],
  ["recurring deposit", "recurring_deposit"],
  ["credit card", "credit_card"],
  ["savings account", "savings"],
  ["current account", "current"],
  ["savings", "savings"],
  ["current", "current"],
  ["demat", "demat"],
  ["loan", "loan"],
  ["fd", "fixed_deposit"],
  ["rd", "recurring_deposit"]
];

// What field of the matched record the question is actually asking for.
// Informational only — this is what to EXTRACT from the resolved record,
// not a constraint on WHICH record is relevant, so it never filters
// candidates. Its presence alongside a named entity does reinforce "this
// is a specific-record lookup" and is useful for logs/reasoning.
const REQUESTED_FIELD_KEYWORDS: Array<[phrase: string, canonical: string]> = [
  ["email address", "email"],
  ["phone number", "phone"],
  ["contact number", "phone"],
  ["kyc status", "kyc_status"],
  ["credit score", "credit_score"],
  ["risk grade", "risk_grade"],
  ["balance", "balance"],
  ["email", "email"],
  ["phone", "phone"],
  ["kyc", "kyc_status"],
  ["address", "address"],
  ["status", "status"]
];

// "Which customers...", "list all...", "balances above ₹1 lakh" — explicit
// multi-record/enumeration intent. These still run the same relevance-
// ranked broad pipeline as "semantic" below; the label exists purely so
// the three intents this fix distinguishes (specific-record / multi-
// record / analytical) are each visible in the strategy field and logs,
// not silently collapsed into one "semantic" bucket.
const MULTI_RECORD_MARKERS = [
  /\ball\b/iu,
  /\bevery\b/iu,
  /\bwhich\b/iu,
  /\bhow many\b/iu,
  /\blist\b/iu,
  /\b(above|below|greater than|less than|more than|at least|over)\b/iu
];

// "Why are these customers high risk?", "what patterns exist..." — no
// structured attribute to filter on and no enumeration either; genuinely
// needs broad evidence for the model to reason over.
const ANALYTICAL_MARKERS = [/\bwhy\b/iu, /\bwhat patterns?\b/iu, /\bwhat trends?\b/iu, /\binsights?\b/iu, /\broot cause\b/iu, /\bexplain\b/iu];

const findKeyword = (question: string, table: Array<[phrase: string, canonical: string]>): string | undefined =>
  table.find(([phrase]) => new RegExp(`\\b${escapeForRegExp(phrase)}\\b`, "iu").test(question))?.[1];

export type EntityAttributes = {
  identifiers: string[];
  personNames: string[];
  accountType?: string;
  requestedField?: string;
};

// The raw, question-level extraction — matches the intermediate shape this
// fix is designed around: "identifier detection" generalized to "entity
// attribute detection" (customerName/accountType/requestedField, per the
// spec this implements). Exported for direct unit testing rather than only
// observable indirectly through a full retrieve() call.
export const extractEntityAttributes = (question: string): EntityAttributes => ({
  identifiers: extractStructuredIdentifiers(question),
  personNames: [...new Set(question.match(PERSON_NAME_PATTERN) ?? [])],
  accountType: findKeyword(question, ACCOUNT_TYPE_KEYWORDS),
  requestedField: findKeyword(question, REQUESTED_FIELD_KEYWORDS)
});

// One target record the question is asking about. A comparison question
// ("Compare LN-2026-1000 and LN-2026-1001", or "Rajesh Sharma's and Priya
// Singh's balances") names more than one of these — each becomes its own
// bundle, resolved independently, then unioned. accountType (if any) is a
// shared secondary constraint applied to every bundle, since it isn't
// itself naming a distinct target record.
export type EntityConstraintBundle = {
  primaryType: "identifier" | "personName";
  primaryValue: string;
  accountType?: string;
};

// Whichever attribute names more than one distinct value is the "primary"
// axis — identifiers take priority over person names when both are
// present (an ID is a stronger, less ambiguous signal than a name).
export const buildEntityConstraintBundles = (attributes: EntityAttributes): EntityConstraintBundle[] => {
  const primaryValues =
    attributes.identifiers.length > 0
      ? attributes.identifiers.map((value) => ({ primaryType: "identifier" as const, value }))
      : attributes.personNames.map((value) => ({ primaryType: "personName" as const, value }));

  return primaryValues.map(({ primaryType, value }) => ({
    primaryType,
    primaryValue: value,
    ...(attributes.accountType ? { accountType: attributes.accountType } : {})
  }));
};

export type RetrievalStrategy =
  // One or more named entities (by ID or by name+attributes), each
  // resolved to exactly one record after applying every constraint the
  // question provided.
  | "specific_record_lookup"
  // A named entity resolved to more than one candidate record even after
  // applying every available constraint — e.g. "Rajesh Sharma" alone
  // matching several accounts. All candidates are preserved as evidence
  // rather than one being picked arbitrarily.
  | "specific_record_ambiguous"
  // A named entity was detected but matched no indexed record at all —
  // fell back to broad retrieval rather than returning nothing, but that
  // fallback is still relevance-filtered, never the whole collection.
  | "specific_record_fallback_no_match"
  // Explicit enumeration/list/threshold-comparison intent, no specific
  // record named — broad retrieval, same pipeline as "semantic" below.
  | "multi_record"
  // Reasoning-over-evidence intent ("why", "what patterns") — broad
  // retrieval, same pipeline as "semantic" below.
  | "analytical"
  // No specific-record entity and no multi-record/analytical marker
  // matched — the default broad relevance-ranked pipeline.
  | "semantic";

type IndexedDocument = {
  document: DocumentRecord;
  titleTokens: Set<string>;
  bodyTokens: Set<string>;
  tagTokens: Set<string>;
  departmentTokens: Set<string>;
  allTokens: Set<string>;
};

const semanticSynonyms: Record<string, string[]> = {
  isr: ["surveillance", "reconnaissance", "monitoring"],
  readiness: ["posture", "status"],
  false: ["anomaly", "mitigation"],
  governance: ["policy", "review"],
  ops: ["operations", "operational"],
  commander: ["command", "operations"],
  mission: ["operations", "review"]
};

const ignoredQueryTokens = new Set([
  "redacted",
  "account",
  "email",
  "phone",
  "notify",
  "include"
]);

const DEFAULT_DATA_DOMAIN_ID = "domain_air_surveillance";

// Tenant is the hard security boundary — unlike workspace/dataDomain
// (which deliberately treat "unset" as a wildcard, see the comment above
// workspaceAllowed/dataDomainAllowed below), there must be no default
// tenant to silently fall back to here. A previous version defaulted a
// missing input.tenantId to a literal tenant id and, separately, treated
// an untagged document's tenantId as if it belonged to that same literal
// tenant — meaning any two callers that both lost their real tenant
// context (a bug upstream, a misconfigured caller, a test harness) would
// be silently pooled into visibility of whatever that one tenant's real
// indexed content was, and any document missing a tenantId would count as
// a member of it. Failing closed here — an absent tenant scope is a bug
// to surface loudly, not a value to guess — removes that wildcard.
const requireTenantId = (tenantId: string | undefined): string => {
  if (!tenantId) {
    throw new Error(
      "Tenant isolation violation: retrieval was invoked with no tenant context. Refusing to default to a shared tenant, which could leak cross-tenant data."
    );
  }
  return tenantId;
};

const isDocumentEffective = (
  document: DocumentRecord,
  asOf: string | undefined
): boolean => {
  if (document.supersededById) return false;
  const instant = asOf ? new Date(asOf).getTime() : Date.now();
  if (!Number.isFinite(instant)) return false;
  if (document.effectiveFrom && new Date(document.effectiveFrom).getTime() > instant) {
    return false;
  }
  if (document.effectiveUntil && new Date(document.effectiveUntil).getTime() < instant) {
    return false;
  }
  return true;
};

const isDocumentEntitled = (
  document: DocumentRecord,
  input: Pick<
    RetrievalSearchInput,
    "requesterUserId" | "requesterRoles" | "requesterDepartment"
  >
): boolean => {
  const hasAcl =
    document.allowedUserIds !== undefined ||
    document.allowedRoles !== undefined ||
    document.allowedDepartments !== undefined;
  if (!hasAcl) return true;

  const userMatch =
    Boolean(input.requesterUserId) &&
    (document.allowedUserIds ?? []).includes(input.requesterUserId ?? "");
  const roleMatch = (input.requesterRoles ?? []).some((role) =>
    (document.allowedRoles ?? []).includes(role)
  );
  const departmentMatch =
    Boolean(input.requesterDepartment) &&
    (document.allowedDepartments ?? []).includes(
      input.requesterDepartment ?? ""
    );
  return userMatch || roleMatch || departmentMatch;
};

const defaultDataDomainForRegion = (
  targetRegion: QueryRequest["targetRegion"]
): string =>
  targetRegion === "US" || targetRegion === "GLOBAL"
    ? "domain_coalition_intel"
    : DEFAULT_DATA_DOMAIN_ID;

const tokenize = (value: string): string[] =>
  value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 2);

const uniqueTokens = (tokens: string[]): Set<string> => new Set(tokens);

const expandTokens = (tokens: string[]): string[] => {
  const expanded = new Set(tokens);

  for (const token of tokens) {
    for (const synonym of semanticSynonyms[token] ?? []) {
      expanded.add(synonym);
    }
  }

  return [...expanded];
};

const countMatches = (tokens: string[], haystack: Set<string>): number =>
  tokens.filter((token) => haystack.has(token)).length;

const scoreDocument = (question: string, indexed: IndexedDocument): number => {
  const tokens = expandTokens(tokenize(question)).filter(
    (token) => !ignoredQueryTokens.has(token)
  );
  if (tokens.length === 0) {
    return 0;
  }

  const titleMatches = countMatches(tokens, indexed.titleTokens);
  const tagMatches = countMatches(tokens, indexed.tagTokens);
  const departmentMatches = countMatches(tokens, indexed.departmentTokens);
  const bodyMatches = countMatches(tokens, indexed.bodyTokens);

  const semanticCoverage =
    countMatches(tokens, indexed.allTokens) / tokens.length;
  const weighted =
    titleMatches * 0.35 +
    tagMatches * 0.25 +
    departmentMatches * 0.2 +
    bodyMatches * 0.15 +
    indexed.document.reliabilityScore * 0.05;

  return Number(
    Math.min(
      1,
      semanticCoverage * 0.6 + weighted / Math.max(tokens.length, 1)
    ).toFixed(4)
  );
};

const buildIndexedDocument = (document: DocumentRecord): IndexedDocument => {
  const titleTokens = uniqueTokens(tokenize(document.title));
  const bodyTokens = uniqueTokens(tokenize(document.body));
  const tagTokens = uniqueTokens(document.tags.flatMap((tag) => tokenize(tag)));
  const departmentTokens = uniqueTokens(tokenize(document.department ?? ""));

  return {
    document,
    titleTokens,
    bodyTokens,
    tagTokens,
    departmentTokens,
    allTokens: new Set([
      ...titleTokens,
      ...bodyTokens,
      ...tagTokens,
      ...departmentTokens
    ])
  };
};

const buildExcerpt = (question: string, document: DocumentRecord): string => {
  const expandedTokens = expandTokens(tokenize(question));
  const sentences = document.body
    .split(/(?<=[.!?])\s+(?=[A-Z(])/u)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const bestSentence =
    sentences
      .map((sentence) => ({
        sentence,
        score: countMatches(expandedTokens, uniqueTokens(tokenize(sentence)))
      }))
      .sort((left, right) => right.score - left.score)[0]?.sentence ??
    document.body;

  return bestSentence.slice(0, 180);
};

export class KeywordRetrievalProvider implements RetrievalProvider {
  private readonly indexedDocuments: IndexedDocument[];

  constructor(private readonly documents: DocumentRecord[]) {
    this.indexedDocuments = documents.map((document) =>
      buildIndexedDocument(document)
    );
  }

  listDocuments(): DocumentRecord[] {
    return [...this.documents];
  }

  upsertDocuments(documents: DocumentRecord[]): void {
    for (const document of documents) {
      const existingIndex = this.documents.findIndex(
        (candidate) => candidate.id === document.id
      );
      const indexedDocument = buildIndexedDocument(document);

      if (existingIndex >= 0) {
        this.documents[existingIndex] = document;
        this.indexedDocuments[existingIndex] = indexedDocument;
      } else {
        this.documents.push(document);
        this.indexedDocuments.push(indexedDocument);
      }
    }
  }

  updateDocumentTenantIds(
    updates: Array<{ id: string; tenantId: string | undefined }>
  ): void {
    for (const update of updates) {
      const existingIndex = this.documents.findIndex(
        (candidate) => candidate.id === update.id
      );
      if (existingIndex < 0) continue;

      const updatedDocument: DocumentRecord = {
        ...this.documents[existingIndex]!,
        ...(update.tenantId ? { tenantId: update.tenantId } : { tenantId: undefined })
      };
      this.documents[existingIndex] = updatedDocument;
      this.indexedDocuments[existingIndex] = buildIndexedDocument(updatedDocument);
    }
  }

  search(input: RetrievalSearchInput): RetrievalSearchMatch[] {
    const tenantId = requireTenantId(input.tenantId);
    const dataDomainId =
      input.dataDomainId ??
      defaultDataDomainForRegion(input.allowedRegions[0] ?? "IN");

    return this.indexedDocuments
      // Strict equality, no fallback on the document side either — an
      // untagged document (tenantId undefined) never matches any real
      // tenant scope. undefined === tenantId is always false here since
      // requireTenantId guarantees tenantId is a real, non-empty string.
      .filter(({ document }) => document.tenantId === tenantId)
      // Undefined document.dataDomainId means the source it was ingested
      // from was never assigned one (see sourceDataDomainId in
      // ingestion-worker.ts/ingestion-scheduler.ts) — global across data
      // domains within the tenant, same "unset is a wildcard, not a wall"
      // treatment workspaceId already gets (no equivalent filter clause
      // exists for it at all here).
      .filter(
        ({ document }) =>
          document.dataDomainId === undefined || document.dataDomainId === dataDomainId
      )
      .filter(({ document }) => input.allowedRegions.includes(document.region))
      .filter(
        ({ document }) =>
          !input.blockedSourceTypes.includes(document.sourceType)
      )
      .filter(({ document }) =>
        isClassificationAtMost(document.classification, input.maxClassification)
      )
      .filter(({ document }) => isDocumentEffective(document, input.asOf))
      .filter(({ document }) => isDocumentEntitled(document, input))
      .map((indexedDocument) => ({
        document: indexedDocument.document,
        score: scoreDocument(input.question, indexedDocument),
        excerpt: buildExcerpt(input.question, indexedDocument.document)
      }))
      .filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, input.limit);
  }

  deleteBySourceId(sourceId: string): void {
    for (let i = this.documents.length - 1; i >= 0; i--) {
      if (this.documents[i]!.sourceId === sourceId) {
        this.documents.splice(i, 1);
        this.indexedDocuments.splice(i, 1);
      }
    }
  }

  describe() {
    return {
      id: "keyword-pseudo-semantic",
      mode: "in-memory" as const,
      indexedDocuments: this.documents.length,
      capabilities: [
        "classification-filter",
        "region-filter",
        "source-type-filter",
        "tenant-filter",
        "data-domain-filter",
        "document-entitlement-filter",
        "document-effective-date-filter",
        "metadata-weighted-ranking"
      ]
    };
  }
}

// Story 057 — per-session retrieval context cache so it can be purged on session end
const sessionRetrievalCache = new Map<string, RetrievalResult>();

export const purgeSessionRetrievalContext = (sessionId: string): void => {
  sessionRetrievalCache.delete(sessionId);
};

// Register with the session-context-store so purgeSessionData() covers both stores
registerRetrievalPurgeExtension({ purgeSessionRetrievalContext });

export class ProviderBackedRetrievalEngine implements RetrievalEngine {
  private readonly evidenceSelectionConfig: EvidenceSelectionConfig;
  private readonly candidateTopK: number;

  constructor(
    private readonly provider: RetrievalProvider,
    // Optional so existing call sites/tests that don't care about trust
    // status keep working unchanged — without it, retrieval behaves exactly
    // as before (no trust check performed).
    private readonly sourceTrustLookup?: SourceTrustLookup,
    evidenceSelectionConfig?: EvidenceSelectionConfig,
    // How many candidates the provider overfetches per query BEFORE any
    // relevance filtering or evidence selection runs — governs recall, not
    // what reaches the LLM. Kept separate from evidenceSelectionConfig,
    // which governs the narrower, downstream "what does the LLM actually
    // see" decision.
    candidateTopK?: number,
    // Optional "search" model role (Model Registry) — re-scores
    // trustedApproved immediately before selectEvidenceForContext when
    // present; absent (the default for every existing call site) leaves
    // retrieval behaving exactly as it always has.
    private readonly reranker?: Reranker
  ) {
    this.evidenceSelectionConfig = evidenceSelectionConfig ?? DEFAULT_EVIDENCE_SELECTION_CONFIG;
    this.candidateTopK = candidateTopK ?? RETRIEVAL_OVERFETCH_LIMIT;
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    return this.provider.listDocuments();
  }

  async retrieve(input: {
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
    sessionId?: string;
    requestedModel?: string;
  }): Promise<RetrievalResult> {
    const {
      question,
      targetRegion,
      requestedClassification,
      policyDecision,
      sovereigntyDecision
    } = input;
    const tenantId = requireTenantId(input.tenantId);
    const dataDomainId =
      input.dataDomainId ?? defaultDataDomainForRegion(targetRegion);
    const workspaceId = input.workspaceId ?? DEFAULT_WORKSPACE_ID;
    const maxClassification = policyDecision.constraints.maxClassification;
    const effectiveClassification =
      compareClassification(requestedClassification, maxClassification) <= 0
        ? requestedClassification
        : maxClassification;

    // Workspace isolation is enforced here (post-search, provider-agnostic)
    // rather than inside each RetrievalProvider's own query — mirrors how
    // isDocumentEntitled/isDocumentEffective already work below, and avoids
    // having to teach every provider implementation (OpenSearch, Solr,
    // Qdrant, Milvus, Iceberg) a new query-time filter clause.
    //
    // Unlike tenantId (a hard security boundary that must always be an
    // exact, non-defaulted match — see requireTenantId above), an
    // untagged document's workspaceId or dataDomainId is simply not
    // checked at all — most existing documents and seed/test data predate
    // these fields, and defaulting both sides to a single platform value
    // would silently wall them off from every requester whose *user*
    // record resolves to a different workspace/data-domain, which is the
    // common case, not the exception. Only documents an admin has
    // explicitly tagged get isolated by that dimension; an unassigned
    // source's documents are global within the tenant instead.
    const workspaceAllowed = (document: DocumentRecord): boolean =>
      document.workspaceId === undefined || document.workspaceId === workspaceId;
    const dataDomainAllowed = (document: DocumentRecord): boolean =>
      document.dataDomainId === undefined || document.dataDomainId === dataDomainId;

    // Sibling chunks of a matched parent document are fetched only when an
    // entity match needs them, with a targeted per-parent lookup where the
    // provider has one — never a full-corpus scan per question (in
    // opensearch mode listDocuments() is a match_all of up to 10,000
    // documents with their vectors). Providers without the targeted lookup
    // fall back to one lazily-loaded listDocuments() per retrieval.
    let allDocumentsPromise: Promise<DocumentRecord[]> | undefined;
    const documentsForParent = async (parentDocumentId: string): Promise<DocumentRecord[]> => {
      if (this.provider.listDocumentsByParent) {
        return this.provider.listDocumentsByParent({ tenantId, parentDocumentId, limit: MAX_SIBLING_CHUNKS_PER_PARENT * 10 });
      }
      allDocumentsPromise ??= Promise.resolve(this.provider.listDocuments());
      return allDocumentsPromise;
    };
    // Audit trail of documents the search returned for this tenant but the
    // request may not use (workspace, data domain, effective date,
    // entitlement, source trust) — only ever this tenant's own candidates.
    const excludedDocumentIdSet = new Set<string>();
    // Documents of this tenant that match the question but sovereignty rules
    // keep out (a blocked region or source type) — recorded in the audit
    // trail. A keyword-only lookup with those two rules relaxed, run beside
    // the real search; providers that would embed the question or call a
    // live system sit it out (purpose "audit").
    const sovereigntyAuditPromise = Promise.resolve(
      this.provider.search({
        question,
        tenantId,
        dataDomainId,
        allowedRegions: [...RegionSchema.options],
        maxClassification: effectiveClassification,
        blockedSourceTypes: [],
        limit: this.candidateTopK,
        purpose: "audit"
      })
    ).catch((): RetrievalSearchMatch[] => []);

    const allowedRegions = sovereigntyDecision.allowedRegions.filter((region) =>
      policyDecision.constraints.allowedRegions.includes(region)
    );

    // Runs one provider search (the same overfetch limit and
    // tenant/region/classification/entitlement filters regardless of what
    // searchQuestion is) and applies the exact same post-fetch filter +
    // trust-check pipeline this method has always applied — factored out
    // so the identifier-aware exact-match path below and the normal broad
    // path can share it instead of duplicating it. This is "candidate
    // retrieval"; it deliberately does NOT decide what becomes final
    // evidence — that's a separate step below (selectByRelevance, or the
    // exact-match filter), per the requirement that overfetched candidates
    // must never automatically become final LLM evidence.
    // Shared authorization gate for a bare DocumentRecord that never went
    // through provider.search() at all (a recovered sibling chunk, see
    // recoverSiblingChunks below) — the same tenant/workspace/data-domain/
    // effective-date/entitlement checks runSearch's own filter chain
    // applies to every provider-returned candidate. tenantId is checked
    // explicitly here (runSearch doesn't need to — the provider is already
    // asked to scope its search to tenantId) because this scans
    // allDocuments directly, which listDocuments() returns unscoped.
    const passesStandardFilters = (document: DocumentRecord): boolean =>
      document.tenantId === tenantId &&
      workspaceAllowed(document) &&
      dataDomainAllowed(document) &&
      isDocumentEffective(document, input.asOf) &&
      isDocumentEntitled(document, input);

    // Re-checks each candidate's source trust status fresh at query time —
    // a source quarantined/rejected/revoked AFTER its content was indexed
    // must stop being retrievable immediately, not just get flagged in an
    // audit column nobody re-reads. Shared by runSearch's provider-returned
    // candidates and recoverSiblingChunks's directly-scanned candidates.
    const filterByTrust = async <T extends { document: DocumentRecord }>(items: T[]): Promise<T[]> => {
      if (!this.sourceTrustLookup) return items;
      const kept = await Promise.all(
        items.map(async (item): Promise<T[]> => {
          if (!item.document.sourceId) return [item];
          const trust = await this.sourceTrustLookup!(item.document.sourceId).catch(() => undefined);
          return trust && RETRIEVAL_BLOCKED_TRUST_STATUSES.has(trust.trustStatus) ? [] : [item];
        })
      );
      return kept.flat();
    };

    // Runs one provider search (the same overfetch limit and
    // tenant/region/classification/entitlement filters regardless of what
    // searchQuestion is) and applies the exact same post-fetch filter +
    // trust-check pipeline this method has always applied — factored out
    // so the identifier-aware exact-match path below and the normal broad
    // path can share it instead of duplicating it. This is "candidate
    // retrieval"; it deliberately does NOT decide what becomes final
    // evidence — that's a separate step below (selectByRelevance, or the
    // exact-match filter), per the requirement that overfetched candidates
    // must never automatically become final LLM evidence.
    // Memoized by exact search text within THIS retrieve() call only — not
    // across requests. Several callers below can end up searching the exact
    // same text (e.g. duplicate entity values, or the no-match fallback
    // re-searching the original question after entity searches already ran)
    // which would otherwise trigger a redundant embedding/provider call for
    // text already searched a moment ago.
    // Reasons the search ran in a reduced mode (keyword only, no embedding
    // model selected): reported on the result as degraded.
    const degradedReasons = new Set<string>();
    const searchCache = new Map<string, Promise<RetrievalSearchMatch[]>>();
    const runSearch = (searchQuestion: string): Promise<RetrievalSearchMatch[]> => {
      const cached = searchCache.get(searchQuestion);
      if (cached) return cached;

      const promise = (async () => {
        const approved = await this.provider.search({
          question: searchQuestion,
          tenantId,
          dataDomainId,
          allowedRegions,
          maxClassification: effectiveClassification,
          blockedSourceTypes: sovereigntyDecision.blockedSourceTypes,
          requesterUserId: input.requesterUserId,
          requesterRoles: input.requesterRoles,
          requesterDepartment: input.requesterDepartment,
          asOf: input.asOf,
          onDegraded: (reason: string) => degradedReasons.add(reason),
          limit: this.candidateTopK,
          ...(input.requestedModel ? { requestedModel: input.requestedModel } : {})
        });
        const entitledApproved = approved
          .filter(({ document }) => {
            const usable =
              workspaceAllowed(document) &&
              dataDomainAllowed(document) &&
              isDocumentEffective(document, input.asOf) &&
              isDocumentEntitled(document, input);
            if (!usable) excludedDocumentIdSet.add(document.id);
            return usable;
          })
          // Provider-returned order is relevance-ranked, but over-fetching plus
          // filtering can reorder which candidates survive — re-sort by score
          // before truncating so the final slice is still the best matches, not
          // just the first ones the provider happened to return.
          .sort((a, b) => b.score - a.score);

        const trusted = await filterByTrust(entitledApproved);
        const trustedIds = new Set(trusted.map(({ document }) => document.id));
        for (const { document } of entitledApproved) {
          if (!trustedIds.has(document.id)) excludedDocumentIdSet.add(document.id);
        }
        return trusted;
      })();

      searchCache.set(searchQuestion, promise);
      return promise;
    };

    // Step 4 of the required flow ("recover sibling chunks only when
    // necessary"): given a parent document id already confirmed relevant
    // (at least one of its chunks matched), pulls in that SAME parent's
    // other chunks directly from allDocuments — not from another fuzzy/
    // exact search, since a sibling chunk (e.g. one holding only
    // "balance") may share zero tokens with the question and would never
    // surface on its own. Still runs every candidate through the exact
    // same authorization + trust checks as any other evidence.
    const recoverSiblingChunks = async (
      parentDocumentId: string,
      alreadyMatched: RetrievalSearchMatch[]
    ): Promise<RetrievalSearchMatch[]> => {
      const alreadyMatchedIds = new Set(alreadyMatched.map((match) => match.document.id));
      // Recovered siblings are included because they belong to a
      // confirmed-relevant parent, not because of their own keyword/vector
      // relevance to the question — inheriting the parent's best matched
      // score keeps them from reading as low-confidence in the audit
      // trail/citations UI, rather than fabricating a score for content
      // that was never actually scored against the query.
      const bestScore = alreadyMatched.reduce((max, match) => Math.max(max, match.score), 0);

      const parentDocuments = await documentsForParent(parentDocumentId);
      const siblingDocuments = parentDocuments.filter(
        (document) =>
          !alreadyMatchedIds.has(document.id) &&
          deriveParentDocumentId(document) === parentDocumentId &&
          passesStandardFilters(document)
      );
      const trustChecked = await filterByTrust(
        siblingDocuments.map((document) => ({ document }))
      );

      // Bias toward chunks physically adjacent to an already-matched one —
      // genuine "continuation" context — rather than an arbitrary slice of
      // however `allDocuments` happens to be ordered. Without this, a large
      // multi-page document (many chunks under one shared parent id) has
      // its unrelated front matter (table of contents, acknowledgements)
      // recovered ahead of the content actually near the real match,
      // purely because it sorts first. Documents with no chunk index
      // (short structured records with no chunk tag at all, or a parent
      // that mixes tagged/untagged rows) sort last rather than being
      // dropped — MAX_SIBLING_CHUNKS_PER_PARENT still applies as the
      // final safety cap either way.
      const matchedIndices = alreadyMatched
        .map((match) => extractChunkIndex(match.document))
        .filter((index): index is number => index !== undefined);
      const proximityRank = (document: DocumentRecord): number => {
        const index = extractChunkIndex(document);
        if (index === undefined || matchedIndices.length === 0) return Number.POSITIVE_INFINITY;
        return Math.min(...matchedIndices.map((matchedIndex) => Math.abs(index - matchedIndex)));
      };
      const byProximity = [...trustChecked].sort(
        (a, b) => proximityRank(a.document) - proximityRank(b.document)
      );

      return byProximity.slice(0, MAX_SIBLING_CHUNKS_PER_PARENT).map(({ document }) => ({
        document,
        score: bestScore,
        excerpt: buildExcerpt(question, document)
      }));
    };

    const entityAttributes = extractEntityAttributes(question);
    const entityBundles = buildEntityConstraintBundles(entityAttributes).slice(0, MAX_ENTITY_BUNDLES);
    let retrievalStrategy: RetrievalStrategy;
    let candidateCount: number;
    let trustedApproved: RetrievalSearchMatch[];
    let siblingChunksRecovered = 0;
    // Tracked purely for the dynamic-evidence-selection metrics below —
    // does not affect which documents get recovered or selected.
    const siblingDocumentIds = new Set<string>();

    if (entityBundles.length > 0) {
      // Specific-record pass: search once per named entity (an ID, or a
      // person name — whichever this question named) — using the entity
      // value itself as the query text, so even a purely fuzzy scorer
      // ranks the one document containing that literal string highly —
      // then keep only candidates that genuinely contain it verbatim, AND
      // (when the question gave one) the shared accountType constraint
      // too. Applies every available constraint before deciding a bundle
      // is ambiguous, per the requirement — never picks a record
      // arbitrarily. This reuses the exact same provider/search
      // infrastructure and security filtering as normal retrieval — no
      // new datasource-specific code path per connector or field type —
      // it just asks a much more targeted question of it.
      const resolveBundle = async (
        bundle: EntityConstraintBundle
      ): Promise<{ matchesByParent: Map<string, RetrievalSearchMatch[]>; candidateCount: number }> => {
        const candidates = await runSearch(bundle.primaryValue);
        const primaryMatches = candidates.filter(
          (candidate) =>
            identifierAppearsIn(candidate.document.title, bundle.primaryValue) ||
            identifierAppearsIn(candidate.document.body, bundle.primaryValue)
        );
        const fullyConstrained = bundle.accountType
          ? primaryMatches.filter(
              (candidate) =>
                identifierAppearsIn(candidate.document.title, bundle.accountType!) ||
                identifierAppearsIn(candidate.document.body, bundle.accountType!)
            )
          : primaryMatches;
        // Prefer the fully-constrained result whenever it actually narrows
        // things down; if the extra constraint (e.g. account type)
        // matched nothing textually, fall back to the primary-only
        // matches rather than concluding the entity itself doesn't exist —
        // it may just be phrased differently than the constraint keyword
        // expected.
        const resolvedChunks =
          bundle.accountType && fullyConstrained.length > 0 ? fullyConstrained : primaryMatches;

        // A named entity's answer can be split across multiple chunks of
        // the SAME source record — grouping by parent here is what tells
        // "several chunks of one real record" (not ambiguous) apart from
        // "chunks belonging to several different records" (genuinely
        // ambiguous, handled below), instead of the raw chunk count doing
        // that job and mistaking the former for the latter.
        const matchesByParent = new Map<string, RetrievalSearchMatch[]>();
        for (const match of resolvedChunks) {
          const parentId = deriveParentDocumentId(match.document);
          const existing = matchesByParent.get(parentId) ?? [];
          existing.push(match);
          matchesByParent.set(parentId, existing);
        }
        return { matchesByParent, candidateCount: candidates.length };
      };

      const resolutions = await Promise.all(entityBundles.map(resolveBundle));
      const resolvedMatchesById = new Map<string, RetrievalSearchMatch>();
      let entityCandidateCount = 0;
      let anyResolved = false;
      let anyAmbiguous = false;

      for (const resolution of resolutions) {
        entityCandidateCount += resolution.candidateCount;
        const parentIds = [...resolution.matchesByParent.keys()];
        if (parentIds.length === 0) continue;
        anyResolved = true;
        if (parentIds.length > 1) anyAmbiguous = true;

        // Recover the full relevant chunk set for EVERY parent this bundle
        // touched — including the ambiguous case, so whichever record the
        // question actually meant (or whichever the user clarifies) has
        // its complete context available already, not just the one chunk
        // that happened to match the fuzzy/exact search.
        for (const parentId of parentIds) {
          const matchedChunksForParent = resolution.matchesByParent.get(parentId)!;
          for (const match of matchedChunksForParent) {
            resolvedMatchesById.set(match.document.id, match);
          }
          const siblings = await recoverSiblingChunks(parentId, matchedChunksForParent);
          siblingChunksRecovered += siblings.length;
          for (const sibling of siblings) {
            resolvedMatchesById.set(sibling.document.id, sibling);
            siblingDocumentIds.add(sibling.document.id);
          }
        }
      }
      const resolvedMatches = [...resolvedMatchesById.values()].sort((a, b) => b.score - a.score);

      if (!anyResolved) {
        // None of the named entities matched anything indexed (typo, wrong
        // tenant's data, genuinely nonexistent record) — fall back to
        // broad retrieval rather than returning nothing, but this never
        // means "send the whole collection": the normal selectByRelevance
        // narrowing below still applies exactly as it does for any other
        // query.
        retrievalStrategy = "specific_record_fallback_no_match";
        const fallbackCandidates = await runSearch(question);
        candidateCount = entityCandidateCount + fallbackCandidates.length;
        trustedApproved = selectByRelevance(fallbackCandidates);
      } else if (anyAmbiguous) {
        // A named entity still maps to more than one PARENT RECORD even
        // after applying every constraint the question gave (e.g. "Rajesh
        // Sharma" alone matching Savings A, Savings B, and a Current
        // account — not merely several chunks of the same account)  —
        // preserve every candidate record's full (sibling-recovered)
        // context as evidence so the answer can present the ambiguity or
        // ask which one, rather than arbitrarily picking one.
        retrievalStrategy = "specific_record_ambiguous";
        candidateCount = entityCandidateCount;
        trustedApproved = resolvedMatches;
      } else {
        // Every named entity resolved to exactly one record — a document
        // that literally contains the entity the question named (and, if
        // given, its account-type constraint) is definitionally the
        // answer, not a "maybe relevant enough" fuzzy candidate —
        // selectByRelevance's dropoff threshold (tuned for semantic
        // search) has no business second-guessing it. resolvedMatches may
        // include sibling chunks the fuzzy/exact search itself never
        // touched (recovered above) — the minimum sufficient evidence for
        // this one record, not just its single best-matching chunk.
        retrievalStrategy = "specific_record_lookup";
        candidateCount = entityCandidateCount;
        trustedApproved = resolvedMatches;
      }
    } else {
      // No specific-record entity attributes detected at all. All three
      // remaining intents run the exact same relevance-ranked broad
      // pipeline — candidates (up to RETRIEVAL_OVERFETCH_LIMIT of them,
      // score-descending) must never become the evidence sent to the LLM
      // by itself; selectByRelevance is the real "final evidence
      // selection" step. Only the strategy label differs between them,
      // purely for observability — none of them provide a reliable
      // structured attribute to filter on, so there's nothing to filter by.
      retrievalStrategy = MULTI_RECORD_MARKERS.some((pattern) => pattern.test(question))
        ? "multi_record"
        : ANALYTICAL_MARKERS.some((pattern) => pattern.test(question))
          ? "analytical"
          : "semantic";
      const candidates = await runSearch(question);
      candidateCount = candidates.length;
      trustedApproved = selectByRelevance(candidates);
    }

    // Observability only — counts, a strategy label, and safe field-name
    // labels (requestedField, entityCount), never document content,
    // question text, or the actual entity values named (an ID, or a
    // customer's name, are exactly the kind of thing this must not log in
    // a regulated-data tenant).
    const approxPromptTokens = trustedApproved.reduce(
      (sum, item) => sum + estimateTokens(item.document.body),
      0
    );
    console.info(
      JSON.stringify({
        event: "retrieval_strategy_selected",
        retrievalStrategy,
        candidateCount,
        finalEvidenceCount: trustedApproved.length,
        approxPromptTokens,
        entityCount: entityBundles.length,
        requestedField: entityAttributes.requestedField,
        siblingChunksRecovered
      })
    );

    // Optional "search" model role reranking — re-scores trustedApproved in
    // place before evidence selection sorts/trims by .score. A no-op
    // (returns the input unchanged) whenever no reranker is configured or
    // no search model is assigned for this tenant, so every deployment that
    // hasn't opted in via the Model Registry sees identical behavior to
    // before this existed.
    if (this.reranker) {
      trustedApproved = await this.reranker.rerank({
        question,
        candidates: trustedApproved,
        tenantId,
        requesterUserId: input.requesterUserId
      });
    }

    // Dynamic evidence selection ("retrieve wide, send narrow") — narrows
    // trustedApproved (which, for the entity/exact-match strategies above,
    // bypasses selectByRelevance entirely and can include every recovered
    // sibling chunk) down to the minimum sufficient evidence for the LLM.
    // candidateCount/excludedDocumentIds/siblingChunksRecovered below stay
    // computed against the full retrieved set — this only narrows what
    // actually becomes the LLM's evidence, never what the audit trail
    // claims was considered.
    const { selected: selectedForContext, metrics: evidenceSelectionMetrics } =
      selectEvidenceForContext(trustedApproved, this.evidenceSelectionConfig, siblingDocumentIds);
    console.info(
      JSON.stringify({
        event: "retrieval_evidence_selected",
        retrievalStrategy,
        retrievedCandidateCount: candidateCount,
        rerankedCandidateCount: trustedApproved.length,
        ...evidenceSelectionMetrics,
        selectionRatio:
          evidenceSelectionMetrics.retrievedTokens === 0
            ? 1
            : Number(
                (evidenceSelectionMetrics.selectedTokens / evidenceSelectionMetrics.retrievedTokens).toFixed(2)
              )
      })
    );

    for (const { document } of await sovereigntyAuditPromise) {
      if (
        document.tenantId === tenantId &&
        (!allowedRegions.includes(document.region) ||
          sovereigntyDecision.blockedRegions.includes(document.region) ||
          sovereigntyDecision.blockedSourceTypes.includes(document.sourceType))
      ) {
        excludedDocumentIdSet.add(document.id);
      }
    }
    const excludedDocumentIds = [...excludedDocumentIdSet];

    const evidenceScore =
      selectedForContext.length === 0
        ? 0
        : selectedForContext.reduce((sum, item) => sum + item.score, 0) /
          selectedForContext.length;
    const matchedDepartments = new Set(
      selectedForContext
        .map(({ document }) => document.department)
        .filter((department): department is string => Boolean(department))
    );

    const result: RetrievalResult = {
      query: question,
      documents: selectedForContext.map(({ document }) => document),
      citations: selectedForContext.map(({ document, score, excerpt }) => ({
        documentId: document.id,
        title: document.title,
        excerpt,
        region: document.region,
        classification: document.classification,
        score: Number(score.toFixed(2))
      })),
      reasoning: [
        ...[...degradedReasons].map((reason) => `Retrieval degraded — ${reason}`),
        ...(selectedForContext.length === 0
          ? [
              "No approved documents matched the request inside the allowed sovereignty and classification boundary.",
              retrievalStrategy === "specific_record_fallback_no_match"
                ? `A specific record was named in the question (by ID or by name/attributes) but matched no indexed document; fell back to broad retrieval, which also found nothing within the allowed boundary.`
                : `Retrieval strategy: ${retrievalStrategy} (candidates considered: ${candidateCount}).`
            ]
          : [
              `Retrieved ${selectedForContext.length} grounded documents from sovereignty region ${targetRegion}.`,
              `Effective classification ceiling was ${effectiveClassification}.`,
              `Tenant, data-domain, and workspace boundary: ${tenantId}/${dataDomainId}/${workspaceId}.`,
              "Document entitlements and effective-date metadata were enforced before citation construction.",
              `Blocked source pools: ${sovereigntyDecision.blockedSourceTypes.join(", ")}.`,
              retrievalStrategy === "specific_record_lookup"
                ? `Ranking mode: exact structured/entity match — bypassed fuzzy relevance scoring entirely.`
                : retrievalStrategy === "specific_record_ambiguous"
                  ? `Ranking mode: exact structured/entity match, but a named entity resolved to more than one candidate record after applying every available constraint — all candidates preserved rather than one picked arbitrarily; consider asking the user to disambiguate.`
                  : `Ranking mode: weighted pseudo-semantic retrieval across title, body, tags, and department metadata.`,
              `Matched departments: ${[...matchedDepartments].join(", ")}.`,
              `Retrieval strategy: ${retrievalStrategy} (candidates considered: ${candidateCount}, ranked: ${trustedApproved.length}, evidence selected: ${selectedForContext.length}).`
            ])
      ],
      searchedRegions: [...sovereigntyDecision.allowedRegions],
      excludedDocumentIds,
      ...(degradedReasons.size > 0 ? { degraded: { reasons: [...degradedReasons] } } : {}),
      evidenceScore: Number(evidenceScore.toFixed(2)),
      retrievalStrategy,
      candidateCount,
      siblingChunksRecovered
    };

    // Story 057 — cache result so it can be purged on session end
    if (input.sessionId) {
      sessionRetrievalCache.set(input.sessionId, result);
    }

    return result;
  }
}

export class KeywordRetrievalEngine extends ProviderBackedRetrievalEngine {
  constructor(documents: DocumentRecord[]) {
    super(new KeywordRetrievalProvider(documents));
  }
}
