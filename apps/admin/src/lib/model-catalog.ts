import type { ApprovedModelRecord } from "@federis/contracts";

import type { GovTone } from "../components/governance-ui.js";
import { isThirdPartyOrigin, vendorDueDiligenceComplete } from "./api.js";

// Reading a catalog model: whether it can serve, how its fairness and hallucination checks read,
// and how its clearance, scope and status show.

export const PAGE_SIZE = 10;

export const STATUS_FILTERS = [
  { id: "ALL", label: "All" },
  { id: "APPROVED", label: "Approved" },
  { id: "CANDIDATE", label: "Candidate" }
] as const;

type Mrmf = NonNullable<ApprovedModelRecord["mrmf"]>;

/** A chat model's check as text: "Fairness 1.00/1 (PASS)", "Fairness ASSESSING", "Fairness FAIL", or nothing when not assessed. */
const checkText = (name: string, inProgress: boolean | undefined, score: number | null | undefined, status: string | undefined): string | null =>
  inProgress ? `${name} ASSESSING` : score !== null && score !== undefined ? `${name} ${score.toFixed(2)}/1 (${status})` : status && status !== "NOT_ASSESSED" ? `${name} ${status}` : null;

export type ModelRead = {
  hasMissingEvidence: boolean;
  /** Not eligible for production routing. Explainability is informative and does not block. */
  notEligible: boolean;
  fairness: string | null;
  hallucination: string | null;
  assessing: "fairness" | "hallucination" | "fairness + hallucination" | null;
};

export const readModel = (model: Pick<ApprovedModelRecord, "status" | "task" | "mrmf">): ModelRead => {
  const mrmf: Mrmf | undefined = model.mrmf;
  const hasMissingEvidence = Boolean(mrmf && isThirdPartyOrigin(mrmf.origin) && !vendorDueDiligenceComplete(mrmf));
  const notEligible = !mrmf || model.status !== "APPROVED" || mrmf.lifecycleState !== "ACTIVE" || mrmf.productionSuspended || hasMissingEvidence;
  // An embedding model produces vectors, not text, so fairness and hallucination are never run or shown for it.
  const chat = Boolean(mrmf) && model.task !== "embed";
  const fairness = chat ? checkText("Fairness", mrmf!.fairnessAssessmentInProgress, mrmf!.fairnessScore, mrmf!.fairnessEvaluationStatus) : null;
  const hallucination = chat ? checkText("Hallucination", mrmf!.hallucinationAssessmentInProgress, mrmf!.hallucinationAccuracy, mrmf!.hallucinationEvaluationStatus) : null;
  const fairnessRunning = Boolean(mrmf?.fairnessAssessmentInProgress);
  const hallucinationRunning = Boolean(mrmf?.hallucinationAssessmentInProgress);
  return { hasMissingEvidence, notEligible, fairness, hallucination, assessing: fairnessRunning && hallucinationRunning ? "fairness + hallucination" : fairnessRunning ? "fairness" : hallucinationRunning ? "hallucination" : null };
};

export const statusTone = (status: string): GovTone => (status === "APPROVED" ? "success" : "warning");
export const lifecycleTone = (state: string): GovTone => (state === "ACTIVE" ? "success" : "warning");
export const scopeLabel = (scope: ApprovedModelRecord["accessScope"]): string => (scope === "PUBLIC" ? "Auto-granted" : "Restricted");
export const scopeHelp = (scope: ApprovedModelRecord["accessScope"], minClearance: string): string =>
  scope === "PUBLIC"
    ? `Auto-granted to every tenant user's allowed list. They still need ${minClearance} clearance to actually query it.`
    : "Requires a manual Model Role Assignment before any user can query it.";

export const coverageTone = (status: string): GovTone => (status === "PASS" ? "success" : status === "BLOCKED" ? "danger" : "warning");
