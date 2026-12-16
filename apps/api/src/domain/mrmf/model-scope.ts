import { MODEL_FACTORY_REQUEST_APPROVER, isInventoryModel, type ApprovedModelRecord } from "@federis/contracts";

import type { ModelTypeSchema } from "./inventory.js";
import { maxTier, toLedgerTier, type AnyTier, type CatalogTier, type LedgerTier } from "./policy/index.js";

// Which models the MRMF reports count, and the one tier each is counted at
// (RBI MRMF §§13-16, MRM-008). Control Posture, the RMCB report and the
// enterprise risk exposure all read through here, so they agree on scope
// and on tier. Pure.

/**
 * What Model Factory writes as the approver of the catalog record it creates
 * when a request is submitted (routes/model-builds.ts). The record keeps it
 * until the request is approved, and still carries it after a rejection or
 * cancellation: such a record is a request, not an inventory model.
 */
export const REQUEST_STUB_APPROVER = MODEL_FACTORY_REQUEST_APPROVER;

/**
 * The model types the inventory holds: AI models only (owner decision
 * 2026-10-21). A ledger record of another type (statistical, rules,
 * scorecard, spreadsheet, other) predates that decision and is not counted.
 */
export const AI_MODEL_TYPES = ["ML", "AI_GENERATIVE", "FOUNDATION_MODEL", "HYBRID"] as const satisfies ReadonlyArray<
  (typeof ModelTypeSchema)["options"][number]
>;

/** SQL condition on a federis_mrmf_models alias: the record is an AI model. */
export const aiModelCondition = (alias: string): string =>
  `${alias}.model_type IN (${AI_MODEL_TYPES.map((type) => `'${type}'`).join(", ")})`;

export const isRequestStub = (model: Pick<ApprovedModelRecord, "approvedBy">): boolean => !isInventoryModel(model);

export type ModelScope = {
  /** False only for a Model Factory request that was never approved. */
  inScope(logicalId: string): boolean;
  /** True when the model has a catalog record. */
  inCatalog(logicalId: string): boolean;
  /** The catalog record, when there is one. */
  record(logicalId: string): ApprovedModelRecord | undefined;
};

export const modelScopeOf = (models: readonly ApprovedModelRecord[]): ModelScope => {
  const byId = new Map(models.map((model) => [model.id, model]));
  return {
    inScope: (logicalId) => {
      const model = byId.get(logicalId);
      return !model || !isRequestStub(model);
    },
    inCatalog: (logicalId) => byId.has(logicalId),
    record: (logicalId) => byId.get(logicalId)
  };
};

export type AssessmentTier = { calculatedTier: LedgerTier; confirmedTier: LedgerTier | null };

export type ModelTier = {
  logicalId: string;
  tier: LedgerTier;
  /** False when no assessment of the model has been confirmed. */
  confirmed: boolean;
  /** Where the tier comes from. "strictest" is what the runtime gate applies to a model with no tier. */
  source: "confirmed_assessment" | "catalog" | "strictest";
};

/**
 * The tier a model is counted at, never diluted by a draft: the latest
 * confirmed tier, raised by any newer unconfirmed assessment. Without a
 * confirmed assessment the model is unconfirmed and counted at its catalog
 * tier, raised by any draft; with no tier anywhere, at CRITICAL, as the
 * runtime gate treats it. `assessments` must be newest first.
 */
export const modelTierOf = (
  logicalId: string,
  assessments: readonly AssessmentTier[],
  catalogTier: CatalogTier | null
): ModelTier => {
  const confirmedIndex = assessments.findIndex((row) => row.confirmedTier !== null);
  if (confirmedIndex !== -1) {
    const tiers: AnyTier[] = [
      assessments[confirmedIndex]!.confirmedTier!,
      ...assessments.slice(0, confirmedIndex).map((row) => row.calculatedTier)
    ];
    return { logicalId, tier: toLedgerTier(maxTier(...tiers)), confirmed: true, source: "confirmed_assessment" };
  }
  const drafts = assessments.map((row) => row.calculatedTier);
  if (catalogTier) return { logicalId, tier: toLedgerTier(maxTier(catalogTier, ...drafts)), confirmed: false, source: "catalog" };
  return { logicalId, tier: "TIER_1_CRITICAL", confirmed: false, source: "strictest" };
};

export type TierCount = { tier: LedgerTier; count: number; unconfirmed: number };

export const countTiers = (tiers: readonly ModelTier[]): TierCount[] => {
  const counts = new Map<LedgerTier, TierCount>();
  for (const { tier, confirmed } of tiers) {
    const entry = counts.get(tier) ?? { tier, count: 0, unconfirmed: 0 };
    entry.count += 1;
    if (!confirmed) entry.unconfirmed += 1;
    counts.set(tier, entry);
  }
  return [...counts.values()].sort((a, b) => a.tier.localeCompare(b.tier));
};

/** The catalog tier on a model's record, or null when none is recorded. */
export const catalogTierOf = (record: ApprovedModelRecord | undefined): CatalogTier | null =>
  (record?.mrmf?.riskTier as CatalogTier | undefined) ?? null;
