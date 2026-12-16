import type { ComplianceControl, ComplianceFrameworkId, ComplianceStatus } from "./api.js";
import type { GovTone } from "../components/governance-ui.js";

// Reading the compliance controls: how a status shows, what a framework's
// controls add up to, and the form's choices.

export const EVIDENCE_CAPABILITY = "/api/admin/compliance/controls/:controlId/evidence";
export const ASSESS_CONTROL_CAPABILITY = "/api/admin/compliance/controls/:controlId/assessment";
export const RUN_ASSESSMENT_CAPABILITY = "/api/admin/compliance/assessments";
export const HISTORY_PAGE_SIZE = 5;

export const STATUS_LABEL: Record<ComplianceStatus, string> = {
  NOT_ASSESSED: "Not assessed",
  MET: "Met",
  PARTIALLY_MET: "Partly met",
  NOT_MET: "Not met",
  NOT_APPLICABLE: "Not applicable"
};

export const statusTone = (status: ComplianceStatus): GovTone =>
  status === "MET" ? "success" : status === "PARTIALLY_MET" ? "warning" : status === "NOT_MET" ? "danger" : "neutral";

export const FRAMEWORK_LABEL: Record<ComplianceFrameworkId, string> = { SOC2: "SOC 2", ISO27001: "ISO 27001", FEDRAMP: "FedRAMP", GDPR: "GDPR", HIPAA: "HIPAA", RBI: "RBI", DPDP: "DPDP Act", ITACT: "IT Act" };

export const ASSESSABLE_STATUSES = ["MET", "PARTIALLY_MET", "NOT_MET", "NOT_APPLICABLE"] as const;

export const EVIDENCE_TYPES = [
  { id: "MANUAL", label: "Manual note" },
  { id: "ARTIFACT", label: "Document or export" },
  { id: "ATTESTATION", label: "Attestation" },
  { id: "AUTOMATED", label: "Automated collector" }
] as const;

/** What a set of controls adds up to. Coverage counts a partly met control as half and leaves out the not applicable. */
export const summarize = (controls: readonly ComplianceControl[]) => {
  const count = (status: ComplianceStatus) => controls.filter((control) => control.status === status).length;
  const met = count("MET");
  const partiallyMet = count("PARTIALLY_MET");
  const notApplicable = count("NOT_APPLICABLE");
  const applicable = controls.length - notApplicable;
  return {
    total: controls.length,
    met,
    partiallyMet,
    notMet: count("NOT_MET"),
    notApplicable,
    notAssessed: count("NOT_ASSESSED"),
    assessed: controls.length - count("NOT_ASSESSED"),
    withoutEvidence: controls.filter((control) => control.status !== "NOT_APPLICABLE" && control.evidenceCount === 0).length,
    coverage: applicable > 0 ? Math.round(((met + partiallyMet * 0.5) / applicable) * 100) : 0
  };
};

/** "yyyy-mm-dd" from a date input as the end of that day, or undefined when empty. */
export const expiryInstant = (date: string): string | undefined => {
  if (!date) return undefined;
  const parsed = new Date(`${date}T23:59:59.999Z`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
};

/** Why an evidence form cannot be sent yet, or null when it can. */
export const evidenceProblem = (form: { title: string; url: string }): string | null => {
  if (!form.title.trim()) return "Give the evidence a title.";
  if (form.url.trim() && !/^https?:\/\//iu.test(form.url.trim())) return "A link must start with http:// or https://.";
  return null;
};
