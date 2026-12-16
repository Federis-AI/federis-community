import { z } from "zod/v3";

import type { CatalogTier } from "./tiers.js";

// RBI MRMF §§11-12 (finding F12): the institution's aggregate model risk
// against its Board-approved appetite — how many models it runs per tier,
// and how concentrated they are on one provider or one shared dependency.
// The limits are the published risk appetite's thresholds (data the bank
// sets); a limit the appetite does not set is reported, never enforced.

const limit = z.number().nonnegative();

/** The enterprise limits read from a published appetite's thresholds; other keys are the appetite's own. */
export const EnterpriseAppetiteSchema = z
  .object({
    maxModelsByTier: z
      .object({ LOW: limit, MEDIUM: limit, HIGH: limit, CRITICAL: limit })
      .partial(),
    maxModelsPerProvider: limit,
    maxModelsPerDependency: limit
  })
  .partial()
  .passthrough();
export type EnterpriseAppetite = z.infer<typeof EnterpriseAppetiteSchema>;

/** The appetite's enterprise limits, or none when its thresholds set none (or are malformed). */
export const enterpriseAppetiteOf = (
  thresholds: unknown
): EnterpriseAppetite => {
  const parsed = EnterpriseAppetiteSchema.safeParse(thresholds ?? {});
  return parsed.success ? parsed.data : {};
};

export type EnterpriseExposure = {
  modelsByTier: Record<CatalogTier, number>;
  /** Live models relying on each provider. */
  modelsPerProvider: ReadonlyArray<{ key: string; models: number }>;
  /** Live models relying on each shared dependency (model, dataset or system). */
  modelsPerDependency: ReadonlyArray<{ key: string; models: number }>;
};

export type EnterpriseRiskMetric =
  "MODELS_BY_TIER" | "MODELS_PER_PROVIDER" | "MODELS_PER_DEPENDENCY";

export type AppetiteUtilisation = {
  metric: EnterpriseRiskMetric;
  subject: string;
  observed: number;
  limit: number | null;
  /** observed / limit; null without a limit. */
  utilisation: number | null;
  breached: boolean;
};

export const evaluateEnterpriseRisk = (
  exposure: EnterpriseExposure,
  appetite: EnterpriseAppetite
): AppetiteUtilisation[] => {
  const entry = (
    metric: EnterpriseRiskMetric,
    subject: string,
    observed: number,
    cap: number | undefined
  ): AppetiteUtilisation => ({
    metric,
    subject,
    observed,
    limit: cap ?? null,
    utilisation:
      cap === undefined
        ? null
        : cap === 0
          ? observed > 0
            ? Infinity
            : 0
          : observed / cap,
    breached: cap !== undefined && observed > cap
  });
  return [
    ...(Object.keys(exposure.modelsByTier) as CatalogTier[]).map((tier) =>
      entry(
        "MODELS_BY_TIER",
        tier,
        exposure.modelsByTier[tier],
        appetite.maxModelsByTier?.[tier]
      )
    ),
    ...exposure.modelsPerProvider.map((provider) =>
      entry(
        "MODELS_PER_PROVIDER",
        provider.key,
        provider.models,
        appetite.maxModelsPerProvider
      )
    ),
    ...exposure.modelsPerDependency.map((dependency) =>
      entry(
        "MODELS_PER_DEPENDENCY",
        dependency.key,
        dependency.models,
        appetite.maxModelsPerDependency
      )
    )
  ];
};
