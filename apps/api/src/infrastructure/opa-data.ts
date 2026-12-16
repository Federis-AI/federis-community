import type { ApiConfig } from "./config.js";

// Where the control plane writes the data documents its OPA policies read
// (the model catalog, data domains, data sovereignty regions), and how long
// a write may take. The bundled policies read them as data.federis.policies.*;
// a deployment with its own policy package sets FEDERIS_OPA_DATA_PATH to match.

type OpaDataConfig = Pick<ApiConfig, "FEDERIS_OPA_DATA_PATH" | "FEDERIS_OPA_DATA_SYNC_TIMEOUT_MS">;

export type OpaDataDocument = "model_catalog" | "data_domains" | "data_sovereignty";

export const opaDataUrl = (config: OpaDataConfig, baseUrl: string, document: OpaDataDocument): URL =>
  new URL(`${config.FEDERIS_OPA_DATA_PATH.replace(/\/+$/, "")}/${document}`, baseUrl);

export const opaDataSyncSignal = (config: OpaDataConfig): AbortSignal =>
  AbortSignal.timeout(config.FEDERIS_OPA_DATA_SYNC_TIMEOUT_MS);
