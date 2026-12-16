import {
  AuditExportResponseSchema,
  AuditLogResponseSchema,
  AdminOverviewSchema,
  ControlPlaneAnalyticsResponseSchema,
  ControlCenterSnapshotSchema,
  DeveloperPortalResponseSchema,
  ModelCatalogResponseSchema,
  OperationsResponseSchema,
  type AuditEventFilters,
  type AuditExportResponse,
  type AuditLogResponse,
  type AdminOverview,
  type ControlCenterSnapshot,
  type ControlPlaneAnalyticsQuery,
  type ControlPlaneAnalyticsResponse,
  type DeveloperPortalResponse,
  type GuardrailCreateRequest,
  type GuardrailMutation,
  type ModelCatalogMutation,
  type ModelCatalogResponse,
  type OperationsResponse,
  type PlatformApiKeyCreateRequest,
  type PlatformUserCreateRequest,
  type PlatformUserMutation
} from "@federis/contracts";

import { getRuntimeConfig } from "../../lib/runtime-config.js";

const getApiUrl = (path: string): string => {
  const baseUrl = getRuntimeConfig().apiBaseUrl?.replace(/\/$/, "") ?? "";
  return `${baseUrl}${path}`;
};

const requestJson = async <T>(
  path: string,
  accessToken?: string,
  init: RequestInit = {}
): Promise<T> => {
  const headers = new Headers(init.headers);
  if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(getApiUrl(path), {
    ...init,
    headers,
    cache: "no-store"
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new Error(
      body?.error ?? body?.message ?? `Federis API returned HTTP ${response.status}.`
    );
  }

  return (await response.json()) as T;
};

export const getOpenAiBaseUrl = (): string => {
  const configuredBase = getApiUrl("");
  const origin = configuredBase || globalThis.location?.origin || "";
  return `${origin.replace(/\/$/, "")}/v1`;
};

export const fetchLiveControlCenter = async (
  accessToken?: string
): Promise<ControlCenterSnapshot> => {
  return ControlCenterSnapshotSchema.parse(
    await requestJson("/api/control-center", accessToken)
  );
};

export const fetchLiveOperations = async (
  accessToken?: string
): Promise<OperationsResponse> =>
  OperationsResponseSchema.parse(
    await requestJson("/api/admin/operations", accessToken)
  );

export const fetchLiveAdminOverview = async (
  accessToken?: string
): Promise<AdminOverview> =>
  AdminOverviewSchema.parse(
    await requestJson("/api/admin/overview", accessToken)
  );

export type ObservabilityStats = {
  productName: "Federis AI";
  stats: {
    pipeline: {
      samplingRate: number;
      samplingStrategy: string;
      enabledSignals: { traces: boolean; metrics: boolean; logs: boolean };
      propagators: string[];
    };
    exporters: { total: number; active: number; degraded: number; disconnected: number };
    throughput: {
      totalSpansExported: number;
      totalMetricsExported: number;
      failuresLast1h: number;
      avgExportLatencyMs: number;
      spansPerSecond: number;
      metricsPerSecond: number;
    };
    catalog: { totalMetrics: number; enabledMetrics: number; byType: Record<string, number> };
  };
  generatedAt: string;
};

export type RecentTrace = {
  traceId: string;
  rootSpanName: string;
  serviceName: string;
  status: string;
  durationMs: number;
  spanCount: number;
  startedAt: string;
  attributes: Record<string, string>;
};

export const fetchObservabilityStats = async (
  accessToken?: string
): Promise<ObservabilityStats> =>
  requestJson("/api/admin/observability/stats", accessToken);

export const fetchRecentTraces = async (
  accessToken?: string
): Promise<RecentTrace[]> => {
  const response = await requestJson<{ traces: RecentTrace[] }>(
    "/api/admin/observability/traces/recent",
    accessToken
  );
  return response.traces;
};

export type PlatformIncident = {
  incidentId: string;
  title: string;
  description: string;
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  status: "OPEN" | "INVESTIGATING" | "REMEDIATION" | "RESOLVED" | "CLOSED";
  type: string;
  owner?: string;
  assignedTeam?: string;
  impactedServices: string[];
  createdAt: string;
};

export const fetchLiveIncidents = async (
  accessToken?: string
): Promise<PlatformIncident[]> => {
  const response = await requestJson<{ incidents: PlatformIncident[] }>(
    "/api/incidents",
    accessToken
  );
  return response.incidents;
};

export const fetchControlPlaneAnalytics = async (
  query: ControlPlaneAnalyticsQuery,
  accessToken?: string
): Promise<ControlPlaneAnalyticsResponse> => {
  // from/to are optional (an explicit window); only set values become parameters.
  const params = new URLSearchParams(
    Object.entries(query).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  );
  return ControlPlaneAnalyticsResponseSchema.parse(
    await requestJson(`/api/admin/analytics/control-plane?${params.toString()}`, accessToken)
  );
};

export const fetchLiveModels = async (
  accessToken?: string
): Promise<ModelCatalogResponse> =>
  ModelCatalogResponseSchema.parse(
    await requestJson("/api/admin/models", accessToken)
  );

export const provisionLiveModel = async (
  payload: ModelCatalogMutation,
  accessToken?: string
): Promise<ModelCatalogResponse> =>
  ModelCatalogResponseSchema.parse(
    await requestJson(`/api/admin/models/${encodeURIComponent(payload.id)}`, accessToken, {
      method: "PUT",
      body: JSON.stringify(payload)
    })
  );

export const provisionLiveUser = async (
  payload: PlatformUserCreateRequest,
  accessToken?: string
): Promise<OperationsResponse> =>
  OperationsResponseSchema.parse(
    await requestJson("/api/admin/users", accessToken, {
      method: "POST",
      body: JSON.stringify(payload)
    })
  );

export const mutateLiveUser = async (
  userId: string,
  payload: PlatformUserMutation,
  accessToken?: string
): Promise<OperationsResponse> =>
  OperationsResponseSchema.parse(
    await requestJson(`/api/admin/users/${encodeURIComponent(userId)}`, accessToken, {
      method: "PATCH",
      body: JSON.stringify(payload)
    })
  );

export const provisionLiveGuardrail = async (
  payload: GuardrailCreateRequest,
  accessToken?: string
): Promise<OperationsResponse> =>
  OperationsResponseSchema.parse(
    await requestJson("/api/admin/guardrails", accessToken, {
      method: "POST",
      body: JSON.stringify(payload)
    })
  );

export const mutateLiveGuardrail = async (
  guardrailId: string,
  payload: GuardrailMutation,
  accessToken?: string
): Promise<OperationsResponse> =>
  OperationsResponseSchema.parse(
    await requestJson(`/api/admin/guardrails/${encodeURIComponent(guardrailId)}`, accessToken, {
      method: "PATCH",
      body: JSON.stringify(payload)
    })
  );

export type LifecyclePolicy = {
  policyId: string;
  name: string;
  type: "ACCESS_CONTROL" | "DATA_SOVEREIGNTY" | "MODEL_GOVERNANCE" | "RETENTION" | "GUARDRAIL" | "NETWORK";
  description: string;
  currentVersion: number;
  currentStatus: "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | "PUBLISHED" | "DEPRECATED";
  owner: string;
  tenant: string;
  createdAt: string;
  updatedAt: string;
  tags: string[];
};

export const fetchLivePolicies = async (
  accessToken?: string
): Promise<{ policies: LifecyclePolicy[]; total: number; generatedAt: string }> =>
  requestJson("/api/admin/policies", accessToken);

export const provisionLivePolicy = async (
  payload: {
    name: string;
    type: LifecyclePolicy["type"];
    description: string;
    owner: string;
    tenant: string;
    content: Record<string, unknown>;
    tags: string[];
  },
  accessToken?: string
): Promise<{ policy: LifecyclePolicy }> =>
  requestJson("/api/admin/policies", accessToken, {
    method: "POST",
    body: JSON.stringify(payload)
  });

export const fetchLiveAudit = async (
  filters: AuditEventFilters = {},
  accessToken?: string
): Promise<AuditLogResponse> => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  const query = params.size ? `?${params.toString()}` : "";
  return AuditLogResponseSchema.parse(
    await requestJson(`/api/audit${query}`, accessToken)
  );
};

export const exportLiveAudit = async (
  filters: AuditEventFilters = {},
  accessToken?: string
): Promise<AuditExportResponse> => {
  const params = new URLSearchParams({ format: "json" });
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  return AuditExportResponseSchema.parse(
    await requestJson(`/api/audit/export?${params.toString()}`, accessToken)
  );
};

export const fetchDeveloperPortal = async (
  accessToken?: string
): Promise<DeveloperPortalResponse> =>
  DeveloperPortalResponseSchema.parse(
    await requestJson("/api/developer/portal", accessToken)
  );

export type OpenAiModel = {
  id: string;
  object: "model";
  created: number;
  owned_by: string;
};

export const fetchOpenAiModels = async (
  accessToken?: string
): Promise<OpenAiModel[]> => {
  const response = await requestJson<{ object: "list"; data: OpenAiModel[] }>(
    "/v1/models",
    accessToken
  );
  return response.data;
};

export const provisionPlatformApiKey = async (
  payload: PlatformApiKeyCreateRequest,
  accessToken?: string
): Promise<OperationsResponse> =>
  OperationsResponseSchema.parse(
    await requestJson("/api/admin/api-keys", accessToken, {
      method: "POST",
      body: JSON.stringify(payload)
    })
  );
