import { createClient, type RedisClientType } from "redis";
import type { InferenceResult, RetrievalResult } from "@federis/contracts";

/**
 * Semantic response cache — skips calling the LLM entirely when a
 * sufficiently similar question was already answered for the SAME
 * tenant + data-domain + role scope.
 *
 * Scoping and safety decisions made explicitly before building this (not
 * inferred, not defaulted-into):
 *  - Cache key includes tenantId + dataDomainId + role, not just the
 *    question text — retrieval/policy/guardrail outcomes all depend on
 *    that context, so two different tenants/roles asking the literal same
 *    question can legitimately need different answers.
 *  - A cache hit skips ONLY the retrieval + inference network calls. Every
 *    guardrail/policy/hallucination-shield check downstream of those calls
 *    in query-service.ts still runs unconditionally against the cached
 *    retrieval+answer for the CURRENT request's context — so a guardrail
 *    or policy rule added after an entry was cached still applies to every
 *    hit, not just to fresh calls.
 *  - Eligibility is restricted to RAG/document Q&A and general-knowledge
 *    questions — platform-context questions (live admin state) and
 *    live-data questions (weather/current time) are never cached; see
 *    isSemanticCacheEligible in query-service.ts.
 *  - Disabled by default (FEDERIS_SEMANTIC_CACHE_ENABLED=false) — this
 *    trades a small correctness risk (approximate-match) for cost, unlike
 *    every other cache in this codebase, and should be turned on
 *    deliberately, not by default.
 */

export interface SemanticCacheKey {
  tenantId: string;
  dataDomainId: string;
  role: string;
}

export interface SemanticCacheLookupResult {
  retrieval: RetrievalResult;
  inference: InferenceResult;
  similarity: number;
  cachedAt: number;
}

export interface SemanticCache {
  readonly enabled: boolean;
  lookup(key: SemanticCacheKey, question: string): Promise<SemanticCacheLookupResult | null>;
  store(
    key: SemanticCacheKey,
    question: string,
    retrieval: RetrievalResult,
    inference: InferenceResult
  ): Promise<void>;
  /** Invalidates cache entries for one tenant+data-domain — call this when
   * documents in that data domain are (re)indexed, since a cached answer
   * may have been grounded in evidence that just changed. */
  invalidateForDataDomain(tenantId: string, dataDomainId: string): Promise<void>;
  /** Invalidates every data domain of one tenant — for content visible
   * tenant-wide (no data domain), which any domain's cached answer may cite. */
  invalidateForTenant?(tenantId: string): Promise<void>;
  /** Invalidates every cache entry across every tenant/data-domain — call
   * this when a guardrail rule or policy changes, since those aren't
   * scoped to a data domain and a stale entry could bypass a brand-new
   * rule. */
  invalidateAll(): Promise<void>;
  close(): Promise<void>;
}

export interface EmbeddingProvider {
  generateEmbeddings(texts: string[]): Promise<number[][]> | number[][];
}

export type TenantCacheEmbedding = {
  modelId: string;
  adapter: EmbeddingProvider;
  dimensions?: number;
};

export interface SemanticCacheOptions {
  redisUrl: string;
  embeddingProvider: EmbeddingProvider;
  tenantEmbeddingResolver?: (tenantId: string) => Promise<TenantCacheEmbedding | undefined>;
  similarityThreshold?: number;
  ttlMs?: number;
  /** Maximum entries across all domains/models of one tenant. */
  maxEntriesPerBucket?: number;
  keyPrefix?: string;
  onError?: (error: unknown, operation: string) => void;
}

const DEFAULT_SIMILARITY_THRESHOLD = 0.95;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_MAX_ENTRIES_PER_BUCKET = 200;
const REDIS_TIMEOUT_MS = 750;

type StoredEntry = {
  modelId: string;
  dataDomainId: string;
  role: string;
  question: string;
  embedding: number[];
  retrieval: RetrievalResult;
  inference: InferenceResult;
  cachedAt: number;
};

const cosineSimilarity = (a: number[], b: number[]): number => {
  if (a.length !== b.length || !a.length) return 0;
  const len = a.length;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
};

/** No-op implementation used when the cache is disabled — every lookup is
 * a guaranteed miss, every write/invalidate is a no-op. Keeps call sites
 * from needing an `if (semanticCache)` null check everywhere. */
class DisabledSemanticCache implements SemanticCache {
  readonly enabled = false;
  async lookup(): Promise<null> {
    return null;
  }
  async store(): Promise<void> {}
  async invalidateForDataDomain(): Promise<void> {}
  async invalidateForTenant(): Promise<void> {}
  async invalidateAll(): Promise<void> {}
  async close(): Promise<void> {}
}

class RedisSemanticCache implements SemanticCache {
  readonly enabled = true;

  private readonly client: RedisClientType;
  private readonly embeddingProvider: EmbeddingProvider;
  private readonly tenantEmbeddingResolver?: SemanticCacheOptions["tenantEmbeddingResolver"];
  private readonly similarityThreshold: number;
  private readonly ttlMs: number;
  private readonly maxEntriesPerBucket: number;
  private readonly keyPrefix: string;
  private readonly onError?: (error: unknown, operation: string) => void;

  constructor(options: SemanticCacheOptions) {
    this.embeddingProvider = options.embeddingProvider;
    this.tenantEmbeddingResolver = options.tenantEmbeddingResolver;
    this.similarityThreshold = options.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntriesPerBucket = options.maxEntriesPerBucket ?? DEFAULT_MAX_ENTRIES_PER_BUCKET;
    this.keyPrefix = options.keyPrefix ?? "federis:semcache:";
    this.onError = options.onError;

    this.client = createClient({
      url: options.redisUrl,
      socket: {
        connectTimeout: REDIS_TIMEOUT_MS,
        reconnectStrategy: (retries) =>
          retries > 2 ? new Error("Redis unavailable — giving up reconnecting") : Math.min(retries * 50, 200)
      }
    }) as RedisClientType;
    this.client.on("error", () => undefined);
  }

  // One bounded list for all domains/models of a tenant. v2 never reads legacy static-model vectors.
  private bucketKey(tenantId: string): string {
    return `${this.keyPrefix}v2:tenant:${encodeURIComponent(tenantId)}`;
  }

  private epochKey(tenantId: string): string {
    return `${this.bucketKey(tenantId)}:epoch`;
  }

  private async resolve(tenantId: string): Promise<TenantCacheEmbedding | undefined> {
    // Resolve afresh: no adapter/embedding lookup survives a model change.
    return this.tenantEmbeddingResolver
      ? this.tenantEmbeddingResolver(tenantId)
      : { modelId: "static", adapter: this.embeddingProvider };
  }

  private modelKey(target: TenantCacheEmbedding): string {
    return JSON.stringify([target.modelId, target.dimensions ?? null]);
  }

  private usable(vector: number[] | undefined, target: TenantCacheEmbedding): vector is number[] {
    return Boolean(vector?.length && vector.every(Number.isFinite) && vector.some((value) => value !== 0)
      && (!target.dimensions || vector.length === target.dimensions));
  }

  private get registryKey(): string {
    return `${this.keyPrefix}v2:buckets`;
  }

  private async connectIfNeeded(): Promise<void> {
    if (!this.client.isOpen) {
      await this.client.connect();
    }
  }

  private withTimeout<T>(operation: Promise<T>): Promise<T> {
    return Promise.race([
      operation,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`Semantic cache store timed out after ${REDIS_TIMEOUT_MS}ms`)), REDIS_TIMEOUT_MS)
      )
    ]);
  }

  async lookup(key: SemanticCacheKey, question: string): Promise<SemanticCacheLookupResult | null> {
    try {
      return await this.withTimeout(this.lookupUnbounded(key, question));
    } catch (error) {
      // Fail open: a store problem means "no cache hit", never a blocked
      // request — the caller falls through to a fresh LLM call exactly as
      // if the cache didn't exist.
      this.onError?.(error, "lookup");
      return null;
    }
  }

  private async lookupUnbounded(
    key: SemanticCacheKey,
    question: string
  ): Promise<SemanticCacheLookupResult | null> {
    const target = await this.resolve(key.tenantId);
    if (!target) return null;
    await this.connectIfNeeded();
    const epoch = await this.client.get(this.epochKey(key.tenantId));
    const bucketKey = this.bucketKey(key.tenantId);
    const raw = await this.client.lRange(bucketKey, 0, -1);
    if (raw.length === 0) return null;

    const [queryEmbedding] = await target.adapter.generateEmbeddings([question]);
    if (!this.usable(queryEmbedding, target)) return null;

    let best: { entry: StoredEntry; similarity: number } | null = null;
    for (const item of raw) {
      let entry: StoredEntry;
      try {
        entry = JSON.parse(item) as StoredEntry;
      } catch {
        continue;
      }
      if (entry.role !== key.role || entry.dataDomainId !== key.dataDomainId || entry.modelId !== this.modelKey(target)
        || Date.now() - entry.cachedAt >= this.ttlMs || !Array.isArray(entry.embedding)) continue;
      const similarity = cosineSimilarity(queryEmbedding, entry.embedding);
      if (similarity >= this.similarityThreshold && (!best || similarity > best.similarity)) {
        best = { entry, similarity };
      }
    }

    if (!best) return null;
    const current = await this.resolve(key.tenantId);
    if (!current || this.modelKey(current) !== this.modelKey(target)
      || await this.client.get(this.epochKey(key.tenantId)) !== epoch) return null;
    return {
      retrieval: best.entry.retrieval,
      inference: best.entry.inference,
      similarity: best.similarity,
      cachedAt: best.entry.cachedAt
    };
  }

  async store(
    key: SemanticCacheKey,
    question: string,
    retrieval: RetrievalResult,
    inference: InferenceResult
  ): Promise<void> {
    try {
      await this.withTimeout(this.storeUnbounded(key, question, retrieval, inference));
    } catch (error) {
      // Fail open on writes too — a cache we failed to populate just means
      // the next identical question is a miss (calls the LLM again), not
      // a request failure.
      this.onError?.(error, "store");
    }
  }

  private async storeUnbounded(
    key: SemanticCacheKey,
    question: string,
    retrieval: RetrievalResult,
    inference: InferenceResult
  ): Promise<void> {
    const target = await this.resolve(key.tenantId);
    if (!target) return;
    await this.connectIfNeeded();
    const epoch = await this.client.get(this.epochKey(key.tenantId));
    const [embedding] = await target.adapter.generateEmbeddings([question]);
    if (!this.usable(embedding, target)) return;
    const current = await this.resolve(key.tenantId);
    if (!current || this.modelKey(current) !== this.modelKey(target)
      || await this.client.get(this.epochKey(key.tenantId)) !== epoch) return;

    const entry: StoredEntry = {
      modelId: this.modelKey(target),
      dataDomainId: key.dataDomainId,
      role: key.role,
      question,
      embedding,
      retrieval,
      inference,
      cachedAt: Date.now()
    };

    const bucketKey = this.bucketKey(key.tenantId);
    const encoded = JSON.stringify(entry);
    await this.client.rPush(bucketKey, encoded);
    if (await this.client.get(this.epochKey(key.tenantId)) !== epoch) {
      await this.client.lRem(bucketKey, 0, encoded);
      return;
    }
    // Bound the whole tenant list, across all its domains and models.
    await this.client.lTrim(bucketKey, -this.maxEntriesPerBucket, -1);
    await this.client.expire(bucketKey, Math.ceil(this.ttlMs / 1000));
    await this.client.sAdd(this.registryKey, bucketKey);
  }

  async invalidateForDataDomain(tenantId: string, dataDomainId: string): Promise<void> {
    try {
      await this.withTimeout(this.invalidateForDataDomainUnbounded(tenantId, dataDomainId));
    } catch (error) {
      this.onError?.(error, "invalidateForDataDomain");
    }
  }

  private async invalidateForDataDomainUnbounded(tenantId: string, dataDomainId: string): Promise<void> {
    await this.connectIfNeeded();
    await this.client.incr(this.epochKey(tenantId));
    const bucketKey = this.bucketKey(tenantId);
    for (const raw of await this.client.lRange(bucketKey, 0, -1)) {
      let entry: StoredEntry;
      try { entry = JSON.parse(raw) as StoredEntry; } catch { continue; }
      if (entry.dataDomainId === dataDomainId) await this.client.lRem(bucketKey, 0, raw);
    }
  }

  async invalidateForTenant(tenantId: string): Promise<void> {
    try {
      await this.withTimeout(this.invalidateForTenantUnbounded(tenantId));
    } catch (error) {
      this.onError?.(error, "invalidateForTenant");
    }
  }

  private async invalidateForTenantUnbounded(tenantId: string): Promise<void> {
    await this.connectIfNeeded();
    await this.client.incr(this.epochKey(tenantId));
    const bucketKey = this.bucketKey(tenantId);
    await this.client.del(bucketKey);
    await this.client.sRem(this.registryKey, bucketKey);
  }

  async invalidateAll(): Promise<void> {
    try {
      await this.withTimeout(this.invalidateAllUnbounded());
    } catch (error) {
      this.onError?.(error, "invalidateAll");
    }
  }

  private async invalidateAllUnbounded(): Promise<void> {
    await this.connectIfNeeded();
    const bucketKeys = await this.client.sMembers(this.registryKey);
    if (bucketKeys.length > 0) {
      for (const bucketKey of bucketKeys) await this.client.incr(`${bucketKey}:epoch`);
      await this.client.del(bucketKeys);
    }
    await this.client.del(this.registryKey);
  }

  async close(): Promise<void> {
    if (this.client.isOpen) {
      try {
        await this.withTimeout(this.client.quit());
      } catch {
        await this.client.disconnect().catch(() => undefined);
      }
    }
  }
}

export const buildSemanticCache = (
  options:
    | { enabled: false }
    | ({ enabled: true } & SemanticCacheOptions)
): SemanticCache =>
  options.enabled ? new RedisSemanticCache(options) : new DisabledSemanticCache();

// Exported for tests / direct reuse (e.g. a future admin "similar questions" view).
export { cosineSimilarity };

/**
 * Clears cached answers that may cite content which just changed (indexed,
 * re-indexed or removed). Content with a data domain clears that domain's
 * entries; content without one is visible to every domain of the tenant, so
 * the whole tenant is cleared.
 */
export const invalidateSemanticCacheForContent = async (
  cache: SemanticCache | undefined,
  scopes: Array<{ tenantId?: string; dataDomainId?: string }>,
  defaultTenantId: string
): Promise<void> => {
  if (!cache?.enabled || scopes.length === 0) return;
  const tenantWide = new Set<string>();
  const domains = new Map<string, Set<string>>();
  for (const scope of scopes) {
    const tenantId = scope.tenantId ?? defaultTenantId;
    if (!scope.dataDomainId) {
      tenantWide.add(tenantId);
    } else {
      domains.set(tenantId, (domains.get(tenantId) ?? new Set()).add(scope.dataDomainId));
    }
  }
  await Promise.all([
    ...[...tenantWide].map((tenantId) =>
      cache.invalidateForTenant ? cache.invalidateForTenant(tenantId) : cache.invalidateAll()
    ),
    ...[...domains].flatMap(([tenantId, dataDomainIds]) =>
      tenantWide.has(tenantId) ? [] : [...dataDomainIds].map((dataDomainId) => cache.invalidateForDataDomain(tenantId, dataDomainId))
    )
  ]);
};
