import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Boxes,
  CheckCircle2,
  CircleDot,
  Cpu,
  Gauge,
  Layers3,
  Network,
  Radio,
  RefreshCw,
  Rocket,
  Server,
  ShieldAlert,
  Timer,
  Workflow,
  Zap
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AdminOverview,
  ControlCenterSnapshot,
  ControlPlaneAnalyticsResponse
} from "@federis/contracts";

import {
  fetchControlPlaneAnalytics,
  fetchLiveAdminOverview,
  fetchLiveIncidents,
  fetchObservabilityStats,
  fetchRecentTraces,
  type ObservabilityStats,
  type PlatformIncident,
  type RecentTrace
} from "./live-api.js";

type CommandProps = {
  accessToken: string | undefined;
  snapshot: ControlCenterSnapshot;
  onNavigate: (view: string) => void;
};

const formatNumber = (value: number): string => value.toLocaleString("en-IN", { maximumFractionDigits: 1 });
const formatTime = (value: string): string => new Intl.DateTimeFormat("en-IN", {
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Asia/Kolkata"
}).format(new Date(value));

const statusClass = (status: string): string => {
  const normalized = status.toLowerCase();
  return ["ready", "healthy", "active", "ok", "closed", "passed", "approved"].includes(normalized)
    ? "is-good"
    : ["warning", "attention", "degraded", "partial", "demo", "unknown"].includes(normalized)
      ? "is-warn"
      : "is-bad";
};

const effectiveTokens = (data: ControlPlaneAnalyticsResponse | null): number =>
  data ? data.totals.reportedTokens || data.totals.estimatedTokens : 0;
const effectiveGpu = (data: ControlPlaneAnalyticsResponse | null): number =>
  data ? data.totals.reportedGpuSeconds || data.totals.estimatedGpuSeconds : 0;

export function CommandCenterView({ accessToken, snapshot, onNavigate }: CommandProps) {
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [analytics, setAnalytics] = useState<ControlPlaneAnalyticsResponse | null>(null);
  const [observability, setObservability] = useState<ObservabilityStats | null>(null);
  const [traces, setTraces] = useState<RecentTrace[]>([]);
  const [incidents, setIncidents] = useState<PlatformIncident[]>([]);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [lastRefresh, setLastRefresh] = useState(new Date().toISOString());
  const [degradedSources, setDegradedSources] = useState<string[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    const results = await Promise.allSettled([
      fetchLiveAdminOverview(accessToken),
      fetchControlPlaneAnalytics({ range: "24h", bucket: "hour", groupBy: "department" }, accessToken),
      fetchObservabilityStats(accessToken),
      fetchRecentTraces(accessToken),
      fetchLiveIncidents(accessToken)
    ]);
    const failed: string[] = [];
    if (results[0].status === "fulfilled") setOverview(results[0].value); else failed.push("inventory");
    if (results[1].status === "fulfilled") setAnalytics(results[1].value); else failed.push("usage");
    if (results[2].status === "fulfilled") setObservability(results[2].value); else failed.push("telemetry");
    if (results[3].status === "fulfilled") setTraces(results[3].value); else failed.push("traces");
    if (results[4].status === "fulfilled") setIncidents(results[4].value); else failed.push("incidents");
    setDegradedSources(failed); setLastRefresh(new Date().toISOString()); setLoading(false);
  }, [accessToken]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!autoRefresh) return undefined;
    const timer = globalThis.setInterval(() => void load(), 30_000);
    return () => globalThis.clearInterval(timer);
  }, [autoRefresh, load]);

  const models = overview?.modelCatalog.models ?? [];
  const components = overview?.aiFactoryStack.components ?? [];
  const readyComponents = components.filter((item) => item.status === "READY").length;
  const unhealthySlo = overview?.sloStatus.filter((item) => item.status !== "HEALTHY") ?? [];
  const openIncidents = incidents.filter((item) => !["RESOLVED", "CLOSED"].includes(item.status));
  const productionApps = overview?.operations.applications.filter((item) => item.environment === "production" && item.status === "ACTIVE").length ?? 0;
  const answeredRate = snapshot.operations.requestsTotal
    ? Math.round(snapshot.operations.answeredTotal / snapshot.operations.requestsTotal * 100)
    : 0;

  return <div className="v2-command">
    <section className="v2-command-bar">
      <div><span className={`v2-system-dot ${snapshot.posture.overallStatus === "HEALTHY" ? "is-live" : "is-degraded"}`} /><div><strong>{snapshot.deployment.profile === "local-demo" ? "Local operations environment" : "Production operations environment"}</strong><small>{overview?.aiFactoryStack.targetProfile ?? "Discovering topology"} · {overview?.aiFactoryStack.orchestrationMode ?? "Unknown orchestration"}</small></div></div>
      <div className="v2-command-bar__controls"><button className={autoRefresh ? "is-active" : ""} onClick={() => setAutoRefresh((value) => !value)}><Radio size={13} />Auto 30s</button><span>Updated {formatTime(lastRefresh)}</span><button aria-label="Refresh command center" onClick={() => void load()}><RefreshCw className={loading ? "is-spinning" : ""} size={14} /></button></div>
    </section>

    {degradedSources.length ? <div className="v2-source-warning"><AlertTriangle size={15} /><span>Partial live view: {degradedSources.join(", ")} source{degradedSources.length > 1 ? "s are" : " is"} unavailable. Available panels remain current.</span></div> : null}

    <section className="v2-command-hero">
      <div><span>AI OPERATIONS COMMAND</span><h2>Run, protect and observe every AI workload.</h2><p>One control plane for runtime infrastructure, model delivery, security controls and production telemetry.</p></div>
      <div className="v2-command-actions"><button onClick={() => onNavigate("models")}><Rocket size={15} />Provision model</button><button onClick={() => onNavigate("controls")}><ShieldAlert size={15} />Deploy control</button><button onClick={() => onNavigate("assistant")}><Zap size={15} />Ask operations</button></div>
    </section>

    <section className="v2-live-metrics">
      <article><div><Layers3 size={16} /><span>AI fabric</span></div><strong>{readyComponents}<small> / {components.length}</small></strong><p>components ready</p><i className={readyComponents === components.length && components.length ? "is-good" : "is-warn"} /></article>
      <article><div><Boxes size={16} /><span>Model fleet</span></div><strong>{models.filter((item) => item.status === "APPROVED").length}<small> / {models.length}</small></strong><p>approved models</p><i className="is-good" /></article>
      <article><div><Activity size={16} /><span>Request success</span></div><strong>{answeredRate}<small>%</small></strong><p>{formatNumber(snapshot.operations.requestsTotal)} governed requests</p><i className={answeredRate >= 95 || !snapshot.operations.requestsTotal ? "is-good" : "is-warn"} /></article>
      <article><div><Cpu size={16} /><span>GPU runtime</span></div><strong>{formatNumber(effectiveGpu(analytics))}<small>s</small></strong><p>{analytics?.measurement.gpu ?? "unavailable"} · last 24h</p><i className={analytics?.measurement.gpu === "reported" ? "is-good" : "is-warn"} /></article>
      <article><div><ShieldAlert size={16} /><span>Active signals</span></div><strong>{snapshot.posture.activeAlerts.length + openIncidents.length}</strong><p>{openIncidents.length} incidents · {snapshot.posture.activeAlerts.length} alerts</p><i className={snapshot.posture.activeAlerts.length || openIncidents.length ? "is-bad" : "is-good"} /></article>
      <article><div><Gauge size={16} /><span>SLO health</span></div><strong>{(overview?.sloStatus.length ?? 0) - unhealthySlo.length}<small> / {overview?.sloStatus.length ?? 0}</small></strong><p>{unhealthySlo.length} objectives need attention</p><i className={unhealthySlo.length ? "is-warn" : "is-good"} /></article>
    </section>

    <div className="v2-command-grid">
      <section className="v2-ops-panel v2-ops-panel--wide"><PanelTitle icon={<Server size={16} />} title="AI infrastructure fabric" detail="Runtime inventory and orchestration state" action={<button onClick={() => onNavigate("runtime")}>Open infrastructure <ArrowUpRight size={13} /></button>} /><div className="v2-fabric-grid">{components.map((item) => <article key={item.id}><div className="v2-fabric-icon"><Cpu size={16} /></div><div><strong>{item.name}</strong><span>{item.provider} · {item.managedBy}</span><small>{item.category.replaceAll("_", " ")} {item.version ? `· ${item.version}` : ""}</small></div><div><em className={statusClass(item.status)}>{item.status}</em><em className={statusClass(item.runtimeStatus)}>{item.runtimeStatus}</em></div></article>)}</div>{!components.length ? <EmptyLine text="No infrastructure components discovered." /> : null}</section>

      <section className="v2-ops-panel"><PanelTitle icon={<ShieldAlert size={16} />} title="Threats and incidents" detail="Signals requiring operator action" action={<button onClick={() => onNavigate("threats")}>Open triage <ArrowUpRight size={13} /></button>} /><div className="v2-signal-list">{snapshot.posture.activeAlerts.map((alert) => <article key={alert.id}><span className={statusClass(alert.severity)}><AlertTriangle size={13} /></span><div><strong>{alert.summary}</strong><small>CONTROL PLANE · {alert.severity}</small></div></article>)}{openIncidents.slice(0, 4).map((incident) => <article key={incident.incidentId}><span className={statusClass(incident.severity)}><ShieldAlert size={13} /></span><div><strong>{incident.title}</strong><small>{incident.status} · {incident.assignedTeam ?? "Unassigned"}</small></div></article>)}{!snapshot.posture.activeAlerts.length && !openIncidents.length ? <EmptyLine text="No active threat or incident signals." /> : null}</div></section>

      <section className="v2-ops-panel"><PanelTitle icon={<Gauge size={16} />} title="Service objectives" detail={`Registry snapshot · ${snapshot.deployment.profile}`} /><div className="v2-slo-list">{overview?.sloStatus.map((slo) => <article key={slo.id}><div><strong>{slo.service}</strong><span>{slo.objective}</span></div><div><b>{slo.current}</b><small>target {slo.target}</small></div><em className={statusClass(slo.status)}>{slo.status}</em></article>)}{!overview?.sloStatus.length ? <EmptyLine text="No SLO registry connected." /> : null}</div></section>

      <section className="v2-ops-panel v2-ops-panel--wide"><PanelTitle icon={<Boxes size={16} />} title="Model workloads" detail="Approved catalog and runtime placement" action={<button onClick={() => onNavigate("models")}>Manage fleet <ArrowUpRight size={13} /></button>} /><div className="v2-workload-table"><div className="v2-workload-table__head"><span>Workload</span><span>Runtime</span><span>Parallelism</span><span>Clearance</span><span>State</span></div>{models.map((model) => <article key={model.id}><div><span className="v2-workload-avatar">AI</span><span><strong>{model.displayName}</strong><small>{model.id}</small></span></div><code>{model.runtimeTarget}</code><span>{model.tensorParallelSize} TP / {model.pipelineParallelSize} PP</span><span>{model.minClearance}</span><em className={statusClass(model.status)}>{model.status}</em></article>)}</div></section>

      <section className="v2-ops-panel"><PanelTitle icon={<Activity size={16} />} title="Live telemetry" detail={`Adapter export pipeline · ${snapshot.deployment.profile}`} action={<button onClick={() => onNavigate("operations")}>Explore telemetry <ArrowUpRight size={13} /></button>} /><div className="v2-telemetry-summary"><div><span>Spans / sec</span><strong>{formatNumber(observability?.stats.throughput.spansPerSecond ?? 0)}</strong></div><div><span>Metrics / sec</span><strong>{formatNumber(observability?.stats.throughput.metricsPerSecond ?? 0)}</strong></div><div><span>Export failures</span><strong>{formatNumber(observability?.stats.throughput.failuresLast1h ?? 0)}</strong></div><div><span>Exporters</span><strong>{observability?.stats.exporters.active ?? 0}/{observability?.stats.exporters.total ?? 0}</strong></div></div><div className="v2-trace-list">{traces.slice(0, 5).map((trace) => <article key={trace.traceId}><span className={statusClass(trace.status)}><CircleDot size={12} /></span><div><strong>{trace.rootSpanName}</strong><small>{trace.serviceName} · {trace.spanCount} spans</small></div><code>{trace.durationMs}ms</code></article>)}</div></section>

      <section className="v2-ops-panel"><PanelTitle icon={<Workflow size={16} />} title="Recent changes" detail="Latest control-plane operations" /><div className="v2-change-feed">{[...(overview?.operations.operationEvents ?? [])].reverse().slice(0, 6).map((event) => <article key={event.id}><span><CheckCircle2 size={12} /></span><div><strong>{event.action.replaceAll("_", " ")}</strong><small>{event.actorId} · {event.targetType}</small></div><time>{formatTime(event.createdAt)}</time></article>)}</div></section>
    </div>

    <section className="v2-runtime-strip"><div><Network size={15} /><span><strong>{productionApps}</strong> production applications</span></div><div><Timer size={15} /><span><strong>{snapshot.performance.slowestStage?.durationMs ?? 0}ms</strong> slowest stage · {snapshot.performance.slowestStage?.name ?? "no traffic"}</span></div><div><Zap size={15} /><span><strong>{formatNumber(effectiveTokens(analytics))}</strong> {analytics?.measurement.tokens ?? "unavailable"} tokens · 24h</span></div><div><Radio size={15} /><span><strong>{observability?.stats.exporters.active ?? 0}</strong> telemetry exporters active</span></div></section>
  </div>;
}

export function ThreatOperationsView({ accessToken, snapshot, onNavigate }: CommandProps) {
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [analytics, setAnalytics] = useState<ControlPlaneAnalyticsResponse | null>(null);
  const [incidents, setIncidents] = useState<PlatformIncident[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const [overviewResult, analyticsResult, incidentResult] = await Promise.allSettled([
      fetchLiveAdminOverview(accessToken),
      fetchControlPlaneAnalytics({ range: "30d", bucket: "day", groupBy: "user" }, accessToken),
      fetchLiveIncidents(accessToken)
    ]);
    if (overviewResult.status === "fulfilled") setOverview(overviewResult.value);
    if (analyticsResult.status === "fulfilled") setAnalytics(analyticsResult.value);
    if (incidentResult.status === "fulfilled") setIncidents(incidentResult.value);
    setLoading(false);
  }, [accessToken]);
  useEffect(() => { void load(); }, [load]);

  const signals = useMemo(() => [
    ...snapshot.posture.activeAlerts.map((item) => ({ id: item.id, severity: item.severity, source: "Control plane", title: item.summary, status: "OPEN", target: "Platform" })),
    ...incidents.map((item) => ({ id: item.incidentId, severity: item.severity, source: "Incident manager", title: item.title, status: item.status, target: item.impactedServices.join(", ") || "Platform" })),
    ...(analytics?.recentIncidents ?? []).map((item) => ({ id: item.id, severity: item.kind === "policy" ? "HIGH" : "MEDIUM", source: item.kind === "policy" ? "Policy engine" : "Guardrail engine", title: item.summary, status: item.outcome, target: `${item.userId} · ${item.department}` }))
  ], [analytics, incidents, snapshot.posture.activeAlerts]);
  const enabledGuardrails = overview?.operations.guardrails.filter((item) => item.status === "ENABLED").length ?? 0;

  return <div className="v2-command"><section className="v2-command-bar"><div><ShieldAlert size={16} /><div><strong>AI threat operations</strong><small>Runtime, identity, policy and model security signals</small></div></div><div className="v2-command-bar__controls"><span>{signals.length} signals in current scope</span><button aria-label="Refresh threat operations" onClick={() => void load()}><RefreshCw className={loading ? "is-spinning" : ""} size={14} /></button></div></section><section className="v2-live-metrics"><article><div><ShieldAlert size={16} /><span>Open signals</span></div><strong>{signals.length}</strong><p>Across all protection engines</p><i className={signals.length ? "is-bad" : "is-good"} /></article><article><div><AlertTriangle size={16} /><span>Policy violations</span></div><strong>{analytics?.totals.policyViolations ?? 0}</strong><p>Denied decisions · 30d</p><i className={analytics?.totals.policyViolations ? "is-warn" : "is-good"} /></article><article><div><Zap size={16} /><span>Guardrail blocks</span></div><strong>{analytics?.totals.guardrailInterventions ?? 0}</strong><p>Non-allow actions · 30d</p><i className={analytics?.totals.guardrailInterventions ? "is-warn" : "is-good"} /></article><article><div><Layers3 size={16} /><span>Protection controls</span></div><strong>{enabledGuardrails}</strong><p>{overview?.operations.guardrails.length ?? 0} guardrails provisioned</p><i className={enabledGuardrails ? "is-good" : "is-warn"} /></article></section><div className="v2-command-grid"><section className="v2-ops-panel v2-ops-panel--wide"><PanelTitle icon={<Radio size={16} />} title="Detection and response queue" detail="Prioritized signals with traceable sources" action={<button onClick={() => onNavigate("controls")}>Manage protections <ArrowUpRight size={13} /></button>} /><div className="v2-detection-table"><div className="v2-detection-table__head"><span>Severity</span><span>Signal</span><span>Source</span><span>Target</span><span>Status</span></div>{signals.slice(0, 100).map((signal) => <article key={signal.id}><em className={statusClass(signal.severity)}>{signal.severity}</em><div><strong>{signal.title}</strong><code>{signal.id}</code></div><span>{signal.source}</span><span>{signal.target}</span><em className={statusClass(signal.status)}>{signal.status}</em></article>)}{!signals.length ? <EmptyLine text="No active detections in the selected scope." /> : null}</div></section><section className="v2-ops-panel"><PanelTitle icon={<ShieldAlert size={16} />} title="Protection coverage" detail="Controls presently attached to the platform" /><div className="v2-protection-list"><div><span>Runtime guardrails</span><strong>{enabledGuardrails}/{overview?.operations.guardrails.length ?? 0}</strong></div><div><span>Workload identity</span><strong>{snapshot.serviceTrust.workloadIdentityMode}</strong></div><div><span>Policy runtime</span><strong>{snapshot.integrations.policyEngineMode}</strong></div><div><span>Audit integrity</span><strong>{snapshot.posture.auditIntegrityVerified ? "VERIFIED" : "UNVERIFIED"}</strong></div><div><span>Secure bootstrap</span><strong>{snapshot.posture.secureBootstrap ? "ENFORCED" : "DISABLED"}</strong></div></div></section></div></div>;
}

function PanelTitle({ icon, title, detail, action }: { icon: React.ReactNode; title: string; detail: string; action?: React.ReactNode }) {
  return <header className="v2-panel-titlebar"><div><span>{icon}</span><div><strong>{title}</strong><small>{detail}</small></div></div>{action}</header>;
}

function EmptyLine({ text }: { text: string }) {
  return <div className="v2-command-empty">{text}</div>;
}
