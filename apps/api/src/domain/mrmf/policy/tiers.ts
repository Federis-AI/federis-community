// Tier vocabulary bridge. The catalog record and the v2 ledger name the same
// four tiers differently; every MRMF rule compares tiers through this one
// scale so a rule cannot pass in one store and fail in the other.

export type CatalogTier = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
export type LedgerTier = "TIER_4_LOW" | "TIER_3_MEDIUM" | "TIER_2_HIGH" | "TIER_1_CRITICAL";
export type AnyTier = CatalogTier | LedgerTier;

const CATALOG_TIERS: readonly CatalogTier[] = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
const LEDGER_TIERS: readonly LedgerTier[] = ["TIER_4_LOW", "TIER_3_MEDIUM", "TIER_2_HIGH", "TIER_1_CRITICAL"];

/** LOW = 1 … CRITICAL = 4, for either vocabulary. Unknown labels throw (fail closed). */
export const tierRank = (tier: AnyTier): number => {
  const catalogIndex = CATALOG_TIERS.indexOf(tier as CatalogTier);
  if (catalogIndex >= 0) return catalogIndex + 1;
  const ledgerIndex = LEDGER_TIERS.indexOf(tier as LedgerTier);
  if (ledgerIndex >= 0) return ledgerIndex + 1;
  throw new Error(`Unknown MRMF risk tier: ${String(tier)}`);
};

export const tierFromRank = (rank: number): CatalogTier =>
  CATALOG_TIERS[Math.min(Math.max(Math.trunc(rank), 1), 4) - 1]!;

export const toCatalogTier = (tier: AnyTier): CatalogTier => tierFromRank(tierRank(tier));

export const toLedgerTier = (tier: AnyTier): LedgerTier => LEDGER_TIERS[tierRank(tier) - 1]!;

export const isTierAtLeast = (actual: AnyTier, minimum: AnyTier): boolean =>
  tierRank(actual) >= tierRank(minimum);

export const maxTier = (...tiers: AnyTier[]): CatalogTier => {
  if (tiers.length === 0) throw new Error("maxTier requires at least one tier");
  return tierFromRank(Math.max(...tiers.map(tierRank)));
};

/** The review-case priority for a model of this tier (federis_review_cases.priority). */
export const reviewPriorityForTier = (tier: AnyTier): "URGENT" | "HIGH" | "MEDIUM" | "LOW" =>
  ({ CRITICAL: "URGENT", HIGH: "HIGH", MEDIUM: "MEDIUM", LOW: "LOW" } as const)[toCatalogTier(tier)];
