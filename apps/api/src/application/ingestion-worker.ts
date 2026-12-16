import {
  type DocumentRecord,
  type DocumentSourceRegistration,
  type IngestionJob
} from "@federis/contracts";
import { createHash } from "node:crypto";
import { z } from "zod/v3";

import type { MetricsRegistry, RetrievalProvider } from "../domain/ports.js";
import type { AdminRegistry } from "../infrastructure/admin-registry.js";
import { invalidateSemanticCacheForContent, type SemanticCache } from "../infrastructure/semantic-cache.js";
import { defaultTenantId } from "../domain/defaults.js";
import { resolveSourceTenantId } from "../domain/document-source-tenant.js";

export type IngestionWorkerResult =
  | {
      status: "idle";
      message: string;
    }
  | {
      status: "succeeded";
      job: IngestionJob;
      indexedDocumentIds: string[];
      message: string;
    }
  | {
      status: "failed";
      job: IngestionJob;
      message: string;
    };

export type IngestionDeadLetterRecord = {
  jobId: string;
  artifactType: IngestionJob["artifactType"];
  sourceId?: string;
  failedAt: string;
  message: string;
  notes: string[];
};

export interface IngestionDeadLetterStore {
  recordFailure(input: {
    job: IngestionJob;
    message: string;
  }): Promise<void>;
  listRecords(): Promise<IngestionDeadLetterRecord[]>;
}

export class AdminRegistryIngestionDeadLetterStore
  implements IngestionDeadLetterStore
{
  constructor(
    private readonly adminRegistry: AdminRegistry,
    private readonly options: {
      now?: () => Date;
    } = {}
  ) {}

  async listRecords(): Promise<IngestionDeadLetterRecord[]> {
    const jobs = await this.adminRegistry.listIngestionJobs();

    return jobs
      .filter((job) => job.status === "FAILED")
      .map((job) => ({
        jobId: job.id,
        artifactType: job.artifactType,
        ...(job.sourceId ? { sourceId: job.sourceId } : {}),
        failedAt: job.updatedAt,
        message: job.notes[0] ?? "Ingestion job failed.",
        notes: job.notes
      }));
  }

  async recordFailure(input: {
    job: IngestionJob;
    message: string;
  }): Promise<void> {
    await this.adminRegistry.updateIngestionJobStatus(input.job.id, "FAILED", [
      `Dead-lettered at ${(this.options.now ?? (() => new Date()))().toISOString()}: ${input.message}`
    ]);
  }
}

const stableDocumentId = (
  source: DocumentSourceRegistration,
  contentHash: string
): string => {
  const digest = createHash("sha256")
    .update(`${source.id}:${source.title}:${contentHash}`)
    .digest("hex")
    .slice(0, 16);

  return `ingested-${digest}`;
};

const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const sourceNoteValue = (
  notes: string[],
  prefixes: string[]
): string | undefined => {
  for (const note of notes) {
    const trimmed = note.trim();
    const lower = trimmed.toLowerCase();
    const prefix = prefixes.find((candidate) =>
      lower.startsWith(candidate.toLowerCase())
    );

    if (prefix) {
      const value = trimmed.slice(prefix.length).trim();
      return value || undefined;
    }
  }

  return undefined;
};

const expectedContentHash = (source: DocumentSourceRegistration): string | undefined =>
  sourceNoteValue(source.notes, ["sha256:", "sha256="]);

const sourceContentOverride = (
  source: DocumentSourceRegistration
): string | undefined =>
  sourceNoteValue(source.notes, ["content:", "content=", "body:", "body="]);

// See resolveSourceTenantId in domain/document-source-tenant.ts — shared
// with ingestion-scheduler.ts and the tenant-id backfill script so this
// resolution logic can't drift out of sync between them again.
const sourceTenantId = resolveSourceTenantId;

// Undefined (not a hardcoded default domain) when the source has neither a
// real dataDomainId nor a legacy notes value — same "unset means global to
// the tenant, not silently pinned to one arbitrary domain" contract
// sourceWorkspaceId already has just below. A forced default here used to
// mean an admin who registered a source without picking a data domain
// silently got it walled off inside "domain_air_surveillance" instead of
// the tenant-wide visibility that was actually intended.
const sourceDataDomainId = (source: DocumentSourceRegistration): string | undefined =>
  source.dataDomainId ??
  sourceNoteValue(source.notes, ["data-domain-id:", "dataDomainId:", "dataDomain="]);

const sourceWorkspaceId = (source: DocumentSourceRegistration): string | undefined =>
  source.workspaceId ??
  sourceNoteValue(source.notes, ["workspace-id:", "workspaceId:", "workspace="]);

export interface IngestionContentProvider {
  loadDocument(input: {
    source: DocumentSourceRegistration;
    job: IngestionJob;
  }): Promise<{
    // One entry per real file in the directory (source.documents) — a
    // directory with N uploaded/synced files produces N independent
    // DocumentRecords, each carrying that file's own region/
    // classification/department (see buildDocumentFromSourceDocument),
    // not one blob stamped with the directory's defaults for everything.
    // A legacy single-file source (documents empty, content on the source
    // itself) or a metadata-only source (neither) still produces exactly
    // one entry, same as before this existed.
    documents: { document: DocumentRecord; contentHash: string }[];
    // Hash over the whole set, used for the "skip if unchanged" check
    // below (hasIndexedHash) — changes if any file in the directory
    // changes, gets added, or gets removed.
    combinedContentHash: string;
  }>;
}

// region/classification are fixed at the directory — never overridable per
// file (see DocumentSourceDocumentSchema's comment). department/
// dataDomainId/workspaceId/sourceType each fall back to the directory's own
// value when unset on the file, same "unset = inherited" convention the
// directory itself uses relative to the tenant.
const buildDocumentFromSourceDocument = (
  source: DocumentSourceRegistration,
  doc: DocumentSourceRegistration["documents"][number]
): { document: DocumentRecord; contentHash: string } => {
  const contentHash = sha256(doc.content);
  const department = doc.department ?? source.department;
  const dataDomainId = doc.dataDomainId ?? sourceDataDomainId(source);
  const workspaceId = doc.workspaceId ?? sourceWorkspaceId(source);
  const docSourceType = doc.sourceType ?? source.sourceType;

  const document: DocumentRecord = {
    // Discriminated by the file's own id (not just its name, which two
    // files in the same directory could otherwise share after a rename) so
    // two files never collide on the same stable document id.
    id: stableDocumentId({ ...source, title: `${source.title}:${doc.id}` }, contentHash),
    tenantId: sourceTenantId(source),
    ...(dataDomainId ? { dataDomainId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    title: doc.fileName,
    body: doc.content,
    region: source.region,
    classification: source.classification,
    ...(department ? { department } : {}),
    // Same isolation-boundary reasoning as the directory-level fallback
    // below: a file with no department override (and a directory with no
    // department either) carries no ACL, visible tenant-wide.
    ...(department ? { allowedDepartments: [department] } : {}),
    sourceType: docSourceType,
    createdAt: new Date().toISOString(),
    tags: [
      ...new Set([
        ...source.tags,
        "ingested",
        "sovereign-rag",
        "real-content",
        `origin-${doc.origin}`
      ])
    ],
    reliabilityScore: 0.95,
    sourceId: source.id
  };

  return { document, contentHash };
};

export class MetadataIngestionContentProvider
  implements IngestionContentProvider
{
  async loadDocument(input: {
    source: DocumentSourceRegistration;
    job: IngestionJob;
  }): Promise<{
    documents: { document: DocumentRecord; contentHash: string }[];
    combinedContentHash: string;
  }> {
    if (input.source.documents.length > 0) {
      const documents = input.source.documents.map((doc) =>
        buildDocumentFromSourceDocument(input.source, doc)
      );
      const combinedContentHash = sha256(
        documents.map((entry) => entry.contentHash).sort().join(",")
      );
      return { documents, combinedContentHash };
    }

    // Legacy single-file / metadata-only path — unchanged from before
    // `documents` existed. Real uploaded/extracted content (POST
    // /api/admin/document-sources/:id/content) takes priority — it's the
    // source's actual document text. The note-embedded override remains
    // as a lightweight manual path for short snippets. Only fall back to
    // the synthesized metadata summary when neither is present, since
    // that summary describes the source record, not its content.
    const hasRealContent = Boolean(input.source.content?.trim());
    const body = input.source.content?.trim() || sourceContentOverride(input.source);
    // No content means nothing to index. (This used to index a generated
    // description of the source record instead — boilerplate assertions
    // about air-gapped processing and attestation that the model could
    // then retrieve and cite as if they were facts about the documents.)
    if (!body) {
      return { documents: [], combinedContentHash: sha256("") };
    }
    const contentHash = sha256(body);
    const expectedHash = expectedContentHash(input.source);

    if (expectedHash && expectedHash !== contentHash) {
      throw new Error(
        `Document source ${input.source.id} failed provenance checksum validation.`
      );
    }

    const document: DocumentRecord = {
      id: stableDocumentId(input.source, contentHash),
      tenantId: sourceTenantId(input.source),
      ...(sourceDataDomainId(input.source) ? { dataDomainId: sourceDataDomainId(input.source) } : {}),
      ...(sourceWorkspaceId(input.source) ? { workspaceId: sourceWorkspaceId(input.source) } : {}),
      title: hasRealContent
        ? (input.source.contentFileName ?? input.source.title)
        : `${input.source.title} - Ingested Evidence`,
      body,
      region: input.source.region,
      classification: input.source.classification,
      ...(input.source.department ? { department: input.source.department } : {}),
      // See ingestion-scheduler.ts's identical comment: makes department a
      // real isolation boundary instead of inert metadata. A source with
      // no department set carries no ACL — visible to any authenticated
      // user of the tenant.
      ...(input.source.department ? { allowedDepartments: [input.source.department] } : {}),
      sourceType: input.source.sourceType,
      createdAt: new Date().toISOString(),
      tags: [
        ...new Set([
          ...input.source.tags,
          "ingested",
          "sovereign-rag",
          hasRealContent ? "real-content" : "metadata-only"
        ])
      ],
      reliabilityScore: hasRealContent ? 0.95 : 0.85,
      sourceId: input.source.id
    };

    return { documents: [{ document, contentHash }], combinedContentHash: contentHash };
  }
}

const ExternalIngestionDocumentSchema = z.object({
  title: z.string().optional(),
  body: z.string().min(1),
  contentHash: z.string().optional(),
  tenantId: z.string().optional(),
  dataDomainId: z.string().optional(),
  workspaceId: z.string().optional(),
  tags: z.array(z.string()).optional(),
  reliabilityScore: z.number().min(0).max(1).optional()
});

const unwrapExternalIngestionResult = (payload: unknown): unknown => {
  if (typeof payload === "object" && payload !== null && "result" in payload) {
    return (payload as { result?: unknown }).result;
  }

  return payload;
};

export class HttpIngestionContentProvider implements IngestionContentProvider {
  constructor(
    private readonly options: {
      endpoint: string;
      timeoutMs: number;
      fetcher: typeof fetch;
      apiKey?: string;
    }
  ) {}

  async loadDocument(input: {
    source: DocumentSourceRegistration;
    job: IngestionJob;
  }): Promise<{
    documents: { document: DocumentRecord; contentHash: string }[];
    combinedContentHash: string;
  }> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );
    const headers: Record<string, string> = {
      "content-type": "application/json"
    };

    if (this.options.apiKey) {
      headers.authorization = `Bearer ${this.options.apiKey}`;
    }

    try {
      const response = await this.options.fetcher(this.options.endpoint, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          source: input.source,
          job: input.job
        })
      });

      if (!response.ok) {
        throw new Error(
          `External ingestion content provider failed with HTTP ${response.status}.`
        );
      }

      const parsed = ExternalIngestionDocumentSchema.parse(
        unwrapExternalIngestionResult(await response.json())
      );
      const contentHash = parsed.contentHash ?? sha256(parsed.body);

      if (contentHash !== sha256(parsed.body)) {
        throw new Error(
          `External ingestion content provider returned a mismatched content hash for source ${input.source.id}.`
        );
      }

      const expectedHash = expectedContentHash(input.source);

      if (expectedHash && expectedHash !== contentHash) {
        throw new Error(
          `Document source ${input.source.id} failed provenance checksum validation.`
        );
      }

      const document: DocumentRecord = {
        id: stableDocumentId(input.source, contentHash),
        tenantId: parsed.tenantId ?? sourceTenantId(input.source),
        ...((parsed.dataDomainId ?? sourceDataDomainId(input.source))
          ? { dataDomainId: parsed.dataDomainId ?? sourceDataDomainId(input.source) }
          : {}),
        ...((parsed.workspaceId ?? sourceWorkspaceId(input.source))
          ? { workspaceId: parsed.workspaceId ?? sourceWorkspaceId(input.source) }
          : {}),
        title: parsed.title ?? `${input.source.title} - Ingested Evidence`,
        body: parsed.body,
        region: input.source.region,
        classification: input.source.classification,
        ...(input.source.department ? { department: input.source.department } : {}),
        ...(input.source.department ? { allowedDepartments: [input.source.department] } : {}),
        sourceType: input.source.sourceType,
        createdAt: new Date().toISOString(),
        tags: [
          ...new Set([
            ...input.source.tags,
            ...(parsed.tags ?? []),
            "ingested",
            "sovereign-rag"
          ])
        ],
        reliabilityScore: parsed.reliabilityScore ?? 0.85,
        sourceId: input.source.id
      };

      return {
        documents: [{ document, contentHash }],
        combinedContentHash: contentHash
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

const hasIndexedHash = (
  source: DocumentSourceRegistration,
  contentHash: string
): boolean =>
  source.notes.some((note) => note.trim() === `content-sha256:${contentHash}`);

const shouldForceReindex = (job: IngestionJob): boolean =>
  job.notes.some((note) => /force[-\s]?reindex/iu.test(note));

const buildChunkDocument = (
  document: DocumentRecord,
  chunk: string,
  index: number,
  chunkCount: number,
  contentHash: string
): DocumentRecord => {
  return {
    ...document,
    id: `${document.id}-chunk-${index}`,
    title: `${document.title} [Chunk ${index + 1}/${chunkCount}]`,
    body: chunk,
    tags: [...document.tags, `chunk-${index}`, `content-sha256-${contentHash}`]
  };
};

function splitTextRecursive(
  text: string,
  chunkSize: number,
  chunkOverlap: number
): string[] {
  const separators = ["\n\n", "\n", " ", ""];
  const chunks: string[] = [];

  const split = (input: string, separatorIndex: number): void => {
    if (input.length <= chunkSize) {
      chunks.push(input);
      return;
    }
    if (separatorIndex >= separators.length) {
      let i = 0;
      while (i < input.length) {
        chunks.push(input.slice(i, i + chunkSize));
        i += chunkSize - chunkOverlap;
      }
      return;
    }

    const separator = separators[separatorIndex] ?? "";
    const parts = input.split(separator);
    let current = "";

    for (const part of parts) {
      const nextStr = current ? current + separator + part : part;
      if (nextStr.length <= chunkSize) {
        current = nextStr;
      } else {
        if (current) {
          chunks.push(current);
        }
        if (part.length > chunkSize) {
          split(part, separatorIndex + 1);
          current = "";
        } else {
          current = part;
        }
      }
    }
    if (current) {
      chunks.push(current);
    }
  };

  split(text, 0);
  return chunks.map((c) => c.trim()).filter(Boolean);
}

export class IngestionWorker {
  // Injected after construction by platform.ts, same pattern as
  // QueryService.semanticCache. A no-op (DisabledSemanticCache) unless
  // FEDERIS_SEMANTIC_CACHE_ENABLED=true.
  semanticCache: SemanticCache | undefined = undefined;

  constructor(
    private readonly adminRegistry: AdminRegistry,
    private readonly retrievalProvider: RetrievalProvider,
    private readonly metricsRegistry: MetricsRegistry,
    private readonly contentProvider: IngestionContentProvider =
      new MetadataIngestionContentProvider(),
    private readonly deadLetterStore?: IngestionDeadLetterStore
  ) {}

  async runNextQueuedJob(): Promise<IngestionWorkerResult> {
    // claimNextQueuedJob() atomically finds-and-marks-RUNNING in one step —
    // this worker and the auto-polling IngestionScheduler both claim from
    // the same queue independently, so a plain list-then-update here could
    // let both claim and execute the same job concurrently.
    const job = await this.adminRegistry.claimNextQueuedJob();

    if (!job) {
      return {
        status: "idle",
        message: "No queued Federis AI ingestion jobs are waiting."
      };
    }

    return this.runClaimedJob(job);
  }

  // Synchronously indexes one specific job right after it's created (e.g.
  // from document-source content upload/registration) instead of leaving
  // it QUEUED for the next 60s scheduler poll. Uses the same atomic claim
  // as runNextQueuedJob so a racing scheduler poll can't double-process
  // it — if the scheduler wins the race, claimQueuedJobById here just
  // returns null and this call reports "idle", which callers should treat
  // as "already being handled elsewhere", not a failure.
  async runJob(jobId: string): Promise<IngestionWorkerResult> {
    const job = await this.adminRegistry.claimQueuedJobById(jobId);

    if (!job) {
      return {
        status: "idle",
        message: "Ingestion job was already claimed or is no longer queued."
      };
    }

    return this.runClaimedJob(job);
  }

  private async runClaimedJob(job: IngestionJob): Promise<IngestionWorkerResult> {
    try {
      const indexedDocumentIds = await this.indexJob(job);
      const completedJobs = await this.adminRegistry.updateIngestionJobStatus(
        job.id,
        "SUCCEEDED",
        [
          `Indexed ${indexedDocumentIds.length} document(s) through ${(await this.retrievalProvider.describe()).id}.`
        ]
      );
      this.metricsRegistry.incrementCounter("ingestion_jobs_succeeded_total");
      this.metricsRegistry.incrementCounter(
        "ingestion_documents_indexed_total",
        indexedDocumentIds.length
      );

      return {
        status: "succeeded",
        job: completedJobs.find((candidate) => candidate.id === job.id) ?? job,
        indexedDocumentIds,
        message: "Federis AI ingestion job completed."
      };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Unexpected ingestion failure.";
      const failedJobs = await this.adminRegistry.updateIngestionJobStatus(
        job.id,
        "FAILED",
        [message]
      );
      await this.deadLetterStore?.recordFailure({ job, message });
      this.metricsRegistry.incrementCounter("ingestion_jobs_failed_total");

      return {
        status: "failed",
        job: failedJobs.find((candidate) => candidate.id === job.id) ?? job,
        message
      };
    }
  }

  /**
   * Indexes one claimed DOCUMENT_CORPUS job: chunks every file of the
   * source, replaces whatever the source had indexed before, and clears
   * cached answers that may cite it. Shared by the manual run and the
   * background scheduler so both index a source identically. A job naming
   * selected files still re-indexes the whole source: an edited file gets
   * new chunk ids (they carry its content hash), so re-indexing only that
   * file would leave its previous version searchable.
   */
  async indexJob(job: IngestionJob): Promise<string[]> {
    if (job.artifactType !== "DOCUMENT_CORPUS") {
      return [];
    }

    if (!job.sourceId) {
      throw new Error(
        "Document corpus ingestion requires a registered sourceId."
      );
    }

    const sources = await this.adminRegistry.listDocumentSources();
    const source = sources.find((candidate) => candidate.id === job.sourceId);

    if (!source) {
      throw new Error(`Document source ${job.sourceId} was not found.`);
    }

    const requestedSelection = Boolean(job.documentIds && job.documentIds.length > 0);
    if (requestedSelection && !source.documents.some((doc) => job.documentIds!.includes(doc.id))) {
      throw new Error(
        `None of the selected documents exist in source ${job.sourceId} — they may have been removed.`
      );
    }

    const { documents: loadedDocuments, combinedContentHash } =
      await this.contentProvider.loadDocument({ source, job });

    if (loadedDocuments.length === 0) {
      // Nothing to index: make sure nothing stale from an earlier version
      // remains searchable either.
      await this.retrievalProvider.deleteBySourceId?.(source.id);
      await invalidateSemanticCacheForContent(
        this.semanticCache,
        [{ tenantId: resolveSourceTenantId(source) }],
        defaultTenantId()
      );
      await this.adminRegistry.updateDocumentSourceStatus(source.id, "REGISTERED", [
        `No content to index for ingestion job ${job.id} — upload files or set content first.`
      ]);
      return [];
    }

    if (hasIndexedHash(source, combinedContentHash) && !shouldForceReindex(job)) {
      await this.adminRegistry.updateDocumentSourceStatus(source.id, "INDEXED", [
        `Skipped unchanged content hash ${combinedContentHash} for ingestion job ${job.id}.`
      ]);
      return [];
    }

    const chunkDocuments: DocumentRecord[] = loadedDocuments.flatMap(
      ({ document, contentHash }) => {
        const chunks = splitTextRecursive(document.body, 1800, 200);
        return chunks.map((chunk, index) =>
          buildChunkDocument(document, chunk, index, chunks.length, contentHash)
        );
      }
    );

    await this.retrievalProvider.deleteBySourceId?.(source.id);
    await this.retrievalProvider.upsertDocuments(chunkDocuments);
    await this.adminRegistry.updateDocumentSourceStatus(source.id, "INDEXED", [
      `content-sha256:${combinedContentHash}`,
      `Indexed ${chunkDocuments.length} chunk(s) across ${loadedDocuments.length} file(s) by ingestion job ${job.id}${
        requestedSelection ? " (requested for selected files; the whole source was re-indexed)" : ""
      }.`
    ]);

    await invalidateSemanticCacheForContent(this.semanticCache, chunkDocuments, defaultTenantId());

    return chunkDocuments.map((doc) => doc.id);
  }
}
