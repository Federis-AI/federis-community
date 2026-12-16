import type { DataConnector, DocumentSourceResponse, IngestionJobResponse } from "@federis/contracts";

// What the Knowledge Base overview counts, from the records the page already holds.

export type DocumentIndexSummary = { indexed: number; processing: number; failed: number };

/** Directories by how their latest document-ingestion job went: succeeded, still queued or running, or failed. A directory never ingested counts in none. */
export const documentIndexSummary = (sources: DocumentSourceResponse["sources"], jobs: IngestionJobResponse["jobs"]): DocumentIndexSummary => {
  const summary: DocumentIndexSummary = { indexed: 0, processing: 0, failed: 0 };
  for (const source of sources) {
    const latest = jobs
      .filter((job) => job.artifactType === "DOCUMENT_CORPUS" && job.sourceId === source.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (!latest) continue;
    if (latest.status === "SUCCEEDED") summary.indexed += 1;
    else if (latest.status === "FAILED") summary.failed += 1;
    else summary.processing += 1;
  }
  return summary;
};

export type ConnectorSummary = { connected: number; pending: number; failed: number };

/** Connectors that are approved and healthy, those waiting for approval, and those degraded or whose last sync failed. */
export const connectorSummary = (connectors: readonly DataConnector[]): ConnectorSummary => {
  const summary: ConnectorSummary = { connected: 0, pending: 0, failed: 0 };
  for (const connector of connectors) {
    if (connector.status === "DEGRADED" || connector.lastSyncResult?.success === false) summary.failed += 1;
    else if (connector.approvalStatus === "PENDING") summary.pending += 1;
    else if (connector.approvalStatus === "APPROVED" && connector.status === "ACTIVE") summary.connected += 1;
  }
  return summary;
};
