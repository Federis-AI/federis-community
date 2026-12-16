// RBI MRMF §20 composite risk tier, shared by the control plane (which
// computes the tier of record) and the admin console's offline preview, so
// both apply one rule.

type CatalogTier = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
const CATALOG_TIERS: readonly CatalogTier[] = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
const tierFromRank = (rank: number): CatalogTier => CATALOG_TIERS[Math.min(Math.max(Math.trunc(rank), 1), 4) - 1]!;

export type RiskFactorLevel = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export type RiskFactors = {
  materiality: RiskFactorLevel;
  complexity: RiskFactorLevel;
  autonomy?: RiskFactorLevel;
  /** Degree of reliance on the model's output in the decision (MRM-076). */
  reliance?: RiskFactorLevel;
  consumerImpact?: RiskFactorLevel;
  regulatorySignificance?: RiskFactorLevel;
};

export type CompositeTierResult = {
  tier: CatalogTier;
  /** Factors that set the result: those at the maximum level, plus every
   * HIGH-or-above factor when they jointly caused an escalation. */
  drivingFactors: Array<keyof RiskFactors>;
  /** True only when the multi-factor escalation raised the tier. */
  escalated: boolean;
};

const FACTOR_ORDER: Array<keyof RiskFactors> = [
  "materiality",
  "complexity",
  "autonomy",
  "reliance",
  "consumerImpact",
  "regulatorySignificance"
];

// Required factors are ranked even when absent so a missing value throws
// instead of silently lowering the tier.
const REQUIRED_FACTORS = new Set<keyof RiskFactors>(["materiality", "complexity"]);

const LEVEL_RANK: Record<RiskFactorLevel, number> = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
const HIGH_RANK = LEVEL_RANK.HIGH;

const levelRank = (factor: string, level: unknown): number => {
  const rank = LEVEL_RANK[level as RiskFactorLevel];
  if (rank === undefined) {
    throw new Error(`Unknown MRMF risk factor level for ${factor}: ${String(level)}`);
  }
  return rank;
};

/**
 * Non-diluting composite tier (MRMF §20): the tier is never lower than the
 * highest factor, and two or more HIGH-or-above factors escalate one level
 * (capped at CRITICAL). For materiality/complexity/autonomy this reproduces
 * the catalog's original calculateMrmfRiskTier for every combination.
 */
export const calculateCompositeTier = (factors: RiskFactors): CompositeTierResult => {
  const ranked = FACTOR_ORDER.flatMap((name) =>
    factors[name] === undefined && !REQUIRED_FACTORS.has(name) ? [] : [{ name, rank: levelRank(name, factors[name]) }]
  );
  const maxRank = Math.max(...ranked.map((factor) => factor.rank));
  const highOrAbove = ranked.filter((factor) => factor.rank >= HIGH_RANK);
  const escalated = highOrAbove.length >= 2 && maxRank < LEVEL_RANK.CRITICAL;
  const drivingFactors = ranked
    .filter((factor) => factor.rank === maxRank || (escalated && factor.rank >= HIGH_RANK))
    .map((factor) => factor.name);

  return {
    tier: tierFromRank(escalated ? maxRank + 1 : maxRank),
    drivingFactors,
    escalated
  };
};
