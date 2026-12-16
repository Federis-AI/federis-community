import type { GovTone } from "../components/governance-ui.js";

// The CISO readiness checks: what the API returns, how a status reads, how an
// evidence line splits into a name and its value, and which tab an action opens.

export type StoryStatus = "ENFORCED" | "READY" | "PARTIAL" | "BLOCKED";

/** Where a risk is fixed: a page of this console, or settings changed when the API is deployed. */
export type Configure = { where: "console"; label: string; route: string } | { where: "deployment"; settings: string[] };
export type ResidualRisk = { message: string; configure: Configure };

export type CisoStory = {
  id: string;
  title: string;
  featureGroup: string;
  valueProposition: string;
  status: StoryStatus;
  controlIds: string[];
  evidence: string[];
  demoAction: { label: string; route: string };
  residualRisk: ResidualRisk[];
};

export type CisoReadiness = {
  productName: "Federis AI";
  tenant: string;
  generatedAt: string;
  summary: { total: number; enforced: number; ready: number; partial: number; blocked: number; overallStatus: StoryStatus };
  stories: CisoStory[];
  runtime: { deploymentProfile: string; authMode: string; policyEngineMode: string; guardrailsProviderMode: string; auditVaultMode: string; auditSigned: boolean; auditMirrored: boolean };
};

export const STATUS_LABEL: Record<StoryStatus, string> = { ENFORCED: "Enforced", READY: "Ready", PARTIAL: "Partial", BLOCKED: "Blocked" };

export const statusTone = (status: StoryStatus): GovTone => (status === "ENFORCED" ? "success" : status === "READY" ? "info" : status === "PARTIAL" ? "warning" : "danger");

/** "opa_url=http://x" as its name and value; a sentence with no "name=" prefix is all value. */
export const evidenceParts = (line: string): { key: string | null; value: string } => {
  const match = /^([A-Za-z][A-Za-z0-9_]*)=(.*)$/su.exec(line);
  return match ? { key: match[1]!, value: match[2]! } : { key: null, value: line };
};

/** An evidence name in words: "chainHeadHash" and "opa_url" become "chain head hash" and "opa url". */
export const evidenceLabel = (key: string): string => key.replaceAll("_", " ").replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase();

/** An action's route ("/audit-integrity") as the tab it opens. */
export const tabOfRoute = (route: string): string => route.replace(/^\//u, "");

export const FILTERS = ["ALL", "ENFORCED", "READY", "PARTIAL", "BLOCKED"] as const;
export type StatusFilter = (typeof FILTERS)[number];

export const filterStories = (stories: readonly CisoStory[], filter: StatusFilter): CisoStory[] =>
  filter === "ALL" ? [...stories] : stories.filter((story) => story.status === filter);

/** The runtime pills: what the deployment is running with, in words. */
export const runtimePills = (runtime: CisoReadiness["runtime"]): string[] => [
  `Auth: ${runtime.authMode}`,
  `Policy engine: ${runtime.policyEngineMode}`,
  `Guardrails: ${runtime.guardrailsProviderMode}`,
  `Audit vault: ${runtime.auditVaultMode}`,
  runtime.auditSigned ? "Audit anchors signed" : "Audit anchors not signed",
  runtime.auditMirrored ? "Anchors mirrored" : "Anchors not mirrored"
];
