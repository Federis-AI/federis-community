import { getApiBaseUrl, getJson, postJson } from "./api.js";

// Governance notification receipts (GET /api/v2/mrmf/notifications,
// POST /:id/acknowledge — apps/api/src/routes/mrmf/notifications.ts). Callers
// see what is addressed to them (scope=mine); the full tenant listing
// (scope=all) is for the roles the API admits; each page says which scopes
// the caller may use. Acknowledge takes no body.

export type NotificationStatus = "DELIVERED" | "DEAD_LETTERED";

export type GovernanceNotification = {
  id: string;
  tenantId: string;
  eventId: string;
  eventType: string;
  channel: string;
  /** "user:<id>" or "role:<ROLE>". */
  recipient: string;
  status: NotificationStatus;
  providerMessageId: string | null;
  deliveredAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  createdAt: string;
  /** Why the system closed it (acknowledgedBy "system"): the item is done or changed since. */
  closeReason: string | null;
  /** The item the event is about, read live by the API; null on receipts older than subjects. */
  subject: NotificationSubject | null;
};

export type NotificationSubject = {
  aggregateType: string;
  aggregateId: string;
  /** FRAMEWORK, HANDOFF, REVIEW_CASE, VALIDATION_CASE, APPROVAL_REQUEST, INSTITUTION_EVIDENCE, MODEL; null when unlisted. */
  kind: string | null;
  /** The item's own reference; null when the item no longer exists or is of no listed kind. */
  ref: string | null;
  status: string | null;
  modelId: string | null;
  modelLogicalId: string | null;
  modelVersion: string | null;
};

/** One page, with exact counts from the API. */
export type NotificationPage = {
  items: GovernanceNotification[];
  /** Receipts matching the filters. */
  total: number;
  /** Open receipts in the scope, whatever the filters. */
  unacknowledged: number;
  /** The listings the caller may use ("all" only for the roles the API admits). */
  scopes: NotificationScope[];
};

export type NotificationScope = "mine" | "all";

export type NotificationQuery = {
  scope: NotificationScope;
  unacknowledged: boolean;
  limit: number;
  offset: number;
};

/** The route's limit ceiling (ListQuerySchema: 1–200). */
export const NOTIFICATION_LIMIT_MAX = 200;

/** Why the viewer cannot acknowledge this receipt, or null when they can try (the API decides who is a recipient). */
export const acknowledgeBlockReason = (item: Pick<GovernanceNotification, "status" | "acknowledgedAt" | "acknowledgedBy">): string | null => {
  if (item.status !== "DELIVERED") return "Never delivered (dead-lettered), so it cannot be acknowledged";
  if (item.acknowledgedAt) return `Already acknowledged${item.acknowledgedBy ? ` by ${item.acknowledgedBy}` : ""}`;
  return null;
};

const base = (): string => `${getApiBaseUrl()}/api/v2/mrmf/notifications`;

// --- API ---

const REQUEST_TIMEOUT_MS = 15_000;
const withTimeout = (): RequestInit => ({ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

export const fetchNotifications = async (query: NotificationQuery): Promise<NotificationPage> => {
  const params = new URLSearchParams({
    scope: query.scope,
    unacknowledged: String(query.unacknowledged),
    limit: String(query.limit),
    offset: String(query.offset)
  });
  return getJson<NotificationPage>(`${base()}/?${params.toString()}`, withTimeout());
};

export const acknowledgeNotification = async (id: string): Promise<GovernanceNotification> => {
  return postJson<GovernanceNotification>(`${base()}/${encodeURIComponent(id)}/acknowledge`, {}, withTimeout());
};

/** What a governance event is about, for a person scanning their alerts. */
const EVENT_TITLES: Readonly<Record<string, string>> = {
  LIFECYCLERECORD_MUTATED: "Business case or lifecycle record",
  VALIDATION_MUTATED: "Model validation",
  APPROVAL_MUTATED: "Approval awaiting a decision",
  HUMANHANDOFF_MUTATED: "Customer asked for a person",
  RESPONSEREVIEW_MUTATED: "Answer held for review",
  MONITORING_MUTATED: "Monitoring breach",
  INVENTORY_MUTATED: "Model inventory",
  DEPLOYMENT_MUTATED: "Release admission",
  TIERREVIEW_MUTATED: "Risk tier review",
  RISK_MUTATED: "Model risk assessment",
  FRAMEWORKAPPROVAL_MUTATED: "RMCB-approved framework",
  FRAMEWORKREVIEWREMINDER_MUTATED: "Framework review due"
};

export const governanceEventTitle = (eventType: string): string =>
  EVENT_TITLES[eventType] ??
  eventType
    .replace(/_MUTATED$/, "")
    .toLowerCase()
    .replace(/(^|_)(\w)/g, (_match, gap: string, letter: string) => `${gap ? " " : ""}${letter.toUpperCase()}`);

const SUBJECT_NOUNS: Readonly<Record<string, string>> = {
  FRAMEWORK: "Framework",
  HANDOFF: "Handoff",
  REVIEW_CASE: "Review case",
  VALIDATION_CASE: "Validation case",
  APPROVAL_REQUEST: "Approval request",
  INSTITUTION_EVIDENCE: "Institution evidence",
  RISK_APPETITE: "Risk appetite",
  MODEL: "Model"
};

/** "Handoff HANDOFF-12 · model credit-scorer 2.1", or null when the receipt names no item. */
export const notificationSubjectText = (item: Pick<GovernanceNotification, "subject">): string | null => {
  const subject = item.subject;
  if (!subject) return null;
  const parts: string[] = [];
  if (subject.kind && subject.kind !== "MODEL") {
    const noun = SUBJECT_NOUNS[subject.kind] ?? subject.kind;
    parts.push(subject.ref ? `${noun} ${subject.ref}` : `${noun} (no longer exists)`);
  }
  const model = subject.modelLogicalId ?? (subject.kind === "MODEL" ? subject.ref : null);
  if (model) parts.push(`model ${model}${subject.modelVersion ? ` ${subject.modelVersion}` : ""}`);
  return parts.length ? parts.join(" · ") : null;
};

/** The MRMF Governance tabs a notification can open (MrmfGovernancePage TABS). */
export type GovernanceTabName =
  | "Framework"
  | "Model Inventory"
  | "Ledger Records"
  | "Lifecycle Gates"
  | "Review Queue"
  | "Human Handoffs"
  | "RMCB Report"
  | "Reports"
  | "Notifications"
  | "Institution Evidence";

const TAB_BY_KIND: Readonly<Record<string, GovernanceTabName>> = {
  FRAMEWORK: "Framework",
  HANDOFF: "Human Handoffs",
  REVIEW_CASE: "Review Queue",
  VALIDATION_CASE: "Ledger Records",
  APPROVAL_REQUEST: "Ledger Records",
  INSTITUTION_EVIDENCE: "Institution Evidence",
  RISK_APPETITE: "Reports",
  MODEL: "Model Inventory"
};
const TAB_BY_AGGREGATE: Readonly<Record<string, GovernanceTabName>> = {
  FrameworkApproval: "Framework",
  Framework: "Framework",
  HumanHandoff: "Human Handoffs",
  ResponseReview: "Review Queue",
  TierReview: "Review Queue",
  HumanOversight: "Review Queue",
  Monitoring: "RMCB Report",
  EnterpriseOversight: "RMCB Report",
  LifecycleRecord: "Lifecycle Gates",
  Validation: "Ledger Records",
  Approval: "Ledger Records",
  LedgerEvidence: "Ledger Records",
  InstitutionEvidence: "Institution Evidence",
  Inventory: "Model Inventory"
};

/** What a notification is headed: the event's title, except where the item says it is something else (a risk appetite shares the risk event type with assessments). */
export const notificationTitle = (item: Pick<GovernanceNotification, "eventType" | "subject">): string =>
  item.subject?.kind === "RISK_APPETITE" ? "Risk appetite" : governanceEventTitle(item.eventType);

/** The screen where the notification's item is acted on, or null when it names none. */
export const notificationGovernanceTab = (item: Pick<GovernanceNotification, "subject">): GovernanceTabName | null => {
  const subject = item.subject;
  if (!subject) return null;
  return (subject.kind ? TAB_BY_KIND[subject.kind] : undefined) ?? TAB_BY_AGGREGATE[subject.aggregateType] ?? (subject.modelId ? "Model Inventory" : null);
};

const GOVERNANCE_TAB_KEY = "mrmf-governance-tab";
export const GOVERNANCE_TAB_EVENT = "mrmf-governance-tab";

/**
 * Asks MRMF Governance to open a tab: remembered for the page's next mount
 * (navigating from the bell) and announced to a page already showing.
 */
export const requestGovernanceTab = (tab: GovernanceTabName): void => {
  try {
    sessionStorage.setItem(GOVERNANCE_TAB_KEY, tab);
  } catch {
    // Storage unavailable: the page opens on its default tab.
  }
  window.dispatchEvent(new CustomEvent<GovernanceTabName>(GOVERNANCE_TAB_EVENT, { detail: tab }));
};

/** The tab requested before the page mounted, once (cleared on read). */
export const takeRequestedGovernanceTab = (): string | null => {
  try {
    const tab = sessionStorage.getItem(GOVERNANCE_TAB_KEY);
    sessionStorage.removeItem(GOVERNANCE_TAB_KEY);
    return tab;
  } catch {
    return null;
  }
};
