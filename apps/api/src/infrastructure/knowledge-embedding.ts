import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import type {
  DocumentRecord,
  KnowledgeEmbeddingState
} from "@federis/contracts";

import type { EmbeddingAdapter } from "../domain/ports.js";

/**
 * The knowledge base embeds with the model each tenant selects in Knowledge
 * Base > Model Registry (the "embedding" role), never one model from the
 * environment. Vectors of different models never mix:
 *
 *   * one OpenSearch index per model (knowledgeIndexName), filtered by tenant;
 *   * federis_knowledge_embedding_state (0152) records the tenant's active
 *     model, vector size and index;
 *   * a model change re-embeds the tenant's documents from the active index
 *     into the new model's index in the background, and switches only when
 *     an admin confirms the document and chunk counts — one transaction. A
 *     failed switch keeps the old model; a confirmed one deletes the old
 *     model's vectors.
 *
 * With no model selected, ingestion is refused with a clear message and
 * search falls back to keywords, marked degraded.
 */

export type KnowledgeSwitchStatus = "IDLE" | "REINDEXING" | "READY" | "FAILED";

export type { KnowledgeEmbeddingState } from "@federis/contracts";

/** One model's index and the adapter that embeds for it. */
export type EmbeddingTarget = {
  modelId: string;
  dimensions: number;
  index: string;
  adapter: EmbeddingAdapter;
};

export type TenantEmbeddingResolution = {
  /** Search embeds the question with this model and reads its index; undefined = keywords only. */
  read?: EmbeddingTarget;
  /** Ingestion writes to each (the active model, and a switch's target while it runs). */
  write: EmbeddingTarget[];
  /** The index keyword search reads when there is no model to embed with. */
  keywordIndex: string;
  /** Why there is no model to embed with (shown as the degraded / refused reason). */
  reason?: string;
};

export interface TenantEmbeddingResolver {
  resolve(tenantId: string): Promise<TenantEmbeddingResolution>;
  withWrite?<T>(tenantId: string, write: () => Promise<T>): Promise<T>;
}

/** The index operations a model switch needs (the OpenSearch provider implements them). */
export interface KnowledgeIndexStore {
  listTenantDocuments(
    index: string,
    tenantId: string
  ): Promise<DocumentRecord[]>;
  indexDocuments(
    target: EmbeddingTarget,
    documents: DocumentRecord[]
  ): Promise<void>;
  deleteTenantDocuments(index: string, tenantId: string): Promise<void>;
}

/** The embedding model a tenant may use, by id; undefined when it is not a deployed embedding model. */
export type EmbeddingModelSource = (
  tenantId: string,
  modelId: string
) => Promise<
  { adapter: EmbeddingAdapter; declaredDimensions?: number } | undefined
>;

export type KnowledgeEmbeddingErrorCode =
  | "MODEL_UNAVAILABLE"
  | "PROBE_FAILED"
  | "NOT_READY"
  | "COUNT_MISMATCH"
  | "NOTHING_TO_RETRY";

export class KnowledgeEmbeddingError extends Error {
  constructor(
    readonly code: KnowledgeEmbeddingErrorCode,
    message: string
  ) {
    super(message);
    this.name = "KnowledgeEmbeddingError";
  }
}

export const NO_EMBEDDING_MODEL_MESSAGE =
  "No embedding model is selected for this knowledge base. Choose one in Knowledge Base > Model Registry before ingesting documents.";

// ---------------------------------------------------------------------------
// Index names, probing, counting
// ---------------------------------------------------------------------------

/** One index per model and vector size: `<base>-<model>-<dimensions>`, a valid OpenSearch name. */
export const knowledgeIndexName = (
  baseIndex: string,
  modelId: string,
  dimensions: number
): string => {
  const slug = modelId
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 120);
  return `${baseIndex.toLowerCase()}-${slug || "model"}-${createHash("sha256").update(modelId).digest("hex").slice(0, 16)}-${dimensions}`;
};

const PROBE_TEXTS = [
  "Federis knowledge base embedding probe.",
  "A second, different probe sentence."
];

/**
 * Ask the model for two vectors once. A model that does not answer, answers
 * with unusable vectors, answers with two different sizes, or with a size
 * other than the one it declares is refused.
 */
export const probeEmbeddingModel = async (
  adapter: EmbeddingAdapter,
  declaredDimensions?: number
): Promise<
  { ok: true; dimensions: number } | { ok: false; reason: string }
> => {
  let vectors: number[][];
  try {
    vectors = await adapter.generateEmbeddings(PROBE_TEXTS);
  } catch (error) {
    return {
      ok: false,
      reason: `The model did not answer the probe: ${error instanceof Error ? error.message : String(error)}`
    };
  }
  const usable =
    Array.isArray(vectors) &&
    vectors.length === PROBE_TEXTS.length &&
    vectors.every(
      (vector) =>
        Array.isArray(vector) &&
        vector.length > 0 &&
        vector.every((value) => Number.isFinite(value))
    );
  if (!usable)
    return {
      ok: false,
      reason: "The model did not return a usable vector for each probe text."
    };
  const sizes = new Set(vectors.map((vector) => vector.length));
  if (sizes.size !== 1) {
    return {
      ok: false,
      reason: `The model returned vectors of different sizes (${[...sizes].join(", ")}).`
    };
  }
  const dimensions = vectors[0]!.length;
  if (declaredDimensions !== undefined && declaredDimensions !== dimensions) {
    return {
      ok: false,
      reason: `The model returned ${dimensions}-dimensional vectors, but it is registered with ${declaredDimensions}.`
    };
  }
  return { ok: true, dimensions };
};

/** Documents (distinct parents of `<parent>-chunk-N`) and chunks (records). */
export const countDocuments = (
  documents: DocumentRecord[]
): { documents: number; chunks: number } => ({
  documents: new Set(
    documents.map((document) => document.id.replace(/-chunk-\d+$/u, ""))
  ).size,
  chunks: documents.length
});

// ---------------------------------------------------------------------------
// State (federis_knowledge_embedding_state, row-level security per tenant)
// ---------------------------------------------------------------------------

type StateRow = {
  tenant_id: string;
  selected_model_id: string | null;
  active_model_id: string | null;
  active_dimensions: number | null;
  active_index: string | null;
  target_model_id: string | null;
  target_dimensions: number | null;
  target_index: string | null;
  switch_status: KnowledgeSwitchStatus;
  source_documents: number | null;
  source_chunks: number | null;
  indexed_documents: number | null;
  indexed_chunks: number | null;
  switch_error: string | null;
  switch_started_at: Date | null;
  switch_finished_at: Date | null;
  updated_by: string | null;
  updated_at: Date | null;
};

const toState = (row: StateRow): KnowledgeEmbeddingState => ({
  tenantId: row.tenant_id,
  selectedModelId: row.selected_model_id,
  activeModelId: row.active_model_id,
  activeDimensions: row.active_dimensions,
  activeIndex: row.active_index,
  targetModelId: row.target_model_id,
  targetDimensions: row.target_dimensions,
  targetIndex: row.target_index,
  switchStatus: row.switch_status,
  sourceDocuments: row.source_documents,
  sourceChunks: row.source_chunks,
  indexedDocuments: row.indexed_documents,
  indexedChunks: row.indexed_chunks,
  switchError: row.switch_error,
  switchStartedAt: row.switch_started_at?.toISOString() ?? null,
  switchFinishedAt: row.switch_finished_at?.toISOString() ?? null,
  updatedBy: row.updated_by,
  updatedAt: row.updated_at?.toISOString() ?? null
});

const emptyState = (tenantId: string): KnowledgeEmbeddingState => ({
  tenantId,
  selectedModelId: null,
  activeModelId: null,
  activeDimensions: null,
  activeIndex: null,
  targetModelId: null,
  targetDimensions: null,
  targetIndex: null,
  switchStatus: "IDLE",
  sourceDocuments: null,
  sourceChunks: null,
  indexedDocuments: null,
  indexedChunks: null,
  switchError: null,
  switchStartedAt: null,
  switchFinishedAt: null,
  updatedBy: null,
  updatedAt: null
});

export class KnowledgeEmbeddingStateRepository {
  private readonly transaction = new AsyncLocalStorage<{
    tenantId: string;
    client: PoolClient;
  }>();
  constructor(private readonly pool: Pool) {}

  /** Serialize index writes and cutover across API processes, reusing this transaction for state updates. */
  async exclusive<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    if (this.transaction.getStore()?.tenantId === tenantId) return work();
    return this.inTenant(tenantId, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`knowledge-embedding:${tenantId}`]
      );
      return this.transaction.run({ tenantId, client }, work);
    });
  }

  background<T>(work: () => T): T {
    return this.transaction.exit(work);
  }

  private async inTenant<T>(
    tenantId: string,
    work: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const current = this.transaction.getStore();
    if (current?.tenantId === tenantId) return work(current.client);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.current_tenant_id', $1, true)",
        [tenantId]
      );
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async get(tenantId: string): Promise<KnowledgeEmbeddingState> {
    return this.inTenant(tenantId, async (client) => {
      const result = await client.query<StateRow>(
        `SELECT * FROM federis_knowledge_embedding_state WHERE tenant_id = $1`,
        [tenantId]
      );
      return result.rows[0] ? toState(result.rows[0]) : emptyState(tenantId);
    });
  }

  /**
   * Read the tenant's state locked, let `change` compute the next one, and
   * write it — one transaction. `change` returning undefined writes nothing.
   */
  async update(
    tenantId: string,
    change: (
      state: KnowledgeEmbeddingState
    ) => KnowledgeEmbeddingState | undefined
  ): Promise<{
    before: KnowledgeEmbeddingState;
    after: KnowledgeEmbeddingState;
  }> {
    return this.inTenant(tenantId, async (client) => {
      await client.query(
        `INSERT INTO federis_knowledge_embedding_state (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`,
        [tenantId]
      );
      const current = await client.query<StateRow>(
        `SELECT * FROM federis_knowledge_embedding_state WHERE tenant_id = $1 FOR UPDATE`,
        [tenantId]
      );
      const before = toState(current.rows[0]!);
      const next = change(before);
      if (!next) return { before, after: before };
      const written = await client.query<StateRow>(
        `UPDATE federis_knowledge_embedding_state SET
           selected_model_id = $2, active_model_id = $3, active_dimensions = $4, active_index = $5,
           target_model_id = $6, target_dimensions = $7, target_index = $8, switch_status = $9,
           source_documents = $10, source_chunks = $11, indexed_documents = $12, indexed_chunks = $13,
           switch_error = $14, switch_started_at = $15, switch_finished_at = $16, updated_by = $17,
           updated_at = now()
         WHERE tenant_id = $1
         RETURNING *`,
        [
          tenantId,
          next.selectedModelId,
          next.activeModelId,
          next.activeDimensions,
          next.activeIndex,
          next.targetModelId,
          next.targetDimensions,
          next.targetIndex,
          next.switchStatus,
          next.sourceDocuments,
          next.sourceChunks,
          next.indexedDocuments,
          next.indexedChunks,
          next.switchError,
          next.switchStartedAt,
          next.switchFinishedAt,
          next.updatedBy
        ]
      );
      return { before, after: toState(written.rows[0]!) };
    });
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

type Logger = {
  info?: (object: Record<string, unknown>, message: string) => void;
  warn: (object: Record<string, unknown>, message: string) => void;
  error: (object: Record<string, unknown>, message: string) => void;
};

const idleSwitch = {
  targetModelId: null,
  targetDimensions: null,
  targetIndex: null,
  switchStatus: "IDLE" as const,
  sourceDocuments: null,
  sourceChunks: null,
  indexedDocuments: null,
  indexedChunks: null,
  switchError: null
};

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 2000);

export class KnowledgeEmbeddingService implements TenantEmbeddingResolver {
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly options: {
      repository: Pick<
        KnowledgeEmbeddingStateRepository,
        "get" | "update" | "exclusive" | "background"
      >;
      store: KnowledgeIndexStore;
      models: EmbeddingModelSource;
      /** The legacy single index (FEDERIS_OPENSEARCH_INDEX); index names derive from it. */
      baseIndex: string;
      logger: Logger;
      metrics?: { incrementCounter: (name: string) => void };
      selectedModel?: (tenantId: string) => Promise<string | null>;
      onModelChanged?: (tenantId: string) => Promise<void>;
    }
  ) {}

  async getState(
    tenantId: string,
    synchronize = true
  ): Promise<KnowledgeEmbeddingState> {
    let state = await this.options.repository.get(tenantId);
    if (synchronize && this.options.selectedModel) {
      const selected = await this.options.selectedModel(tenantId);
      if (selected !== state.selectedModelId) {
        state = await this.options.repository.exclusive(tenantId, async () => {
          const current = await this.options.repository.get(tenantId);
          const latest = await this.options.selectedModel!(tenantId);
          if (latest === current.selectedModelId) return current;
          const dimensions = latest ? await this.probe(tenantId, latest) : null;
          return this.selectModel(tenantId, latest, dimensions);
        });
      }
    }
    // Resume a persisted job after a process restart.
    if (state.switchStatus === "REINDEXING" && !this.running.has(tenantId))
      this.startReembed(tenantId);
    return state;
  }

  withWrite<T>(tenantId: string, write: () => Promise<T>): Promise<T> {
    return this.options.repository.exclusive(tenantId, write);
  }

  /** The re-embedding job running for a tenant, if any (tests and shutdown wait on it). */
  whenSettled(tenantId: string): Promise<void> {
    return this.running.get(tenantId) ?? Promise.resolve();
  }

  private async targetFor(
    tenantId: string,
    modelId: string | null,
    dimensions: number | null,
    index: string | null
  ): Promise<EmbeddingTarget | undefined> {
    if (!modelId || !dimensions || !index) return undefined;
    const model = await this.options.models(tenantId, modelId);
    return model
      ? { modelId, dimensions, index, adapter: model.adapter }
      : undefined;
  }

  async resolve(tenantId: string): Promise<TenantEmbeddingResolution> {
    const state = await this.getState(tenantId);
    const keywordIndex = state.activeIndex ?? this.options.baseIndex;
    let resolution: TenantEmbeddingResolution;
    if (!state.selectedModelId) {
      resolution = {
        write: [],
        keywordIndex,
        reason: NO_EMBEDDING_MODEL_MESSAGE
      };
    } else {
      const read = await this.targetFor(
        tenantId,
        state.activeModelId,
        state.activeDimensions,
        state.activeIndex
      );
      const switching =
        state.switchStatus === "REINDEXING" || state.switchStatus === "READY";
      const target = switching
        ? await this.targetFor(
            tenantId,
            state.targetModelId,
            state.targetDimensions,
            state.targetIndex
          )
        : undefined;
      const write = read
        ? [read, target].filter((candidate): candidate is EmbeddingTarget =>
            Boolean(candidate)
          )
        : [];
      resolution = {
        ...(read ? { read } : {}),
        write,
        keywordIndex,
        ...(read
          ? {}
          : {
              reason: state.activeModelId
                ? `The knowledge base's embedding model ${state.activeModelId} is not available.`
                : `The knowledge base is switching to ${state.targetModelId ?? state.selectedModelId}; vector search starts once the switch is confirmed.`
            })
      };
    }
    return resolution;
  }

  /**
   * Probe a model before the Model Registry saves it for the tenant. Refuses
   * (throws) when it is not a deployed embedding model or the probe fails.
   */
  async probe(tenantId: string, modelId: string): Promise<number> {
    const model = await this.options.models(tenantId, modelId);
    if (!model) {
      throw new KnowledgeEmbeddingError(
        "MODEL_UNAVAILABLE",
        `Model "${modelId}" is not a deployed embedding model.`
      );
    }
    const probe = await probeEmbeddingModel(
      model.adapter,
      model.declaredDimensions
    );
    if (!probe.ok) {
      this.options.metrics?.incrementCounter(
        "knowledge_embedding_probe_failures_total"
      );
      throw new KnowledgeEmbeddingError(
        "PROBE_FAILED",
        `Model "${modelId}" was refused: ${probe.reason}`
      );
    }
    return probe.dimensions;
  }

  /**
   * The tenant selected (or cleared) its embedding model. A new model starts
   * a switch: its documents are re-embedded in the background.
   * `dimensions` is the probed vector size (probe() first).
   */
  async selectModel(
    tenantId: string,
    modelId: string | null,
    dimensions: number | null,
    actorId?: string
  ): Promise<KnowledgeEmbeddingState> {
    const result = await this.options.repository.exclusive(tenantId, async () => {
      if (
        modelId &&
        (!dimensions || !Number.isInteger(dimensions) || dimensions < 1)
      ) {
        throw new KnowledgeEmbeddingError(
          "PROBE_FAILED",
          "A probed, positive vector size is required."
        );
      }
      const now = new Date().toISOString();
      const { before, after } = await this.options.repository.update(
        tenantId,
        (state) => {
          if (!modelId) {
            return {
              ...state,
              ...idleSwitch,
              selectedModelId: null,
              updatedBy: actorId ?? null
            };
          }
          if (
            state.activeModelId === modelId &&
            state.activeDimensions === dimensions
          ) {
            return {
              ...state,
              ...idleSwitch,
              selectedModelId: modelId,
              updatedBy: actorId ?? null
            };
          }
          if (
            state.targetModelId === modelId &&
            state.targetDimensions === dimensions &&
            state.switchStatus !== "FAILED"
          ) {
            return {
              ...state,
              selectedModelId: modelId,
              updatedBy: actorId ?? null
            };
          }
          return {
            ...state,
            ...idleSwitch,
            selectedModelId: modelId,
            targetModelId: modelId,
            targetDimensions: dimensions,
            targetIndex: knowledgeIndexName(
              this.options.baseIndex,
              modelId,
              dimensions ?? 0
            ),
            switchStatus: "REINDEXING",
            switchStartedAt: now,
            switchFinishedAt: null,
            updatedBy: actorId ?? null
          };
        }
      );
      // A switch that was replaced or cleared: its partial vectors go.
      if (
        before.targetIndex &&
        before.targetIndex !== after.targetIndex &&
        before.targetIndex !== after.activeIndex
      ) {
        await this.dropVectors(before.targetIndex, tenantId);
      }
      if (
        after.switchStatus === "REINDEXING" &&
        (before.switchStatus !== "REINDEXING" ||
          before.targetIndex !== after.targetIndex)
      ) {
        this.startReembed(tenantId);
      }
      return after;
    });
    await this.options.onModelChanged?.(tenantId);
    return result;
  }

  /** Run the re-embedding job again after a failure or a count mismatch. */
  async retry(
    tenantId: string,
    actorId?: string
  ): Promise<KnowledgeEmbeddingState> {
    return this.options.repository.exclusive(tenantId, async () => {
      const { after } = await this.options.repository.update(
        tenantId,
        (state) => {
          if (
            !state.targetModelId ||
            (state.switchStatus !== "FAILED" && state.switchStatus !== "READY")
          )
            return undefined;
          return {
            ...state,
            switchStatus: "REINDEXING",
            switchError: null,
            indexedDocuments: null,
            indexedChunks: null,
            switchStartedAt: new Date().toISOString(),
            updatedBy: actorId ?? null
          };
        }
      );
      if (after.switchStatus !== "REINDEXING") {
        throw new KnowledgeEmbeddingError(
          "NOTHING_TO_RETRY",
          "There is no failed or pending model switch to retry."
        );
      }
      this.startReembed(tenantId);
      return after;
    });
  }

  /** Abandon a switch: the active model stays, the target's vectors go. */
  async cancel(
    tenantId: string,
    actorId?: string
  ): Promise<KnowledgeEmbeddingState> {
    const result = await this.options.repository.exclusive(tenantId, async () => {
      const { before, after } = await this.options.repository.update(
        tenantId,
        (state) =>
          state.switchStatus === "IDLE"
            ? undefined
            : {
                ...state,
                ...idleSwitch,
                selectedModelId: state.activeModelId,
                switchFinishedAt: new Date().toISOString(),
                updatedBy: actorId ?? null
              }
      );
      if (before.targetIndex && before.targetIndex !== after.activeIndex) {
        await this.dropVectors(before.targetIndex, tenantId);
      }
      return after;
    });
    await this.options.onModelChanged?.(tenantId);
    return result;
  }

  /**
   * The admin confirms the counts: the target becomes the active model in
   * one transaction, then the old model's vectors are deleted. Refused when
   * the switch is not ready or the target index holds fewer documents or
   * chunks than the active one.
   */
  async confirm(
    tenantId: string,
    actorId?: string
  ): Promise<KnowledgeEmbeddingState> {
    let oldIndex: string | undefined;
    const result = await this.options.repository.exclusive(
      tenantId,
      async () => {
        const state = await this.options.repository.get(tenantId);
        if (state.switchStatus !== "READY" || !state.targetIndex) {
          throw new KnowledgeEmbeddingError(
            "NOT_READY",
            "The model switch is not ready to confirm."
          );
        }
        const sourceIndex = state.activeIndex ?? this.options.baseIndex;
        const [source, target] = await Promise.all([
          this.options.store
            .listTenantDocuments(sourceIndex, tenantId)
            .then(countDocuments),
          this.options.store
            .listTenantDocuments(state.targetIndex, tenantId)
            .then(countDocuments)
        ]);
        if (
          target.documents !== source.documents ||
          target.chunks !== source.chunks
        ) {
          await this.options.repository.update(tenantId, (current) =>
            current.switchStatus === "READY" &&
            current.targetIndex === state.targetIndex
              ? {
                  ...current,
                  sourceDocuments: source.documents,
                  sourceChunks: source.chunks,
                  indexedDocuments: target.documents,
                  indexedChunks: target.chunks
                }
              : undefined
          );
          throw new KnowledgeEmbeddingError(
            "COUNT_MISMATCH",
            `The new index holds ${target.documents} documents and ${target.chunks} chunks, but the knowledge base has ${source.documents} and ${source.chunks}. Retry the re-embedding before switching.`
          );
        }
        const { before, after } = await this.options.repository.update(
          tenantId,
          (current) => {
            if (
              current.switchStatus !== "READY" ||
              current.targetIndex !== state.targetIndex
            )
              return undefined;
            return {
              ...current,
              ...idleSwitch,
              activeModelId: current.targetModelId,
              activeDimensions: current.targetDimensions,
              activeIndex: current.targetIndex,
              sourceDocuments: source.documents,
              sourceChunks: source.chunks,
              indexedDocuments: target.documents,
              indexedChunks: target.chunks,
              switchFinishedAt: new Date().toISOString(),
              updatedBy: actorId ?? null
            };
          }
        );
        if (after.activeIndex !== state.targetIndex) {
          throw new KnowledgeEmbeddingError(
            "NOT_READY",
            "The model switch changed while it was being confirmed."
          );
        }
        this.options.metrics?.incrementCounter(
          "knowledge_embedding_switches_total"
        );
        this.options.logger.info?.(
          {
            tenantId,
            from: before.activeModelId,
            to: after.activeModelId,
            documents: source.documents,
            chunks: source.chunks
          },
          "knowledge_embedding.switched"
        );
        oldIndex = before.activeIndex ?? sourceIndex;
        return after;
      }
    );
    if (oldIndex && oldIndex !== result.activeIndex) {
      await this.options.repository.exclusive(tenantId, async () => {
        const current = await this.options.repository.get(tenantId);
        if (
          oldIndex !== current.activeIndex &&
          oldIndex !== current.targetIndex
        )
          await this.dropVectors(oldIndex!, tenantId);
      });
    }
    await this.options.onModelChanged?.(tenantId);
    return result;
  }

  private async dropVectors(index: string, tenantId: string): Promise<void> {
    try {
      await this.options.store.deleteTenantDocuments(index, tenantId);
    } catch (error) {
      this.options.logger.warn(
        { err: error, tenantId, index },
        "knowledge_embedding.delete_vectors_failed"
      );
    }
  }

  private startReembed(tenantId: string): void {
    const previous = this.running.get(tenantId) ?? Promise.resolve();
    const job = this.options.repository
      .background(() =>
        previous.then(() =>
          this.options.repository.exclusive(tenantId, () =>
            this.reembed(tenantId)
          )
        )
      )
      .catch((error: unknown) => {
        this.options.logger.error(
          { err: error, tenantId },
          "knowledge_embedding.job_failed"
        );
      })
      .finally(() => {
        if (this.running.get(tenantId) === job) this.running.delete(tenantId);
      });
    this.running.set(tenantId, job);
  }

  private async reembed(tenantId: string): Promise<void> {
    const state = await this.options.repository.get(tenantId);
    if (state.switchStatus !== "REINDEXING" || !state.targetIndex) return;
    const targetIndex = state.targetIndex;
    try {
      const target = await this.targetFor(
        tenantId,
        state.targetModelId,
        state.targetDimensions,
        targetIndex
      );
      if (!target)
        throw new Error(
          `Model "${state.targetModelId}" is no longer a deployed embedding model.`
        );
      const sourceIndex = state.activeIndex ?? this.options.baseIndex;
      const documents = await this.options.store.listTenantDocuments(
        sourceIndex,
        tenantId
      );
      const source = countDocuments(documents);
      if (targetIndex !== sourceIndex)
        await this.options.store.deleteTenantDocuments(targetIndex, tenantId);
      if (documents.length > 0)
        await this.options.store.indexDocuments(target, documents);
      const indexed = countDocuments(
        await this.options.store.listTenantDocuments(targetIndex, tenantId)
      );

      const { after } = await this.options.repository.update(
        tenantId,
        (current) => {
          if (
            current.switchStatus !== "REINDEXING" ||
            current.targetIndex !== targetIndex
          )
            return undefined;
          const ready = {
            ...current,
            switchStatus: "READY" as const,
            sourceDocuments: source.documents,
            sourceChunks: source.chunks,
            indexedDocuments: indexed.documents,
            indexedChunks: indexed.chunks
          };
          return ready;
        }
      );
      this.options.logger.info?.(
        { tenantId, targetIndex, status: after.switchStatus, source, indexed },
        "knowledge_embedding.reembedded"
      );
    } catch (error) {
      this.options.metrics?.incrementCounter(
        "knowledge_embedding_switch_failures_total"
      );
      this.options.logger.error(
        { err: error, tenantId, targetIndex },
        "knowledge_embedding.reembed_failed"
      );
      await this.options.repository
        .update(tenantId, (current) =>
          current.switchStatus === "REINDEXING" &&
          current.targetIndex === targetIndex
            ? {
                ...current,
                switchStatus: "FAILED",
                switchError: errorText(error),
                switchFinishedAt: new Date().toISOString()
              }
            : undefined
        )
        .catch((updateError: unknown) =>
          this.options.logger.error(
            { err: updateError, tenantId },
            "knowledge_embedding.state_update_failed"
          )
        );
      if (targetIndex !== state.activeIndex)
        await this.dropVectors(targetIndex, tenantId);
    }
  }
}
