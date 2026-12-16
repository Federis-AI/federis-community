import type { DataConnector, DocumentRecord, Region, SourceType } from "@federis/contracts";

import {
  buildApiFeedRequest,
  describeApiFeedStatus,
  type ConnectorNetworkOptions,
  getString
} from "./connector-connectivity.js";
import { fetchFromS3 } from "./remote-source-fetchers.js";

/**
 * Real sync pipeline for Data Connectors — this is the piece that was
 * missing before: connectors could be registered, approved, and health-
 * checked, but nothing ever pulled their actual content into the retrieval
 * index. syncConnector() does that for real, dispatching by the same
 * protocol-family groupings as connector-connectivity.ts:
 *
 *   - Databases (core_banking, data_warehouse, and postgres(ql)/mongodb
 *     connection strings): never copied into the index — they're queried
 *     live from their introspected schema (database-query/), so this
 *     reports that instead of syncing rows.
 *   - API / Feed (aml, helpline_case, ticketing_case, incident_management):
 *     a GET (or POST for search-style APIs) against config.endpoint; each
 *     record becomes a document, chunked when large.
 *   - Object storage (document_store, policy_repo): reuses the same
 *     fetchFromS3 already used for document-source ingestion — lists and
 *     downloads real objects, extracts text, and chunks it. Non-S3-
 *     compatible providers (Azure Blob/GCS) honestly report unsupported.
 *   - Generic (geospatial, isr_radar, partner_intel, emergency_resource,
 *     public_source_monitor): dispatches the same way checkGeneric does —
 *     http(s) connection strings sync like an API feed; database ones are
 *     queried live (above); anything else has no defined protocol to pull
 *     real content over, so sync is honestly unsupported rather than faked.
 *
 * Every produced DocumentRecord is stamped with sourceId = connector.id, so
 * the existing retrieval-time trust exclusion (see retrieval-engine.ts's
 * SourceTrustLookup, wired in platform.ts to also check connector
 * status/approval) actually removes synced content from search results the
 * moment a connector is revoked/rejected/expired — the same mechanism that
 * already protects document sources.
 */

export type ConnectorSyncResult = {
  success: boolean;
  message: string;
  recordsIndexed: number;
  documents: DocumentRecord[];
};

const RELATIONAL_DB_TYPES = new Set<DataConnector["type"]>(["core_banking", "data_warehouse"]);

// Database rows are never copied into the knowledge index: questions about
// them are answered by querying the database live.
const DATABASE_NOT_COPIED: ConnectorSyncResult = {
  success: false,
  message: "Database connectors aren't copied into the knowledge base — they're queried live from their schema.",
  recordsIndexed: 0,
  documents: []
};
const API_FEED_TYPES = new Set<DataConnector["type"]>([
  "aml",
  "helpline_case",
  "ticketing_case",
  "incident_management"
]);
const OBJECT_STORAGE_TYPES = new Set<DataConnector["type"]>(["document_store", "policy_repo"]);

// Hard ceiling so a misconfigured or genuinely enormous feed can't turn one
// sync run into an unbounded fetch loop; truncation is reported when hit.
const MAX_TOTAL_API_RECORDS = 20_000;
const CHUNK_SIZE = 1500;
const CHUNK_OVERLAP = 150;

const SOURCE_TYPE_BY_CONNECTOR_TYPE: Record<DataConnector["type"], SourceType> = {
  core_banking: "INTERNAL_REVIEW_MEMO",
  data_warehouse: "INTERNAL_REVIEW_MEMO",
  aml: "INCIDENT_SUMMARY",
  helpline_case: "INCIDENT_SUMMARY",
  ticketing_case: "INCIDENT_SUMMARY",
  incident_management: "INCIDENT_SUMMARY",
  document_store: "INTERNAL_REVIEW_MEMO",
  policy_repo: "POLICY_CIRCULAR",
  geospatial: "RADAR_REPORT",
  isr_radar: "RADAR_REPORT",
  partner_intel: "PARTNER_FEED",
  emergency_resource: "INCIDENT_SUMMARY",
  public_source_monitor: "INTELLIGENCE_NOTE"
};

// Simple recursive splitter (paragraph, then sentence, then hard cut) —
// mirrors the shape of ingestion-worker.ts's splitTextRecursive, sized for
// record-shaped/prose content rather than short chunks.
const splitText = (text: string, size: number, overlap: number): string[] => {
  const trimmed = text.trim();
  if (trimmed.length <= size) return trimmed ? [trimmed] : [];
  const chunks: string[] = [];
  let start = 0;
  while (start < trimmed.length) {
    const end = Math.min(start + size, trimmed.length);
    let boundary = end;
    if (end < trimmed.length) {
      const paragraphBreak = trimmed.lastIndexOf("\n\n", end);
      const sentenceBreak = trimmed.lastIndexOf(". ", end);
      boundary = Math.max(paragraphBreak, sentenceBreak, start + Math.floor(size / 2));
      boundary = Math.min(boundary + 1, end);
    }
    chunks.push(trimmed.slice(start, boundary).trim());
    if (boundary >= trimmed.length) break;
    start = Math.max(boundary - overlap, start + 1);
  }
  return chunks.filter(Boolean);
};

const VALID_REGIONS = new Set<Region>(["IN", "US", "EU", "GLOBAL"]);

// Data Connectors don't carry a data-residency region field today (their
// "region" config key, where present, already means AWS region for object
// storage). An admin can opt a connector's synced content into a specific
// residency region via config.dataResidencyRegion; absent that, defaulting
// to "GLOBAL" would make the content invisible to every region-scoped query
// (retrieval only matches documents whose region is in the requester's
// allowed-regions list) — so this defaults to "IN" to match the platform's
// dominant tenant/user base instead of silently syncing unretrievable data.
const resolveRegion = (config: Record<string, unknown>): Region => {
  const raw = getString(config, "dataResidencyRegion");
  return raw && VALID_REGIONS.has(raw as Region) ? (raw as Region) : "IN";
};

const buildDocument = (
  connector: DataConnector,
  index: number,
  title: string,
  body: string
): DocumentRecord => ({
  id: `${connector.id}-sync-${index}`,
  tenantId: connector.tenant,
  ...(connector.dataDomain ? { dataDomainId: connector.dataDomain } : {}),
  ...(connector.workspace ? { workspaceId: connector.workspace } : {}),
  title,
  body,
  region: resolveRegion(connector.config ?? {}),
  classification: "CONFIDENTIAL",
  ...(connector.department ? { department: connector.department } : {}),
  // Makes an explicitly-set department a real isolation boundary, the
  // same way ingestion-scheduler.ts does for document sources — a
  // connector with no department set carries no ACL and its synced
  // documents are groundable by any authenticated user of the tenant.
  ...(connector.department ? { allowedDepartments: [connector.department] } : {}),
  sourceType: SOURCE_TYPE_BY_CONNECTOR_TYPE[connector.type],
  createdAt: new Date().toISOString(),
  tags: [connector.type, `connector:${connector.id}`, "connector-sync"],
  reliabilityScore: 0.8,
  sourceId: connector.id
});

// A single Mongo record can itself be split across multiple chunks when
// its flattened body is large — a wide record with many fields (customer
// profile + account + KYC + risk assessment, say) can easily exceed one
// chunk's size. Each chunk of the SAME record carries the SAME base id
// with a `-chunk-<index>` suffix plus a `chunk-<index>` tag — the exact
// convention ingestion-worker.ts/ingestion-scheduler.ts use for file-based
// chunking — so retrieval-engine.ts's sibling-chunk recovery
// (deriveParentDocumentId) can group them back together without a new/
// duplicate parent-id field. A record that fits in one chunk is emitted
// as a single untagged document, exactly as before this existed.
const buildRecordDocuments = (
  connector: DataConnector,
  rowIndex: number,
  title: string,
  body: string
): DocumentRecord[] => {
  const chunks = splitText(body, CHUNK_SIZE, CHUNK_OVERLAP);
  if (chunks.length <= 1) {
    return [buildDocument(connector, rowIndex, title, body)];
  }
  return chunks.map((chunk, chunkIndex) => {
    const base = buildDocument(
      connector,
      rowIndex,
      `${title} [Chunk ${chunkIndex + 1}/${chunks.length}]`,
      chunk
    );
    return {
      ...base,
      id: `${base.id}-chunk-${chunkIndex}`,
      tags: [...base.tags, `chunk-${chunkIndex}`]
    };
  });
};

// Common REST pagination envelope field names — checked in order. There's
// no universal standard across third-party APIs, so pagination is only
// followed when the response advertises a next page in one of these
// well-known shapes: a next-page link ({ data: [...], next: "/v1/x?page=2" })
// or, when config.cursorParam names the query parameter to send it back in,
// a cursor ({ items: [...], nextCursor: "abc" }). A bare JSON array is a
// single page. config.recordsPath ("data.items") picks records nested deeper
// than the top level.
const API_RECORDS_FIELDS = ["data", "items", "records", "results"];
const API_NEXT_LINK_FIELDS = ["next", "nextUrl", "next_url", "nextPage", "next_page_url", "nextLink", "@odata.nextLink"];
const API_CURSOR_FIELDS = ["nextCursor", "next_cursor", "cursor", "nextPageToken", "next_page_token"];

const atPath = (value: unknown, path: string): unknown =>
  path.split(".").filter(Boolean).reduce<unknown>(
    (current, key) => (current && typeof current === "object" ? (current as Record<string, unknown>)[key] : undefined),
    value
  );

const extractApiPage = (
  parsed: unknown,
  recordsPath?: string
): { records: unknown[]; nextUrl?: string; nextCursor?: string } => {
  if (Array.isArray(parsed)) {
    return { records: parsed };
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const atRecordsPath = recordsPath ? atPath(obj, recordsPath) : undefined;
    const recordsField = API_RECORDS_FIELDS.find((field) => Array.isArray(obj[field]));
    const records = Array.isArray(atRecordsPath)
      ? atRecordsPath
      : recordsField
        ? (obj[recordsField] as unknown[])
        : [obj];
    const linkField = API_NEXT_LINK_FIELDS.find((field) => typeof obj[field] === "string" && obj[field]);
    const cursorField = API_CURSOR_FIELDS.find((field) => typeof obj[field] === "string" && obj[field]);
    return {
      records,
      ...(linkField ? { nextUrl: obj[linkField] as string } : {}),
      ...(cursorField ? { nextCursor: obj[cursorField] as string } : {})
    };
  }
  return { records: [parsed] };
};

async function syncApiFeed(
  connector: DataConnector,
  config: Record<string, unknown>,
  options: ConnectorNetworkOptions = {}
): Promise<ConnectorSyncResult> {
  const endpoint = getString(config, "endpoint");
  if (!endpoint) {
    return { success: false, message: "Missing required field: endpoint.", recordsIndexed: 0, documents: [] };
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { success: false, message: `"${endpoint}" is not a valid URL.`, recordsIndexed: 0, documents: [] };
  }
  const request = buildApiFeedRequest(config);
  if ("error" in request) {
    return { success: false, message: request.error, recordsIndexed: 0, documents: [] };
  }
  const recordsPath = getString(config, "recordsPath");
  const cursorParam = getString(config, "cursorParam");

  const fetchPage = async (pageUrl: URL): Promise<{ ok: true; text: string } | { ok: false; message: string }> => {
    const policy = options.checkUrl?.(pageUrl.toString());
    if (policy && !policy.allowed) {
      return { ok: false, message: `Blocked by the egress policy: ${policy.reason}` };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(pageUrl, { ...request, signal: controller.signal });
      if (!response.ok) {
        return { ok: false, message: describeApiFeedStatus(pageUrl.host, response.status, request.method) };
      }
      return { ok: true, text: await response.text() };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, message: `Could not reach ${pageUrl.host} — ${detail}` };
    } finally {
      clearTimeout(timeout);
    }
  };

  const first = await fetchPage(url);
  if (!first.ok) {
    return { success: false, message: first.message, recordsIndexed: 0, documents: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    // Not JSON — the whole response body is one document (chunked like any
    // long text). No pagination envelope is possible for a raw response.
    const documents = buildRecordDocuments(connector, 0, `${connector.name} — feed snapshot`, first.text);
    return { success: true, message: `Synced 1 record (raw text) from ${url.host}.`, recordsIndexed: 1, documents };
  }

  const allRecords: unknown[] = [];
  let currentPage = extractApiPage(parsed, recordsPath);
  allRecords.push(...currentPage.records);
  let pageCount = 1;
  let unfollowedCursor = false;

  // The next page to fetch, if the response advertises one this connector
  // can follow. A next link must stay on the feed's own origin — the auth
  // headers go with every page request, so a link to another host is never
  // followed (it would hand the credentials to that host).
  const nextPageUrl = (page: { nextUrl?: string; nextCursor?: string }): URL | undefined => {
    if (page.nextUrl) {
      try {
        const next = new URL(page.nextUrl, url);
        return next.origin === url.origin ? next : undefined;
      } catch {
        return undefined;
      }
    }
    if (page.nextCursor) {
      if (!cursorParam) {
        unfollowedCursor = true;
        return undefined;
      }
      const next = new URL(url);
      next.searchParams.set(cursorParam, page.nextCursor);
      return next;
    }
    return undefined;
  };

  let nextUrl = nextPageUrl(currentPage);
  while (nextUrl && allRecords.length < MAX_TOTAL_API_RECORDS) {
    const page = await fetchPage(nextUrl);
    let pageParsed: unknown;
    try {
      pageParsed = page.ok ? JSON.parse(page.text) : undefined;
    } catch {
      pageParsed = undefined;
    }
    if (!page.ok || pageParsed === undefined) {
      // A partial read must not replace the complete copy indexed earlier.
      return {
        success: false,
        message: `Stopped at page ${pageCount + 1} after ${allRecords.length} record(s): ${
          page.ok ? "the page wasn't valid JSON" : page.message
        } Nothing was replaced.`,
        recordsIndexed: 0,
        documents: []
      };
    }
    currentPage = extractApiPage(pageParsed, recordsPath);
    allRecords.push(...currentPage.records);
    pageCount += 1;
    if (currentPage.records.length === 0) break;
    nextUrl = nextPageUrl(currentPage);
  }
  const sourceHasMore = Boolean(nextUrl) && allRecords.length >= MAX_TOTAL_API_RECORDS;

  const records = allRecords.slice(0, MAX_TOTAL_API_RECORDS);
  const documents = records.flatMap((record, index) => {
    const label =
      record && typeof record === "object" && ("id" in record || "caseId" in record || "reference" in record)
        ? (record as Record<string, unknown>).id ??
          (record as Record<string, unknown>).caseId ??
          (record as Record<string, unknown>).reference
        : index + 1;
    return buildRecordDocuments(connector, index, `${connector.name} — record ${String(label)}`, JSON.stringify(record, null, 2));
  });

  return {
    success: true,
    message: `Synced ${records.length} record(s) from ${url.host}${
      pageCount > 1 ? ` across ${pageCount} page(s)` : ""
    }${sourceHasMore ? ` (stopped at the ${MAX_TOTAL_API_RECORDS}-record safety ceiling — more records remain)` : ""}${
      unfollowedCursor ? " (the feed returned a next-page cursor; set the cursor parameter name to read further pages)" : ""
    }.`,
    recordsIndexed: records.length,
    documents
  };
}

async function syncObjectStorage(connector: DataConnector, config: Record<string, unknown>): Promise<ConnectorSyncResult> {
  const provider = getString(config, "provider") ?? "AWS S3";
  const bucket = getString(config, "bucket");
  if (!bucket) {
    return { success: false, message: "Missing required field: bucket.", recordsIndexed: 0, documents: [] };
  }
  if (!/s3|minio/i.test(provider)) {
    return {
      success: false,
      message: `Real sync for "${provider}" isn't implemented yet — only AWS S3 and S3-compatible (e.g. MinIO) endpoints are supported.`,
      recordsIndexed: 0,
      documents: []
    };
  }
  try {
    const fetched = await fetchFromS3({
      bucket,
      region: getString(config, "region"),
      endpoint: getString(config, "endpoint"),
      prefix: getString(config, "prefix"),
      accessKeyId: getString(config, "accessKeyId"),
      secretAccessKey: getString(config, "secretAccessKey")
    });
    if (!fetched.text.trim()) {
      return { success: true, message: `No matching files found in bucket "${bucket}".`, recordsIndexed: 0, documents: [] };
    }
    const chunks = splitText(fetched.text, CHUNK_SIZE, CHUNK_OVERLAP);
    const documents = chunks.map((chunk, index) =>
      buildDocument(connector, index, `${connector.name} — ${fetched.fileNames.join(", ") || "objects"} [chunk ${index + 1}/${chunks.length}]`, chunk)
    );
    return {
      success: true,
      message: `Synced ${documents.length} chunk(s) from ${fetched.fileNames.length} file(s) in bucket "${bucket}".`,
      recordsIndexed: documents.length,
      documents
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { success: false, message: `Could not sync from bucket "${bucket}" — ${detail}`, recordsIndexed: 0, documents: [] };
  }
}

async function syncGeneric(
  connector: DataConnector,
  config: Record<string, unknown>,
  options: ConnectorNetworkOptions = {}
): Promise<ConnectorSyncResult> {
  const connectionString = getString(config, "connectionString");
  if (!connectionString) {
    return { success: false, message: "Missing required field: connectionString.", recordsIndexed: 0, documents: [] };
  }
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return {
      success: false,
      message: `"${connectionString}" isn't a parseable URI (expected protocol://host:port/...).`,
      recordsIndexed: 0,
      documents: []
    };
  }
  if (url.protocol === "http:" || url.protocol === "https:") {
    return syncApiFeed(connector, { ...config, endpoint: connectionString }, options);
  }
  if (["postgres:", "postgresql:", "mongodb:", "mongodb+srv:"].includes(url.protocol)) {
    return DATABASE_NOT_COPIED;
  }
  return {
    success: false,
    message: `This connector type has no defined protocol for real data sync (only http(s)://, postgres(ql)://, and mongodb(+srv):// connection strings are supported).`,
    recordsIndexed: 0,
    documents: []
  };
}

/** Dispatches to the right real sync for this connector's type. */
export async function syncConnector(
  connector: DataConnector,
  options: ConnectorNetworkOptions = {}
): Promise<ConnectorSyncResult> {
  const config = connector.config ?? {};
  if (RELATIONAL_DB_TYPES.has(connector.type)) return DATABASE_NOT_COPIED;
  if (API_FEED_TYPES.has(connector.type)) return syncApiFeed(connector, config, options);
  if (OBJECT_STORAGE_TYPES.has(connector.type)) return syncObjectStorage(connector, config);
  return syncGeneric(connector, config, options);
}
