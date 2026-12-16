import type { GovTone } from "../components/governance-ui.js";
import type { LifecyclePolicy, PolicyCounts, PolicyStatus, PolicyType } from "./api.js";

// Reading the policy lifecycle: how a status and a type show, which actions a
// policy offers in each state, and the create form's checks.

export const PAGE_SIZE = 10;

export const CREATE_CAPABILITY = "/api/admin/policies";
export const EDIT_CAPABILITY = "/api/admin/policies/:policyId";
export const APPROVE_CAPABILITY = "/api/admin/policies/:policyId/approve";
export const PUBLISH_CAPABILITY = "/api/admin/policies/:policyId/publish";
export const ROLLBACK_CAPABILITY = "/api/admin/policies/:policyId/rollback";

export const STATUS_LABEL: Record<PolicyStatus, string> = {
  DRAFT: "Draft",
  PENDING_APPROVAL: "Pending approval",
  APPROVED: "Approved",
  PUBLISHED: "Published",
  DEPRECATED: "Deprecated"
};

export const statusTone = (status: PolicyStatus): GovTone =>
  status === "PUBLISHED" ? "success" : status === "APPROVED" ? "indigo" : status === "PENDING_APPROVAL" ? "warning" : status === "DEPRECATED" ? "danger" : "neutral";

export const TYPE_LABEL: Record<PolicyType, string> = {
  ACCESS_CONTROL: "Access control",
  DATA_SOVEREIGNTY: "Data sovereignty",
  MODEL_GOVERNANCE: "Model governance",
  RETENTION: "Retention",
  GUARDRAIL: "Guardrail",
  NETWORK: "Network"
};

export const typeTone = (type: PolicyType): GovTone =>
  ({ ACCESS_CONTROL: "info", DATA_SOVEREIGNTY: "danger", MODEL_GOVERNANCE: "purple", RETENTION: "warning", GUARDRAIL: "indigo", NETWORK: "neutral" } as const)[type];

/** Where the enforcement of a type that is only a governance record is configured. */
export const ENFORCEMENT_PAGE: Record<PolicyType, string | null> = {
  DATA_SOVEREIGNTY: null,
  ACCESS_CONTROL: "Access & IAM",
  MODEL_GOVERNANCE: "Model Risk Register",
  RETENTION: "Backup & DR",
  GUARDRAIL: "Guardrails Rules",
  NETWORK: "Cloud Fabric"
};

export type PolicyAction = "approve" | "publish" | "rollback";

/** The lifecycle actions a policy offers in its current state. */
export const actionsFor = (policy: Pick<LifecyclePolicy, "currentStatus" | "currentVersion">): PolicyAction[] =>
  policy.currentStatus === "DRAFT" || policy.currentStatus === "PENDING_APPROVAL"
    ? ["approve"]
    : policy.currentStatus === "APPROVED"
      ? ["publish"]
      : policy.currentStatus === "PUBLISHED" && policy.currentVersion > 1
        ? ["rollback"]
        : [];

export const ACTION_LABEL: Record<PolicyAction, string> = { approve: "Approve", publish: "Publish", rollback: "Roll back" };

/** The version a rollback returns to: the one before the current. */
export const rollbackTarget = (policy: Pick<LifecyclePolicy, "currentVersion">): number => policy.currentVersion - 1;

export const countsFor = (counts: PolicyCounts | null) => ({
  total: counts?.total,
  draftsPending: counts ? counts.draft + counts.pendingApproval : undefined,
  approved: counts?.approved,
  published: counts?.published,
  deprecated: counts?.deprecated
});

/** Content typed as JSON: an object, or nothing. */
export const parseContent = (text: string): { content: Record<string, unknown> } | { error: string } => {
  if (!text.trim()) return { content: {} };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "Content must be a JSON object." };
    return { content: parsed as Record<string, unknown> };
  } catch {
    return { error: "Content must be valid JSON." };
  }
};

export const createProblem = (form: { name: string; description: string; content: string }): string | undefined => {
  if (!form.name.trim()) return "Policy name is required.";
  if (!form.description.trim()) return "Description is required.";
  const parsed = parseContent(form.content);
  return "error" in parsed ? parsed.error : undefined;
};

/** The regions a Data Sovereignty policy's content lists. */
export const regionsOf = (content: Record<string, unknown> | undefined): string[] =>
  Array.isArray(content?.regions) ? content.regions.filter((region): region is string => typeof region === "string") : [];

/** The newest version, which holds the policy's current content. */
export const currentVersionOf = (policy: LifecyclePolicy) => policy.versions?.[policy.versions.length - 1];
