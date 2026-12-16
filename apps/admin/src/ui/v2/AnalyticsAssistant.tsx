import {
  BarChart3,
  Bot,
  Check,
  Cpu,
  LoaderCircle,
  MessageSquareText,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import React, { useCallback, useEffect, useState } from "react";
import type {
  ControlPlaneAnalyticsQuery,
  ControlPlaneAnalyticsResponse,
  OperationsResponse
} from "@federis/contracts";

import {
  fetchControlPlaneAnalytics,
  fetchLiveAudit,
  fetchLiveOperations,
  fetchLivePolicies,
  mutateLiveGuardrail,
  provisionLiveGuardrail,
  provisionLivePolicy,
  type LifecyclePolicy
} from "./live-api.js";

type CoreViewProps = {
  accessToken: string | undefined;
  actorId: string;
};

const formatNumber = (value: number): string => value.toLocaleString("en-IN", { maximumFractionDigits: 1 });
const formatTime = (value: string): string => new Intl.DateTimeFormat("en-IN", {
  day: "2-digit",
  month: "short",
  ...(value.includes("T") ? { hour: "2-digit", minute: "2-digit" } : {}),
  timeZone: "Asia/Kolkata"
}).format(new Date(value));

const effectiveTokens = (value: { reportedTokens: number; estimatedTokens: number }) =>
  value.reportedTokens || value.estimatedTokens;
const effectiveGpu = (value: { reportedGpuSeconds: number; estimatedGpuSeconds: number }) =>
  value.reportedGpuSeconds || value.estimatedGpuSeconds;

export function AnalyticsView({ accessToken }: CoreViewProps) {
  const [query, setQuery] = useState<ControlPlaneAnalyticsQuery>({ range: "30d", bucket: "day", groupBy: "department" });
  const [data, setData] = useState<ControlPlaneAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try { setData(await fetchControlPlaneAnalytics(query, accessToken)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Analytics could not be loaded."); }
    finally { setLoading(false); }
  }, [accessToken, query]);
  useEffect(() => { void load(); }, [load]);

  const maxTokens = Math.max(1, ...(data?.series.map(effectiveTokens) ?? [1]));
  const maxGpu = Math.max(0.001, ...(data?.series.map(effectiveGpu) ?? [0.001]));

  return <div className="v2-core-view">
    <div className="v2-ops-heading"><div><h2>Consumption and control analytics</h2><p>Time-series usage is reconstructed from the verified request audit chain. Measurement quality remains visible.</p></div><button className="v2-icon-button" aria-label="Refresh analytics" onClick={() => void load()}><RefreshCw className={loading ? "is-spinning" : ""} size={15} /></button></div>
    <div className="v2-analytics-filters">
      <label>Timescale<select value={query.range} onChange={(event) => setQuery({ ...query, range: event.target.value as ControlPlaneAnalyticsQuery["range"] })}><option value="24h">Last 24 hours</option><option value="7d">Last 7 days</option><option value="30d">Last 30 days</option><option value="90d">Last 90 days</option></select></label>
      <label>Bucket<select value={query.bucket} onChange={(event) => setQuery({ ...query, bucket: event.target.value as ControlPlaneAnalyticsQuery["bucket"] })}><option value="hour">Hourly</option><option value="day">Daily</option><option value="week">Weekly</option></select></label>
      <label>Breakdown<select value={query.groupBy} onChange={(event) => setQuery({ ...query, groupBy: event.target.value as ControlPlaneAnalyticsQuery["groupBy"] })}><option value="department">Department</option><option value="user">User</option></select></label>
      <div className="v2-measurement-badges"><span>Tokens: <strong>{data?.measurement.tokens ?? "unavailable"}</strong></span><span>GPU: <strong>{data?.measurement.gpu ?? "unavailable"}</strong></span></div>
    </div>
    {error ? <div className="v2-action-message is-error"><ShieldAlert size={16} /><span>{error}</span></div> : null}
    {loading && !data ? <div className="v2-loading"><LoaderCircle className="is-spinning" size={20} />Loading audited usage…</div> : null}
    {data ? <>
      <div className="v2-analytics-metrics">
        <article><span>Requests</span><strong>{formatNumber(data.totals.requests)}</strong><small>Audited requests in window</small></article>
        <article><span>Tokens</span><strong>{formatNumber(effectiveTokens(data.totals))}</strong><small>{data.measurement.tokens} consumption</small></article>
        <article><span>GPU seconds</span><strong>{formatNumber(effectiveGpu(data.totals))}</strong><small>{data.measurement.gpu} runtime consumption</small></article>
        <article className={data.totals.policyViolations ? "is-risk" : ""}><span>Policy violations</span><strong>{formatNumber(data.totals.policyViolations)}</strong><small>Denied policy decisions</small></article>
        <article className={data.totals.guardrailInterventions ? "is-risk" : ""}><span>Guardrail failures</span><strong>{formatNumber(data.totals.guardrailInterventions)}</strong><small>Non-allow decisions</small></article>
      </div>
      <section className="v2-analytics-panel">
        <div className="v2-panel-title"><div><BarChart3 size={17} /><span><strong>Usage over time</strong><small>Tokens and GPU-seconds use independent scales.</small></span></div><span>{formatTime(data.window.from)} – {formatTime(data.window.to)}</span></div>
        {data.series.length ? <div className="v2-timeseries" aria-label="Token and GPU usage over time">{data.series.map((point) => <div className="v2-timeseries__bucket" key={point.bucketStart} title={`${formatTime(point.bucketStart)}: ${effectiveTokens(point)} tokens, ${effectiveGpu(point).toFixed(2)} GPU-seconds`}><div className="v2-timeseries__bars"><i style={{ height: `${Math.max(3, effectiveTokens(point) / maxTokens * 100)}%` }} /><b style={{ height: `${Math.max(3, effectiveGpu(point) / maxGpu * 100)}%` }} /></div><span>{formatTime(point.bucketStart)}</span></div>)}</div> : <div className="v2-table-empty">No audited requests exist in this time window.</div>}
        <div className="v2-chart-legend"><span><i />Tokens</span><span><b />GPU seconds</span></div>
        <p className="v2-measurement-note">{data.measurement.note}</p>
      </section>
      <section><div className="v2-ops-heading"><div><h2>{query.groupBy === "department" ? "Department" : "User"} consumption</h2><p>Use this allocation view for showback, quotas and anomaly review.</p></div></div><div className="v2-table-wrap"><table className="v2-data-table"><thead><tr><th>{query.groupBy === "department" ? "Department" : "User"}</th><th>Requests</th><th>Tokens</th><th>GPU seconds</th><th>Policy violations</th><th>Guardrail failures</th></tr></thead><tbody>{data.breakdown.map((item) => <tr key={item.key}><td><strong>{item.label}</strong>{item.userId ? <code>{item.department}</code> : null}</td><td>{formatNumber(item.requests)}</td><td>{formatNumber(effectiveTokens(item))}</td><td>{formatNumber(effectiveGpu(item))}</td><td>{item.policyViolations}</td><td>{item.guardrailInterventions}</td></tr>)}</tbody></table>{!data.breakdown.length ? <div className="v2-table-empty">No consumption records are available.</div> : null}</div></section>
      <div className="v2-split-lists"><section><h3>Policy outcomes <span>{data.totals.policyViolations} violations</span></h3><div className="v2-outcome-list">{Object.entries(data.controlOutcomes.policy).map(([outcome, count]) => <div key={outcome}><span>{outcome}</span><strong>{count}</strong></div>)}{!Object.keys(data.controlOutcomes.policy).length ? <div className="v2-table-empty">No policy decisions in window.</div> : null}</div></section><section><h3>Guardrail outcomes <span>{data.totals.guardrailInterventions} failures</span></h3><div className="v2-outcome-list">{Object.entries(data.controlOutcomes.guardrail).map(([outcome, count]) => <div key={outcome}><span>{outcome}</span><strong>{count}</strong></div>)}{!Object.keys(data.controlOutcomes.guardrail).length ? <div className="v2-table-empty">No guardrail decisions in window.</div> : null}</div></section></div>
      <section><div className="v2-ops-heading"><div><h2>Recent policy and guardrail incidents</h2><p>Each row links back to request and trace identifiers in the append-only audit chain.</p></div></div><div className="v2-table-wrap"><table className="v2-data-table"><thead><tr><th>Occurred</th><th>Control</th><th>Outcome</th><th>User / department</th><th>Request / trace</th><th>Summary</th></tr></thead><tbody>{data.recentIncidents.map((item) => <tr key={item.id}><td>{formatTime(item.occurredAt)}</td><td>{item.kind}</td><td><span className="v2-table-status is-disabled">{item.outcome}</span></td><td><strong>{item.userId}</strong><code>{item.department}</code></td><td><code>{item.requestId}</code><code>{item.traceId}</code></td><td>{item.summary}</td></tr>)}</tbody></table>{!data.recentIncidents.length ? <div className="v2-table-empty">No policy violations or guardrail failures in this window.</div> : null}</div></section>
    </> : null}
  </div>;
}

type Proposal =
  | { kind: "guardrail-create"; title: string; name: string; type: string; action: "BLOCK" | "MASK" | "REFUSE" | "REVIEW" }
  | { kind: "guardrail-toggle"; title: string; guardrailId: string; status: "ENABLED" | "DISABLED" }
  | { kind: "policy-create"; title: string; name: string; type: LifecyclePolicy["type"] };

type ChatMessage = { id: string; role: "operator" | "assistant"; text: string; proposal?: Proposal };

const proposedName = (message: string, fallback: string): string => {
  const quoted = message.match(/["']([^"']+)["']/u)?.[1];
  if (quoted) return quoted.trim();
  const named = message.match(/(?:named|called)\s+(.+?)(?:\s+(?:for|with|that|to)\b|[.!?]|$)/iu)?.[1];
  return named?.trim() || fallback;
};

const summarizeTop = (analytics: ControlPlaneAnalyticsResponse): string => {
  const top = analytics.breakdown[0];
  if (!top) return "No audited consumption records exist in the selected 30-day window.";
  return `${top.label} is the highest consumer with ${formatNumber(effectiveTokens(top))} ${analytics.measurement.tokens} tokens and ${formatNumber(effectiveGpu(top))} ${analytics.measurement.gpu} GPU-seconds across ${top.requests} requests.`;
};

export function ControlAssistantView({ accessToken, actorId }: CoreViewProps) {
  const [operations, setOperations] = useState<OperationsResponse | null>(null);
  const [policies, setPolicies] = useState<LifecyclePolicy[]>([]);
  const [analytics, setAnalytics] = useState<ControlPlaneAnalyticsResponse | null>(null);
  const [auditSummary, setAuditSummary] = useState<{ count: number; head: string; recent: string[] }>({ count: 0, head: "Unavailable", recent: [] });
  const [messages, setMessages] = useState<ChatMessage[]>([{ id: "welcome", role: "assistant", text: "I can query audited usage, logs, policies and guardrails. I can also prepare configuration changes, but I will not execute a mutation without your explicit confirmation." }]);
  const [input, setInput] = useState("");
  const [busyMessageId, setBusyMessageId] = useState<string | null>(null);

  const loadContext = useCallback(async () => {
    const [ops, lifecycle, usage, audit] = await Promise.all([
      fetchLiveOperations(accessToken),
      fetchLivePolicies(accessToken),
      fetchControlPlaneAnalytics({ range: "30d", bucket: "day", groupBy: "department" }, accessToken),
      fetchLiveAudit({}, accessToken)
    ]);
    setOperations(ops); setPolicies(lifecycle.policies); setAnalytics(usage);
    setAuditSummary({ count: audit.verification.eventCount, head: audit.verification.chainHeadHash, recent: audit.events.slice(-5).reverse().map((event) => `${event.type}: ${event.summary}`) });
  }, [accessToken]);
  useEffect(() => { void loadContext().catch(() => undefined); }, [loadContext]);

  const respond = (raw: string): ChatMessage => {
    const message = raw.toLowerCase();
    const id = crypto.randomUUID();
    if (/\b(create|add|provision)\b.*\bguardrail\b/u.test(message)) {
      const name = proposedName(raw, "Assistant proposed guardrail");
      const type = /prompt|jailbreak/u.test(message) ? "PROMPT_ATTACK" : /pii|personal|account/u.test(message) ? "PII_DETECTOR" : "CONTENT_FILTER";
      const action = /mask|redact/u.test(message) ? "MASK" as const : /review|approval/u.test(message) ? "REVIEW" as const : "BLOCK" as const;
      return { id, role: "assistant", text: `I prepared a ${type.replaceAll("_", " ").toLowerCase()} guardrail named “${name}”. Review the exact mutation below.`, proposal: { kind: "guardrail-create", title: "Create enabled runtime guardrail", name, type, action } };
    }
    if (/\b(disable|enable)\b.*\bguardrail\b/u.test(message)) {
      const requestedStatus = /\benable\b/u.test(message) ? "ENABLED" as const : "DISABLED" as const;
      const match = operations?.operations.guardrails.find((item) => message.includes(item.id.toLowerCase()) || message.includes(item.name.toLowerCase()));
      return match ? { id, role: "assistant", text: `I found ${match.name}. This change will set it to ${requestedStatus}.`, proposal: { kind: "guardrail-toggle", title: `${requestedStatus === "ENABLED" ? "Enable" : "Disable"} ${match.name}`, guardrailId: match.id, status: requestedStatus } } : { id, role: "assistant", text: "I could not identify a unique guardrail. Include its exact name or ID; no change was made." };
    }
    if (/\b(create|add|draft)\b.*\bpolicy\b/u.test(message)) {
      const name = proposedName(raw, "Assistant proposed policy");
      const type: LifecyclePolicy["type"] = /sovereign|residen/u.test(message) ? "DATA_SOVEREIGNTY" : /retention|archive/u.test(message) ? "RETENTION" : /model/u.test(message) ? "MODEL_GOVERNANCE" : "ACCESS_CONTROL";
      return { id, role: "assistant", text: `I prepared a ${type.replaceAll("_", " ").toLowerCase()} policy draft named “${name}”. It will remain DRAFT and cannot self-approve.`, proposal: { kind: "policy-create", title: "Create lifecycle policy draft", name, type } };
    }
    if (/token|gpu|consumption|usage|department|cost/u.test(message)) return { id, role: "assistant", text: analytics ? `${summarizeTop(analytics)} Across all departments: ${formatNumber(effectiveTokens(analytics.totals))} tokens, ${formatNumber(effectiveGpu(analytics.totals))} GPU-seconds and ${analytics.totals.requests} requests. Measurement quality is tokens=${analytics.measurement.tokens}, GPU=${analytics.measurement.gpu}.` : "Usage analytics are not available right now." };
    if (/violation|denial|policy failure/u.test(message)) return { id, role: "assistant", text: analytics ? `The last 30 days contain ${analytics.totals.policyViolations} denied policy decisions. Outcomes: ${Object.entries(analytics.controlOutcomes.policy).map(([key, value]) => `${key}=${value}`).join(", ") || "none"}.` : "Policy analytics are not available right now." };
    if (/guardrail|failure|intervention/u.test(message)) return { id, role: "assistant", text: analytics ? `The last 30 days contain ${analytics.totals.guardrailInterventions} non-allow guardrail decisions. Runtime guardrails provisioned: ${operations?.operations.guardrails.length ?? 0}. Outcomes: ${Object.entries(analytics.controlOutcomes.guardrail).map(([key, value]) => `${key}=${value}`).join(", ") || "none"}.` : "Guardrail analytics are not available right now." };
    if (/polic/u.test(message)) return { id, role: "assistant", text: `${policies.length} lifecycle policies are visible: ${policies.map((policy) => `${policy.name} (${policy.currentStatus})`).join("; ") || "none"}.` };
    if (/log|audit|trace/u.test(message)) return { id, role: "assistant", text: `The request audit contains ${auditSummary.count} events; chain head ${auditSummary.head.slice(0, 16)}…. Recent events: ${auditSummary.recent.join("; ") || "none"}.` };
    return { id, role: "assistant", text: "I did not map that request to an authorized control-plane intent. Try asking about token/GPU usage, policy violations, guardrail failures, audit logs, policies, or ask me to prepare a guardrail or policy draft." };
  };

  const send = (event: React.FormEvent) => {
    event.preventDefault(); const value = input.trim(); if (!value) return;
    setMessages((current) => [...current, { id: crypto.randomUUID(), role: "operator", text: value }, respond(value)]); setInput("");
  };

  const execute = async (proposal: Proposal, messageId: string) => {
    setBusyMessageId(messageId);
    try {
      if (proposal.kind === "guardrail-create") {
        const next = await provisionLiveGuardrail({ actorId, reason: "Explicitly confirmed in Control Assistant.", name: proposal.name, stage: "PRE", type: proposal.type, status: "ENABLED", description: `Created through governed assistant by ${actorId}.`, enforcementAction: proposal.action, severity: "HIGH", safeguardCategories: proposal.type === "PII_DETECTOR" ? ["SENSITIVE_INFORMATION"] : proposal.type === "PROMPT_ATTACK" ? ["PROMPT_ATTACK"] : ["CONTENT_FILTER"], thresholds: {}, deniedTopics: [], blockedTerms: [], sensitiveInfoTypes: proposal.type === "PII_DETECTOR" ? ["ACCOUNT", "AADHAAR", "PAN", "API_KEY"] : [], groundingRequired: false, automatedReasoningRequired: false, promptAttackDetection: proposal.type === "PROMPT_ATTACK", tokenizationEnabled: proposal.action === "MASK", scope: { tenantIds: [], workspaceIds: [], modelIds: [], regions: [] }, tags: ["assistant-provisioned"] }, accessToken);
        setOperations(next);
      } else if (proposal.kind === "guardrail-toggle") {
        const next = await mutateLiveGuardrail(proposal.guardrailId, { actorId, reason: "Explicitly confirmed in Control Assistant.", action: "toggle_status", status: proposal.status }, accessToken);
        setOperations(next);
      } else {
        const next = await provisionLivePolicy({ name: proposal.name, type: proposal.type, description: `Policy draft prepared through governed assistant by ${actorId}.`, owner: actorId, tenant: "platform", content: { enforcement: "deny", source: "control-assistant" }, tags: ["assistant-provisioned"] }, accessToken);
        setPolicies((current) => [next.policy, ...current]);
      }
      setMessages((current) => [...current, { id: crypto.randomUUID(), role: "assistant", text: `Change completed: ${proposal.title}. The existing API authorization and audit path enforced the mutation.` }]);
      await loadContext();
    } catch (cause) {
      setMessages((current) => [...current, { id: crypto.randomUUID(), role: "assistant", text: `Change failed closed: ${cause instanceof Error ? cause.message : "unknown control-plane error"}` }]);
    } finally { setBusyMessageId(null); }
  };

  const suggestions = ["Which department used the most tokens?", "Show policy violations", "Summarize guardrail failures", "List policies", "Show recent audit logs"];
  return <div className="v2-core-view"><div className="v2-assistant-heading"><div><span><Bot size={21} /></span><div><h2>Control Assistant</h2><p>Deterministic, sovereign and permission-bound. System data is not sent to an external LLM.</p></div></div><div><ShieldAlert size={14} />Mutations require explicit confirmation</div></div><div className="v2-assistant-layout"><section className="v2-chat"><div className="v2-chat__messages" aria-live="polite">{messages.map((message) => <article className={`is-${message.role}`} key={message.id}><div className="v2-chat__avatar">{message.role === "assistant" ? <Sparkles size={14} /> : actorId.slice(0, 1).toUpperCase()}</div><div><span>{message.role === "assistant" ? "Federis Control Assistant" : actorId}</span><p>{message.text}</p>{message.proposal ? <div className="v2-change-proposal"><div><strong>{message.proposal.title}</strong><code>{JSON.stringify(message.proposal, null, 2)}</code></div><button disabled={busyMessageId === message.id} onClick={() => void execute(message.proposal!, message.id)}>{busyMessageId === message.id ? <LoaderCircle className="is-spinning" size={14} /> : <Check size={14} />}Confirm and execute</button></div> : null}</div></article>)}</div><div className="v2-chat__suggestions">{suggestions.map((suggestion) => <button key={suggestion} onClick={() => setInput(suggestion)}>{suggestion}</button>)}</div><form className="v2-chat__composer" onSubmit={send}><MessageSquareText size={17} /><textarea aria-label="Ask the Control Assistant" value={input} onChange={(event) => setInput(event.target.value)} placeholder="Ask about usage, logs, policies or guardrails…" /><button aria-label="Send message" type="submit"><Send size={16} /></button></form></section><aside className="v2-assistant-context"><h3>Live context</h3><div><Cpu size={15} /><span><strong>{formatNumber(analytics ? effectiveGpu(analytics.totals) : 0)}</strong><small>GPU seconds · 30d</small></span></div><div><BarChart3 size={15} /><span><strong>{formatNumber(analytics ? effectiveTokens(analytics.totals) : 0)}</strong><small>Tokens · 30d</small></span></div><div><ShieldAlert size={15} /><span><strong>{analytics?.totals.policyViolations ?? 0} / {analytics?.totals.guardrailInterventions ?? 0}</strong><small>Policy / guardrail incidents</small></span></div><div><Bot size={15} /><span><strong>{policies.length} / {operations?.operations.guardrails.length ?? 0}</strong><small>Policies / guardrails</small></span></div><p>Answers come from authorized Federis APIs and the current browser session. Configuration proposals pass through the same server-side RBAC and operation-event controls as the dedicated forms.</p></aside></div></div>;
}
