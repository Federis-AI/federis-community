import type { AdminOverview, Classification, DataDomain } from "@federis/contracts";

import { getApiBaseUrl, getJson, postJson } from "./api.js";

// The access console: governed users, roles, API keys, workspaces and data
// domains, as the API holds them.

type Operations = AdminOverview["operations"];
export type GovernedUser = Operations["users"][number];
export type ManagedRole = Operations["roles"][number];
export type ApiKeyRecord = Operations["apiKeys"][number];
export type CatalogModel = AdminOverview["modelCatalog"]["models"][number];
export type { Classification, DataDomain };

export type Department = { dept_id: string; name: string; code: string };
export type Workspace = {
  workspace_id: string;
  name: string;
  code: string;
  description?: string;
  status: string;
  user_count?: number;
  owner_dept_id?: string | null;
  owner_dept_name?: string | null;
  token_budget_monthly?: number | string;
  rate_limit_rpm?: number | null;
  rate_limit_tokens_per_min?: number | null;
  max_concurrent_requests?: number | null;
  data_domain_ids?: string[];
};
/** A member of a workspace or a data domain. */
export type Member = { id: string; display_name?: string };

export const CLEARANCES: readonly Classification[] = ["PUBLIC", "CONFIDENTIAL", "SECRET", "TOP_SECRET"];
export const DATA_DOMAIN_TYPES: readonly DataDomain["domainType"][] = ["OPERATIONS", "FINANCE", "HR", "INTELLIGENCE", "LOGISTICS", "LEGAL", "TECHNOLOGY", "GENERAL"];

export const words = (value: string): string => value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, " ");

// ── Users: paged, filtered and searched by the server ──────────────────────

export const USERS_PAGE_SIZE = 15;
export const ALL = "all";

export type UserFilters = { search: string; role: string; department: string; permission: string; clearance: string; status: string };
export const NO_USER_FILTERS: UserFilters = { search: "", role: ALL, department: ALL, permission: ALL, clearance: ALL, status: ALL };

export type UserFacets = { roles: string[]; departments: string[]; permissions: string[]; clearances: string[]; statuses: string[] };
export type UserPage = { users: GovernedUser[]; total: number; page: number; limit: number; facets: UserFacets };

export const activeFilterCount = (filters: UserFilters): number => [filters.search.trim(), filters.role !== ALL, filters.department !== ALL, filters.permission !== ALL, filters.clearance !== ALL, filters.status !== ALL].filter(Boolean).length;

export const fetchUserPage = (params: { page: number; limit: number; filters: UserFilters }): Promise<UserPage> => {
  const qs = new URLSearchParams({ page: String(params.page), limit: String(params.limit) });
  if (params.filters.search.trim()) qs.set("search", params.filters.search.trim());
  for (const key of ["role", "department", "permission", "clearance", "status"] as const) {
    if (params.filters[key] !== ALL) qs.set(key, params.filters[key]);
  }
  return getJson<UserPage>(`${getApiBaseUrl()}/api/admin/users/page?${qs}`);
};

/** One user, by exact id (the page endpoint searches, so the match is picked from its answer). */
export const fetchUser = async (id: string): Promise<GovernedUser | undefined> => {
  const page = await fetchUserPage({ page: 1, limit: 10, filters: { ...NO_USER_FILTERS, search: id } });
  return page.users.find((user) => user.id === id);
};

export const normalizeDepartment = (value: string | undefined): string => (value ?? "").trim().toLowerCase();

/**
 * The department filter's choices: the tenant's real departments, plus any
 * value a user carries that no department's code matches (legacy free text),
 * so such a user stays reachable through the filter.
 */
export const departmentFilterOptions = (userDepartments: readonly string[], catalog: readonly Department[]): Array<{ value: string; label: string }> => {
  const known = new Set(catalog.map((department) => normalizeDepartment(department.code)));
  return [
    ...catalog
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((department) => ({ value: department.code, label: `${department.name} (${department.code})` })),
    ...userDepartments.filter((value) => !known.has(normalizeDepartment(value))).map((value) => ({ value, label: value }))
  ];
};

export const MODEL_ACCESS_REASON = "Model access provisioned via IAM console.";
export const PROFILE_UPDATE_REASON = "Profile update approved in IAM console.";

/** The applications an API key can be issued for. */
export const KEY_APPLICATIONS: ReadonlyArray<[string, string]> = [
  ["federis-copilot", "Federis AI Copilot"],
  ["banking-risk-adapter", "Banking Risk Adapter"],
  ["fraud-detection-svc", "Fraud Detection Service"],
  ["compliance-reporting", "Compliance Reporting"],
  ["custom-integration", "Custom Integration"]
];

// ── Workspaces: owning department, limits, data-domain links ───────────────
// A workspace may be owned by one department; quota then rolls up
// department → workspace → user, and the tightest limit applies.

export type WorkspaceLimits = {
  token_budget_monthly?: number;
  rate_limit_rpm?: number | null;
  rate_limit_tokens_per_min?: number | null;
  max_concurrent_requests?: number | null;
};

const sendJson = <T>(method: "PUT" | "DELETE", url: string, body?: unknown): Promise<T> =>
  getJson<T>(url, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  });

export const setWorkspaceOwner = (workspaceId: string, ownerDeptId: string | null) =>
  sendJson<{ success: boolean; data: Workspace }>("PUT", `${getApiBaseUrl()}/api/admin/workspaces/${encodeURIComponent(workspaceId)}`, { owner_dept_id: ownerDeptId });

export const setWorkspaceLimits = (workspaceId: string, limits: WorkspaceLimits) =>
  sendJson<{ success: boolean; data: Workspace }>("PUT", `${getApiBaseUrl()}/api/admin/workspaces/${encodeURIComponent(workspaceId)}/quota`, limits);

export type LinkedDataDomain = { domain_id: string; domain_name: string; domain_type: string; classification: string };

export const fetchWorkspaceDataDomains = (workspaceId: string) =>
  getJson<{ success: boolean; data: LinkedDataDomain[] }>(`${getApiBaseUrl()}/api/admin/workspaces/${encodeURIComponent(workspaceId)}/data-domains`);

export const linkWorkspaceDataDomain = (workspaceId: string, domainId: string) =>
  postJson<{ success: boolean }>(`${getApiBaseUrl()}/api/admin/workspaces/${encodeURIComponent(workspaceId)}/data-domains`, { domain_id: domainId });

export const unlinkWorkspaceDataDomain = (workspaceId: string, domainId: string) =>
  sendJson<{ success: boolean }>("DELETE", `${getApiBaseUrl()}/api/admin/workspaces/${encodeURIComponent(workspaceId)}/data-domains/${encodeURIComponent(domainId)}`);

/** "No limit" for an empty field, otherwise a whole number above zero (null when not one). */
export const parseLimit = (value: string): number | null | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const number = Number(trimmed);
  return Number.isInteger(number) && number > 0 ? number : undefined;
};

// ── Invitations ────────────────────────────────────────────────────────────
// Provisioning a user sends an invitation through Keycloak; its status moves
// PENDING → SENT → ACCEPTED (or FAILED / EXPIRED / REVOKED).

export type InvitationStatus = "PENDING" | "SENT" | "ACCEPTED" | "FAILED" | "EXPIRED" | "REVOKED";
export type Invitation = {
  invitation_id: string;
  email: string;
  display_name: string;
  dept_id: string | null;
  workspace_ids: string[];
  data_domain_ids: string[];
  status: InvitationStatus;
  last_error: string | null;
  sent_at: string | null;
  expires_at: string | null;
  accepted_at: string | null;
  created_at: string;
};

export type InvitationInput = {
  email: string;
  display_name: string;
  dept_id?: string | null;
  workspace_ids?: string[];
  data_domain_ids?: string[];
};

export const INVITATION_STATUS_TONE: Record<InvitationStatus, "success" | "warning" | "danger" | "neutral" | "info"> = {
  PENDING: "neutral",
  SENT: "info",
  ACCEPTED: "success",
  FAILED: "danger",
  EXPIRED: "warning",
  REVOKED: "neutral"
};

/** What an admin can do with an invitation in its current status. */
export const invitationActions = (status: InvitationStatus): { resend: boolean; revoke: boolean } => ({
  resend: status === "SENT" || status === "FAILED" || status === "EXPIRED",
  revoke: status !== "ACCEPTED" && status !== "REVOKED"
});

export const fetchInvitations = () =>
  getJson<{ success: boolean; data: Invitation[] }>(`${getApiBaseUrl()}/api/admin/users/invitations`);

export const createInvitation = (input: InvitationInput) =>
  postJson<{ success: boolean; data: Invitation }>(`${getApiBaseUrl()}/api/admin/users/invitations`, input);

export const resendInvitation = (invitationId: string) =>
  postJson<{ success: boolean; data: Invitation }>(`${getApiBaseUrl()}/api/admin/users/invitations/${encodeURIComponent(invitationId)}/resend`, {});

export const revokeInvitation = (invitationId: string) =>
  sendJson<{ success: boolean; data: Invitation }>("DELETE", `${getApiBaseUrl()}/api/admin/users/invitations/${encodeURIComponent(invitationId)}`);

// ---------------------------------------------------------------------------
// API key entitlements and personal keys (issue 7)
// ---------------------------------------------------------------------------

/** A comma- or newline-separated list; empty means "not restricted" (null). */
export const parseEntitlementList = (text: string): string[] | null => {
  const items = [...new Set(text.split(/[\s,]+/u).map((item) => item.trim()).filter(Boolean))];
  return items.length > 0 ? items : null;
};

/** How a key's entitlements read in a table cell. */
export const entitlementSummary = (key: {
  allowedModels?: string[] | null | undefined;
  allowedWorkspaceIds?: string[] | null | undefined;
  expiresAt?: string | undefined;
}): string => {
  const parts = [
    key.allowedModels?.length ? `Models: ${key.allowedModels.join(", ")}` : "Any model",
    key.allowedWorkspaceIds?.length ? `Workspaces: ${key.allowedWorkspaceIds.join(", ")}` : "Any workspace"
  ];
  if (key.expiresAt) parts.push(`Expires ${key.expiresAt.slice(0, 10)}`);
  return parts.join(" · ");
};

export const PERSONAL_KEY_SCOPES = [
  ["query:run", "Ask questions and chat"],
  ["model:invoke", "List and call models"],
  ["embedding:create", "Create embeddings"]
] as const;

export type MyApiKey = {
  id: string;
  label: string;
  keyPrefix: string;
  status: "ACTIVE" | "ROTATION_DUE" | "REVOKED";
  scopes: string[];
  monthlyLimit: number;
  monthlyUsage: number;
  allowedModels: string[] | null;
  allowedWorkspaceIds: string[] | null;
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
};

export type MyApiKeyInput = {
  label: string;
  scopes: string[];
  monthly_limit?: number;
  allowed_models?: string[] | null;
  allowed_workspace_ids?: string[] | null;
  expires_at?: string;
};

export type ApiKeyAlert = {
  alertId: string;
  keyId: string;
  alertType: "EXPIRING" | "UNUSED";
  detail: Record<string, unknown>;
  createdAt: string;
};

export const API_KEY_ALERT_TEXT: Record<ApiKeyAlert["alertType"], string> = {
  EXPIRING: "Expires soon",
  UNUSED: "Not used recently"
};

export const fetchMyApiKeys = () =>
  getJson<{ success: boolean; data: MyApiKey[] }>(`${getApiBaseUrl()}/api/my-api-keys`);

export const createMyApiKey = (input: MyApiKeyInput) =>
  postJson<{ success: boolean; data: MyApiKey; credential: { keyId: string; rawKey: string } }>(
    `${getApiBaseUrl()}/api/my-api-keys`,
    input
  );

export const revokeMyApiKey = (keyId: string) =>
  sendJson<{ success: boolean; data: MyApiKey }>("DELETE", `${getApiBaseUrl()}/api/my-api-keys/${encodeURIComponent(keyId)}`);

export const fetchMyApiKeyAlerts = () =>
  getJson<{ success: boolean; data: ApiKeyAlert[] }>(`${getApiBaseUrl()}/api/my-api-keys/alerts`);

export const fetchApiKeyAlerts = () =>
  getJson<{ alerts: ApiKeyAlert[] }>(`${getApiBaseUrl()}/api/admin/api-keys/alerts`);
