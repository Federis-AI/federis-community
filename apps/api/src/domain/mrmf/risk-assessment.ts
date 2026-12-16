import { calculateCompositeTier, tierRank, toLedgerTier, type LedgerTier, type RiskFactors } from "./policy/index.js";
import type { RiskFactorInputs, RiskFactorResult } from "./risk.js";

// A risk assessment's tier from its factors (RBI MRMF §§17-20): the policy
// kernel's composite (the highest factor, escalated when several are high),
// never a tier a caller supplies. Shared by the assessment route and the
// evidence recorded from Model Factory approval.

// Ledger factor codes, in the vocabulary of federis_risk_tolerance_rules.factor.
const FACTOR_CODES: Record<keyof RiskFactors, string> = {
  materiality: "MATERIALITY",
  complexity: "COMPLEXITY",
  autonomy: "AUTONOMY",
  reliance: "RELIANCE",
  consumerImpact: "CONSUMER_IMPACT",
  regulatorySignificance: "REGULATORY_SIGNIFICANCE"
};

// A factor row stores its level as a score on the kernel's 1..4 tier scale.
const MAXIMUM_FACTOR_SCORE = tierRank("CRITICAL");

export type FactorResultInput = Omit<RiskFactorResult, "id" | "tenantId" | "assessmentId" | "createdAt">;

export type ComposedAssessment = {
  calculatedTier: LedgerTier;
  antiDilutionApplied: boolean;
  antiDilutionReason: string;
  factorRows: (assessedAt: Date, assessedById: string) => FactorResultInput[];
};

export const composeRiskAssessment = (factors: RiskFactorInputs): ComposedAssessment => {
  const entries = (Object.keys(FACTOR_CODES) as Array<keyof RiskFactors>).flatMap((name) =>
    factors[name] ? [[name, factors[name]!] as const] : []
  );
  const levels = Object.fromEntries(entries.map(([name, input]) => [name, input.level])) as RiskFactors;
  const composite = calculateCompositeTier(levels);
  // Anti-dilution is in play whenever the factors disagree (the tier takes
  // the highest, not an average) or the multi-factor escalation fired.
  const antiDilutionApplied = composite.escalated || new Set(entries.map(([, input]) => input.level)).size > 1;
  const antiDilutionReason =
    `Composite tier ${composite.tier} set by: ${composite.drivingFactors.join(", ")}.` +
    (composite.escalated ? " Escalated one level: two or more factors are HIGH or above." : "");
  return {
    calculatedTier: toLedgerTier(composite.tier),
    antiDilutionApplied,
    antiDilutionReason,
    factorRows: (assessedAt, assessedById) =>
      entries.map(([name, input]) => ({
        factor: FACTOR_CODES[name],
        score: tierRank(input.level),
        maximumScore: MAXIMUM_FACTOR_SCORE,
        weight: 1,
        rationale: input.rationale,
        evidenceRefs: input.evidenceRefs,
        assessedAt,
        assessedById
      }))
  };
};
