import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { DataConnectorsSection } from "../src/components/ingestion/DataConnectorsSection.js";
import { DocumentSourcesSection, RegionField } from "../src/components/ingestion/DocumentSourcesSection.js";
import type { IngestionContext } from "../src/components/ingestion/context.js";
import { IngestionQueueSection } from "../src/components/ingestion/IngestionQueueSection.js";
import { ModelRegistrySection } from "../src/components/ingestion/ModelRegistrySection.js";
import { connectorSummary, documentIndexSummary } from "../src/lib/ingestion-summary.js";
import { inScenarioScope } from "../src/lib/scenario-scope.js";

// The Knowledge Base page's sections. BDD: bdd-specs/knowledge-base.feature.

const noop = () => undefined;
const baseCtx: IngestionContext = {
  currentActorId: "admin-1",
  activeTenant: "BharatGov",
  activeWorkspace: "Production Sovereign",
  showToast: noop,
  loadData: async () => undefined,
  setError: noop,
  docSources: null,
  setDocSources: noop,
  ingJobs: null,
  setIngJobs: noop,
  dataConnectorsList: [],
  setDataConnectorsList: noop,
  customDocumentTypes: [],
  setCustomDocumentTypes: noop,
  departmentsList: [],
  dataDomainsList: [],
  catalogModels: [],
  tenantRegion: null,
  displayedDataConnectors: []
};
const withCtx = (overrides: Partial<IngestionContext>): IngestionContext => ({ ...baseCtx, ...overrides });
const render = (component: typeof IngestionQueueSection, ctx: IngestionContext) => renderToStaticMarkup(createElement(component, { ctx }));

const source = {
  id: "src-1",
  title: "RBI",
  sourceType: "INTERNAL_REVIEW_MEMO",
  region: "IN",
  classification: "SECRET",
  registeredAt: "2026-10-06T10:00:00.000Z",
  documents: [{ id: "doc-1", fileName: "circular.pdf", origin: "upload", uploadedAt: "2026-10-06T10:00:00.000Z" }]
};

describe("Ingestion queue", () => {
  it("shows an empty state, not a blank card, when nothing is queued", () => {
    const html = render(IngestionQueueSection, withCtx({ ingJobs: { jobs: [] } as never }));
    expect(html).toContain("No ingestion jobs queued");
    expect(html).toContain("+ Ingest docs");
  });

  it("shows a job's status, type, requester and the files it covers, with Dismiss", () => {
    const ingJobs = { jobs: [{ id: "job-1", summary: "Ingest document corpus: RBI", status: "SUCCEEDED", artifactType: "DOCUMENT_CORPUS", requestedBy: "user-1", sourceId: "src-1" }] };
    const html = render(IngestionQueueSection, withCtx({ ingJobs: ingJobs as never, docSources: { sources: [source] } as never }));
    expect(html).toContain("Ingest document corpus: RBI");
    expect(html).toContain("Succeeded");
    expect(html).toContain("Document corpus");
    expect(html).toContain("circular.pdf");
    expect(html).toContain("Dismiss");
  });
});

describe("Document directories", () => {
  it("asks for the first source when there is none", () => {
    const html = render(DocumentSourcesSection, withCtx({ docSources: { sources: [] } as never }));
    expect(html).toContain("No document sources are mounted");
    expect(html).toContain("Register document source");
  });

  it("shows the tenant's region as a fixed value, never a choice", () => {
    const html = renderToStaticMarkup(createElement(RegionField, { region: "EU" }));
    expect(html).toContain("EU (Europe)");
    expect(html).not.toContain("<select");
  });

  it("lists a directory with its region, classification and row actions", () => {
    const html = render(DocumentSourcesSection, withCtx({ docSources: { sources: [source] } as never }));
    for (const text of ["RBI", "IN", "SECRET", "1 document", "Edit", "+ Add document", "Delete"]) expect(html).toContain(text);
  });
});

describe("Data connectors", () => {
  it("shows a single empty state and no topology map when none are registered", () => {
    const html = render(DataConnectorsSection, baseCtx);
    expect(html).toContain("No data connectors registered");
    expect(html).not.toContain("Live sync topology");
  });

  it("lists a connector with its approval and the action that fits it", () => {
    const connector = {
      id: "conn-1",
      name: "Core ledger",
      type: "core_banking",
      config: { host: "db.internal", database: "ledger" },
      purpose: "Transaction feed",
      sourceOwner: "Ops",
      retention: "7y",
      approvalStatus: "PENDING",
      status: "ACTIVE"
    };
    const html = render(DataConnectorsSection, withCtx({ dataConnectorsList: [connector] as never, displayedDataConnectors: [connector] as never }));
    for (const text of ["Core ledger", "db.internal", "PENDING", "Review", "Schema", "Live sync topology"]) expect(html).toContain(text);
  });
});

describe("Model registry", () => {
  const model = (id: string, status: string, lifecycleState: string, task: string) => ({
    id,
    displayName: id,
    status,
    task,
    runtimeTarget: "ollama",
    mrmf: { lifecycleState }
  });

  it("lists only the approved and active models as deployed", () => {
    const html = render(
      ModelRegistrySection,
      withCtx({ catalogModels: [model("live-chat", "APPROVED", "ACTIVE", "generate"), model("draft-chat", "APPROVED", "UNDER_DEVELOPMENT", "generate"), model("blocked-chat", "REJECTED", "ACTIVE", "generate")] as never })
    );
    expect(html).toContain("live-chat");
    expect(html).not.toContain("draft-chat");
    expect(html).not.toContain("blocked-chat");
  });

  it("offers embedding models for embeddings and text models for search", () => {
    const html = render(ModelRegistrySection, withCtx({ catalogModels: [model("bge", "APPROVED", "ACTIVE", "embed"), model("gemma", "APPROVED", "ACTIVE", "generate")] as never }));
    const [embeddings, search] = html.split("Search / re-ranking");
    expect(embeddings).toContain('<option value="bge">');
    expect(embeddings).not.toContain('<option value="gemma">');
    expect(search).toContain('<option value="gemma">');
    expect(search).not.toContain('<option value="bge">');
  });

  it("says so when nothing is deployed", () => {
    expect(render(ModelRegistrySection, baseCtx)).toContain("No models are deployed");
  });
});

describe("Overview counts", () => {
  const job = (sourceId: string, status: string, updatedAt: string) => ({ id: `${sourceId}-${updatedAt}`, sourceId, status, updatedAt, artifactType: "DOCUMENT_CORPUS" });
  it("counts each directory by its latest document-ingestion job", () => {
    const sources = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    const jobs = [job("a", "FAILED", "2026-10-01"), job("a", "SUCCEEDED", "2026-10-02"), job("b", "RUNNING", "2026-10-02"), job("c", "FAILED", "2026-10-02")];
    expect(documentIndexSummary(sources as never, jobs as never)).toEqual({ indexed: 1, processing: 1, failed: 1 });
  });
  it("counts connectors as connected, waiting for approval, or failed", () => {
    const connectors = [
      { approvalStatus: "APPROVED", status: "ACTIVE" },
      { approvalStatus: "PENDING", status: "ACTIVE" },
      { approvalStatus: "APPROVED", status: "DEGRADED" },
      { approvalStatus: "APPROVED", status: "ACTIVE", lastSyncResult: { success: false } },
      { approvalStatus: "REJECTED", status: "ACTIVE" }
    ];
    expect(connectorSummary(connectors as never)).toEqual({ connected: 1, pending: 1, failed: 2 });
  });
});

describe("Scope of the connectors in view", () => {
  const items = [
    { id: "a", tenant: "tenant_bankhq_demo", workspace: "w1" },
    { id: "b", tenant: "other", workspace: "w2" }
  ];
  it("keeps the active tenant's connectors", () => {
    expect(inScenarioScope(items, "BankHQ", "none").map((item) => item.id)).toEqual(["a"]);
  });
  it("shows them all when none belong to the active tenant or workspace", () => {
    expect(inScenarioScope(items, "Nobody", "nowhere").map((item) => item.id)).toEqual(["a", "b"]);
  });
});

describe("Nothing of the page is left in the old screen", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const configPages = read("../src/components/ConfigPages.tsx");
  const app = read("../src/App.tsx");

  it("no longer renders or loads the ingestion view", () => {
    expect(configPages).not.toContain('view === "ingestion"');
    expect(configPages).not.toContain("fetchDocumentSources");
    expect(configPages).not.toContain("fetchIngestionJobs");
    expect(configPages).not.toContain("registerDocumentSource");
    expect(configPages).not.toContain("registerDataConnector");
    expect(configPages).not.toContain("mockData");
  });

  it("is routed to its own page", () => {
    expect(app).toContain('activeTab === "ingestion" && (');
    expect(app).toContain("<IngestionPage");
    const configPagesList = app.slice(app.indexOf("<ConfigPages") - 700, app.indexOf("<ConfigPages"));
    expect(configPagesList).not.toContain('"ingestion"');
  });
});
