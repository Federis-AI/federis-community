import { BookOpen } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type { CustomDocumentType, DataConnector, DataDomain, DocumentSourceResponse, IngestionJobResponse } from "@federis/contracts";

import { DataConnectorsSection } from "../components/ingestion/DataConnectorsSection.js";
import { DocumentSourcesSection } from "../components/ingestion/DocumentSourcesSection.js";
import { IngestionQueueSection } from "../components/ingestion/IngestionQueueSection.js";
import { KnowledgeEmbeddingSection } from "../components/ingestion/KnowledgeEmbeddingSection.js";
import { ModelRegistrySection } from "../components/ingestion/ModelRegistrySection.js";
import type { DepartmentOption, IngestionContext } from "../components/ingestion/context.js";
import { IngestionOverview } from "../components/ingestion/IngestionOverview.js";
import { useToasts } from "../components/useToasts.js";
import { GovNotice, GovPageHeader, GovScope } from "../components/governance-ui.js";
import {
  fetchCustomDocumentTypes,
  fetchDataConnectors,
  fetchDepartments,
  fetchDocumentSourceRegion,
  fetchDocumentSources,
  fetchIngestionJobs,
  fetchModelCatalog,
  fetchMyDataDomains
} from "../lib/api.js";
import { connectorSummary, documentIndexSummary } from "../lib/ingestion-summary.js";
import { inScenarioScope } from "../lib/scenario-scope.js";

// Knowledge Base: the document directories and their ingestion queue, the
// data connectors feeding retrieval, and which deployed models do the
// retrieval work. The page loads what the sections share and each section
// owns its own forms and actions.

type IngestionPageProps = {
  activeTenant: string;
  activeWorkspace: string;
  actorId?: string | undefined;
};

export function IngestionPage({ activeTenant, activeWorkspace, actorId }: IngestionPageProps) {
  // Falls back only when the session has no identity at all (normally a real login's user id).
  const currentActorId = actorId ?? "platform_admin";
  const { showToast, toastHost } = useToasts();
  const [docSources, setDocSources] = useState<DocumentSourceResponse | null>(null);
  const [ingJobs, setIngJobs] = useState<IngestionJobResponse | null>(null);
  const [dataConnectorsList, setDataConnectorsList] = useState<DataConnector[]>([]);
  const [customDocumentTypes, setCustomDocumentTypes] = useState<CustomDocumentType[]>([]);
  const [catalogModels, setCatalogModels] = useState<IngestionContext["catalogModels"]>([]);
  const [departmentsList, setDepartmentsList] = useState<DepartmentOption[]>([]);
  const [dataDomainsList, setDataDomainsList] = useState<DataDomain[]>([]);
  const [tenantRegion, setTenantRegion] = useState<IngestionContext["tenantRegion"]>(null);
  const [embeddingRevision, setEmbeddingRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async (background = true) => {
    try {
      if (!background) setLoading(true);
      setError(null);
      const [docs, jobs, connectors, customTypes, catalog] = await Promise.all([
        fetchDocumentSources(),
        fetchIngestionJobs(),
        fetchDataConnectors(),
        fetchCustomDocumentTypes(),
        fetchModelCatalog()
      ]);
      setDocSources(docs);
      setIngJobs(jobs);
      setDataConnectorsList(connectors);
      setCustomDocumentTypes(customTypes.types);
      setCatalogModels(catalog.catalog.models);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Failed to load the knowledge base.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  // Tenant-scoped department suggestions (the server resolves the tenant from the bearer token); the field falls back to free text without them.
  useEffect(() => {
    fetchDepartments()
      .then((res) => {
        if (res.success && Array.isArray(res.data)) setDepartmentsList(res.data);
      })
      .catch(() => undefined);
  }, []);

  // The region new directories are created in; without one (a tenant with no residency of its own) each directory picks its region.
  useEffect(() => {
    fetchDocumentSourceRegion()
      .then(setTenantRegion)
      .catch(() => setTenantRegion(null));
  }, []);

  // The caller's own tenant (server-resolved from the token), not `activeTenant`, which is only a display value.
  useEffect(() => {
    fetchMyDataDomains()
      .then((res) => setDataDomainsList(res.domains ?? []))
      .catch(() => undefined);
  }, [activeTenant]);

  const ctx: IngestionContext = {
    currentActorId,
    activeTenant,
    activeWorkspace,
    showToast,
    loadData,
    setError,
    docSources,
    setDocSources,
    ingJobs,
    setIngJobs,
    dataConnectorsList,
    setDataConnectorsList,
    customDocumentTypes,
    setCustomDocumentTypes,
    departmentsList,
    dataDomainsList,
    catalogModels,
    tenantRegion,
    displayedDataConnectors: inScenarioScope(dataConnectorsList, activeTenant, activeWorkspace)
  };

  const jobs = ingJobs?.jobs ?? [];
  const running = jobs.filter((job) => job.status === "RUNNING").length;
  const failed = jobs.filter((job) => job.status === "FAILED").length;

  return (
    <GovScope>
      <GovPageHeader icon={<BookOpen size={22} />} title="Knowledge Base" subtitle="Documents, ingestion queue, data connectors and the models that do retrieval" />
      {error && (
        <GovNotice tone="danger">
          {error}
        </GovNotice>
      )}
      <IngestionOverview
        loading={loading}
        running={running}
        failedJobs={failed}
        directories={docSources?.sources.length ?? 0}
        documents={documentIndexSummary(docSources?.sources ?? [], jobs)}
        connectors={dataConnectorsList.length}
        connectorCounts={connectorSummary(dataConnectorsList)}
      />
      <IngestionQueueSection ctx={ctx} />
      <DocumentSourcesSection ctx={ctx} />
      <DataConnectorsSection ctx={ctx} />
      <ModelRegistrySection ctx={ctx} revision={embeddingRevision} onSaved={() => setEmbeddingRevision((value) => value + 1)} />
      <KnowledgeEmbeddingSection revision={embeddingRevision} onChanged={() => setEmbeddingRevision((value) => value + 1)} />
      {toastHost}
    </GovScope>
  );
}

export default IngestionPage;
