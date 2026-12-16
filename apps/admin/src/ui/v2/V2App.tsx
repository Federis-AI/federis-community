import {
  Activity,
  AlertTriangle,
  Boxes,
  BarChart3,
  Bot,
  BrainCircuit,
  Check,
  ChevronRight,
  CircleOff,
  Code2,
  Database,
  Gauge,
  KeyRound,
  LockKeyhole,
  LogOut,
  Network,
  RefreshCw,
  Route,
  ScrollText,
  ServerCog,
  ShieldCheck,
  ShieldPlus,
  ShieldX,
  TriangleAlert,
  Users
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { ControlCenterSnapshot } from "@federis/contracts";

import {
  beginKeycloakLogin,
  completeKeycloakLogin,
  isKeycloakAuthConfigured,
  loginWithCredentials,
  ensureFreshAccessToken,
  refreshSessionAuthorization,
  restoreAuthSession,
  signOutFederisSession,
  type AuthSession
} from "../../lib/auth.js";
import { fetchLiveControlCenter } from "./live-api.js";
import {
  ApiAccessView,
  AuditLogView,
  ControlsView,
  ModelsView,
  UsersView
} from "./CoreOperations.js";
import { AnalyticsView, ControlAssistantView } from "./AnalyticsAssistant.js";
import { CommandCenterView, ThreatOperationsView } from "./OperationsCommand.js";
import "./v2.css";

type ViewId =
  | "command"
  | "posture"
  | "threats"
  | "runtime"
  | "models"
  | "users"
  | "controls"
  | "api-access"
  | "audit-log"
  | "analytics"
  | "assistant"
  | "sovereignty"
  | "operations";

type Tone = "good" | "warn" | "bad" | "neutral";

type Gate = {
  id: string;
  label: string;
  description: string;
  passed: boolean;
};

const navigation: Array<{
  id: ViewId;
  group: "OPERATE" | "PROTECT" | "OBSERVE" | "MANAGE";
  label: string;
  description: string;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: "command", group: "OPERATE", label: "Command center", description: "Run the AI production estate", icon: Gauge },
  { id: "runtime", group: "OPERATE", label: "AI infrastructure", description: "Clusters, runtimes and egress", icon: Route },
  { id: "models", group: "OPERATE", label: "Models & deployments", description: "Provision governed workloads", icon: BrainCircuit },
  { id: "threats", group: "PROTECT", label: "Threats & incidents", description: "Detect, investigate and respond", icon: ShieldX },
  { id: "controls", group: "PROTECT", label: "Policies & guardrails", description: "Deploy runtime protections", icon: ShieldPlus },
  { id: "analytics", group: "OBSERVE", label: "Usage & performance", description: "Tokens, GPU and controls", icon: BarChart3 },
  { id: "operations", group: "OBSERVE", label: "Telemetry explorer", description: "Metrics, traces and logs", icon: Activity },
  { id: "users", group: "MANAGE", label: "Users & access", description: "Provision and suspend operators", icon: Users },
  { id: "api-access", group: "MANAGE", label: "API access", description: "OpenAI compatibility and keys", icon: Code2 },
  { id: "assistant", group: "MANAGE", label: "Control assistant", description: "Query and configure safely", icon: Bot },
  { id: "posture", group: "MANAGE", label: "Trust & compliance", description: "Admission gates and readiness", icon: ShieldCheck },
  { id: "audit-log", group: "MANAGE", label: "Audit & evidence", description: "Search and export records", icon: ScrollText },
  { id: "sovereignty", group: "MANAGE", label: "Data boundaries", description: "Placement and sovereignty", icon: Network }
];

const viewCopy: Record<ViewId, { eyebrow: string; title: string; summary: string }> = {
  command: {
    eyebrow: "AI operations command",
    title: "Production command center",
    summary: "Operate infrastructure, model workloads, security controls and telemetry from one live control plane."
  },
  posture: {
    eyebrow: "Assurance and readiness",
    title: "Trust and compliance",
    summary: "A fail-closed view of the controls that must be proven before regulated workloads are admitted."
  },
  threats: {
    eyebrow: "AI detection and response",
    title: "Threats and incidents",
    summary: "Prioritize runtime, identity, policy and guardrail signals and preserve the investigation chain."
  },
  runtime: {
    eyebrow: "Inference control",
    title: "Runtime and egress",
    summary: "Only provider state reported by the live control-plane API. Unknown and degraded lanes remain visible."
  },
  models: {
    eyebrow: "Model risk control",
    title: "Models",
    summary: "Provision model candidates against approved runtime adapters and keep approval separate from registration."
  },
  users: {
    eyebrow: "Identity administration",
    title: "Users and access",
    summary: "Provision least-privilege operators, review access metadata and suspend accounts without deleting evidence."
  },
  controls: {
    eyebrow: "Runtime governance",
    title: "Policies and guardrails",
    summary: "Create enforceable guardrails and versioned policy drafts through live governance APIs."
  },
  "api-access": {
    eyebrow: "Developer interface",
    title: "OpenAI-compatible API",
    summary: "Expose governed models through standard OpenAI SDKs with scoped Federis credentials."
  },
  "audit-log": {
    eyebrow: "Evidence access",
    title: "Audit log",
    summary: "Search, correlate and export the live append-only event chain."
  },
  analytics: {
    eyebrow: "Audited consumption",
    title: "Usage and control analytics",
    summary: "Time-series token and GPU consumption by department or user, with policy and guardrail incident analysis."
  },
  assistant: {
    eyebrow: "Governed operations",
    title: "Control Assistant",
    summary: "Query control-plane evidence and prepare configuration changes without bypassing RBAC, confirmation or audit."
  },
  sovereignty: {
    eyebrow: "Observed placement",
    title: "Data boundaries",
    summary: "Deployment and regional observations only. Geography is never presented as regulatory approval."
  },
  operations: {
    eyebrow: "Live telemetry",
    title: "Operations",
    summary: "Current counters, alerts and observability integrations with source and freshness information."
  }
};

const formatNumber = (value: number): string => value.toLocaleString("en-IN");

const formatTimestamp = (value: string): string => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unavailable"
    : new Intl.DateTimeFormat("en-IN", {
        dateStyle: "medium",
        timeStyle: "medium",
        timeZone: "Asia/Kolkata"
      }).format(date);
};

const toneForStatus = (status: string): Tone => {
  const normalized = status.toUpperCase();
  if (["READY", "VERIFIED", "HEALTHY", "CONNECTED", "CLOSED"].includes(normalized)) return "good";
  if (["DEGRADED", "PARTIAL", "WARNING", "ATTENTION", "DEMO", "UNKNOWN"].includes(normalized)) return "warn";
  if (["FAILED", "BLOCKED", "CRITICAL", "UNAVAILABLE", "OPEN"].includes(normalized)) return "bad";
  return "neutral";
};

function StatusPill({ label, tone }: { label: string; tone: Tone }) {
  return <span className={`v2-pill v2-pill--${tone}`}>{label}</span>;
}

function EvidenceSource({ snapshot }: { snapshot: ControlCenterSnapshot }) {
  return (
    <div className="v2-source">
      <Database size={13} />
      <span>/api/control-center</span>
      <span aria-hidden="true">•</span>
      <span>{formatTimestamp(snapshot.generatedAt)} IST</span>
    </div>
  );
}

function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="v2-empty">
      <CircleOff size={20} />
      <div>
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
    </div>
  );
}

function MetricCard({ label, value, detail, tone = "neutral" }: {
  label: string;
  value: string;
  detail: string;
  tone?: Tone;
}) {
  return (
    <article className={`v2-metric v2-metric--${tone}`}>
      <span>{label}</span>
      <strong>{value}</strong>
      <p>{detail}</p>
    </article>
  );
}

function BooleanRow({ label, value, detail }: { label: string; value: boolean; detail: string }) {
  return (
    <div className="v2-check-row">
      <span className={`v2-check-icon ${value ? "is-pass" : "is-fail"}`}>
        {value ? <Check size={14} /> : <ShieldX size={14} />}
      </span>
      <div>
        <strong>{label}</strong>
        <p>{detail}</p>
      </div>
      <StatusPill label={value ? "Verified" : "Not verified"} tone={value ? "good" : "bad"} />
    </div>
  );
}

function Panel({ title, subtitle, children, className = "" }: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={`v2-panel ${className}`}>
      <div className="v2-panel__heading">
        <div>
          <h2>{title}</h2>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
      </div>
      {children}
    </section>
  );
}

function PostureView({ snapshot, gates }: { snapshot: ControlCenterSnapshot; gates: Gate[] }) {
  const passed = gates.filter((gate) => gate.passed).length;
  const ready = passed === gates.length;

  return (
    <>
      <section className={`v2-decision ${ready ? "is-ready" : "is-blocked"}`}>
        <div className="v2-decision__icon">{ready ? <ShieldCheck size={28} /> : <ShieldX size={28} />}</div>
        <div>
          <span>Production admission decision</span>
          <h2>{ready ? "Eligible for controlled production admission" : "Blocked for regulated production"}</h2>
          <p>{passed} of {gates.length} mandatory evidence gates are verified by the live runtime.</p>
        </div>
        <StatusPill label={snapshot.integrations.runtimeStatus} tone={toneForStatus(snapshot.integrations.runtimeStatus)} />
      </section>

      <div className="v2-metric-grid">
        <MetricCard label="Runtime status" value={snapshot.posture.overallStatus} detail="Control-plane health, not regulatory compliance" tone={toneForStatus(snapshot.posture.overallStatus)} />
        <MetricCard label="Evidence gates" value={`${passed}/${gates.length}`} detail="All gates must pass for admission" tone={ready ? "good" : "bad"} />
        <MetricCard label="Active alerts" value={formatNumber(snapshot.posture.activeAlerts.length)} detail="Reported by the live control center" tone={snapshot.posture.activeAlerts.length ? "warn" : "good"} />
        <MetricCard label="Deployment profile" value={snapshot.deployment.profile} detail={snapshot.deployment.privateNetworkOnly ? "Private-network restriction asserted" : "Private-network restriction not asserted"} tone={snapshot.deployment.profile === "local-demo" ? "warn" : "neutral"} />
      </div>

      <Panel title="Mandatory evidence gates" subtitle="A gate fails when its supporting runtime evidence is absent.">
        <div className="v2-gates">
          {gates.map((gate) => (
            <BooleanRow key={gate.id} label={gate.label} value={gate.passed} detail={gate.description} />
          ))}
        </div>
      </Panel>

      <Panel title="Active risks" subtitle="No severity is hidden or converted into a green aggregate score.">
        {snapshot.posture.activeAlerts.length ? (
          <div className="v2-alert-list">
            {snapshot.posture.activeAlerts.map((alert) => (
              <div className="v2-alert" key={alert.id}>
                <AlertTriangle size={17} />
                <div><strong>{alert.id.replaceAll("_", " ")}</strong><p>{alert.summary}</p></div>
                <StatusPill label={alert.severity} tone={toneForStatus(alert.severity)} />
              </div>
            ))}
          </div>
        ) : <EmptyState title="No active alerts" detail="The live API returned no current posture alerts." />}
      </Panel>
    </>
  );
}

function RuntimeView({ snapshot }: { snapshot: ControlCenterSnapshot }) {
  const nonProduction = (kind: string): boolean =>
    kind.toLowerCase().includes("mock") || kind.toLowerCase().includes("simulated");
  const blocked = snapshot.providers.filter(
    (provider) => provider.degraded || nonProduction(provider.kind)
  ).length;
  return (
    <>
      <div className="v2-metric-grid">
        <MetricCard label="Registered lanes" value={formatNumber(snapshot.providers.length)} detail="Provider adapters reported by runtime" />
        <MetricCard label="Blocked lanes" value={formatNumber(blocked)} detail="Degraded, unknown or non-production providers" tone={blocked ? "bad" : "good"} />
        <MetricCard label="Policy runtime" value={snapshot.integrations.policyEngineMode.toUpperCase()} detail={snapshot.integrations.externalPolicyRuntime ? "External policy runtime verified" : "External policy runtime not verified"} tone={snapshot.integrations.externalPolicyRuntime ? "good" : "warn"} />
        <MetricCard label="Secrets" value={snapshot.integrations.secretProviderMode.toUpperCase()} detail="Credential source reported by runtime" tone={snapshot.integrations.secretProviderMode === "mounted" ? "good" : "bad"} />
      </div>
      <Panel title="Provider lanes" subtitle="No provider is labelled verified unless the API reports a healthy state.">
        <div className="v2-card-grid">
          {snapshot.providers.map((provider) => {
            const demoLane = nonProduction(provider.kind);
            return (
              <article className="v2-provider" key={provider.id}>
                <div className="v2-provider__top">
                  <div className="v2-icon-box"><ServerCog size={18} /></div>
                  <StatusPill
                    label={demoLane ? "Non-production" : provider.degraded ? "Degraded" : provider.state}
                    tone={demoLane ? "warn" : provider.degraded ? "bad" : toneForStatus(provider.state)}
                  />
                </div>
                <h3>{provider.label}</h3>
                <p>{provider.kind.replaceAll("_", " ")}</p>
                <dl>
                  <div><dt>Timeout</dt><dd>{provider.resilience.timeoutMs} ms</dd></div>
                  <div><dt>Retries</dt><dd>{provider.resilience.retries}</dd></div>
                  <div><dt>Circuit threshold</dt><dd>{provider.resilience.circuitBreakerThreshold}</dd></div>
                </dl>
                <code>{provider.id}</code>
              </article>
            );
          })}
        </div>
      </Panel>
    </>
  );
}

function SovereigntyView({ snapshot }: { snapshot: ControlCenterSnapshot }) {
  return (
    <>
      <section className="v2-definition">
        <Network size={20} />
        <div><strong>Observed geography is not a compliance determination.</strong><p>Federis reports placement and policy evidence. Regulatory approval remains a bank governance decision.</p></div>
      </section>
      <div className="v2-metric-grid">
        <MetricCard label="Profile" value={snapshot.deployment.profile} detail="Runtime deployment profile" tone={snapshot.deployment.profile === "local-demo" ? "warn" : "neutral"} />
        <MetricCard label="Private network" value={snapshot.deployment.privateNetworkOnly ? "Asserted" : "Not asserted"} detail="Configuration evidence only" tone={snapshot.deployment.privateNetworkOnly ? "good" : "bad"} />
        <MetricCard label="Observed regions" value={formatNumber(snapshot.regionalCoverage.length)} detail="Regions represented in live coverage" />
        <MetricCard label="Sovereign-ready flag" value={snapshot.deployment.sovereignReady ? "True" : "False"} detail="Design readiness, not certification" tone={snapshot.deployment.sovereignReady ? "warn" : "neutral"} />
      </div>
      <Panel title="Observed regional coverage" subtitle="Counts are shown exactly as supplied by the control plane.">
        {snapshot.regionalCoverage.length ? (
          <div className="v2-region-grid">{snapshot.regionalCoverage.map((region) => <article key={region.region}><div className="v2-icon-box"><Boxes size={18} /></div><h3>{region.region}</h3><dl><div><dt>Documents</dt><dd>{formatNumber(region.documentCount)}</dd></div><div><dt>Operators</dt><dd>{formatNumber(region.operatorCount)}</dd></div></dl></article>)}</div>
        ) : <EmptyState title="No region observations" detail="The live API supplied no regional coverage records." />}
      </Panel>
    </>
  );
}

function OperationsView({ snapshot }: { snapshot: ControlCenterSnapshot }) {
  const operations = snapshot.operations;
  return (
    <>
      <div className="v2-metric-grid">
        <MetricCard label="Requests" value={formatNumber(operations.requestsTotal)} detail="Persisted audit-derived counter" />
        <MetricCard label="Answered" value={formatNumber(operations.answeredTotal)} detail="Allowed requests with answers" tone="good" />
        <MetricCard label="Denied" value={formatNumber(operations.deniedTotal)} detail="Stopped by admission policy" tone={operations.deniedTotal ? "warn" : "neutral"} />
        <MetricCard label="Refused" value={formatNumber(operations.refusedTotal)} detail="Stopped after generation controls" tone={operations.refusedTotal ? "warn" : "neutral"} />
        <MetricCard label="Guardrail actions" value={formatNumber(operations.guardrailInterventionsTotal)} detail="Persisted non-allow decisions" />
        <MetricCard label="Rate-limit rejects" value={formatNumber(operations.rateLimitRejectionsTotal)} detail="Requests rejected by quota controls" />
      </div>
      <div className="v2-two-col">
        <Panel title="Observability posture">
          <BooleanRow label="Trace search" value={snapshot.observability.traceSearchEnabled} detail="Trace investigation capability" />
          <BooleanRow label="Log search" value={snapshot.observability.logSearchEnabled} detail={snapshot.observability.logIndex ?? "No log index reported"} />
          <BooleanRow label="Metrics search" value={snapshot.observability.metricsSearchEnabled} detail="Metrics investigation capability" />
          <BooleanRow label="LLM trace export" value={snapshot.observability.llmTraceExportEnabled} detail={`Mode: ${snapshot.observability.mode}`} />
        </Panel>
        <Panel title="Correlation destinations" subtitle="External systems remain integrations, not embedded products.">
          {snapshot.observability.links.length ? <div className="v2-link-list">{snapshot.observability.links.map((link) => <a key={link.id} href={link.url} target="_blank" rel="noreferrer"><span><strong>{link.label}</strong><small>{link.query ?? link.kind}</small></span><ChevronRight size={16} /></a>)}</div> : <EmptyState title="No correlation links" detail="No external trace, log or metrics destinations were reported." />}
        </Panel>
      </div>
    </>
  );
}

function LoginScreen({ onAuthenticated }: { onAuthenticated: (session: AuthSession) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onAuthenticated(await loginWithCredentials(username, password));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Authentication failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="v2-login">
      <section className="v2-login__context">
        <a className="v2-brand" href="/ui/v2/"><span>F</span><div><strong>FEDERIS</strong><small>CONTROL PLANE V2</small></div></a>
        <div>
          <span className="v2-kicker">AI operations control plane</span>
          <h1>Run AI like critical infrastructure.</h1>
          <p>Provision models and runtimes, protect every inference path, and operate the entire AI estate with live telemetry.</p>
        </div>
        <ul><li><Check size={16} /> Seven decision-focused work areas</li><li><Check size={16} /> Fail-closed production gates</li><li><Check size={16} /> Source and freshness on every view</li></ul>
      </section>
      <section className="v2-login__form-wrap">
        <form className="v2-login__form" onSubmit={submit}>
          <div className="v2-icon-box v2-icon-box--large"><LockKeyhole size={22} /></div>
          <span className="v2-kicker">Authorized operators</span>
          <h2>Sign in to Federis</h2>
          <p>Authentication is enforced by the configured identity boundary.</p>
          {isKeycloakAuthConfigured() ? (
            <button className="v2-primary-button" type="button" onClick={() => void beginKeycloakLogin()}>Continue with identity provider</button>
          ) : (
            <>
              <label>Username<input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required /></label>
              <label>Password<input autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
              {error ? <div className="v2-form-error"><AlertTriangle size={15} />{error}</div> : null}
              <button className="v2-primary-button" type="submit" disabled={busy}>{busy ? "Authenticating…" : "Authenticate"}</button>
              <p className="v2-login__warning"><TriangleAlert size={14} />Local credentials are permitted only when the API is explicitly running in local-demo mode.</p>
            </>
          )}
        </form>
      </section>
    </main>
  );
}

export function V2App() {
  const [session, setSession] = useState<AuthSession>(() => restoreAuthSession());
  const [snapshot, setSnapshot] = useState<ControlCenterSnapshot | null>(null);
  const [activeView, setActiveView] = useState<ViewId>("command");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (currentSession: AuthSession) => {
    if (currentSession.status !== "authenticated") return;
    setLoading(true);
    setError(null);
    try {
      setSnapshot(await fetchLiveControlCenter(currentSession.accessToken));
    } catch (reason) {
      setSnapshot(null);
      setError(reason instanceof Error ? reason.message : "Unable to load live control-plane evidence.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    document.title = "Federis — Control Plane V2";
  }, []);

  useEffect(() => {
    let cancelled = false;
    completeKeycloakLogin()
      .then((completed) => {
        const current = completed ?? restoreAuthSession();
        if (!cancelled) setSession(current);
      })
      .catch((reason) => {
        if (!cancelled) setSession({ mode: "keycloak", status: "error", error: reason instanceof Error ? reason.message : "Sign-in failed." });
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (session.status !== "authenticated") return;
    let cancelled = false;
    refreshSessionAuthorization()
      .then((refreshed) => {
        if (!cancelled) {
          setSession(refreshed);
          void load(refreshed);
        }
      })
      .catch(() => { if (!cancelled) void load(session); });
    return () => { cancelled = true; };
  }, [load, session.accessToken, session.status]);

  useEffect(() => {
    if (session.status !== "authenticated") return;
    const refresh = () => {
      void ensureFreshAccessToken()
        .then((refreshed) => {
          if (refreshed.status === "authenticated" && refreshed.accessToken !== session.accessToken) {
            setSession(refreshed);
          }
        })
        .catch(() => undefined);
    };
    refresh();
    const interval = globalThis.setInterval(refresh, 15_000);
    return () => globalThis.clearInterval(interval);
  }, [session.accessToken, session.status]);

  const gates = useMemo<Gate[]>(() => snapshot ? [
    { id: "auth", label: "Human authentication", passed: snapshot.integrations.authEnforced, description: `Mode: ${snapshot.integrations.authMode}; access must be enforced by the runtime.` },
    { id: "trust", label: "Workload zero trust", passed: snapshot.integrations.serviceTrustReady, description: "SPIFFE identity, strict mTLS, live certificate and identity-bound authorization." },
    { id: "policy", label: "External policy enforcement", passed: snapshot.integrations.externalPolicyRuntime, description: `Policy engine: ${snapshot.integrations.policyEngineMode}.` },
    { id: "audit", label: "Evidence-grade audit", passed: snapshot.auditVault.durable && snapshot.auditVault.appendOnly && snapshot.auditVault.anchored && snapshot.auditVault.signed && snapshot.auditVault.mirrored, description: "Durable, append-only, anchored, signed and mirrored evidence." },
    { id: "providers", label: "Healthy inference lanes", passed: snapshot.providers.length > 0 && snapshot.providers.every((provider) => !provider.degraded && !provider.kind.toLowerCase().includes("mock") && !provider.kind.toLowerCase().includes("simulated") && !["UNKNOWN", "OPEN"].includes(provider.state.toUpperCase())), description: "Every registered lane must be production-capable and report a known, non-degraded state." },
    { id: "profile", label: "Production deployment profile", passed: snapshot.integrations.configuredForProduction && snapshot.deployment.profile !== "local-demo", description: `Current profile: ${snapshot.deployment.profile}.` }
  ] : [], [snapshot]);

  if (session.status !== "authenticated") {
    return <LoginScreen onAuthenticated={setSession} />;
  }

  const copy = viewCopy[activeView];

  return (
    <div className="v2-shell">
      <aside className="v2-sidebar">
        <a className="v2-brand" href="/ui/v2/"><span>F</span><div><strong>FEDERIS</strong><small>CONTROL PLANE V2</small></div></a>
        <div className="v2-sidebar__scope"><span>Active environment</span><strong>{snapshot?.deployment.profile ?? "Connecting"}</strong><small>{snapshot?.posture.overallStatus ?? "Awaiting runtime"} · live control plane</small></div>
        <nav aria-label="V2 control-plane navigation">
          {navigation.map((item, index) => {
            const Icon = item.icon;
            const showGroup = index === 0 || navigation[index - 1]?.group !== item.group;
            return <React.Fragment key={item.id}>{showGroup ? <span className="v2-nav-group">{item.group}</span> : null}<button className={activeView === item.id ? "is-active" : ""} onClick={() => setActiveView(item.id)}><Icon size={18} /><span><strong>{item.label}</strong><small>{item.description}</small></span><ChevronRight size={15} /></button></React.Fragment>;
          })}
        </nav>
        <div className="v2-sidebar__footer">
          <div><KeyRound size={15} /><span><strong>{session.userId ?? "Authenticated operator"}</strong><small>{session.role ?? "Authorized session"}</small></span></div>
          <a href="/">Open legacy console</a>
        </div>
      </aside>

      <main className="v2-main">
        <header className="v2-topbar">
          <div className="v2-live"><span />LIVE CONTROL PLANE</div>
          <div className="v2-topbar__actions">
            <span className="v2-profile">{snapshot?.deployment.profile ?? "Awaiting profile"}</span>
            <button aria-label="Refresh live evidence" onClick={() => void load(session)} disabled={loading}><RefreshCw className={loading ? "is-spinning" : ""} size={16} />Refresh</button>
            <button aria-label="Sign out" onClick={signOutFederisSession}><LogOut size={16} />Sign out</button>
          </div>
        </header>

        <div className="v2-content">
          <div className="v2-page-heading">
            <div><span>{copy.eyebrow}</span><h1>{copy.title}</h1><p>{copy.summary}</p></div>
            {snapshot ? <EvidenceSource snapshot={snapshot} /> : null}
          </div>

          {error ? <div className="v2-load-error"><AlertTriangle size={20} /><div><strong>Live evidence unavailable</strong><p>{error}</p></div><button onClick={() => void load(session)}>Retry</button></div> : null}
          {loading && !snapshot ? <div className="v2-loading"><RefreshCw className="is-spinning" size={22} />Loading live control-plane evidence…</div> : null}
          {snapshot ? (
            <div className="v2-view">
              {activeView === "command" ? <CommandCenterView accessToken={session.accessToken} snapshot={snapshot} onNavigate={(view) => setActiveView(view as ViewId)} /> : null}
              {activeView === "posture" ? <PostureView snapshot={snapshot} gates={gates} /> : null}
              {activeView === "threats" ? <ThreatOperationsView accessToken={session.accessToken} snapshot={snapshot} onNavigate={(view) => setActiveView(view as ViewId)} /> : null}
              {activeView === "runtime" ? <RuntimeView snapshot={snapshot} /> : null}
              {activeView === "models" ? <ModelsView accessToken={session.accessToken} actorId={session.userId ?? "platform-admin"} /> : null}
              {activeView === "users" ? <UsersView accessToken={session.accessToken} actorId={session.userId ?? "platform-admin"} /> : null}
              {activeView === "controls" ? <ControlsView accessToken={session.accessToken} actorId={session.userId ?? "platform-admin"} /> : null}
              {activeView === "api-access" ? <ApiAccessView accessToken={session.accessToken} actorId={session.userId ?? "platform-admin"} /> : null}
              {activeView === "audit-log" ? <AuditLogView accessToken={session.accessToken} actorId={session.userId ?? "platform-admin"} /> : null}
              {activeView === "analytics" ? <AnalyticsView accessToken={session.accessToken} actorId={session.userId ?? "platform-admin"} /> : null}
              {activeView === "assistant" ? <ControlAssistantView accessToken={session.accessToken} actorId={session.userId ?? "platform-admin"} /> : null}
              {activeView === "sovereignty" ? <SovereigntyView snapshot={snapshot} /> : null}
              {activeView === "operations" ? <OperationsView snapshot={snapshot} /> : null}
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
}
