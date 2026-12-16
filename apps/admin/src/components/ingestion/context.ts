import type { Dispatch, SetStateAction } from "react";

import type { AdminOverview, CustomDocumentType, DataConnector, DataDomain, DocumentSourceResponse, IngestionJobResponse } from "@federis/contracts";

export type DepartmentOption = { dept_id: string; name: string; code: string };

import type { ToastKind } from "../useToasts.js";

/** What the Ingestion page loads once and shares with its sections. */
export type IngestionContext = {
  currentActorId: string;
  activeTenant: string;
  activeWorkspace: string;
  showToast: (text: string, type?: ToastKind) => void;
  /** Reloads everything the page shows (documents, jobs, connectors, custom types). */
  loadData: (background?: boolean) => Promise<void>;
  setError: (message: string | null) => void;
  docSources: DocumentSourceResponse | null;
  setDocSources: Dispatch<SetStateAction<DocumentSourceResponse | null>>;
  ingJobs: IngestionJobResponse | null;
  setIngJobs: Dispatch<SetStateAction<IngestionJobResponse | null>>;
  dataConnectorsList: DataConnector[];
  setDataConnectorsList: Dispatch<SetStateAction<DataConnector[]>>;
  customDocumentTypes: CustomDocumentType[];
  setCustomDocumentTypes: Dispatch<SetStateAction<CustomDocumentType[]>>;
  departmentsList: DepartmentOption[];
  dataDomainsList: DataDomain[];
  /** The region this tenant's document directories live in (its data residency); null until it has loaded. */
  tenantRegion: "IN" | "US" | "EU" | "GLOBAL" | null;
  /** The models in the governed catalog (the Model Registry and the model-cache queue pick from them). */
  catalogModels: AdminOverview["modelCatalog"]["models"];
  /** The connectors in view for the active tenant and workspace. */
  displayedDataConnectors: DataConnector[];
};
