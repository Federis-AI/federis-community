import type { ControlPlaneAnalyticsResponse } from "@federis/contracts";

import type { GovTone } from "../components/governance-ui.js";
import type { fetchGpuScheduling } from "./api.js";

// Token usage as the console shows it: per user, per department and per model,
// from the audit trail (GET /api/admin/analytics/control-plane, the same source
// as Analytics). Quotas are each user's own override and each department's
// monthly budget; a user with none shows no quota, never their own usage as one.

export type Trend = "up" | "down" | "flat";

export type UserTokenRow = {
  userId: string;
  displayName: string;
  department: string;
  tokensIn: number;
  tokensOut: number;
  totalTokens: number;
  requests: number;
  trend: Trend;
  trendPct: number;
  topModel: string;
  lastActive: string;
};

export type DeptTokenRow = {
  department: string;
  users: number;
  tokensIn: number;
  tokensOut: number;
  totalTokens: number;
  /** The department's monthly token budget; 0 when it has none. */
  quotaTokens: number;
  requests: number;
  /** Only when the department has a GPU cost rate: never a made-up zero. */
  costINR?: number;
  trend: Trend;
};

export type ModelRuntime = "vllm" | "ollama" | "triton" | "external_api";
export type ModelStatus = "RUNNING" | "IDLE" | "DEGRADED" | "OFFLINE";

export type ModelGpuRow = {
  modelId: string;
  displayName: string;
  runtime: ModelRuntime;
  /** Present only when GPU Scheduling places the model on a GPU. */
  gpuCount?: number;
  gpuType?: string;
  vramUsedGB?: number;
  vramTotalGB?: number;
  tokensProduced: number;
  requestsPerHour: number;
  requests: number;
  avgLatencyMs?: number;
  costPerKTokens?: number;
  status: ModelStatus;
};

export const fmt = (n: number): string => (n >= 1_000_000_000 ? `${(n / 1_000_000_000).toFixed(1)}B` : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(0)}K` : `${n}`);
export const fmtINR = (n: number): string => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n);
export const pct = (used: number, total: number): number => (total <= 0 ? 0 : Math.round((used / total) * 100));
export const usageTone = (p: number): GovTone => (p >= 90 ? "danger" : p >= 75 ? "warning" : "success");

export const trendOf = (now: number, before: number): { trend: Trend; trendPct: number } => {
  if (before <= 0) return { trend: "flat", trendPct: 0 };
  const change = Math.round(((now - before) / before) * 100);
  return change === 0 ? { trend: "flat", trendPct: 0 } : { trend: change > 0 ? "up" : "down", trendPct: Math.abs(change) };
};

export const runtimeOf = (target: string): ModelRuntime =>
  target === "triton" ? "triton" : target === "ollama" ? "ollama" : target === "external_openai" || target === "external_anthropic" || target === "bedrock" ? "external_api" : "vllm";

export const RUNTIME_LABEL: Record<ModelRuntime, string> = { vllm: "vLLM", ollama: "Ollama", triton: "Triton", external_api: "External API" };
export const RUNTIME_TONE: Record<ModelRuntime, GovTone> = { vllm: "info", ollama: "success", triton: "indigo", external_api: "warning" };
export const MODEL_STATUS_TONE: Record<ModelStatus, GovTone> = { RUNNING: "success", IDLE: "neutral", DEGRADED: "warning", OFFLINE: "danger" };

type Analytics = ControlPlaneAnalyticsResponse;
type Scheduling = Awaited<ReturnType<typeof fetchGpuScheduling>>;

export const userRows = (byUser: Analytics): UserTokenRow[] =>
  byUser.breakdown.map((row) => {
    const totalTokens = row.reportedTokens + row.estimatedTokens;
    return {
      userId: row.userId ?? row.key,
      displayName: row.displayName ?? row.label,
      department: row.department,
      tokensIn: row.promptTokens,
      tokensOut: row.completionTokens,
      totalTokens,
      requests: row.requests,
      ...trendOf(totalTokens, row.previousTokens),
      topModel: row.topModel ?? "—",
      lastActive: row.lastActiveAt ? new Date(row.lastActiveAt).toLocaleString() : "—"
    };
  });

export const deptRows = (byUser: Analytics, byDepartment: Analytics): DeptTokenRow[] => {
  const previous = new Map(byDepartment.breakdown.map((row) => [row.key, row.previousTokens]));
  return byUser.departments.map((department) => {
    const totalTokens = department.reportedTokens + department.estimatedTokens;
    return {
      // Users still name it, but it has no active record (archived or never created): no budget or rate applies.
      department: department.code ? department.department : `${department.department} (no active department record)`,
      users: department.users,
      tokensIn: department.promptTokens,
      tokensOut: department.completionTokens,
      totalTokens,
      quotaTokens: department.tokenBudgetMonthly ?? 0,
      requests: department.requests,
      ...(department.costRatePerGpuHourINR ? { costINR: department.costINR } : {}),
      trend: trendOf(totalTokens, previous.get(department.department) ?? previous.get(department.code ?? "") ?? 0).trend
    };
  });
};

/** Each model with what GPU Scheduling knows of it: where it is placed and its GPU memory. */
export const modelRows = (byUser: Analytics, scheduling: Pick<Scheduling, "nodes">): ModelGpuRow[] => {
  const residents = scheduling.nodes.flatMap((node) => node.residents.map((resident) => ({ node, resident })));
  const windowHours = Math.max(1, (Date.parse(byUser.window.to) - Date.parse(byUser.window.from)) / 3_600_000);
  return byUser.models.map((model) => {
    const placed = residents.find(({ resident }) => resident.modelId === model.modelId);
    const tokens = model.reportedTokens + model.estimatedTokens;
    const offline = model.runtimeTarget === "removed" || model.lifecycleState === "DECOMMISSIONED";
    const row: ModelGpuRow = {
      modelId: model.modelId,
      displayName: model.displayName,
      runtime: runtimeOf(model.runtimeTarget),
      tokensProduced: model.completionTokens,
      requestsPerHour: Math.round((model.requests / windowHours) * 100) / 100,
      requests: model.requests,
      status: offline ? "OFFLINE" : placed ? (placed.resident.state === "LOADED" ? "RUNNING" : "IDLE") : model.requests > 0 ? "RUNNING" : "IDLE"
    };
    if (placed) {
      row.gpuCount = 1;
      row.gpuType = placed.node.product;
      if (placed.node.gpuMemoryGiB !== null) row.vramTotalGB = placed.node.gpuMemoryGiB;
      if (placed.resident.gpuMemoryGiB !== undefined) row.vramUsedGB = placed.resident.gpuMemoryGiB;
    }
    if (model.avgLatencyMs > 0) row.avgLatencyMs = model.avgLatencyMs;
    if (tokens > 0 && model.costINR > 0) row.costPerKTokens = (model.costINR / tokens) * 1000;
    return row;
  });
};

export type UserSort = "totalTokens" | "requests";
export const sortUsers = (users: readonly UserTokenRow[], by: UserSort, direction: "desc" | "asc"): UserTokenRow[] =>
  [...users].sort((a, b) => (direction === "desc" ? b[by] - a[by] : a[by] - b[by]));

export const usersCsv = (users: readonly UserTokenRow[]): string => {
  const cell = (value: unknown) => `"${String(value).replaceAll('"', '""')}"`;
  const rows = users.map((user) => [user.userId, user.displayName, user.department, user.tokensIn, user.tokensOut, user.totalTokens, user.requests]);
  return [["userId", "displayName", "department", "tokensIn", "tokensOut", "totalTokens", "requests"], ...rows].map((row) => row.map(cell).join(",")).join("\n");
};
