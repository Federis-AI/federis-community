import {
  ClassificationSchema,
  DocumentRecordSchema,
  type DocumentRecord
} from "@federis/contracts";

import type {
  EmbeddingAdapter,
  RetrievalProvider,
  RetrievalSearchInput,
  RetrievalSearchMatch
} from "../domain/ports.js";
import {
  NO_EMBEDDING_MODEL_MESSAGE,
  type EmbeddingTarget,
  type KnowledgeIndexStore,
  type TenantEmbeddingResolver
} from "./knowledge-embedding.js";

type ProviderFetch = typeof fetch;

type ExternalProviderOptions = {
  fetcher: ProviderFetch;
  timeoutMs: number;
  apiKey?: string;
};

type OpenSearchProviderOptions = ExternalProviderOptions & {
  baseUrl: string;
  index: string;
  // Optional — when present, upsertDocuments() embeds and stores a vector
  // alongside each document, and search() runs a real hybrid (BM25 + k-NN)
  // query instead of pure keyword. Absent keeps this provider exactly as
  // before: pure BM25 keyword search, no vector field written or queried.
  embeddingAdapter?: EmbeddingAdapter;
  vectorDimensions?: number;
  // Called when a search, index or delete request fails, so a broken or
  // unreachable index is visible (logs/metrics) instead of only showing up
  // as answers with no evidence.
  onError?: (operation: "search" | "index" | "ensure-index", error: unknown) => void;
  // Documents per _bulk request — keeps each request well inside the
  // request timeout and OpenSearch's request-size limit.
  bulkBatchSize?: number;
  // Each tenant's own embedding model (knowledge-embedding.ts): ingestion
  // and search use the model, index and vector size the tenant selected in
  // the Model Registry instead of embeddingAdapter/index above. With no
  // model selected, ingestion is refused and search is keyword-only,
  // reported as degraded.
  tenantEmbeddings?: TenantEmbeddingResolver;
};

// Never read back from the index: the vector is only used by the k-NN query
// itself, and returning it would add ~1,536 numbers to every hit.
const SOURCE_EXCLUDES = ["embedding"];

type SolrProviderOptions = ExternalProviderOptions & {
  baseUrl: string;
  collection: string;
};

type QdrantProviderOptions = ExternalProviderOptions & {
  baseUrl: string;
  collection: string;
  embeddingAdapter: EmbeddingAdapter;
};

type MilvusProviderOptions = ExternalProviderOptions & {
  baseUrl: string;
  collection: string;
  embeddingAdapter: EmbeddingAdapter;
};

const classifications = ClassificationSchema.options;
const DEFAULT_DATA_DOMAIN_ID = "domain_air_surveillance";

// Tenant is the hard security boundary. A missing input.tenantId used to
// silently default to a literal tenant id here — meaning any caller that
// lost its real tenant context (an upstream bug, a misconfigured caller)
// would have its query filter transparently scoped to whatever that one
// tenant's real indexed content was, a cross-tenant leak vector. Failing
// closed surfaces a missing tenant scope as a loud bug instead.
const requireTenantId = (tenantId: string | undefined): string => {
  if (!tenantId) {
    throw new Error(
      "Tenant isolation violation: retrieval was invoked with no tenant context. Refusing to default to a shared tenant, which could leak cross-tenant data."
    );
  }
  return tenantId;
};

const classificationsAtMost = (
  maxClassification: RetrievalSearchInput["maxClassification"]
) => classifications.slice(0, classifications.indexOf(maxClassification) + 1);

const withTimeout = async <T>(
  timeoutMs: number,
  callback: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await callback(controller.signal);
  } finally {
    clearTimeout(timeout);
  }
};

const normalizeBaseUrl = (baseUrl: string): string =>
  baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;

const buildHeaders = (apiKey?: string): Record<string, string> => {
  if (!apiKey) {
    return { "content-type": "application/json" };
  }

  const hasScheme = /^(ApiKey|Basic|Bearer)\s/u.test(apiKey);
  return {
    "content-type": "application/json",
    authorization: hasScheme ? apiKey : `ApiKey ${apiKey}`,
    ...(!hasScheme ? { "api-key": apiKey } : {})
  };
};

const parseExternalDocument = (value: unknown): DocumentRecord | undefined => {
  const candidate =
    typeof value === "object" && value !== null && "document" in value
      ? (value as { document?: unknown }).document
      : value;
  const parsed = DocumentRecordSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
};

const fallbackExcerpt = (
  _question: string,
  document: DocumentRecord
): string => {
  // Return the full document body as the excerpt so the hallucination shield
  // can match claims against the complete text rather than a single sentence.
  // The body is already passed to the LLM in the inference prompt, so grounding
  // checks must cover the same scope.
  return document.body.slice(0, 2000);
};

const toQdrantPointId = (documentId: string): string => {
  let hash = 0;
  for (const character of documentId) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  const hex = hash.toString(16).padStart(32, "0").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

// OpenSearch's default BM25 similarity has no fixed upper bound — a strong
// multi-term match routinely scores well into double digits (verified live
// against this deployment's index: the chunk actually titled "Customer Due
// Diligence (CDD) Procedure" scored 18.7 for a CDD question). The previous
// `Math.min(1, score)` clamp flattened every score above 1 down to exactly
// 1, which for real queries is the common case, not the exception — it
// silently destroyed the ranking signal between a near-perfect match and a
// barely-relevant one, both landing at the same 1.0, and callers ranking
// or displaying "relevance" off that score saw a meaningless flat 100% for
// almost everything. `score / (score + 1)` is strictly monotonic (so
// relative ranking is fully preserved) and bounded to [0, 1) without ever
// clamping information away — a raw score of 18.7 maps to ~0.95, a raw
// score of 1 maps to 0.5, matching how confident each actually is.
const normalizeOpenSearchScore = (rawScore: number | undefined): number => {
  const score = rawScore ?? 0.5;
  if (score <= 0) return 0;
  return score / (score + 1);
};

const quoteFilterValue = (value: string): string =>
  `"${value.replace(/(["\\])/g, "\\$1")}"`;

const buildMilvusFilter = (input: RetrievalSearchInput): string => {
  const clauses = [
    `tenantId == ${quoteFilterValue(requireTenantId(input.tenantId))}`,
    `dataDomainId == ${quoteFilterValue(input.dataDomainId ?? DEFAULT_DATA_DOMAIN_ID)}`,
    `region in [${input.allowedRegions.map(quoteFilterValue).join(", ")}]`,
    `classification in [${classificationsAtMost(input.maxClassification).map(quoteFilterValue).join(", ")}]`
  ];

  if (input.blockedSourceTypes.length > 0) {
    clauses.push(
      `sourceType not in [${input.blockedSourceTypes.map(quoteFilterValue).join(", ")}]`
    );
  }

  return clauses.join(" && ");
};

export class OpenSearchRetrievalProvider implements RetrievalProvider, KnowledgeIndexStore {
  private readonly baseUrl: string;
  private readonly ensuredIndices = new Set<string>();

  constructor(private readonly options: OpenSearchProviderOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
  }

  // Idempotently creates the index with a knn_vector mapping for the
  // "embedding" field, so real vectors can be written and k-NN-queried.
  // Only called when an embeddingAdapter is configured — without one,
  // this provider stays exactly as it was: relying on OpenSearch's default
  // dynamic mapping, never touching index settings.
  //
  // knn_vector can't be added to an index after it's created with a plain
  // dynamic mapping (index.knn is a static, index-creation-time-only
  // setting) — an index that was already written to before vector search
  // was turned on needs a fresh index name (FEDERIS_OPENSEARCH_INDEX) to
  // pick this mapping up; this method can't retrofit one in place. It
  // fails open: an already-exists (or any other) response here just skips
  // the mapping step rather than blocking ingestion, since search() itself
  // already tolerates a knn query failing (falls back to BM25-only
  // results via the merge in search()).
  private async ensureIndex(
    index: string = this.options.index,
    dimensions: number = this.options.vectorDimensions ?? 1536
  ): Promise<void> {
    if (this.ensuredIndices.has(index)) {
      return;
    }
    try {
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(`${this.baseUrl}/${encodeURIComponent(index)}`, {
          method: "PUT",
          signal,
          headers: buildHeaders(this.options.apiKey),
          body: JSON.stringify({
            settings: { index: { knn: true } },
            mappings: {
              properties: {
                embedding: {
                  type: "knn_vector",
                  dimension: dimensions,
                  method: {
                    name: "hnsw",
                    engine: "lucene",
                    space_type: "cosinesimil",
                    parameters: { ef_construction: 128, m: 24 }
                  }
                }
              }
            }
          })
        })
      );
      // 400 is resource_already_exists_exception: the index is already there
      // (its mapping is never touched — a k-NN mapping can't be retrofitted).
      if (response.ok || response.status === 400) {
        this.ensuredIndices.add(index);
      } else {
        this.options.onError?.("ensure-index", new Error(`OpenSearch index creation returned HTTP ${response.status}.`));
      }
    } catch (error) {
      // Tried again on the next index/search call instead of being marked
      // done: a first write into a missing index would otherwise create it
      // without the k-NN mapping, leaving vector search off for good.
      this.options.onError?.("ensure-index", error);
    }
  }

  private parseHit(hit: {
    _id?: string;
    _score?: number;
    _source?: unknown;
  }): DocumentRecord | undefined {
    const rawSource = hit._source;
    const needsEnrichment =
      typeof rawSource === "object" && rawSource !== null && !("id" in rawSource);
    const enriched = needsEnrichment
      ? {
          id: hit._id,
          department: "General",
          sourceType: "POLICY_CIRCULAR",
          tags: [],
          reliabilityScore: 0.8,
          createdAt: (rawSource as Record<string, unknown>).created_at ?? new Date(0).toISOString(),
          ...rawSource,
          ...((rawSource as Record<string, unknown>).created_at
            ? { createdAt: (rawSource as Record<string, unknown>).created_at }
            : {})
        }
      : rawSource;
    return parseExternalDocument(enriched);
  }

  private parseHits(
    hits: Array<{ _id?: string; _score?: number; _source?: unknown }>
  ): DocumentRecord[] {
    return hits.flatMap((hit) => {
      const document = this.parseHit(hit);
      return document ? [document] : [];
    });
  }

  private buildFilterClauses(input: RetrievalSearchInput): unknown[] {
    return [
      { term: { "tenantId.keyword": requireTenantId(input.tenantId) } },
      // A document with no dataDomainId indexed at all (its source was
      // never assigned one — see sourceDataDomainId in
      // ingestion-worker.ts/ingestion-scheduler.ts) is global across data
      // domains within the tenant, not silently walled off inside
      // whichever domain happened to be the platform default. A plain
      // term match alone would exclude it (a missing field never matches a
      // term query); OR-ing in "field doesn't exist" is what actually
      // implements that wildcard.
      {
        bool: {
          should: [
            { term: { "dataDomainId.keyword": input.dataDomainId ?? DEFAULT_DATA_DOMAIN_ID } },
            { bool: { must_not: { exists: { field: "dataDomainId" } } } }
          ],
          minimum_should_match: 1
        }
      },
      // Unqualified "region" targets the analyzed text field, not the
      // exact value — OpenSearch's standard analyzer lowercases/tokenizes
      // it, so a terms query for "IN" never matches the indexed token and
      // this filter silently zeroed out EVERY search result regardless of
      // how well the query matched otherwise (verified live: the same
      // query with "region.keyword" instead of "region" went from 0 hits
      // to matching every document in the index). Every other filter
      // clause here already correctly uses the .keyword sub-field; this
      // one just didn't.
      { terms: { "region.keyword": input.allowedRegions } },
      {
        terms: {
          "classification.keyword": classificationsAtMost(input.maxClassification)
        }
      }
    ];
  }

  private async runSearch(
    input: RetrievalSearchInput,
    query: Record<string, unknown>,
    index: string = this.options.index
  ): Promise<Array<{ document: DocumentRecord; score: number }>> {
    try {
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(
          `${this.baseUrl}/${encodeURIComponent(index)}/_search`,
          {
            method: "POST",
            signal,
            headers: buildHeaders(this.options.apiKey),
            body: JSON.stringify({ ...query, _source: { excludes: SOURCE_EXCLUDES } })
          }
        )
      );

      // A missing index is simply an empty knowledge base, not a failure.
      if (response.status === 404) {
        return [];
      }
      if (!response.ok) {
        this.options.onError?.("search", new Error(`OpenSearch search returned HTTP ${response.status}.`));
        return [];
      }

      const payload = (await response.json()) as {
        hits?: { hits?: Array<{ _id?: string; _score?: number; _source?: unknown }> };
      };

      return (payload.hits?.hits ?? []).flatMap((hit) => {
        const document = this.parseHit(hit);
        return document
          ? [{ document, score: normalizeOpenSearchScore(hit._score) }]
          : [];
      });
    } catch (error) {
      this.options.onError?.("search", error);
      return [];
    }
  }

  private buildKeywordQuery(input: RetrievalSearchInput, size: number): Record<string, unknown> {
    return {
      size,
      query: {
        bool: {
          must: [
            {
              multi_match: {
                query: input.question,
                fields: ["title^3", "body", "tags^2", "department^2"],
                type: "best_fields"
              }
            }
          ],
          filter: this.buildFilterClauses(input),
          must_not: [{ terms: { "sourceType.keyword": input.blockedSourceTypes } }]
        }
      }
    };
  }

  private buildKnnQuery(
    input: RetrievalSearchInput,
    size: number,
    vector: number[]
  ): Record<string, unknown> {
    return {
      size,
      query: {
        knn: {
          embedding: {
            vector,
            k: size,
            filter: {
              bool: {
                filter: this.buildFilterClauses(input),
                must_not: [{ terms: { "sourceType.keyword": input.blockedSourceTypes } }]
              }
            }
          }
        }
      }
    };
  }

  // The index and embedder this search uses: the tenant's own model when
  // tenant embeddings are on, else this provider's fixed index and adapter.
  private async searchTarget(
    input: RetrievalSearchInput
  ): Promise<{ index: string; adapter?: EmbeddingAdapter; dimensions?: number; degraded?: string }> {
    if (!this.options.tenantEmbeddings) {
      return {
        index: this.options.index,
        ...(this.options.embeddingAdapter ? { adapter: this.options.embeddingAdapter } : {}),
        ...(this.options.vectorDimensions ? { dimensions: this.options.vectorDimensions } : {})
      };
    }
    try {
      const resolution = await this.options.tenantEmbeddings.resolve(requireTenantId(input.tenantId));
      return resolution.read
        ? { index: resolution.read.index, adapter: resolution.read.adapter, dimensions: resolution.read.dimensions }
        : { index: resolution.keywordIndex, degraded: resolution.reason ?? NO_EMBEDDING_MODEL_MESSAGE };
    } catch (error) {
      this.options.onError?.("search", error);
      return { index: this.options.index, degraded: "The knowledge base's embedding model could not be looked up." };
    }
  }

  async search(input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> {
    const target = await this.searchTarget(input);
    // The sovereignty audit lookup is keyword-only: no embedding call.
    const embeddingAdapter = input.purpose === "audit" ? undefined : target.adapter;
    if (target.degraded && input.purpose !== "audit") {
      input.onDegraded?.(`Keyword search only: ${target.degraded}`);
    }
    if (!embeddingAdapter) {
      // No embedding adapter configured — pure BM25 keyword search,
      // unchanged from before hybrid search existed.
      const matches = await this.runSearch(input, this.buildKeywordQuery(input, input.limit), target.index);
      return matches.map(({ document, score }) => ({
        document,
        score,
        excerpt: fallbackExcerpt(input.question, document)
      }));
    }

    await this.ensureIndex(target.index, target.dimensions);

    // Over-fetch each lane so the merge below has real candidates to
    // combine/rerank instead of two already-truncated top-N lists that
    // might not even overlap.
    const perLaneSize = Math.min(Math.max(input.limit * 3, input.limit), 50);

    // Wrapped in an async IIFE (rather than chaining .then/.catch directly
    // off the generateEmbeddings() call) so a SYNCHRONOUS throw from a
    // misbehaving adapter is caught too — MaybePromise means an adapter is
    // free to throw immediately instead of rejecting a promise, and a bare
    // .catch() chained after the call already happened would never see it.
    const runVectorLane = async (): Promise<Array<{ document: DocumentRecord; score: number }>> => {
      try {
        const [queryVector] = await embeddingAdapter.generateEmbeddings([input.question]);
        if (!queryVector || !queryVector.every(Number.isFinite) || (target.dimensions && queryVector.length !== target.dimensions)) {
          input.onDegraded?.("Keyword search only: the embedding model returned an invalid query vector.");
          return [];
        }
        return await this.runSearch(input, this.buildKnnQuery(input, perLaneSize, queryVector), target.index);
      } catch {
        input.onDegraded?.("Keyword search only: the embedding model did not answer.");
        // A query-embedding failure (provider down/timeout) degrades to
        // keyword-only for this request rather than failing retrieval
        // outright — same fail-open posture as runSearch() itself.
        return [];
      }
    };

    const [keywordMatches, vectorMatches] = await Promise.all([
      this.runSearch(input, this.buildKeywordQuery(input, perLaneSize), target.index),
      runVectorLane()
    ]);

    // Same merge strategy as HybridRetrievalProvider: a document scored by
    // both lanes gets boosted above one scored by only one, without either
    // lane fully dominating.
    const merged = new Map<string, { document: DocumentRecord; score: number }>();
    for (const match of [...keywordMatches, ...vectorMatches]) {
      const existing = merged.get(match.document.id);
      merged.set(
        match.document.id,
        existing
          ? { document: existing.document, score: Math.min(1, existing.score + match.score * 0.35) }
          : match
      );
    }

    return [...merged.values()]
      .sort((left, right) => right.score - left.score)
      .slice(0, input.limit)
      .map(({ document, score }) => ({
        document,
        score,
        excerpt: fallbackExcerpt(input.question, document)
      }));
  }

  // Queries the live cluster directly rather than an in-process shadow copy
  // — a shadow array reset to empty on every pod restart/redeploy, which
  // made listDocuments()/describe() lie about what was actually indexed
  // (still-searchable via search(), but invisible to admin listing and
  // source-management screens). The 10,000-document cap matches
  // OpenSearch's own default index.max_result_window; a corpus larger than
  // that needs a scroll/PIT cursor, which nothing here requires yet.
  private static readonly LIST_PAGE_SIZE = 10_000;

  // The fixed index, and with tenant embeddings every model's index too.
  private allIndicesPath(): string {
    return this.options.tenantEmbeddings
      ? `${encodeURIComponent(this.options.index)},${encodeURIComponent(this.options.index)}-*`
      : encodeURIComponent(this.options.index);
  }

  private allIndicesQuery(): string {
    return this.options.tenantEmbeddings ? "ignore_unavailable=true&allow_no_indices=true" : "";
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    try {
      const query = this.allIndicesQuery();
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(
          `${this.baseUrl}/${this.allIndicesPath()}/_search${query ? `?${query}` : ""}`,
          {
            method: "POST",
            signal,
            headers: buildHeaders(this.options.apiKey),
            body: JSON.stringify({
              size: OpenSearchRetrievalProvider.LIST_PAGE_SIZE,
              query: { match_all: {} },
              _source: { excludes: SOURCE_EXCLUDES }
            })
          }
        )
      );
      if (!response.ok) {
        return [];
      }
      const payload = (await response.json()) as {
        hits?: { hits?: Array<{ _id?: string; _score?: number; _source?: unknown }> };
      };
      const documents = this.parseHits(payload.hits?.hits ?? []);
      // During a model switch a document is in two indices: list it once.
      return this.options.tenantEmbeddings
        ? [...new Map(documents.map((document) => [JSON.stringify([document.tenantId, document.id]), document])).values()]
        : documents;
    } catch {
      return [];
    }
  }

  async listDocumentsByParent(input: { tenantId: string; parentDocumentId: string; limit: number }): Promise<DocumentRecord[]> {
    try {
      const { index } = await this.searchTarget({ tenantId: input.tenantId } as RetrievalSearchInput);
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(
          `${this.baseUrl}/${encodeURIComponent(index)}/_search`,
          {
            method: "POST",
            signal,
            headers: buildHeaders(this.options.apiKey),
            body: JSON.stringify({
              size: input.limit,
              query: {
                bool: {
                  filter: [
                    { term: { "tenantId.keyword": input.tenantId } },
                    { prefix: { "id.keyword": `${input.parentDocumentId}-chunk-` } }
                  ]
                }
              },
              _source: { excludes: SOURCE_EXCLUDES }
            })
          }
        )
      );
      if (response.status === 404) return [];
      if (!response.ok) {
        this.options.onError?.("search", new Error(`OpenSearch chunk lookup returned HTTP ${response.status}.`));
        return [];
      }
      const payload = (await response.json()) as {
        hits?: { hits?: Array<{ _id?: string; _score?: number; _source?: unknown }> };
      };
      return this.parseHits(payload.hits?.hits ?? []);
    } catch (error) {
      this.options.onError?.("search", error);
      return [];
    }
  }

  async upsertDocuments(documents: DocumentRecord[]): Promise<void> {
    if (documents.length === 0) {
      return;
    }
    if (this.options.tenantEmbeddings) {
      // Each tenant's documents go to its own model's index (and, during a
      // model switch, to the new model's index too). No model: refused.
      const byTenant = new Map<string, DocumentRecord[]>();
      for (const document of documents) {
        const tenantId = requireTenantId(document.tenantId);
        byTenant.set(tenantId, [...(byTenant.get(tenantId) ?? []), document]);
      }
      for (const [tenantId, tenantDocuments] of byTenant) {
        const resolver = this.options.tenantEmbeddings;
        const write = async () => {
          const resolution = await resolver.resolve(tenantId);
          if (resolution.write.length === 0) throw new Error(resolution.reason ?? NO_EMBEDDING_MODEL_MESSAGE);
          for (const target of resolution.write) await this.indexDocuments(target, tenantDocuments);
        };
        if (resolver.withWrite) await resolver.withWrite(tenantId, write);
        else await write();
      }
      return;
    }
    const batchSize = Math.max(1, this.options.bulkBatchSize ?? 100);
    for (let start = 0; start < documents.length; start += batchSize) {
      await this.indexBatch(documents.slice(start, start + batchSize));
    }
  }

  /** Embed with one model and write into its index (KnowledgeIndexStore). */
  async indexDocuments(target: EmbeddingTarget, documents: DocumentRecord[]): Promise<void> {
    const batchSize = Math.max(1, this.options.bulkBatchSize ?? 100);
    for (let start = 0; start < documents.length; start += batchSize) {
      await this.indexBatch(documents.slice(start, start + batchSize), target);
    }
  }

  /** Every document of one tenant in one index. Throws when the index cannot be read. */
  async listTenantDocuments(index: string, tenantId: string): Promise<DocumentRecord[]> {
    await withTimeout(this.options.timeoutMs, (signal) =>
      this.options.fetcher(`${this.baseUrl}/${encodeURIComponent(index)}/_refresh`, {
        method: "POST",
        signal,
        headers: buildHeaders(this.options.apiKey)
      })
    ).catch(() => undefined);
    type Page = { _scroll_id?: string; hits?: { hits?: Array<{ _id?: string; _source?: unknown }> }; _shards?: { failed?: number }; timed_out?: boolean };
    let scrollId: string | undefined;
    const documents: DocumentRecord[] = [];
    try {
      let response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(`${this.baseUrl}/${encodeURIComponent(index)}/_search?scroll=2m`, {
          method: "POST", signal, headers: buildHeaders(this.options.apiKey),
          body: JSON.stringify({
            size: 1000, sort: ["_doc"],
            query: { bool: { filter: [{ term: { "tenantId.keyword": requireTenantId(tenantId) } }] } },
            _source: { excludes: SOURCE_EXCLUDES }
          })
        })
      );
      if (response.status === 404) return [];
      for (;;) {
        if (!response.ok) throw new Error(`OpenSearch could not list documents in ${index} (HTTP ${response.status}).`);
        const page = await response.json() as Page;
        scrollId = page._scroll_id ?? scrollId;
        if (page.timed_out || page._shards?.failed) throw new Error("OpenSearch returned an incomplete document snapshot.");
        const hits = page.hits?.hits ?? [];
        const parsed = this.parseHits(hits);
        if (parsed.length !== hits.length || parsed.some((document) => document.tenantId !== tenantId)) {
          throw new Error("OpenSearch returned invalid documents for the tenant snapshot.");
        }
        documents.push(...parsed);
        if (hits.length === 0 || !scrollId) break;
        response = await withTimeout(this.options.timeoutMs, (signal) =>
          this.options.fetcher(`${this.baseUrl}/_search/scroll`, {
            method: "POST", signal, headers: buildHeaders(this.options.apiKey),
            body: JSON.stringify({ scroll: "2m", scroll_id: scrollId })
          })
        );
      }
      return documents;
    } finally {
      if (scrollId) await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(`${this.baseUrl}/_search/scroll`, {
          method: "DELETE", signal, headers: buildHeaders(this.options.apiKey),
          body: JSON.stringify({ scroll_id: [scrollId] })
        })
      ).catch(() => undefined);
    }
  }

  /** Delete one tenant's documents (and vectors) from one index. */
  async deleteTenantDocuments(index: string, tenantId: string): Promise<void> {
    const response = await withTimeout(this.options.timeoutMs, (signal) =>
      this.options.fetcher(
        `${this.baseUrl}/${encodeURIComponent(index)}/_delete_by_query?conflicts=proceed&refresh=true`,
        {
          method: "POST",
          signal,
          headers: buildHeaders(this.options.apiKey),
          body: JSON.stringify({ query: { bool: { filter: [{ term: { "tenantId.keyword": tenantId } }] } } })
        }
      )
    );
    if (response.status === 404) return;
    if (!response.ok) {
      throw new Error(`OpenSearch could not delete the tenant's documents from ${index} (HTTP ${response.status}).`);
    }
    const result = await response.json() as { failures?: unknown[]; timed_out?: boolean; version_conflicts?: number };
    if (result.timed_out || result.failures?.length || result.version_conflicts) {
      throw new Error(`OpenSearch did not delete all tenant documents from ${index}.`);
    }
  }

  // One _bulk request. _bulk answers HTTP 200 even when individual documents
  // are rejected (mapping conflict, oversized field, ...), so the per-item
  // results are checked too — otherwise those documents would silently
  // never become searchable while the ingestion reports success.
  private async indexBatch(documents: DocumentRecord[], target?: EmbeddingTarget): Promise<void> {
    const embeddingAdapter = target ? target.adapter : this.options.embeddingAdapter;
    const indexName = target ? target.index : this.options.index;
    let embeddings: number[][] | undefined;
    if (embeddingAdapter) {
      await this.ensureIndex(indexName, target?.dimensions);
      embeddings = await embeddingAdapter.generateEmbeddings(
        documents.map((document) => `${document.title} ${document.body}`)
      );
      if (embeddings.length !== documents.length) {
        throw new Error("Embedding adapter returned an incomplete document vector set.");
      }
      // A vector of another size would be rejected by (or corrupt) the
      // model's index: never written.
      if (target && embeddings.some((vector) => vector.length !== target.dimensions || !vector.every(Number.isFinite))) {
        throw new Error(
          `Embedding model ${target.modelId} returned vectors that are not ${target.dimensions}-dimensional; nothing was indexed.`
        );
      }
    }

    const ndjson = documents
      .flatMap((document, index) => [
        JSON.stringify({
          index: { _index: indexName, _id: target ? JSON.stringify([requireTenantId(document.tenantId), document.id]) : document.id }
        }),
        JSON.stringify(
          embeddings ? { ...document, embedding: embeddings[index] } : document
        )
      ])
      .join("\n");

    const response = await withTimeout(this.options.timeoutMs, (signal) =>
      this.options.fetcher(`${this.baseUrl}/_bulk`, {
        method: "POST",
        signal,
        headers: {
          ...buildHeaders(this.options.apiKey),
          "content-type": "application/x-ndjson"
        },
        body: `${ndjson}\n`
      })
    );

    if (!response.ok) {
      const error = new Error(`OpenSearch indexing failed with HTTP ${response.status}.`);
      this.options.onError?.("index", error);
      throw error;
    }
    const payload = (await response.json().catch(() => undefined)) as
      | { errors?: boolean; items?: Array<Record<string, { _id?: string; status?: number; error?: { type?: string; reason?: string } }>> }
      | undefined;
    if (payload?.errors) {
      const failures = (payload.items ?? [])
        .map((item) => Object.values(item)[0])
        .filter((result) => result?.error);
      const first = failures[0];
      const error = new Error(
        `OpenSearch rejected ${failures.length} of ${documents.length} document(s)` +
          (first ? ` — e.g. ${first._id}: ${first.error?.type ?? "error"} ${first.error?.reason ?? ""}`.trimEnd() : "") +
          "."
      );
      this.options.onError?.("index", error);
      throw error;
    }
  }

  // Purges every document carrying this sourceId — called when a document
  // source or data connector is deleted, so the deletion actually removes
  // what was indexed instead of leaving orphaned, still-retrievable content
  // behind in the cluster.
  async deleteBySourceId(sourceId: string): Promise<void> {
    const response = await withTimeout(this.options.timeoutMs, (signal) =>
      this.options.fetcher(
        `${this.baseUrl}/${this.allIndicesPath()}/_delete_by_query?conflicts=proceed${this.options.tenantEmbeddings ? `&${this.allIndicesQuery()}` : ""}`,
        {
          method: "POST",
          signal,
          headers: buildHeaders(this.options.apiKey),
          body: JSON.stringify({
            query: { term: { "sourceId.keyword": sourceId } }
          })
        }
      )
    );

    // A 404 here means the index itself doesn't exist yet (OpenSearch's
    // index_not_found_exception) — not a real failure. This is the normal
    // state before anything has ever been indexed (a brand-new deployment,
    // or the very first ingestion of a given source), and both ingestion
    // and connector-sync now call deleteBySourceId unconditionally before
    // every upsert to purge a prior version — so treating a missing index
    // as "nothing to delete, proceed" rather than throwing is required for
    // first-time ingestion to work at all.
    if (response.status === 404) {
      return;
    }

    if (!response.ok) {
      throw new Error(
        `OpenSearch delete-by-source failed with HTTP ${response.status} for source ${sourceId}.`
      );
    }
  }

  // Partial update — a bulk "update" action merging just {tenantId} into
  // each document's stored _source, unlike upsertDocuments' "index" action
  // above (which replaces the whole document and re-embeds). tenantId is
  // never part of the embedded text (see the embeddingAdapter calls in
  // upsertDocuments/search), so there is nothing for a re-embed to fix here
  // — used by the tenant-id backfill script.
  async updateDocumentTenantIds(
    updates: Array<{ id: string; tenantId: string | undefined }>
  ): Promise<void> {
    if (updates.length === 0) {
      return;
    }

    const ndjson = updates
      .flatMap(({ id, tenantId }) => [
        JSON.stringify({ update: { _index: this.options.index, _id: id } }),
        JSON.stringify(
          tenantId !== undefined
            ? { doc: { tenantId } }
            : { script: { source: "ctx._source.remove('tenantId')" } }
        )
      ])
      .join("\n");

    const response = await withTimeout(this.options.timeoutMs, (signal) =>
      this.options.fetcher(`${this.baseUrl}/_bulk`, {
        method: "POST",
        signal,
        headers: {
          ...buildHeaders(this.options.apiKey),
          "content-type": "application/x-ndjson"
        },
        body: `${ndjson}\n`
      })
    );

    if (!response.ok) {
      throw new Error(
        `OpenSearch tenantId backfill failed with HTTP ${response.status}.`
      );
    }

    // _bulk returns HTTP 200 even when individual actions inside it fail —
    // per-item outcomes live in the response body instead. "update" (unlike
    // upsertDocuments' "index" action) requires the target document to
    // already exist, so a doc that's been deleted or never indexed under
    // this id since listDocuments() was called fails silently here without
    // this check, and the backfill script would report it as corrected when
    // it wasn't.
    const payload = (await response.json()) as {
      errors?: boolean;
      items?: Array<{ update?: { _id?: string; error?: { type?: string; reason?: string } } }>;
    };
    if (payload.errors) {
      const failures = (payload.items ?? [])
        .filter((item) => item.update?.error)
        .map((item) => `${item.update?._id}: ${item.update?.error?.reason ?? item.update?.error?.type}`);
      throw new Error(
        `OpenSearch tenantId backfill failed for ${failures.length} document(s): ${failures.join("; ")}`
      );
    }
  }

  async describe() {
    let indexedDocuments = 0;
    try {
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(
          `${this.baseUrl}/${this.allIndicesPath()}/_count${this.options.tenantEmbeddings ? `?${this.allIndicesQuery()}` : ""}`,
          {
            method: "POST",
            signal,
            headers: buildHeaders(this.options.apiKey),
            body: JSON.stringify({ query: { match_all: {} } })
          }
        )
      );
      if (response.ok) {
        const payload = (await response.json()) as { count?: number };
        indexedDocuments = payload.count ?? 0;
      }
    } catch {
      indexedDocuments = 0;
    }

    return {
      id: "opensearch-keyword",
      mode: "opensearch" as const,
      indexedDocuments,
      capabilities: [
        "external-keyword-search",
        "region-filter",
        "classification-filter",
        "tenant-filter",
        "data-domain-filter",
        "source-type-filter"
      ]
    };
  }
}

export class SolrRetrievalProvider implements RetrievalProvider {
  private readonly baseUrl: string;
  private readonly localDocs: DocumentRecord[] = [];

  constructor(private readonly options: SolrProviderOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
  }

  async search(input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> {
    const filters = [
      `tenantId:${quoteFilterValue(requireTenantId(input.tenantId))}`,
      `dataDomainId:${quoteFilterValue(input.dataDomainId ?? DEFAULT_DATA_DOMAIN_ID)}`,
      `region:(${input.allowedRegions.map(quoteFilterValue).join(" OR ")})`,
      `classification:(${classificationsAtMost(input.maxClassification).map(quoteFilterValue).join(" OR ")})`
    ];

    if (input.blockedSourceTypes.length > 0) {
      filters.push(
        `-sourceType:(${input.blockedSourceTypes.map(quoteFilterValue).join(" OR ")})`
      );
    }

    const body = {
      query: input.question,
      filter: filters,
      limit: input.limit,
      fields: ["*", "score"]
    };

    try {
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(
          `${this.baseUrl}/solr/${encodeURIComponent(this.options.collection)}/select`,
          {
            method: "POST",
            signal,
            headers: buildHeaders(this.options.apiKey),
            body: JSON.stringify(body)
          }
        )
      );

      if (!response.ok) {
        return [];
      }

      const payload = (await response.json()) as {
        response?: {
          docs?: Array<Record<string, unknown> & { score?: number }>;
        };
      };

      return (payload.response?.docs ?? []).flatMap((doc) => {
        const document = parseExternalDocument(doc);
        if (!document) {
          return [];
        }

        return [
          {
            document,
            score: Math.max(0, Math.min(1, doc.score ?? 0.5)),
            excerpt: fallbackExcerpt(input.question, document)
          }
        ];
      });
    } catch {
      return [];
    }
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    return [...this.localDocs];
  }

  async upsertDocuments(documents: DocumentRecord[]): Promise<void> {
    if (documents.length === 0) {
      return;
    }

    for (const doc of documents) {
      const idx = this.localDocs.findIndex((d) => d.id === doc.id);
      if (idx !== -1) {
        this.localDocs[idx] = doc;
      } else {
        this.localDocs.push(doc);
      }
    }

    const response = await withTimeout(this.options.timeoutMs, (signal) =>
      this.options.fetcher(
        `${this.baseUrl}/solr/${encodeURIComponent(this.options.collection)}/update?commit=true`,
        {
          method: "POST",
          signal,
          headers: buildHeaders(this.options.apiKey),
          body: JSON.stringify(documents)
        }
      )
    );

    if (!response.ok) {
      throw new Error(`Solr indexing failed with HTTP ${response.status}.`);
    }
  }

  async describe() {
    return {
      id: "solr-keyword",
      mode: "solr" as const,
      indexedDocuments: this.localDocs.length,
      capabilities: [
        "external-keyword-search",
        "region-filter",
        "classification-filter",
        "tenant-filter",
        "data-domain-filter",
        "source-type-filter"
      ]
    };
  }
}

export class QdrantVectorRetrievalProvider implements RetrievalProvider {
  private readonly baseUrl: string;
  private readonly localDocs: DocumentRecord[] = [];

  constructor(private readonly options: QdrantProviderOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
  }

  async search(input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> {
    // Would embed the question: not part of the sovereignty audit lookup.
    if (input.purpose === "audit") return [];
    const [queryVector] = await this.options.embeddingAdapter.generateEmbeddings([
      input.question
    ]);
    if (!queryVector) {
      return [];
    }

    const query = {
      vector: queryVector,
      limit: input.limit,
      with_payload: true,
      filter: {
        must: [
          { key: "region", match: { any: input.allowedRegions } },
          {
            key: "tenantId",
            match: { value: requireTenantId(input.tenantId) }
          },
          {
            key: "dataDomainId",
            match: {
              value: input.dataDomainId ?? DEFAULT_DATA_DOMAIN_ID
            }
          },
          {
            key: "classification",
            match: { any: classificationsAtMost(input.maxClassification) }
          }
        ],
        must_not: [
          { key: "sourceType", match: { any: input.blockedSourceTypes } }
        ]
      }
    };

    try {
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(
          `${this.baseUrl}/collections/${encodeURIComponent(this.options.collection)}/points/search`,
          {
            method: "POST",
            signal,
            headers: buildHeaders(this.options.apiKey),
            body: JSON.stringify(query)
          }
        )
      );

      if (!response.ok) {
        return [];
      }

      const payload = (await response.json()) as {
        result?:
          | Array<{ score?: number; payload?: unknown }>
          | {
              points?: Array<{ score?: number; payload?: unknown }>;
            };
      };
      const points = Array.isArray(payload.result)
        ? payload.result
        : (payload.result?.points ?? []);

      return points.flatMap((point) => {
        const document = parseExternalDocument(point.payload);
        if (!document) {
          return [];
        }

        return [
          {
            document,
            score: Math.max(0, Math.min(1, point.score ?? 0.5)),
            excerpt: fallbackExcerpt(input.question, document)
          }
        ];
      });
    } catch {
      return [];
    }
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    return [...this.localDocs];
  }

  async upsertDocuments(documents: DocumentRecord[]): Promise<void> {
    if (documents.length === 0) {
      return;
    }

    for (const doc of documents) {
      const idx = this.localDocs.findIndex((d) => d.id === doc.id);
      if (idx !== -1) {
        this.localDocs[idx] = doc;
      } else {
        this.localDocs.push(doc);
      }
    }

    const embeddings = await this.options.embeddingAdapter.generateEmbeddings(
      documents.map(
        (document) =>
          `${document.title} ${document.body} ${document.tags.join(" ")}`
      )
    );

    if (embeddings.length !== documents.length) {
      throw new Error("Embedding adapter returned an incomplete document vector set.");
    }

    const points = documents.map((document, index) => {
      const vector = embeddings[index];
      if (!vector) {
        throw new Error(
          "Embedding adapter returned an incomplete document vector set."
        );
      }

      return {
        id: toQdrantPointId(document.id),
        vector,
        payload: {
          ...document,
          document
        }
      };
    });

    const response = await withTimeout(this.options.timeoutMs, (signal) =>
      this.options.fetcher(
        `${this.baseUrl}/collections/${encodeURIComponent(this.options.collection)}/points?wait=true`,
        {
          method: "PUT",
          signal,
          headers: buildHeaders(this.options.apiKey),
          body: JSON.stringify({ points })
        }
      )
    );

    if (!response.ok) {
      throw new Error(`Qdrant indexing failed with HTTP ${response.status}.`);
    }
  }

  async describe() {
    return {
      id: "qdrant-vector",
      mode: "vector" as const,
      indexedDocuments: this.localDocs.length,
      capabilities: [
        "external-vector-search",
        "pluggable-embedding-adapter",
        "region-filter",
        "classification-filter",
        "tenant-filter",
        "data-domain-filter",
        "source-type-filter"
      ]
    };
  }
}

export class MilvusVectorRetrievalProvider implements RetrievalProvider {
  private readonly baseUrl: string;
  private readonly localDocs: DocumentRecord[] = [];

  constructor(private readonly options: MilvusProviderOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
  }

  async search(input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> {
    // Would embed the question: not part of the sovereignty audit lookup.
    if (input.purpose === "audit") return [];
    // Built outside the try/catch below on purpose: that catch exists for
    // network/upstream resilience (a Milvus outage should degrade to "no
    // results," not a hard error), but a missing tenantId is a tenant-
    // isolation bug in the caller, not a transient failure — it must
    // throw loudly, not be silently swallowed into an empty result that
    // looks identical to "the search just found nothing."
    const filter = buildMilvusFilter(input);
    const [queryVector] = await this.options.embeddingAdapter.generateEmbeddings([
      input.question
    ]);
    if (!queryVector) {
      return [];
    }

    try {
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(`${this.baseUrl}/v2/vectordb/entities/search`, {
          method: "POST",
          signal,
          headers: buildHeaders(this.options.apiKey),
          body: JSON.stringify({
            collectionName: this.options.collection,
            data: [queryVector],
            limit: input.limit,
            filter,
            outputFields: ["*"]
          })
        })
      );

      if (!response.ok) {
        return [];
      }

      const payload = (await response.json()) as {
        data?: Array<Record<string, unknown> & { distance?: number; score?: number }>;
      };

      return (payload.data ?? []).flatMap((item) => {
        const document = parseExternalDocument(item);
        if (!document) {
          return [];
        }
        const rawScore =
          typeof item.score === "number"
            ? item.score
            : typeof item.distance === "number"
              ? Number((1 - item.distance).toFixed(4))
              : 0.5;

        return [
          {
            document,
            score: Math.max(0, Math.min(1, rawScore)),
            excerpt: fallbackExcerpt(input.question, document)
          }
        ];
      });
    } catch {
      return [];
    }
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    return [...this.localDocs];
  }

  async upsertDocuments(documents: DocumentRecord[]): Promise<void> {
    if (documents.length === 0) {
      return;
    }

    for (const doc of documents) {
      const idx = this.localDocs.findIndex((d) => d.id === doc.id);
      if (idx !== -1) {
        this.localDocs[idx] = doc;
      } else {
        this.localDocs.push(doc);
      }
    }

    const embeddings = await this.options.embeddingAdapter.generateEmbeddings(
      documents.map(
        (document) =>
          `${document.title} ${document.body} ${document.tags.join(" ")}`
      )
    );

    if (embeddings.length !== documents.length) {
      throw new Error("Embedding adapter returned an incomplete document vector set.");
    }

    const data = documents.map((document, index) => {
      const vector = embeddings[index];
      if (!vector) {
        throw new Error(
          "Embedding adapter returned an incomplete document vector set."
        );
      }

      return {
        ...document,
        vector,
        document
      };
    });

    const response = await withTimeout(this.options.timeoutMs, (signal) =>
      this.options.fetcher(`${this.baseUrl}/v2/vectordb/entities/insert`, {
        method: "POST",
        signal,
        headers: buildHeaders(this.options.apiKey),
        body: JSON.stringify({
          collectionName: this.options.collection,
          data
        })
      })
    );

    if (!response.ok) {
      throw new Error(`Milvus indexing failed with HTTP ${response.status}.`);
    }
  }

  async describe() {
    return {
      id: "milvus-vector",
      mode: "milvus" as const,
      indexedDocuments: this.localDocs.length,
      capabilities: [
        "external-vector-search",
        "pluggable-embedding-adapter",
        "region-filter",
        "classification-filter",
        "tenant-filter",
        "data-domain-filter",
        "source-type-filter"
      ]
    };
  }
}

export class HybridRetrievalProvider implements RetrievalProvider {
  constructor(private readonly providers: RetrievalProvider[]) {}

  async search(input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> {
    const results = await Promise.all(
      this.providers.map((provider) => provider.search(input))
    );
    const ranked = new Map<string, RetrievalSearchMatch>();

    for (const match of results.flat()) {
      const existing = ranked.get(match.document.id);
      ranked.set(
        match.document.id,
        existing
          ? {
              ...match,
              score: Math.min(1, existing.score + match.score * 0.35),
              excerpt: existing.excerpt || match.excerpt
            }
          : match
      );
    }

    return [...ranked.values()]
      .sort((left, right) => right.score - left.score)
      .slice(0, input.limit);
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    const documents = await Promise.all(
      this.providers.map((provider) => provider.listDocuments())
    );
    const byId = new Map<string, DocumentRecord>();

    for (const document of documents.flat()) {
      byId.set(document.id, document);
    }

    return [...byId.values()];
  }

  async upsertDocuments(documents: DocumentRecord[]): Promise<void> {
    await Promise.all(
      this.providers.map((provider) => provider.upsertDocuments(documents))
    );
  }

  async deleteBySourceId(sourceId: string): Promise<void> {
    await Promise.all(
      this.providers.map((provider) => provider.deleteBySourceId?.(sourceId))
    );
  }

  async listDocumentsByParent(input: { tenantId: string; parentDocumentId: string; limit: number }): Promise<DocumentRecord[]> {
    const results = await Promise.all(
      this.providers.map(async (provider) =>
        provider.listDocumentsByParent
          ? provider.listDocumentsByParent(input)
          : (await provider.listDocuments()).filter(
              (document) => document.tenantId === input.tenantId && document.id.startsWith(`${input.parentDocumentId}-chunk-`)
            )
      )
    );
    const byId = new Map<string, DocumentRecord>();
    for (const document of results.flat()) byId.set(document.id, document);
    return [...byId.values()].slice(0, input.limit);
  }

  async describe() {
    const descriptions = await Promise.all(
      this.providers.map((provider) => provider.describe())
    );

    return {
      id: "hybrid-retrieval",
      mode: "hybrid" as const,
      indexedDocuments: descriptions.reduce(
        (sum, description) => Math.max(sum, description.indexedDocuments),
        0
      ),
      capabilities: [
        ...new Set(descriptions.flatMap((item) => item.capabilities))
      ]
    };
  }
}

// ── Apache Iceberg REST Catalog Retrieval Provider ─────────────────────────
//
// Queries an Apache Iceberg REST Catalog for document records stored as Iceberg
// table rows. The Iceberg REST API (iceberg-rest-catalog spec) exposes tables
// under namespaces; this provider queries a dedicated `federis_documents` table
// via the REST scan endpoint.
//
// Compatible with: Apache Iceberg REST Catalog (open-source), AWS Glue (as REST
// catalog), Tabular, Polaris, Nessie, and Unity Catalog (Delta-compatible REST).

type IcebergProviderOptions = ExternalProviderOptions & {
  catalogUrl: string;            // e.g. https://iceberg-catalog.data-services.svc:8181
  namespace: string;             // e.g. federis_prod
  tableName: string;             // e.g. federis_documents
  warehouseLocation?: string;    // optional warehouse path override
};

type IcebergScanResult = {
  records?: Array<Record<string, unknown>>;
  next_page_token?: string;
};

export class IcebergRetrievalProvider implements RetrievalProvider {
  constructor(private readonly options: IcebergProviderOptions) {}

  async search(input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> {
    // Build a simple SQL predicate via the Iceberg REST scan API.
    // The REST Catalog scan endpoint: POST /v1/namespaces/{ns}/tables/{table}/scans
    const allowed = classificationsAtMost(input.maxClassification);
    const regionList = input.allowedRegions.map((r) => `'${r}'`).join(", ");
    const classificationList = allowed.map((c) => `'${c}'`).join(", ");
    const blockedList = input.blockedSourceTypes.map((s) => `'${s}'`).join(", ");

    // Simple keyword filter over the body text using LIKE patterns on each token
    const keywords = input.question
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => token.length > 3)
      .slice(0, 8);
    const keywordFilter = keywords.length > 0
      ? `AND (${keywords.map((kw) => `LOWER(body) LIKE '%${kw.replace(/'/g, "''")}%'`).join(" OR ")})`
      : "";

    const filter = [
      `tenant_id = '${requireTenantId(input.tenantId).replace(/'/g, "''")}'`,
      `region IN (${regionList})`,
      `classification IN (${classificationList})`,
      blockedList ? `source_type NOT IN (${blockedList})` : null,
      keywordFilter || null
    ].filter(Boolean).join(" AND ");

    try {
      const catalogBase = this.options.catalogUrl.replace(/\/$/, "");
      const ns = encodeURIComponent(this.options.namespace);
      const table = encodeURIComponent(this.options.tableName);
      const url = `${catalogBase}/v1/namespaces/${ns}/tables/${table}/scans`;

      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(url, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {})
          },
          body: JSON.stringify({
            filter: { type: "sql", sql: filter },
            limit: input.limit,
            ...(this.options.warehouseLocation ? { warehouse: this.options.warehouseLocation } : {})
          })
        })
      );

      if (!response.ok) return [];

      const payload = (await response.json()) as IcebergScanResult;
      const records = payload.records ?? [];

      return records
        .map((row): RetrievalSearchMatch | null => {
          const parsed = DocumentRecordSchema.safeParse({
            id: row["doc_id"] ?? row["id"],
            tenantId: row["tenant_id"],
            dataDomainId: row["data_domain_id"],
            title: row["title"],
            body: row["body"] ?? row["content"],
            region: row["region"],
            classification: row["classification"],
            department: row["department"],
            sourceType: row["source_type"],
            createdAt: row["created_at"],
            tags: Array.isArray(row["tags"]) ? row["tags"] : [],
            reliabilityScore: typeof row["reliability_score"] === "number"
              ? row["reliability_score"]
              : 0.7
          });
          if (!parsed.success) return null;
          // Simple BM25-style relevance: fraction of query tokens found in text
          const bodyLower = String(row["body"] ?? row["content"] ?? "").toLowerCase();
          const matchedTokens = keywords.filter((kw) => bodyLower.includes(kw)).length;
          const score = keywords.length > 0
            ? Math.min(0.95, 0.4 + (matchedTokens / keywords.length) * 0.55)
            : 0.5;
          return {
            document: parsed.data,
            score,
            excerpt: String(row["body"] ?? row["content"] ?? "").slice(0, 400)
          };
        })
        .filter((match): match is RetrievalSearchMatch => match !== null)
        .sort((a, b) => b.score - a.score);
    } catch {
      return [];
    }
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    try {
      const catalogBase = this.options.catalogUrl.replace(/\/$/, "");
      const ns = encodeURIComponent(this.options.namespace);
      const table = encodeURIComponent(this.options.tableName);
      const url = `${catalogBase}/v1/namespaces/${ns}/tables/${table}/scans`;
      const response = await withTimeout(this.options.timeoutMs, (signal) =>
        this.options.fetcher(url, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {})
          },
          body: JSON.stringify({ limit: 1000 })
        })
      );
      if (!response.ok) return [];
      const payload = (await response.json()) as IcebergScanResult;
      return (payload.records ?? [])
        .map((row) => DocumentRecordSchema.safeParse({
          id: row["doc_id"] ?? row["id"],
          tenantId: row["tenant_id"],
          dataDomainId: row["data_domain_id"],
          title: row["title"],
          body: row["body"] ?? row["content"],
          region: row["region"],
          classification: row["classification"],
          department: row["department"],
          sourceType: row["source_type"],
          createdAt: row["created_at"],
          tags: Array.isArray(row["tags"]) ? row["tags"] : [],
          reliabilityScore: typeof row["reliability_score"] === "number" ? row["reliability_score"] : 0.7
        }))
        .filter((r): r is { success: true; data: DocumentRecord } => r.success)
        .map((r) => r.data);
    } catch {
      return [];
    }
  }

  async upsertDocuments(documents: DocumentRecord[]): Promise<void> {
    // Iceberg writes go through a separate ingestion pipeline (Spark/Flink),
    // not through the REST catalog read API this provider uses for search.
    // This used to silently no-op, which meant an ingestion job would
    // report SUCCEEDED with 0 documents indexed — indistinguishable from
    // "nothing to index" — while FEDERIS_RETRIEVAL_PROVIDER_MODE=iceberg
    // quietly broke every ingestion job pointed at it. Fail loudly instead,
    // so the job surfaces FAILED with an actionable message.
    if (documents.length === 0) return;
    throw new Error(
      `FEDERIS_RETRIEVAL_PROVIDER_MODE=iceberg does not support writing documents through this provider — Iceberg ingestion goes through a separate Spark/Flink pipeline. Route ${documents.length} document(s) through that pipeline instead, or switch to a provider mode that supports upsertDocuments (memory, opensearch, solr, milvus, hybrid) for this ingestion job.`
    );
  }

  async describe() {
    return {
      id: "iceberg-retrieval",
      mode: "iceberg" as const,
      indexedDocuments: 0,
      capabilities: ["metadata-filtered-search", "sql-predicate", "time-travel"] as string[]
    };
  }
}
