import { existsSync, readFileSync } from "node:fs";

import {
  ApprovedModelCatalogSchema,
  type ApprovedModelCatalog,
  type ApprovedModelRecord
} from "@federis/contracts";

const defaultCatalog: ApprovedModelCatalog = ApprovedModelCatalogSchema.parse({
  catalogVersion: "builtin-2026-04-28.1",
  updatedAt: "2026-04-28T12:00:00.000Z",
  models: [
    {
      id: "federis-secure-mini",
      displayName: "Federis Secure Mini",
      status: "APPROVED",
      runtimeTarget: "mock",
      providerModelId: "federis-secure-mini",
      tensorParallelSize: 1,
      pipelineParallelSize: 1,
      minClearance: "SECRET",
      approvedBy: "Builtin Catalog",
      approvedAt: "2026-04-15T09:00:00.000Z",
      notes: ["Default deterministic provider."]
    },
    {
      id: "federis-secure-ops",
      displayName: "Federis Secure Ops",
      status: "APPROVED",
      runtimeTarget: "mock",
      providerModelId: "federis-secure-ops",
      tensorParallelSize: 1,
      pipelineParallelSize: 1,
      minClearance: "TOP_SECRET",
      approvedBy: "Builtin Catalog",
      approvedAt: "2026-04-18T10:30:00.000Z",
      notes: ["Restricted operational model."]
    },
    {
      id: "federis-strategic-review",
      displayName: "Federis Strategic Review",
      status: "APPROVED",
      runtimeTarget: "vllm",
      providerModelId: "mistralai/Mistral-7B-Instruct-v0.3",
      tensorParallelSize: 2,
      pipelineParallelSize: 1,
      minClearance: "SECRET",
      approvedBy: "Builtin Catalog",
      approvedAt: "2026-04-21T14:15:00.000Z",
      notes: ["Default vLLM target."]
    }
  ]
});

export const loadApprovedModelCatalog = (
  path?: string
): ApprovedModelCatalog => {
  if (!path || !existsSync(path)) {
    return defaultCatalog;
  }

  const raw = readFileSync(path, "utf8");
  return ApprovedModelCatalogSchema.parse(JSON.parse(raw));
};

export const findApprovedModel = (
  catalog: ApprovedModelCatalog,
  modelId: string
): ApprovedModelRecord | undefined =>
  catalog.models.find((model) => model.id === modelId && model.status === "APPROVED");
