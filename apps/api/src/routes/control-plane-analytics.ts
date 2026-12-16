import {
  ControlPlaneAnalyticsQuerySchema,
  ControlPlaneAnalyticsResponseSchema,
  ObservabilityOverviewSchema,
  type AuditEvent,
  type ControlPlaneAnalyticsResponse,
  type ObservabilityOverview
} from "@federis/contracts";
import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";

import { withTenantTransaction } from "../infrastructure/tenant-unit-of-work.js";
import { requireRoles } from "./access-control.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";

// Usage analytics for the admin console's Analytics page, read from the
// audit trail — every request the platform served is recorded there,
// whatever else is enabled — with the directory for names and the
// departments' own budgets and GPU cost rate (federis_departments) for cost.

type MutableUsage = {
  requests: number;
  estimatedTokens: number;
  reportedTokens: number;
  promptTokens: number;
  completionTokens: number;
  estimatedGpuSeconds: number;
  reportedGpuSeconds: number;
  policyViolations: number;
  guardrailInterventions: number;
  costINR: number;
};

type RequestUsage = MutableUsage & {
  requestId: string;
  occurredAt: string;
  userId: string;
  department: string;
  model?: string;
  latencyMs?: number;
  /** Tokens came from the response's own usage record (not the budget reservation's estimate). */
  usageRecorded: boolean;
};

type ActivityUsage = {
  requests: number;
  successfulRequests: number;
  failedRequests: number;
};

type DepartmentRecord = {
  name: string;
  code: string;
  costCenter?: string;
  owner?: string;
  tokenBudgetMonthly?: number;
  gpuHoursBudgetMonthly?: number;
  costRatePerGpuHour?: number;
};

const emptyUsage = (): MutableUsage => ({
  requests: 0,
  estimatedTokens: 0,
  reportedTokens: 0,
  promptTokens: 0,
  completionTokens: 0,
  estimatedGpuSeconds: 0,
  reportedGpuSeconds: 0,
  policyViolations: 0,
  guardrailInterventions: 0,
  costINR: 0
});

const addUsage = (target: MutableUsage, value: MutableUsage): void => {
  target.requests += value.requests;
  target.estimatedTokens += value.estimatedTokens;
  target.reportedTokens += value.reportedTokens;
  target.promptTokens += value.promptTokens;
  target.completionTokens += value.completionTokens;
  target.estimatedGpuSeconds += value.estimatedGpuSeconds;
  target.reportedGpuSeconds += value.reportedGpuSeconds;
  target.policyViolations += value.policyViolations;
  target.guardrailInterventions += value.guardrailInterventions;
  target.costINR += value.costINR;
};

const usageValues = (value: MutableUsage): MutableUsage => ({
  requests: value.requests,
  estimatedTokens: value.estimatedTokens,
  reportedTokens: value.reportedTokens,
  promptTokens: value.promptTokens,
  completionTokens: value.completionTokens,
  estimatedGpuSeconds: value.estimatedGpuSeconds,
  reportedGpuSeconds: value.reportedGpuSeconds,
  policyViolations: value.policyViolations,
  guardrailInterventions: value.guardrailInterventions,
  costINR: Math.round(value.costINR * 100) / 100
});

const getObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

const getNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const getString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

// Segments that name a thing rather than identify one, after a collection.
const STATIC_SEGMENTS = new Set([
  "messages", "stream", "images", "artifacts", "conversations", "export", "notifications", "pending-approval",
  "discover-capabilities", "pull-and-deploy", "usage", "summary", "approve", "reject", "deploy", "start", "complete",
  "cancel", "decommission", "suspension", "lifecycle-proof", "pdf", "verify", "probe-capabilities", "scale", "budget",
  "mode", "nodes", "models", "scheduling", "users", "departments", "quotas", "snapshot", "audit", "health", "sync",
  "validate", "reload", "catalog", "feedback", "archive", "restore", "status", "providers", "llm-providers"
]);
const IDENTIFIED_COLLECTIONS = new Set([
  "conversations", "models", "model-build-requests", "artifacts", "users", "departments", "llm-providers", "providers",
  "nodes", "incidents", "documents", "document-sources", "api-keys", "policies", "requests", "jobs"
]);

/**
 * A path as its route template. Requests recorded since the route template
 * is audited carry it; older ones are normalized: ids (UUIDs, `chat_<uuid>`,
 * catalog model ids after /models/, …) become `:id`.
 */
export const routeTemplate = (path: string, recordedRoute?: string): string => {
  if (recordedRoute) return recordedRoute;
  const segments = (path.split("?")[0] ?? path).split("/");
  return segments
    .map((segment, index) => {
      if (!segment) return segment;
      if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu.test(segment)) return ":id";
      if (/^[a-z]+_[0-9a-z-]{8,}$/iu.test(segment)) return ":id";
      const previous = segments[index - 1] ?? "";
      if (IDENTIFIED_COLLECTIONS.has(previous) && !STATIC_SEGMENTS.has(segment)) return ":id";
      return segment;
    })
    .join("/");
};

const classifyChannel = (path: string, mutationClass?: string): { key: string; label: string } => {
  if (path.startsWith("/v1/")) return { key: "openai-api", label: "OpenAI-compatible API" };
  if (path.startsWith("/api/chat/") || mutationClass === "chat_workspace") return { key: "chat", label: "AI Assistant" };
  if (path.startsWith("/api/admin/") || mutationClass === "admin_control_plane") return { key: "admin", label: "Admin Console" };
  return { key: "platform-api", label: "Platform API" };
};

// The platform's features by route; anything else is its route template.
const FEATURES: Array<{ key: string; label: string; test: (template: string) => boolean; governedAi?: true }> = [
  { key: "governed-ai", label: "Governed AI requests", governedAi: true, test: (t) => /\/messages(\/stream)?$/u.test(t) || t === "/api/query" || t === "/v1/chat/completions" },
  { key: "image-generation", label: "Image generation", governedAi: true, test: (t) => /\/conversations\/[^/]+\/images(\/stream)?$/u.test(t) },
  { key: "chat-attachments", label: "Chat attachments", test: (t) => t.startsWith("/api/chat/artifacts") },
  { key: "chat-conversations", label: "Chat conversations", test: (t) => t.startsWith("/api/chat/") },
  { key: "model-requests", label: "Model requests and deployment", test: (t) => t.startsWith("/api/admin/model-build-requests") },
  { key: "capability-discovery", label: "Model capability discovery", test: (t) => /\/models\/(discover-capabilities|:[^/]+\/probe-capabilities)$/u.test(t) },
  { key: "model-lifecycle", label: "Model catalog and lifecycle", test: (t) => t.startsWith("/api/admin/models") },
  { key: "inference-providers", label: "Inference providers", test: (t) => t.startsWith("/api/admin/llm-providers") },
  { key: "gpu-scheduling", label: "GPU scheduling", test: (t) => t.startsWith("/api/admin/gpu") },
  { key: "opa-validation", label: "OPA policy validation", test: (t) => t.includes("/opa/validate") },
  { key: "opa-sync", label: "OPA bundle synchronization", test: (t) => t.includes("/opa/sync") },
  { key: "guardrails", label: "Guardrail configuration", test: (t) => t.includes("/guardrails") },
  { key: "access-management", label: "Access and user management", test: (t) => t.includes("/users") || t.includes("/api-keys") },
  { key: "departments", label: "Departments and quotas", test: (t) => t.includes("/departments") || t.includes("/quotas") },
  { key: "knowledge-base", label: "Knowledge base and ingestion", test: (t) => /\/(documents|document-sources|ingestion)/u.test(t) },
  { key: "incident-management", label: "Incident management", test: (t) => t.includes("/incidents") },
  { key: "resilience", label: "Resilience and DR", test: (t) => t.includes("/dr/") }
];

const classifyFeature = (method: string, template: string): { key: string; label: string; governedAi: boolean } => {
  const feature = FEATURES.find((candidate) => candidate.test(template));
  return feature
    ? { key: feature.key, label: feature.label, governedAi: feature.governedAi === true }
    : { key: `${method.toLowerCase()} ${template}`, label: `${method} ${template}`, governedAi: false };
};

const recordActivity = (
  map: Map<string, ActivityUsage & { label: string }>,
  key: string,
  label: string,
  statusCode: number | undefined
): void => {
  const current = map.get(key) ?? { label, requests: 0, successfulRequests: 0, failedRequests: 0 };
  current.requests += 1;
  if (statusCode !== undefined && statusCode >= 200 && statusCode < 400) current.successfulRequests += 1;
  else if (statusCode !== undefined) current.failedRequests += 1;
  map.set(key, current);
};

const rangeMilliseconds = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000
} as const;

const bucketStart = (occurredAt: string, bucket: "hour" | "day" | "week"): string => {
  const date = new Date(occurredAt);
  date.setUTCMinutes(0, 0, 0);
  if (bucket === "day" || bucket === "week") date.setUTCHours(0, 0, 0, 0);
  if (bucket === "week") {
    const day = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() - day + 1);
  }
  return date.toISOString();
};

const isGpuRuntime = (provider: string): boolean => /(?:vllm|triton|ray|gpu|nim|ollama)/iu.test(provider);

const measurementMode = (reported: number, estimated: number) =>
  reported > 0 && estimated > 0
    ? ("mixed" as const)
    : reported > 0
      ? ("reported" as const)
      : estimated > 0
        ? ("estimated" as const)
        : ("unavailable" as const);

const departmentKey = (value: string): string => value.trim().toLowerCase().replace(/[\s_]+/gu, "-");

const positive = (value: unknown): number | undefined => {
  const parsed = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

/**
 * The tenant's departments with their budgets and GPU cost rate, one per
 * name: a department recorded twice (by name and by code) is merged,
 * preferring set values over placeholders.
 */
const loadDepartments = async (
  pool: Pool | undefined,
  tenantId: string
): Promise<Map<string, DepartmentRecord>> => {
  const departments = new Map<string, DepartmentRecord>();
  if (!pool) return departments;
  const rows = await withTenantTransaction(pool, tenantId, async (client) =>
    (
      await client.query<{
        name: string;
        code: string;
        cost_center: string | null;
        head_name: string | null;
        token_budget_monthly: string | number | null;
        monthly_gpu_hours_budget: string | number | null;
        cost_rate_per_hour: string | number | null;
      }>(
        `select name, code, cost_center, head_name, token_budget_monthly, monthly_gpu_hours_budget, cost_rate_per_hour
           from federis_departments where status = 'ACTIVE'`
      )
    ).rows
  ).catch(() => []);
  const placeholder = (owner: string | null) => !owner || /pending|provisioning/iu.test(owner);
  for (const row of rows) {
    const key = departmentKey(row.name);
    const existing = departments.get(key);
    const record: DepartmentRecord = {
      name: row.name,
      code: row.code,
      ...(row.cost_center ? { costCenter: row.cost_center } : {}),
      ...(!placeholder(row.head_name) && row.head_name ? { owner: row.head_name } : {}),
      ...(positive(row.token_budget_monthly) ? { tokenBudgetMonthly: positive(row.token_budget_monthly)! } : {}),
      ...(positive(row.monthly_gpu_hours_budget) ? { gpuHoursBudgetMonthly: positive(row.monthly_gpu_hours_budget)! } : {}),
      ...(positive(row.cost_rate_per_hour) ? { costRatePerGpuHour: positive(row.cost_rate_per_hour)! } : {})
    };
    // The record already held wins; this one fills what it lacks.
    departments.set(key, existing ? { ...record, ...existing } : record);
    departments.set(departmentKey(row.code), departments.get(key)!);
  }
  return departments;
};

export const controlPlaneAnalyticsRoutes: FastifyPluginAsync = async (app) => {
  const readRoles = requireRoles(["PLATFORM_ADMIN", "AUDITOR", "COMPLIANCE", "DEVOPS"], "analytics");

  app.get("/api/admin/analytics/control-plane", { preHandler: readRoles }, async (request, reply) => {
    const query = ControlPlaneAnalyticsQuerySchema.parse(request.query ?? {});
    // The window: explicit from/to when given (never past now), else the rolling range.
    const now = Date.now();
    const to = new Date(query.to ? Math.min(Date.parse(query.to), now) : now);
    const from = new Date(query.from ? Date.parse(query.from) : to.getTime() - rangeMilliseconds[query.range]);
    if (!(from.getTime() < to.getTime())) {
      return reply.status(400).send({ productName: "Federis AI", error: "The analytics window must start before it ends." });
    }
    const windowMs = to.getTime() - from.getTime();
    const events = app.platform.auditVault.listAll().filter((event) => {
      const occurred = Date.parse(event.occurredAt);
      return occurred >= from.getTime() && occurred <= to.getTime();
    });
    const tenantId = request.authPrincipal?.tenantId ?? installationTenant(request.server.config);
    const [operations, catalog, departmentRecords] = await Promise.all([
      app.platform.adminRegistry.getOperations(),
      app.platform.adminRegistry.getModelCatalog(),
      loadDepartments(app.pg?.pool, tenantId)
    ]);

    // Names: the directory the platform authorizes against, then the
    // registry's own accounts.
    const people = new Map<string, { displayName: string; department?: string }>();
    for (const user of app.platform.queryService.listUsers()) {
      people.set(user.id.toLowerCase(), { displayName: user.displayName, department: user.department });
    }
    for (const user of operations.users) {
      const entry = { displayName: user.name, ...(user.department ? { department: user.department } : {}) };
      for (const id of [user.id, user.identityEmail].filter((value): value is string => Boolean(value))) {
        if (!people.has(id.toLowerCase())) people.set(id.toLowerCase(), entry);
      }
    }

    // One pass over a window's audit events: each governed AI request's
    // usage, plus (for the requested window) activity and control outcomes.
    const catalogById = new Map(catalog.models.map((model) => [model.id, model]));
    const collect = (events: AuditEvent[]) => {
      const requests = new Map<string, RequestUsage>();
      const policyOutcomes: Record<string, number> = {};
      const guardrailOutcomes: Record<string, number> = {};
      const incidentEvents: Array<{ event: AuditEvent; kind: "policy" | "guardrail"; outcome: string }> = [];
      const channels = new Map<string, ActivityUsage & { label: string }>();
      const features = new Map<string, ActivityUsage & { label: string }>();
      let auditedOperations = 0;
      let governedAiRequests = 0;

      const getRequest = (event: AuditEvent): RequestUsage => {
        const current = requests.get(event.requestId);
        if (current) return current;
        const created: RequestUsage = {
          ...emptyUsage(),
          requestId: event.requestId,
          occurredAt: event.occurredAt,
          userId: event.actorUserId,
          department: people.get(event.actorUserId.toLowerCase())?.department ?? "Unassigned",
          usageRecorded: false
        };
        requests.set(event.requestId, created);
        return created;
      };

      for (const event of events) {
        const usage = getRequest(event);
        if (Date.parse(event.occurredAt) < Date.parse(usage.occurredAt)) usage.occurredAt = event.occurredAt;

        if (event.type === "request_received") {
          const context = getObject(event.detail.requestContext);
          const user = getObject(context?.user);
          const actorId = getString(user?.id) ?? getString(event.detail.actorId) ?? event.actorUserId;
          usage.userId = actorId;
          usage.department = getString(user?.department) ?? people.get(actorId.toLowerCase())?.department ?? usage.department;

          const method = getString(event.detail.method);
          const rawPath = getString(event.detail.path);
          if (method && rawPath) {
            const template = routeTemplate(rawPath, getString(event.detail.route));
            const statusCode = getNumber(event.detail.statusCode);
            const channel = classifyChannel(template, getString(event.detail.mutationClass));
            const feature = classifyFeature(method, template);
            recordActivity(channels, channel.key, channel.label, statusCode);
            recordActivity(features, feature.key, feature.label, statusCode);
            auditedOperations += 1;
            if (feature.governedAi) usage.requests = 1;
          } else if (context) {
            // The query pipeline's own record of a governed AI request.
            recordActivity(channels, "platform-api", "Platform API", undefined);
            recordActivity(features, "governed-ai", "Governed AI requests", undefined);
            auditedOperations += 1;
            usage.requests = 1;
          }
        }

        if (event.type === "token_budget_reserved" && !usage.usageRecorded) {
          // The reservation's estimate — replaced by the response's own usage.
          usage.estimatedTokens = getNumber(event.detail.estimatedTokens) ?? 0;
          usage.department = getString(event.detail.department) ?? usage.department;
        }

        if (event.type === "response_delivered") {
          const recorded = getObject(event.detail.usage);
          const total = getNumber(recorded?.totalTokens);
          if (recorded && total !== undefined) {
            usage.usageRecorded = true;
            usage.promptTokens = getNumber(recorded.promptTokens) ?? 0;
            usage.completionTokens = getNumber(recorded.completionTokens) ?? 0;
            if (recorded.reported === true) {
              usage.reportedTokens = total;
              usage.estimatedTokens = 0;
            } else {
              usage.estimatedTokens = total;
              usage.reportedTokens = 0;
            }
          }
          usage.model = getString(event.detail.model) ?? usage.model;
          usage.latencyMs = getNumber(event.detail.latencyMs) ?? usage.latencyMs;
        }

        if (event.type === "inference_executed") {
          const provider = getString(event.detail.provider) ?? "unknown";
          const gpuTimeMs = getNumber(event.detail.gpuTimeMs);
          if (gpuTimeMs !== undefined) usage.reportedGpuSeconds += gpuTimeMs / 1000;
          else if (isGpuRuntime(provider)) usage.estimatedGpuSeconds += (getNumber(event.detail.latencyMs) ?? 0) / 1000;
          usage.model = getString(event.detail.model) ?? usage.model;
        }

        if (event.type === "policy_evaluated" || event.type === "final_policy_evaluated") {
          const outcome = getString(event.detail.outcome) ?? "UNKNOWN";
          policyOutcomes[outcome] = (policyOutcomes[outcome] ?? 0) + 1;
          if (outcome === "DENY") {
            usage.policyViolations += 1;
            incidentEvents.push({ event, kind: "policy", outcome });
          }
        }

        if (event.type === "guardrail_decided") {
          const outcome = getString(event.detail.action) ?? "UNKNOWN";
          guardrailOutcomes[outcome] = (guardrailOutcomes[outcome] ?? 0) + 1;
          if (outcome !== "ALLOW") {
            usage.guardrailInterventions += 1;
            incidentEvents.push({ event, kind: "guardrail", outcome });
          }
        }
      }

      // GPU time where the inference audit didn't measure it: the model's
      // own response time on a self-hosted engine.
      let ratedRequests = 0;
      let unratedRequests = 0;
      for (const usage of requests.values()) {
        if (usage.requests === 0) continue;
        governedAiRequests += 1;
        const model = usage.model ? catalogById.get(usage.model) : undefined;
        if (usage.reportedGpuSeconds === 0 && usage.estimatedGpuSeconds === 0 && usage.latencyMs && model && isGpuRuntime(model.runtimeTarget)) {
          usage.estimatedGpuSeconds = usage.latencyMs / 1000;
        }
        const gpuSeconds = usage.reportedGpuSeconds + usage.estimatedGpuSeconds;
        const rate = departmentRecords.get(departmentKey(usage.department))?.costRatePerGpuHour;
        if (gpuSeconds > 0 && rate) {
          usage.costINR = (gpuSeconds / 3600) * rate;
          ratedRequests += 1;
        } else if (gpuSeconds > 0) {
          unratedRequests += 1;
        }
      }
      return { requests, policyOutcomes, guardrailOutcomes, incidentEvents, channels, features, auditedOperations, governedAiRequests, ratedRequests, unratedRequests };
    };
    const { requests, policyOutcomes, guardrailOutcomes, incidentEvents, channels, features, auditedOperations, governedAiRequests, ratedRequests, unratedRequests } =
      collect(events);
    // The same-length window before it, for each user's / department's trend.
    const previous = collect(
      app.platform.auditVault.listAll().filter((event) => {
        const occurred = Date.parse(event.occurredAt);
        return occurred >= from.getTime() - windowMs && occurred < from.getTime();
      })
    ).requests;
    const previousByKey = new Map<string, number>();
    let previousRequests = 0;
    for (const usage of previous.values()) {
      if (usage.requests === 0) continue;
      previousRequests += 1;
      const key = query.groupBy === "department" ? usage.department : usage.userId;
      previousByKey.set(key, (previousByKey.get(key) ?? 0) + usage.reportedTokens + usage.estimatedTokens);
    }

    const totals = emptyUsage();
    const seriesMap = new Map<string, MutableUsage>();
    const breakdownMap = new Map<
      string,
      MutableUsage & { label: string; department: string; userId?: string; displayName?: string; modelCounts: Map<string, number>; lastActiveAt: string }
    >();
    const modelMap = new Map<string, MutableUsage & { latencyTotal: number; latencyCount: number }>();
    const departmentMap = new Map<string, MutableUsage & { users: Set<string> }>();

    for (const usage of requests.values()) {
      if (usage.requests === 0) continue;
      addUsage(totals, usage);
      const bucket = bucketStart(usage.occurredAt, query.bucket);
      const series = seriesMap.get(bucket) ?? emptyUsage();
      addUsage(series, usage);
      seriesMap.set(bucket, series);

      const person = people.get(usage.userId.toLowerCase());
      const key = query.groupBy === "department" ? usage.department : usage.userId;
      const breakdown = breakdownMap.get(key) ?? {
        ...emptyUsage(),
        label: query.groupBy === "department" ? usage.department : person?.displayName ?? usage.userId,
        department: usage.department,
        ...(query.groupBy === "user" ? { userId: usage.userId, ...(person ? { displayName: person.displayName } : {}) } : {}),
        modelCounts: new Map<string, number>(),
        lastActiveAt: usage.occurredAt
      };
      addUsage(breakdown, usage);
      if (usage.model) breakdown.modelCounts.set(usage.model, (breakdown.modelCounts.get(usage.model) ?? 0) + 1);
      if (usage.occurredAt > breakdown.lastActiveAt) breakdown.lastActiveAt = usage.occurredAt;
      breakdownMap.set(key, breakdown);

      if (usage.model) {
        const modelUsage = modelMap.get(usage.model) ?? { ...emptyUsage(), latencyTotal: 0, latencyCount: 0 };
        addUsage(modelUsage, usage);
        if (usage.latencyMs) {
          modelUsage.latencyTotal += usage.latencyMs;
          modelUsage.latencyCount += 1;
        }
        modelMap.set(usage.model, modelUsage);
      }

      const departmentName = departmentRecords.get(departmentKey(usage.department))?.name ?? usage.department;
      const departmentUsage = departmentMap.get(departmentName) ?? { ...emptyUsage(), users: new Set<string>() };
      addUsage(departmentUsage, usage);
      departmentUsage.users.add(usage.userId);
      departmentMap.set(departmentName, departmentUsage);
    }

    // Every model in the catalog, used or not in the window.
    for (const model of catalog.models) {
      if (!modelMap.has(model.id)) modelMap.set(model.id, { ...emptyUsage(), latencyTotal: 0, latencyCount: 0 });
    }
    // Every configured department, used or not.
    const uniqueDepartments = [...new Map([...departmentRecords.values()].map((record) => [record.name, record])).values()];
    for (const record of uniqueDepartments) {
      if (!departmentMap.has(record.name)) departmentMap.set(record.name, { ...emptyUsage(), users: new Set() });
    }

    // Nearest-rank percentiles of the window's request latencies.
    const latencies = [...requests.values()]
      .filter((usage) => usage.requests > 0 && usage.latencyMs !== undefined && usage.latencyMs > 0)
      .map((usage) => usage.latencyMs as number)
      .sort((left, right) => left - right);
    const percentile = (fraction: number) =>
      latencies.length === 0 ? 0 : latencies[Math.min(latencies.length - 1, Math.ceil(fraction * latencies.length) - 1)] ?? 0;

    const verification = app.platform.auditVault.verifyIntegrity();
    const response: ControlPlaneAnalyticsResponse = {
      productName: "Federis AI",
      generatedAt: to.toISOString(),
      source: "audit-vault",
      window: { ...query, from: from.toISOString(), to: to.toISOString() },
      measurement: {
        tokens: measurementMode(totals.reportedTokens, totals.estimatedTokens),
        gpu: measurementMode(totals.reportedGpuSeconds, totals.estimatedGpuSeconds),
        note: "Tokens are the engine's own count where it reports usage, else estimated from the text. GPU time is measured where the runtime reports it, else the model's response time on a self-hosted engine."
      },
      totals: usageValues(totals),
      series: [...seriesMap.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([start, values]) => ({ bucketStart: start, ...usageValues(values) })),
      breakdown: [...breakdownMap.entries()]
        .map(([key, values]) => ({
          key,
          label: values.label,
          department: values.department,
          ...(values.userId ? { userId: values.userId } : {}),
          ...(values.displayName ? { displayName: values.displayName } : {}),
          previousTokens: previousByKey.get(key) ?? 0,
          ...(values.modelCounts.size > 0
            ? { topModel: [...values.modelCounts.entries()].sort((left, right) => right[1] - left[1])[0]![0] }
            : {}),
          lastActiveAt: values.lastActiveAt,
          ...usageValues(values)
        }))
        .sort((left, right) => right.reportedTokens + right.estimatedTokens - (left.reportedTokens + left.estimatedTokens)),
      activity: {
        auditedOperations,
        governedAiRequests,
        channels: [...channels.entries()].map(([key, value]) => ({ key, ...value })).sort((left, right) => right.requests - left.requests),
        features: [...features.entries()].map(([key, value]) => ({ key, ...value })).sort((left, right) => right.requests - left.requests)
      },
      controlOutcomes: { policy: policyOutcomes, guardrail: guardrailOutcomes },
      recentIncidents: incidentEvents
        .slice()
        .sort((left, right) => right.event.occurredAt.localeCompare(left.event.occurredAt))
        .slice(0, 100)
        .map(({ event, kind, outcome }) => {
          const usage = requests.get(event.requestId);
          return {
            id: event.id,
            requestId: event.requestId,
            traceId: event.traceId,
            occurredAt: event.occurredAt,
            userId: usage?.userId ?? event.actorUserId,
            department: usage?.department ?? "Unassigned",
            kind,
            outcome,
            summary: event.summary
          };
        }),
      previousWindow: {
        requests: previousRequests,
        tokens: [...previousByKey.values()].reduce((sum, value) => sum + value, 0),
        activeKeys: previousByKey.size
      },
      models: [...modelMap.entries()]
        .map(([modelId, values]) => {
          const model = catalogById.get(modelId);
          return {
            modelId,
            displayName: model?.displayName ?? `${modelId} (no longer in the catalog)`,
            runtimeTarget: model?.runtimeTarget ?? "removed",
            ...(model?.mrmf?.lifecycleState ? { lifecycleState: model.mrmf.lifecycleState } : {}),
            ...(model?.status ? { status: model.status } : {}),
            avgLatencyMs: values.latencyCount > 0 ? Math.round(values.latencyTotal / values.latencyCount) : 0,
            ...usageValues(values)
          };
        })
        .sort((left, right) => right.requests - left.requests),
      departments: [...departmentMap.entries()]
        .map(([department, values]) => {
          const record = departmentRecords.get(departmentKey(department));
          return {
            department,
            ...(record?.code ? { code: record.code } : {}),
            ...(record?.costCenter ? { costCenter: record.costCenter } : {}),
            ...(record?.owner ? { owner: record.owner } : {}),
            ...(record?.tokenBudgetMonthly ? { tokenBudgetMonthly: record.tokenBudgetMonthly } : {}),
            ...(record?.gpuHoursBudgetMonthly ? { gpuHoursBudgetMonthly: record.gpuHoursBudgetMonthly } : {}),
            ...(record?.costRatePerGpuHour ? { costRatePerGpuHourINR: record.costRatePerGpuHour } : {}),
            users: values.users.size,
            ...usageValues(values)
          };
        })
        .sort((left, right) => right.costINR - left.costINR || right.requests - left.requests),
      cost: {
        method: "GPU time x the department's cost rate per GPU hour (Departments). External API models carry no GPU time, so no cost is attributed to them here.",
        ratedRequests,
        unratedRequests
      },
      latency: { samples: latencies.length, p50Ms: Math.round(percentile(0.5)), p95Ms: Math.round(percentile(0.95)) },
      auditIntegrity: verification
    };

    return ControlPlaneAnalyticsResponseSchema.parse(response);
  });

  // Where the platform's telemetry goes, recent request traces from the
  // audit trail, and the metrics it exports (GET /metrics).
  app.get("/api/admin/analytics/observability", { preHandler: readRoles }, async () => {
    const exporters: ObservabilityOverview["exporters"] = [
      {
        id: "prometheus",
        name: "Prometheus scrape endpoint",
        type: "PROMETHEUS",
        endpoint: "/metrics",
        status: "HEALTHY",
        detail: "Served by the API itself; scraped by the cluster's Prometheus."
      }
    ];
    const otlpEndpoint = app.config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT;
    if (app.config.FEDERIS_LLM_OBSERVABILITY_MODE === "otlp" && otlpEndpoint) {
      let status: ObservabilityOverview["exporters"][number]["status"] = "DOWN";
      let detail = "Not reachable.";
      try {
        const response = await app.platform.integrationFetcher(otlpEndpoint, { method: "GET", signal: AbortSignal.timeout(3_000) });
        status = response.status < 500 ? "HEALTHY" : "DEGRADED";
        detail = `Collector answered HTTP ${response.status}.`;
      } catch (error) {
        detail = `Not reachable: ${error instanceof Error ? error.message : String(error)}`;
      }
      exporters.push({ id: "otlp", name: "OpenTelemetry collector (LLM traces)", type: "OTLP_HTTP", endpoint: otlpEndpoint, status, detail });
    } else {
      exporters.push({
        id: "otlp",
        name: "OpenTelemetry collector (LLM traces)",
        type: "OTLP_HTTP",
        endpoint: "—",
        status: "DISABLED",
        detail: "FEDERIS_LLM_OBSERVABILITY_MODE is disabled (air-gapped or no collector configured)."
      });
    }

    // Traces: one per request, its spans the audit events it produced.
    const byRequest = new Map<string, AuditEvent[]>();
    for (const event of app.platform.auditVault.listAll().slice(-5000)) {
      const list = byRequest.get(event.requestId) ?? [];
      list.push(event);
      byRequest.set(event.requestId, list);
    }
    const traces = [...byRequest.values()]
      .map((spans) => {
        const sorted = spans.slice().sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
        const first = sorted[0]!;
        const last = sorted.at(-1)!;
        const received = sorted.find((event) => event.type === "request_received");
        const method = getString(received?.detail.method);
        const path = getString(received?.detail.path);
        const statusCode = getNumber(received?.detail.statusCode);
        // An HTTP request by its route; the AI pipeline's own trace (no HTTP
        // record of its own) as a governed AI request.
        const operation =
          method && path
            ? `${method} ${routeTemplate(path, getString(received?.detail.route))}`
            : sorted.some((event) => getObject(event.detail.requestContext))
              ? "Governed AI request"
              : first.summary;
        return {
          traceId: first.traceId,
          requestId: first.requestId,
          operation,
          service: "federis-api",
          startedAt: first.occurredAt,
          durationMs: Math.max(0, Date.parse(last.occurredAt) - Date.parse(first.occurredAt)),
          spanCount: sorted.length,
          status: statusCode === undefined ? ("UNSET" as const) : statusCode >= 500 ? ("ERROR" as const) : ("OK" as const),
          ...(statusCode !== undefined ? { statusCode } : {}),
          actorUserId: first.actorUserId
        };
      })
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
      .slice(0, 100);

    // Metrics: what GET /metrics exports right now.
    const snapshot = app.platform.metricsRegistry.snapshot();
    const metrics: ObservabilityOverview["metrics"] = [
      ...Object.entries(snapshot.counters).map(([name, value]) => ({ name, type: "counter" as const, value, labels: [] })),
      ...Object.entries(snapshot.gauges ?? {}).map(([name, value]) => ({ name, type: "gauge" as const, value: Number(value), labels: [] })),
      ...Object.entries(snapshot.timingsMs).map(([name, value]) => ({ name: `${name}_ms`, type: "summary" as const, value: Number(value), labels: [] })),
      ...Object.entries(snapshot.circuitState).map(([provider, state]) => ({
        name: "federis_circuit_state",
        type: "gauge" as const,
        value: state === "OPEN" ? 2 : state === "HALF_OPEN" ? 1 : 0,
        labels: [`provider=${provider}`]
      }))
    ];

    return ObservabilityOverviewSchema.parse({ productName: "Federis AI", generatedAt: new Date().toISOString(), exporters, traces, metrics });
  });
};
