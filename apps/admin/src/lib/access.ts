import type { AdminOverview, Classification, DataDomain } from "@federis/contracts";

import { getApiBaseUrl, getJson } from "./api.js";

// The access console: governed users, roles, API keys, workspaces and data
// domains, as the API holds them.

type Operations = AdminOverview["operations"];
export type GovernedUser = Operations["users"][number];
export type ManagedRole = Operations["roles"][number];
export type ApiKeyRecord = Operations["apiKeys"][number];
export type CatalogModel = AdminOverview["modelCatalog"]["models"][number];
export type { Classification, DataDomain };

export type Department = { dept_id: string; name: string; code: string };
export type Workspace = { workspace_id: string; name: string; code: string; description?: string; status: string; user_count?: number };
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
