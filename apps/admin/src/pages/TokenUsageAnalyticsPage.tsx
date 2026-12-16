import { Activity, BarChart3, Cpu, Download, RefreshCw, Server, Users, Zap } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { periodQuery, useAnalyticsPeriod } from "../components/AnalyticsPeriodFilter.js";
import { GovButton, GovNotice, GovPageHeader, GovScope, GovStatGrid, GovSubTabs } from "../components/governance-ui.js";
import { Skeleton } from "../components/LoadingSkeleton.js";
import { DepartmentsTab } from "../components/token-usage/DepartmentsTab.js";
import { ModelsTab } from "../components/token-usage/ModelsTab.js";
import { UsersTab } from "../components/token-usage/UsersTab.js";
import { fetchControlPlaneAnalytics, fetchGpuCluster, fetchGpuNodes, fetchGpuScheduling, fetchModelCatalog } from "../lib/api.js";
import { deptRows, fmt, modelRows, userRows, usersCsv, type DeptTokenRow, type ModelGpuRow, type UserTokenRow } from "../lib/token-usage.js";

// Token usage per user, per department and per model over a period, from the
// audit trail, with each user's and department's quota and the models' GPUs.

type Tab = "users" | "departments" | "models";
const TABS = [
  { id: "users", label: "By User" },
  { id: "departments", label: "By Department" },
  { id: "models", label: "Models & GPU" }
] as const;

type GpuTotals = { totalGpus: number } | null;

export function TokenUsageAnalyticsPage() {
  const [tab, setTab] = useState<Tab>("users");
  const [users, setUsers] = useState<UserTokenRow[]>([]);
  const [departments, setDepartments] = useState<DeptTokenRow[]>([]);
  const [models, setModels] = useState<ModelGpuRow[]>([]);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [gpuTotals, setGpuTotals] = useState<GpuTotals>(null);
  const [approvedModels, setApprovedModels] = useState<number | null>(null);
  const { period, custom, resolved, label: periodLabel, filter: periodFilter } = useAnalyticsPeriod();

  // Only the latest request may fill the page: a slower earlier one must not replace a later one.
  const latest = useRef(0);
  const load = useCallback(async () => {
    if (!resolved) return; // a custom range still being picked
    const ticket = ++latest.current;
    const window = periodQuery(resolved);
    setLoading(true);
    setError(undefined);
    try {
      const [byUser, byDepartment, scheduling] = await Promise.all([
        fetchControlPlaneAnalytics({ ...window, groupBy: "user" }),
        fetchControlPlaneAnalytics({ ...window, groupBy: "department" }),
        fetchGpuScheduling().catch(() => ({ nodes: [] as Awaited<ReturnType<typeof fetchGpuScheduling>>["nodes"] }))
      ]);
      if (ticket !== latest.current) return;
      setUsers(userRows(byUser));
      setDepartments(deptRows(byUser, byDepartment));
      setModels(modelRows(byUser, scheduling));
    } catch (err) {
      if (ticket !== latest.current) return;
      setUsers([]);
      setDepartments([]);
      setModels([]);
      setError(err instanceof Error ? err.message : "Could not load usage data.");
    } finally {
      if (ticket === latest.current) setLoading(false);
    }
  }, [period, custom.from, custom.to]);

  useEffect(() => {
    void load();
  }, [load]);

  // The GPUs: the inventory (cluster GPU nodes, or this machine on the local stack); the cluster summary is the fallback.
  useEffect(() => {
    fetchGpuNodes()
      .then((response) => {
        const nodes = Array.isArray(response.data) ? response.data : [];
        setGpuTotals({ totalGpus: nodes.reduce((sum: number, node: { gpu_count?: number }) => sum + Number(node.gpu_count ?? 0), 0) });
      })
      .catch(() =>
        fetchGpuCluster()
          .then((response) => setGpuTotals(response.success ? { totalGpus: Number(response.data.total_gpus ?? 0) } : null))
          .catch(() => setGpuTotals(null))
      );
    fetchModelCatalog()
      .then((response) => setApprovedModels(response.catalog.models.filter((model) => model.status === "APPROVED").length))
      .catch(() => setApprovedModels(null));
  }, []);

  const first = loading && users.length === 0 && departments.length === 0 && models.length === 0;
  const wait = <Skeleton width="3em" />;
  const totalTokens = users.reduce((sum, user) => sum + user.totalTokens, 0);
  const totalRequests = users.reduce((sum, user) => sum + user.requests, 0);
  const produced = models.reduce((sum, model) => sum + model.tokensProduced, 0);

  const exportCsv = () => {
    const url = URL.createObjectURL(new Blob([usersCsv(users)], { type: "text/csv" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "token-usage.csv";
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <GovScope className="gov-flat">
      <GovPageHeader
        icon={<BarChart3 size={22} />}
        title="Token Usage Analytics"
        subtitle={`User-level and department-level token consumption for ${periodLabel}, with each user's and department's quota, and model throughput across the inference runtimes. Trends compare with the same length of time just before.`}
      />
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
        {periodFilter}
        <GovButton icon={<Download size={14} aria-hidden="true" />} disabled={users.length === 0} onClick={exportCsv}>
          Export CSV
        </GovButton>
        <GovButton icon={<RefreshCw size={14} aria-hidden="true" />} disabled={loading} onClick={() => void load()}>
          {loading ? "Refreshing…" : "Refresh"}
        </GovButton>
      </div>
      {error && (
        <GovNotice tone="danger" action={<GovButton onClick={() => void load()}>Retry</GovButton>}>
          Could not load usage data: {error}
        </GovNotice>
      )}

      <GovStatGrid
        minWidth={170}
        items={[
          { label: `Total tokens (${periodLabel})`, value: first ? wait : fmt(totalTokens), icon: <Zap size={14} />, valueColor: "var(--accent-cyan)" },
          { label: `Total requests (${periodLabel})`, value: first ? wait : fmt(totalRequests), icon: <Activity size={14} />, valueColor: "var(--accent-indigo)" },
          { label: "Active users", value: first ? wait : users.length, icon: <Users size={14} />, valueColor: "var(--accent-emerald)" },
          { label: "GPUs provisioned", value: gpuTotals ? gpuTotals.totalGpus : "—", icon: <Cpu size={14} />, valueColor: "var(--accent-orange)", sub: gpuTotals ? "from the GPU inventory" : "GPU inventory unavailable" },
          { label: "Tokens produced", value: first ? wait : fmt(produced), icon: <BarChart3 size={14} />, valueColor: "var(--accent-rose)", sub: error ? "unavailable: usage could not be loaded" : `output tokens, ${periodLabel}` },
          { label: "Approved models", value: approvedModels ?? "—", icon: <Server size={14} />, valueColor: "var(--text-secondary)", sub: approvedModels !== null ? "from the model catalog" : "model catalog unavailable" }
        ]}
      />

      <div style={{ margin: "14px 0" }}>
        <GovSubTabs tabs={TABS} active={tab} onChange={setTab} label="Usage views" />
      </div>
      {tab === "users" && <UsersTab users={users} loading={loading} periodLabel={periodLabel} onQuotaChanged={load} />}
      {tab === "departments" && <DepartmentsTab departments={departments} loading={loading} />}
      {tab === "models" && <ModelsTab models={models} loading={loading} error={error} periodLabel={periodLabel} onRetry={() => void load()} />}
    </GovScope>
  );
}

export default TokenUsageAnalyticsPage;
