// The wording of the Sovereign Boundary Constraints card, which names the
// region and clearance controls the way the tenant's own organisation does.

export type PolicyBoundaryProfile = {
  constraintsTitle: string;
  constraintsSubtitle: string;
  regionLabel: string;
  regionTooltip: string;
  clearanceLabel: string;
  clearanceTooltip: string;
  applyLabel: string;
};

const PERSISTED_NOTE = "These controls are persisted through the admin API and evaluated by the policy engine on each governed query.";

export const getPolicyBoundaryProfile = (tenant: string): PolicyBoundaryProfile => {
  if (tenant === "BankHQ") {
    return {
      constraintsTitle: "Banking Data Residency & Access Constraints",
      constraintsSubtitle: PERSISTED_NOTE,
      regionLabel: "Primary Data Residency Region",
      regionTooltip: "The default residency boundary for banking data and retrieval. For BankHQ this should normally remain IN for RBI-aligned processing.",
      clearanceLabel: "Maximum Banking Data Sensitivity",
      clearanceTooltip: "The highest banking data sensitivity the tenant can access. Requests above this ceiling are denied by the policy engine before retrieval or inference.",
      applyLabel: "Apply Live Banking Policy"
    };
  }

  if (tenant === "FinanceMinistry") {
    return {
      constraintsTitle: "Ministry Data Residency & Access Constraints",
      constraintsSubtitle: PERSISTED_NOTE,
      regionLabel: "Primary Data Residency Region",
      regionTooltip: "The default processing region for ministry datasets and retrieval indexes.",
      clearanceLabel: "Maximum Ministry Data Classification",
      clearanceTooltip: "The highest classification this tenant can retrieve or submit to inference.",
      applyLabel: "Apply Live Ministry Policy"
    };
  }

  if (tenant === "DefenseForce") {
    return {
      constraintsTitle: "Defence Sovereign Boundary Constraints",
      constraintsSubtitle: PERSISTED_NOTE,
      regionLabel: "Default Operating Region",
      regionTooltip: "The sovereign geographic boundary where this platform instance operates.",
      clearanceLabel: "Clearance Ceiling Threshold",
      clearanceTooltip: "The maximum classified data level accessible on this platform.",
      applyLabel: "Apply Defence OPA Ruleset"
    };
  }

  return {
    constraintsTitle: "Sovereign Boundary Constraints",
    constraintsSubtitle: PERSISTED_NOTE,
    regionLabel: "Default Operating Region",
    regionTooltip: "The sovereign geographic boundary where this platform instance operates.",
    clearanceLabel: "Clearance Ceiling Threshold",
    clearanceTooltip: "The maximum data classification level accessible on this platform.",
    applyLabel: "Apply Live Policy Settings"
  };
};
