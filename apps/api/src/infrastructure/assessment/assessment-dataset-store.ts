import { createHash, randomUUID } from "node:crypto";

import {
  AssessmentCapabilitySchema,
  type AssessmentCapability,
  type AssessmentDatasetDefaults,
  type AssessmentDatasetSummary,
  type AssessmentDatasetUpload
} from "@federis/contracts";

import { parseAssessmentDataset, type AssessmentDataset } from "./assessment-dataset.js";
import { datasetFromCsv } from "./assessment-dataset-csv.js";

// The organisation's assessment datasets (tenant-scoped), beside the bundled
// one, and its default dataset per model capability. A run resolves its
// dataset in order: the one asked for, the default for the model's
// capability, the bundled dataset.

type DurableRecords = {
  list<T>(namespace: string, tenantId: string): Promise<Array<{ id: string; value: T }>>;
  get<T>(namespace: string, tenantId: string, id: string): Promise<{ value: T } | undefined>;
  upsert<T>(namespace: string, tenantId: string, id: string, value: T): Promise<void>;
  delete(namespace: string, tenantId: string, id: string): Promise<boolean>;
};

const DATASETS = "mrmf-assessment-datasets";
const DEFAULTS = "mrmf-assessment-dataset-defaults";
const DEFAULTS_ID = "defaults";
export const BUNDLED_DATASET_ID = "bundled";

type StoredDataset = {
  name: string;
  description: string | null;
  capabilities: AssessmentCapability[];
  uploadedBy: string;
  uploadedAt: string;
  dataset: AssessmentDataset;
  /** Set when the dataset was retired: kept, never deleted, so past runs can name it. */
  retired?: { by: string; at: string; reason: string };
};

export type ResolvedDataset = { id: string; name: string; version: string; dataset: AssessmentDataset };

export class AssessmentDatasetError extends Error {
  constructor(
    readonly code: "INVALID_DATASET" | "NOT_FOUND" | "BUNDLED_IS_FIXED" | "RETIRED",
    message: string
  ) {
    super(message);
    this.name = "AssessmentDatasetError";
  }
}

/** JSON with object keys sorted: the same content reads the same however it was stored (JSONB reorders keys). */
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.keys(value)
          .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
          .sort()
          .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
          .join(",")}}`
      : JSON.stringify(value);

/** Content fingerprint: the same questions are the same version, however uploaded. */
const fingerprint = (dataset: AssessmentDataset): string =>
  createHash("sha256")
    .update(canonical([dataset.claimVerificationItems, dataset.fairnessScenarioItems, dataset.robustnessPerturbations ?? null]))
    .digest("hex")
    .slice(0, 12);

const summarise = (
  id: string,
  stored: Omit<StoredDataset, "uploadedBy" | "uploadedAt"> & { uploadedBy: string | null; uploadedAt: string | null },
  source: "bundled" | "uploaded",
  defaults: AssessmentDatasetDefaults
): AssessmentDatasetSummary => ({
  id,
  name: stored.name,
  description: stored.description,
  version: fingerprint(stored.dataset),
  capabilities: stored.capabilities,
  claimCount: stored.dataset.claimVerificationItems.length,
  claimCategories: [...new Set(stored.dataset.claimVerificationItems.map((item) => item.category))].sort(),
  pairCount: stored.dataset.fairnessScenarioItems.length,
  pairAxes: [...new Set(stored.dataset.fairnessScenarioItems.map((item) => item.axis))].sort(),
  source,
  uploadedBy: stored.uploadedBy,
  uploadedAt: stored.uploadedAt,
  // The dataset runs actually use: the organisation's choice, else the bundled one.
  defaultFor: AssessmentCapabilitySchema.options.filter((capability) => (defaults[capability] ?? BUNDLED_DATASET_ID) === id),
  retired: stored.retired ?? null
});

export class AssessmentDatasetStore {
  constructor(
    private readonly records: DurableRecords,
    private readonly bundled: AssessmentDataset
  ) {}

  private bundledStored() {
    return {
      name: "Platform assessment dataset",
      description: "The dataset that ships with Federis AI.",
      capabilities: ["generate"] as AssessmentCapability[],
      uploadedBy: null,
      uploadedAt: null,
      dataset: this.bundled
    };
  }

  async defaults(tenantId: string): Promise<AssessmentDatasetDefaults> {
    return (await this.records.get<AssessmentDatasetDefaults>(DEFAULTS, tenantId, DEFAULTS_ID))?.value ?? {};
  }

  async list(tenantId: string): Promise<AssessmentDatasetSummary[]> {
    const [defaults, uploaded] = await Promise.all([this.defaults(tenantId), this.records.list<StoredDataset>(DATASETS, tenantId)]);
    return [
      summarise(BUNDLED_DATASET_ID, this.bundledStored(), "bundled", defaults),
      ...uploaded.map((record) => summarise(record.id, record.value, "uploaded", defaults))
    ];
  }

  /** Validates and keeps an upload; the same content uploaded again is the existing dataset. */
  async add(tenantId: string, upload: AssessmentDatasetUpload, uploadedBy: string): Promise<AssessmentDatasetSummary> {
    let dataset: AssessmentDataset;
    try {
      dataset =
        upload.format === "json"
          ? parseAssessmentDataset(JSON.parse(upload.json ?? ""), "the uploaded JSON")
          : datasetFromCsv({ name: upload.name, ...(upload.claimsCsv ? { claimsCsv: upload.claimsCsv } : {}), ...(upload.fairnessCsv ? { fairnessCsv: upload.fairnessCsv } : {}) });
    } catch (error) {
      throw new AssessmentDatasetError("INVALID_DATASET", error instanceof Error ? error.message : String(error));
    }
    const version = fingerprint(dataset);
    const defaults = await this.defaults(tenantId);
    // A retired dataset is not the same dataset again: re-uploading its content makes a new, usable one.
    const existing = (await this.records.list<StoredDataset>(DATASETS, tenantId)).find(
      (record) => !record.value.retired && fingerprint(record.value.dataset) === version
    );
    if (existing) return summarise(existing.id, existing.value, "uploaded", defaults);
    const id = randomUUID();
    const stored: StoredDataset = {
      name: upload.name,
      description: upload.description ?? null,
      capabilities: upload.capabilities,
      uploadedBy,
      uploadedAt: new Date().toISOString(),
      dataset
    };
    await this.records.upsert(DATASETS, tenantId, id, stored);
    return summarise(id, stored, "uploaded", defaults);
  }

  /**
   * Retires a dataset: kept and listed with who, when and why, never deleted,
   * so runs that used it keep naming it. It can no longer be chosen for a new
   * run or as a default, and is no longer anyone's default.
   */
  async retire(tenantId: string, id: string, reason: string, retiredBy: string): Promise<AssessmentDatasetSummary> {
    if (id === BUNDLED_DATASET_ID) throw new AssessmentDatasetError("BUNDLED_IS_FIXED", "The platform's dataset cannot be retired.");
    const stored = (await this.records.get<StoredDataset>(DATASETS, tenantId, id))?.value;
    if (!stored) throw new AssessmentDatasetError("NOT_FOUND", "No such dataset.");
    if (stored.retired) throw new AssessmentDatasetError("RETIRED", "This dataset is already retired.");
    const retired: StoredDataset = { ...stored, retired: { by: retiredBy, at: new Date().toISOString(), reason } };
    await this.records.upsert(DATASETS, tenantId, id, retired);
    const defaults = await this.defaults(tenantId);
    const cleared = Object.fromEntries(Object.entries(defaults).map(([capability, datasetId]) => [capability, datasetId === id ? null : datasetId]));
    await this.records.upsert(DEFAULTS, tenantId, DEFAULTS_ID, cleared);
    return summarise(id, retired, "uploaded", cleared);
  }

  async setDefault(tenantId: string, capability: AssessmentCapability, datasetId: string | null): Promise<AssessmentDatasetDefaults> {
    if (datasetId && datasetId !== BUNDLED_DATASET_ID) {
      const stored = (await this.records.get<StoredDataset>(DATASETS, tenantId, datasetId))?.value;
      if (!stored) throw new AssessmentDatasetError("NOT_FOUND", "No such dataset.");
      if (stored.retired) throw new AssessmentDatasetError("RETIRED", "A retired dataset cannot be a default.");
    }
    const defaults = { ...(await this.defaults(tenantId)), [capability]: datasetId };
    await this.records.upsert(DEFAULTS, tenantId, DEFAULTS_ID, defaults);
    return defaults;
  }

  /** The dataset a run uses: the one asked for, else the default for `capability`, else the bundled one. */
  async resolve(tenantId: string, capability: AssessmentCapability, datasetId?: string): Promise<ResolvedDataset> {
    const id = datasetId ?? (await this.defaults(tenantId))[capability] ?? BUNDLED_DATASET_ID;
    const bundled = () => ({ id: BUNDLED_DATASET_ID, name: this.bundledStored().name, version: fingerprint(this.bundled), dataset: this.bundled });
    if (id === BUNDLED_DATASET_ID) return bundled();
    const stored = (await this.records.get<StoredDataset>(DATASETS, tenantId, id))?.value;
    if (!stored) throw new AssessmentDatasetError("NOT_FOUND", "No such dataset.");
    if (stored.retired) {
      // Asked for by name: refused. A default that was retired is no default: the bundled dataset.
      if (datasetId) throw new AssessmentDatasetError("RETIRED", `The dataset "${stored.name}" was retired and cannot be used for a new run.`);
      return bundled();
    }
    return { id, name: stored.name, version: fingerprint(stored.dataset), dataset: stored.dataset };
  }
}

/** Datasets kept in memory (no database: a local file-mode stack and tests). */
export const inMemoryRecords = (): DurableRecords => {
  const rows = new Map<string, unknown>();
  const key = (namespace: string, tenantId: string, id: string) => `${namespace}\u0000${tenantId}\u0000${id}`;
  return {
    list: async <T>(namespace: string, tenantId: string) =>
      [...rows.entries()]
        .filter(([rowKey]) => rowKey.startsWith(`${namespace}\u0000${tenantId}\u0000`))
        .map(([rowKey, value]) => ({ id: rowKey.split("\u0000")[2]!, value: value as T })),
    get: async <T>(namespace: string, tenantId: string, id: string) => {
      const value = rows.get(key(namespace, tenantId, id));
      return value === undefined ? undefined : { value: value as T };
    },
    upsert: async <T>(namespace: string, tenantId: string, id: string, value: T) => {
      rows.set(key(namespace, tenantId, id), value);
    },
    delete: async (namespace: string, tenantId: string, id: string) => rows.delete(key(namespace, tenantId, id))
  };
};
