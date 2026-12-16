import {
  AlertTriangle,
  Check,
  Clipboard,
  Download,
  FileKey,
  LoaderCircle,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  Shield,
  UserPlus,
  X
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AuditEventFilters,
  AuditLogResponse,
  DeveloperPortalResponse,
  ModelCatalogResponse,
  OperationsResponse
} from "@federis/contracts";

import {
  exportLiveAudit,
  fetchDeveloperPortal,
  fetchLiveAudit,
  fetchLiveModels,
  fetchLiveOperations,
  fetchLivePolicies,
  fetchOpenAiModels,
  getOpenAiBaseUrl,
  mutateLiveGuardrail,
  mutateLiveUser,
  provisionLiveGuardrail,
  provisionLiveModel,
  provisionLivePolicy,
  provisionLiveUser,
  provisionPlatformApiKey,
  type LifecyclePolicy,
  type OpenAiModel
} from "./live-api.js";

type CoreViewProps = {
  accessToken: string | undefined;
  actorId: string;
};

type Message = { tone: "success" | "error"; text: string } | null;

const formatTimestamp = (value?: string): string => {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unavailable"
    : new Intl.DateTimeFormat("en-IN", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Kolkata"
      }).format(date);
};

function PageMessage({ message, onDismiss }: { message: Message; onDismiss: () => void }) {
  if (!message) return null;
  return (
    <div className={`v2-action-message is-${message.tone}`} role="status">
      {message.tone === "success" ? <Check size={16} /> : <AlertTriangle size={16} />}
      <span>{message.text}</span>
      <button aria-label="Dismiss message" type="button" onClick={onDismiss}><X size={14} /></button>
    </div>
  );
}

function LoadingBlock({ label }: { label: string }) {
  return <div className="v2-loading"><LoaderCircle className="is-spinning" size={20} />{label}</div>;
}

function SectionHeader({ title, description, action }: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="v2-ops-heading">
      <div><h2>{title}</h2><p>{description}</p></div>
      {action}
    </div>
  );
}

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return <label className="v2-field"><span>{label}</span>{children}{hint ? <small>{hint}</small> : null}</label>;
}

function FormActions({ busy, submitLabel, onCancel }: { busy: boolean; submitLabel: string; onCancel: () => void }) {
  return (
    <div className="v2-form-actions">
      <button type="button" className="v2-button v2-button--ghost" onClick={onCancel}>Cancel</button>
      <button type="submit" className="v2-button v2-button--primary" disabled={busy}>
        {busy ? <LoaderCircle className="is-spinning" size={15} /> : <Check size={15} />}{submitLabel}
      </button>
    </div>
  );
}

export function ModelsView({ accessToken, actorId }: CoreViewProps) {
  const [data, setData] = useState<ModelCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const [form, setForm] = useState({
    id: "",
    displayName: "",
    providerModelId: "",
    runtimeTarget: "vllm",
    minClearance: "SECRET",
    tensorParallelSize: "1",
    reason: "Register candidate model for controlled validation.",
    // MRMF governance fields — required by the API for any new model. A
    // candidate registered here without these still can't serve traffic
    // ("No Record, No Deployment"), it would just fail invisibly later.
    businessOwner: "",
    riskTier: "MEDIUM",
    materiality: "MEDIUM",
    complexity: "MEDIUM",
    autonomy: "LOW",
    origin: "INTERNAL",
    // Whether a working kill switch is configured. The Model Risk Register
    // only offers a Suspend control when this is true.
    killSwitchEnabled: false
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await fetchLiveModels(accessToken));
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Unable to load models." });
    } finally {
      setLoading(false);
    }
  }, [accessToken]);

  useEffect(() => { void load(); }, [load]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const response = await provisionLiveModel({
        id: form.id.trim(),
        displayName: form.displayName.trim(),
        status: "CANDIDATE",
        runtimeTarget: form.runtimeTarget as "mock" | "vllm" | "triton" | "ray_serve" | "external_openai" | "nvidia_nim",
        providerModelId: form.providerModelId.trim(),
        tensorParallelSize: Number(form.tensorParallelSize),
        pipelineParallelSize: 1,
        minClearance: form.minClearance as "PUBLIC" | "CONFIDENTIAL" | "SECRET" | "TOP_SECRET",
        approvedBy: actorId,
        notes: [form.reason.trim()],
        mrmf: {
          origin: form.origin as "INTERNAL" | "THIRD_PARTY" | "HYBRID",
          lifecycleState: "VALIDATION_PENDING",
          riskTier: form.riskTier as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
          materiality: form.materiality as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
          complexity: form.complexity as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
          autonomy: form.autonomy as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL",
          businessOwner: form.businessOwner.trim() || "Unassigned",
          killSwitchEnabled: form.killSwitchEnabled
        }
      }, accessToken);
      setData(response);
      setFormOpen(false);
      setForm((current) => ({ ...current, id: "", displayName: "", providerModelId: "", businessOwner: "" }));
      setMessage({ tone: "success", text: "Candidate model registered. It remains non-approved until the model-risk workflow completes." });
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Model provisioning failed." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="v2-core-view">
      <PageMessage message={message} onDismiss={() => setMessage(null)} />
      <SectionHeader title="Governed model catalog" description="Register candidates against an external runtime. New models cannot bypass approval." action={<div className="v2-heading-actions"><button className="v2-icon-button" aria-label="Refresh models" onClick={() => void load()}><RefreshCw size={15} /></button><button className="v2-button v2-button--primary" onClick={() => setFormOpen(true)}><Plus size={15} />Provision model</button></div>} />

      {formOpen ? (
        <form className="v2-action-form" onSubmit={submit}>
          <div className="v2-action-form__title"><div><strong>Register model candidate</strong><p>Provisioning creates a candidate record; it does not approve production use.</p></div><button type="button" aria-label="Close model form" onClick={() => setFormOpen(false)}><X size={16} /></button></div>
          <div className="v2-form-grid">
            <Field label="Federis model ID"><input value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} placeholder="fraud-risk-8b" pattern="[a-zA-Z0-9._-]+" required /></Field>
            <Field label="Display name"><input value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} placeholder="Fraud Risk 8B" required /></Field>
            <Field label="Provider model ID"><input value={form.providerModelId} onChange={(e) => setForm({ ...form, providerModelId: e.target.value })} placeholder="registry/model:version" required /></Field>
            <Field label="Runtime target"><select value={form.runtimeTarget} onChange={(e) => setForm({ ...form, runtimeTarget: e.target.value })}><option value="vllm">vLLM</option><option value="triton">Triton</option><option value="ray_serve">Ray Serve</option><option value="external_openai">External OpenAI-compatible</option><option value="nvidia_nim">NVIDIA NIM</option></select></Field>
            <Field label="Clearance ceiling"><select value={form.minClearance} onChange={(e) => setForm({ ...form, minClearance: e.target.value })}><option value="PUBLIC">Public</option><option value="CONFIDENTIAL">Confidential</option><option value="SECRET">Secret</option><option value="TOP_SECRET">Top Secret</option></select></Field>
            <Field label="Tensor parallel size"><input type="number" min="1" max="32" value={form.tensorParallelSize} onChange={(e) => setForm({ ...form, tensorParallelSize: e.target.value })} required /></Field>
            <Field label="Reason" hint="Written into the governance record."><textarea value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} minLength={3} required /></Field>
            <Field label="MRMF business owner" hint="Required — a model with no MRMF governance record is refused at serving time regardless of status."><input value={form.businessOwner} onChange={(e) => setForm({ ...form, businessOwner: e.target.value })} placeholder="Platform Operations" required /></Field>
            <Field label="MRMF risk tier"><select value={form.riskTier} onChange={(e) => setForm({ ...form, riskTier: e.target.value })}><option value="LOW">Low</option><option value="MEDIUM">Medium</option><option value="HIGH">High</option><option value="CRITICAL">Critical</option></select></Field>
            <Field label="MRMF materiality"><select value={form.materiality} onChange={(e) => setForm({ ...form, materiality: e.target.value })}><option value="LOW">Low</option><option value="MEDIUM">Medium</option><option value="HIGH">High</option><option value="CRITICAL">Critical</option></select></Field>
            <Field label="MRMF complexity"><select value={form.complexity} onChange={(e) => setForm({ ...form, complexity: e.target.value })}><option value="LOW">Low</option><option value="MEDIUM">Medium</option><option value="HIGH">High</option><option value="CRITICAL">Critical</option></select></Field>
            <Field label="MRMF autonomy"><select value={form.autonomy} onChange={(e) => setForm({ ...form, autonomy: e.target.value })}><option value="LOW">Low</option><option value="MEDIUM">Medium</option><option value="HIGH">High</option><option value="CRITICAL">Critical</option></select></Field>
            <Field label="MRMF origin"><select value={form.origin} onChange={(e) => setForm({ ...form, origin: e.target.value })}><option value="INTERNAL">Internal</option><option value="THIRD_PARTY">Third party</option><option value="HYBRID">Hybrid</option></select></Field>
            <Field label="Kill switch configured" hint="Only a model with a working kill switch can be suspended from the Model Risk Register."><select value={form.killSwitchEnabled ? "true" : "false"} onChange={(e) => setForm({ ...form, killSwitchEnabled: e.target.value === "true" })}><option value="false">False</option><option value="true">True</option></select></Field>
          </div>
          <FormActions busy={busy} submitLabel="Register candidate" onCancel={() => setFormOpen(false)} />
        </form>
      ) : null}

      {loading ? <LoadingBlock label="Loading governed model catalog…" /> : (
        <div className="v2-table-wrap">
          <table className="v2-data-table">
            <thead><tr><th>Model</th><th>Status</th><th>Runtime</th><th>Provider model</th><th>Clearance</th><th>Approved by</th></tr></thead>
            <tbody>{data?.catalog.models.map((model) => <tr key={model.id}><td><strong>{model.displayName}</strong><code>{model.id}</code></td><td><span className={`v2-table-status is-${model.status.toLowerCase()}`}>{model.status}</span></td><td>{model.runtimeTarget.replaceAll("_", " ")}</td><td><code>{model.providerModelId}</code></td><td>{model.minClearance}</td><td>{model.approvedBy}<small>{formatTimestamp(model.approvedAt)}</small></td></tr>)}</tbody>
          </table>
          {!data?.catalog.models.length ? <div className="v2-table-empty">No governed models are registered.</div> : null}
        </div>
      )}
    </div>
  );
}

export function UsersView({ accessToken, actorId }: CoreViewProps) {
  const [data, setData] = useState<OperationsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusBusyId, setStatusBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>(null);
  const [form, setForm] = useState({ name: "", role: "ANALYST", department: "", clearance: "CONFIDENTIAL", rateLimit: "1000", reason: "Provision operator with least-privilege access." });

  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await fetchLiveOperations(accessToken)); }
    catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Unable to load users." }); }
    finally { setLoading(false); }
  }, [accessToken]);
  useEffect(() => { void load(); }, [load]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy(true); setMessage(null);
    try {
      const response = await provisionLiveUser({ actorId, reason: form.reason.trim(), name: form.name.trim(), role: form.role, department: form.department.trim(), access: [], clearance: form.clearance as "PUBLIC" | "CONFIDENTIAL" | "SECRET" | "TOP_SECRET", rateLimit: Number(form.rateLimit) }, accessToken);
      setData(response); setFormOpen(false); setForm((current) => ({ ...current, name: "", department: "" }));
      setMessage({ tone: "success", text: "User provisioned through the live operations registry." });
    } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "User provisioning failed." }); }
    finally { setBusy(false); }
  };

  const changeStatus = async (userId: string, currentStatus: string) => {
    setStatusBusyId(userId); setMessage(null);
    const action = currentStatus === "SUSPENDED" ? "activate" : "suspend";
    try {
      const response = await mutateLiveUser(userId, { actorId, reason: `${action} account from Federis Control Plane V2.`, action }, accessToken);
      setData(response); setMessage({ tone: "success", text: `User ${action === "activate" ? "activated" : "suspended"}.` });
    } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "User status update failed." }); }
    finally { setStatusBusyId(null); }
  };

  return (
    <div className="v2-core-view">
      <PageMessage message={message} onDismiss={() => setMessage(null)} />
      <SectionHeader title="Users and access" description="Provision least-privilege accounts and suspend access without deleting evidence." action={<div className="v2-heading-actions"><button className="v2-icon-button" aria-label="Refresh users" onClick={() => void load()}><RefreshCw size={15} /></button><button className="v2-button v2-button--primary" onClick={() => setFormOpen(true)}><UserPlus size={15} />Provision user</button></div>} />
      {formOpen ? <form className="v2-action-form" onSubmit={submit}><div className="v2-action-form__title"><div><strong>Provision user</strong><p>The account is created in the live platform registry and recorded as an operation event.</p></div><button type="button" aria-label="Close user form" onClick={() => setFormOpen(false)}><X size={16} /></button></div><div className="v2-form-grid"><Field label="User name"><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="risk.analyst" required /></Field><Field label="Role"><select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}><option value="ANALYST">Analyst</option><option value="DEVELOPER">Developer</option><option value="DEVOPS">DevOps</option><option value="AUDITOR">Auditor</option><option value="COMPLIANCE">Compliance</option><option value="PLATFORM_ADMIN">Platform Admin</option></select></Field><Field label="Department"><input value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} placeholder="Fraud Risk" required /></Field><Field label="Clearance"><select value={form.clearance} onChange={(e) => setForm({ ...form, clearance: e.target.value })}><option value="PUBLIC">Public</option><option value="CONFIDENTIAL">Confidential</option><option value="SECRET">Secret</option><option value="TOP_SECRET">Top Secret</option></select></Field><Field label="Requests per minute"><input type="number" min="0" value={form.rateLimit} onChange={(e) => setForm({ ...form, rateLimit: e.target.value })} required /></Field><Field label="Reason"><textarea value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} minLength={3} required /></Field></div><FormActions busy={busy} submitLabel="Provision user" onCancel={() => setFormOpen(false)} /></form> : null}
      {loading ? <LoadingBlock label="Loading users…" /> : <div className="v2-table-wrap"><table className="v2-data-table"><thead><tr><th>User</th><th>Role</th><th>Department</th><th>Clearance</th><th>Status</th><th>Rate limit</th><th>Action</th></tr></thead><tbody>{data?.operations.users.map((user) => <tr key={user.id}><td><strong>{user.name}</strong><code>{user.id}</code></td><td>{user.role}</td><td>{user.department}</td><td>{user.clearance}</td><td><span className={`v2-table-status is-${user.status.toLowerCase()}`}>{user.status}</span></td><td>{user.rateLimit?.toLocaleString("en-IN") ?? "Not set"}</td><td><button className="v2-row-action" disabled={statusBusyId === user.id} onClick={() => void changeStatus(user.id, user.status)}>{user.status === "SUSPENDED" ? <PlayCircle size={14} /> : <PauseCircle size={14} />}{user.status === "SUSPENDED" ? "Activate" : "Suspend"}</button></td></tr>)}</tbody></table></div>}
    </div>
  );
}

export function ControlsView({ accessToken, actorId }: CoreViewProps) {
  const [operations, setOperations] = useState<OperationsResponse | null>(null);
  const [policies, setPolicies] = useState<LifecyclePolicy[]>([]);
  const [loading, setLoading] = useState(true);
  const [guardrailBusy, setGuardrailBusy] = useState(false);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [toggleBusyId, setToggleBusyId] = useState<string | null>(null);
  const [guardrailOpen, setGuardrailOpen] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const [guardrail, setGuardrail] = useState({ name: "", stage: "PRE", type: "PII_DETECTOR", severity: "HIGH", enforcementAction: "BLOCK", description: "", reason: "Add guardrail under controlled change." });
  const [policy, setPolicy] = useState({ name: "", type: "ACCESS_CONTROL", description: "", owner: actorId, tenant: "platform", tags: "", content: "{\n  \"enforcement\": \"deny\"\n}" });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ops, lifecycle] = await Promise.all([fetchLiveOperations(accessToken), fetchLivePolicies(accessToken)]);
      setOperations(ops); setPolicies(lifecycle.policies);
    } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Unable to load policies and guardrails." }); }
    finally { setLoading(false); }
  }, [accessToken]);
  useEffect(() => { void load(); }, [load]);

  const submitGuardrail = async (event: React.FormEvent) => {
    event.preventDefault(); setGuardrailBusy(true); setMessage(null);
    try {
      const response = await provisionLiveGuardrail({ actorId, reason: guardrail.reason, name: guardrail.name, stage: guardrail.stage as "PRE" | "POST", type: guardrail.type, status: "ENABLED", description: guardrail.description, enforcementAction: guardrail.enforcementAction as "ALLOW" | "MASK" | "BLOCK" | "REFUSE" | "REVIEW", severity: guardrail.severity as "LOW" | "MEDIUM" | "HIGH" | "CRITICAL", safeguardCategories: guardrail.type === "PII_DETECTOR" ? ["SENSITIVE_INFORMATION"] : guardrail.type === "PROMPT_ATTACK" ? ["PROMPT_ATTACK"] : ["CONTENT_FILTER"], thresholds: {}, deniedTopics: [], blockedTerms: [], sensitiveInfoTypes: guardrail.type === "PII_DETECTOR" ? ["ACCOUNT", "AADHAAR", "PAN", "API_KEY"] : [], groundingRequired: false, automatedReasoningRequired: false, promptAttackDetection: guardrail.type === "PROMPT_ATTACK", tokenizationEnabled: guardrail.enforcementAction === "MASK", scope: { tenantIds: [], workspaceIds: [], modelIds: [], regions: [] }, tags: ["v2-provisioned"] }, accessToken);
      setOperations(response); setGuardrailOpen(false); setGuardrail((current) => ({ ...current, name: "", description: "" })); setMessage({ tone: "success", text: "Guardrail enabled in the live operations registry." });
    } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Guardrail provisioning failed." }); }
    finally { setGuardrailBusy(false); }
  };

  const toggleGuardrail = async (id: string, status: string) => {
    setToggleBusyId(id); setMessage(null);
    try { const response = await mutateLiveGuardrail(id, { actorId, reason: "Change guardrail status from Control Plane V2.", action: "toggle_status", status: status === "ENABLED" ? "DISABLED" : "ENABLED" }, accessToken); setOperations(response); setMessage({ tone: "success", text: "Guardrail status updated." }); }
    catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Guardrail update failed." }); }
    finally { setToggleBusyId(null); }
  };

  const submitPolicy = async (event: React.FormEvent) => {
    event.preventDefault(); setPolicyBusy(true); setMessage(null);
    try {
      const parsedContent = JSON.parse(policy.content) as Record<string, unknown>;
      const response = await provisionLivePolicy({ name: policy.name, type: policy.type as LifecyclePolicy["type"], description: policy.description, owner: policy.owner, tenant: policy.tenant, content: parsedContent, tags: policy.tags.split(",").map((tag) => tag.trim()).filter(Boolean) }, accessToken);
      setPolicies((current) => [response.policy, ...current]); setPolicyOpen(false); setPolicy((current) => ({ ...current, name: "", description: "" })); setMessage({ tone: "success", text: "Policy draft created. It must pass approval before publication." });
    } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Policy provisioning failed." }); }
    finally { setPolicyBusy(false); }
  };

  return <div className="v2-core-view"><PageMessage message={message} onDismiss={() => setMessage(null)} /><SectionHeader title="Policies and guardrails" description="Guardrails enforce runtime behavior; lifecycle policies begin as drafts and require approval." action={<div className="v2-heading-actions"><button className="v2-icon-button" aria-label="Refresh policies and guardrails" onClick={() => void load()}><RefreshCw size={15} /></button><button className="v2-button v2-button--ghost" onClick={() => setPolicyOpen(true)}><Plus size={15} />New policy</button><button className="v2-button v2-button--primary" onClick={() => setGuardrailOpen(true)}><Shield size={15} />New guardrail</button></div>} />
    {guardrailOpen ? <form className="v2-action-form" onSubmit={submitGuardrail}><div className="v2-action-form__title"><div><strong>Provision guardrail</strong><p>The guardrail becomes active immediately; scope and action are explicit.</p></div><button type="button" aria-label="Close guardrail form" onClick={() => setGuardrailOpen(false)}><X size={16} /></button></div><div className="v2-form-grid"><Field label="Name"><input value={guardrail.name} onChange={(e) => setGuardrail({ ...guardrail, name: e.target.value })} required /></Field><Field label="Stage"><select value={guardrail.stage} onChange={(e) => setGuardrail({ ...guardrail, stage: e.target.value })}><option value="PRE">Before inference</option><option value="POST">After inference</option></select></Field><Field label="Type"><select value={guardrail.type} onChange={(e) => setGuardrail({ ...guardrail, type: e.target.value })}><option value="PII_DETECTOR">PII detector</option><option value="PROMPT_ATTACK">Prompt attack</option><option value="CONTENT_FILTER">Content filter</option><option value="WORD_FILTER">Word filter</option></select></Field><Field label="Severity"><select value={guardrail.severity} onChange={(e) => setGuardrail({ ...guardrail, severity: e.target.value })}><option value="LOW">Low</option><option value="MEDIUM">Medium</option><option value="HIGH">High</option><option value="CRITICAL">Critical</option></select></Field><Field label="Action"><select value={guardrail.enforcementAction} onChange={(e) => setGuardrail({ ...guardrail, enforcementAction: e.target.value })}><option value="BLOCK">Block</option><option value="MASK">Mask</option><option value="REFUSE">Refuse</option><option value="REVIEW">Require review</option><option value="ALLOW">Allow</option></select></Field><Field label="Description"><textarea value={guardrail.description} onChange={(e) => setGuardrail({ ...guardrail, description: e.target.value })} required /></Field><Field label="Reason"><textarea value={guardrail.reason} onChange={(e) => setGuardrail({ ...guardrail, reason: e.target.value })} minLength={3} required /></Field></div><FormActions busy={guardrailBusy} submitLabel="Enable guardrail" onCancel={() => setGuardrailOpen(false)} /></form> : null}
    {policyOpen ? <form className="v2-action-form" onSubmit={submitPolicy}><div className="v2-action-form__title"><div><strong>Create policy draft</strong><p>Draft creation is separated from approval and publication.</p></div><button type="button" aria-label="Close policy form" onClick={() => setPolicyOpen(false)}><X size={16} /></button></div><div className="v2-form-grid"><Field label="Name"><input value={policy.name} onChange={(e) => setPolicy({ ...policy, name: e.target.value })} required /></Field><Field label="Type"><select value={policy.type} onChange={(e) => setPolicy({ ...policy, type: e.target.value })}><option value="ACCESS_CONTROL">Access control</option><option value="DATA_SOVEREIGNTY">Data sovereignty</option><option value="MODEL_GOVERNANCE">Model governance</option><option value="RETENTION">Retention</option><option value="GUARDRAIL">Guardrail</option><option value="NETWORK">Network</option></select></Field><Field label="Owner"><input value={policy.owner} onChange={(e) => setPolicy({ ...policy, owner: e.target.value })} required /></Field><Field label="Tenant"><input value={policy.tenant} onChange={(e) => setPolicy({ ...policy, tenant: e.target.value })} required /></Field><Field label="Description"><textarea value={policy.description} onChange={(e) => setPolicy({ ...policy, description: e.target.value })} required /></Field><Field label="Tags"><input value={policy.tags} onChange={(e) => setPolicy({ ...policy, tags: e.target.value })} placeholder="rbi, data-residency" /></Field><Field label="Policy JSON" hint="Validated before submission."><textarea className="v2-code-input" value={policy.content} onChange={(e) => setPolicy({ ...policy, content: e.target.value })} required /></Field></div><FormActions busy={policyBusy} submitLabel="Create draft" onCancel={() => setPolicyOpen(false)} /></form> : null}
    {loading ? <LoadingBlock label="Loading live policies and guardrails…" /> : <div className="v2-split-lists"><section><h3>Runtime guardrails <span>{operations?.operations.guardrails.length ?? 0}</span></h3><div className="v2-record-list">{operations?.operations.guardrails.map((item) => <article key={item.id}><div><strong>{item.name}</strong><p>{item.description || item.type}</p><small>{item.stage} · {item.enforcementAction} · {item.severity}</small></div><div><span className={`v2-table-status is-${item.status.toLowerCase()}`}>{item.status}</span><button className="v2-row-action" disabled={toggleBusyId === item.id} onClick={() => void toggleGuardrail(item.id, item.status)}>{item.status === "ENABLED" ? <PauseCircle size={13} /> : <PlayCircle size={13} />}{item.status === "ENABLED" ? "Disable" : "Enable"}</button></div></article>)}{!operations?.operations.guardrails.length ? <div className="v2-table-empty">No runtime guardrails are provisioned.</div> : null}</div></section><section><h3>Lifecycle policies <span>{policies.length}</span></h3><div className="v2-record-list">{policies.map((item) => <article key={item.policyId}><div><strong>{item.name}</strong><p>{item.description}</p><small>{item.type.replaceAll("_", " ")} · v{item.currentVersion} · {item.owner}</small></div><span className={`v2-table-status is-${item.currentStatus.toLowerCase()}`}>{item.currentStatus}</span></article>)}</div></section></div>}
  </div>;
}

export function AuditLogView({ accessToken }: CoreViewProps) {
  const [data, setData] = useState<AuditLogResponse | null>(null);
  const [operations, setOperations] = useState<OperationsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<Message>(null);
  const [filters, setFilters] = useState({ requestId: "", traceId: "", userId: "" });

  const activeFilters = useMemo<AuditEventFilters>(() => ({ ...(filters.requestId ? { requestId: filters.requestId } : {}), ...(filters.traceId ? { traceId: filters.traceId } : {}), ...(filters.userId ? { userId: filters.userId } : {}) }), [filters]);
  const load = useCallback(async (nextFilters: AuditEventFilters = activeFilters) => { setLoading(true); setMessage(null); try { const [auditData, operationData] = await Promise.all([fetchLiveAudit(nextFilters, accessToken), fetchLiveOperations(accessToken)]); setData(auditData); setOperations(operationData); } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Unable to load audit events." }); } finally { setLoading(false); } }, [accessToken, activeFilters]);
  useEffect(() => { void load({}); }, [accessToken]);

  const search = (event: React.FormEvent) => { event.preventDefault(); void load(activeFilters); };
  const exportLog = async () => {
    const eventCount = data?.verification.eventCount ?? 0;
    const confirmed = window.confirm(
      `You are about to export ${eventCount} audit records. ` +
      `This action contains sensitive data and will be logged for compliance.\n\n` +
      `Do you confirm you have authorization to export this audit data?`
    );
    if (!confirmed) return;
    try {
      const response = await exportLiveAudit(activeFilters, accessToken);
      const blob = new Blob([response.payload], { type: response.contentType });
      const url = URL.createObjectURL(blob); const anchor = document.createElement("a"); anchor.href = url; anchor.download = response.fileName; anchor.click(); URL.revokeObjectURL(url);
      setMessage({ tone: "success", text: `Exported ${response.verification.eventCount} verified audit events.` });
    } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Audit export failed." }); }
  };

  return <div className="v2-core-view"><PageMessage message={message} onDismiss={() => setMessage(null)} /><SectionHeader title="Audit log" description="Search the live request chain and review administrative activity. Verification status is shown separately from durability." action={<button className="v2-button v2-button--ghost" onClick={() => void exportLog()}><Download size={15} />Export request audit</button>} /><form className="v2-filter-bar" onSubmit={search}><Field label="Request ID"><input value={filters.requestId} onChange={(e) => setFilters({ ...filters, requestId: e.target.value })} placeholder="req_…" /></Field><Field label="Trace ID"><input value={filters.traceId} onChange={(e) => setFilters({ ...filters, traceId: e.target.value })} placeholder="trace_…" /></Field><Field label="Actor"><input value={filters.userId} onChange={(e) => setFilters({ ...filters, userId: e.target.value })} placeholder="operator ID" /></Field><button className="v2-button v2-button--primary" type="submit"><Search size={15} />Search</button></form><div className="v2-audit-proof"><div><span>Internal chain</span><strong>{data?.verification.verified ? "Consistent" : "Not verified"}</strong></div><div><span>Request events</span><strong>{data?.verification.eventCount ?? 0}</strong></div><div><span>Chain head</span><code>{data?.verification.chainHeadHash ?? "Unavailable"}</code></div></div>{loading ? <LoadingBlock label="Loading audit events…" /> : <><section><SectionHeader title="Request audit chain" description="Policy, retrieval, inference and guardrail events sealed by the audit vault." /><div className="v2-table-wrap"><table className="v2-data-table"><thead><tr><th>Occurred</th><th>Event</th><th>Actor</th><th>Request / trace</th><th>Summary</th><th>Hash</th></tr></thead><tbody>{data?.events.map((event) => <tr key={event.id}><td>{formatTimestamp(event.occurredAt)}</td><td><strong>{event.type}</strong><code>{event.id}</code></td><td>{event.actorUserId}</td><td><code>{event.requestId}</code><code>{event.traceId}</code></td><td>{event.summary}</td><td><code>{event.integrity.eventHash.slice(0, 14)}…</code></td></tr>)}</tbody></table>{!data?.events.length ? <div className="v2-table-empty">No request audit events match the current filters.</div> : null}</div></section><section><SectionHeader title="Administration activity" description="Provisioning and control changes reported by the live operations registry." /><div className="v2-table-wrap"><table className="v2-data-table"><thead><tr><th>Occurred</th><th>Action</th><th>Actor</th><th>Target</th><th>Reason</th></tr></thead><tbody>{[...(operations?.operations.operationEvents ?? [])].reverse().slice(0, 100).map((event) => <tr key={event.id}><td>{formatTimestamp(event.createdAt)}</td><td><strong>{event.action}</strong><code>{event.id}</code></td><td>{event.actorId}<small>{event.actorRole}</small></td><td>{event.targetType}<code>{event.targetId}</code></td><td>{event.reason}</td></tr>)}</tbody></table>{!operations?.operations.operationEvents.length ? <div className="v2-table-empty">No administrative activity has been recorded.</div> : null}</div></section></>}</div>;
}

export function ApiAccessView({ accessToken, actorId }: CoreViewProps) {
  const [portal, setPortal] = useState<DeveloperPortalResponse | null>(null);
  const [models, setModels] = useState<OpenAiModel[]>([]);
  const [operations, setOperations] = useState<OperationsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const [issuedKey, setIssuedKey] = useState<string | null>(null);
  const [form, setForm] = useState({ label: "", applicationId: "", owner: actorId, monthlyLimit: "10000", scopes: "query:run", reason: "Issue scoped OpenAI-compatible API credential." });
  const baseUrl = getOpenAiBaseUrl();

  const load = useCallback(async () => { setLoading(true); try { const [portalData, modelData, ops] = await Promise.all([fetchDeveloperPortal(accessToken), fetchOpenAiModels(accessToken), fetchLiveOperations(accessToken)]); setPortal(portalData); setModels(modelData); setOperations(ops); if (!form.applicationId && ops.operations.applications[0]) setForm((current) => ({ ...current, applicationId: ops.operations.applications[0]!.id })); } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "Unable to load API access information." }); } finally { setLoading(false); } }, [accessToken, form.applicationId]);
  useEffect(() => { void load(); }, [accessToken]);

  const submit = async (event: React.FormEvent) => { event.preventDefault(); setBusy(true); setMessage(null); setIssuedKey(null); try { const response = await provisionPlatformApiKey({ actorId, reason: form.reason, label: form.label, applicationId: form.applicationId, owner: form.owner, monthlyLimit: Number(form.monthlyLimit), scopes: form.scopes.split(",").map((scope) => scope.trim()).filter(Boolean) }, accessToken); setOperations(response); setIssuedKey(response.issuedCredential?.rawKey ?? null); setFormOpen(false); setMessage({ tone: "success", text: response.issuedCredential ? "API key issued. Copy it now; the raw value is shown once." : "API key record created." }); } catch (error) { setMessage({ tone: "error", text: error instanceof Error ? error.message : "API key provisioning failed." }); } finally { setBusy(false); } };

  return <div className="v2-core-view"><PageMessage message={message} onDismiss={() => setMessage(null)} /><SectionHeader title="OpenAI-compatible API" description="Use existing OpenAI SDKs against Federis-governed models, policy, audit and quotas." action={<button className="v2-button v2-button--primary" onClick={() => setFormOpen(true)}><FileKey size={15} />Provision API key</button>} /><section className="v2-api-hero"><span>Base URL</span><code>{baseUrl}</code><button aria-label="Copy base URL" onClick={() => void navigator.clipboard.writeText(baseUrl)}><Clipboard size={15} />Copy</button></section>{issuedKey ? <section className="v2-issued-key"><AlertTriangle size={18} /><div><strong>Copy this credential now</strong><code>{issuedKey}</code><p>The raw value is held only in this page state and will disappear on refresh.</p></div><button onClick={() => void navigator.clipboard.writeText(issuedKey)}><Clipboard size={15} />Copy key</button></section> : null}
    {formOpen ? <form className="v2-action-form" onSubmit={submit}><div className="v2-action-form__title"><div><strong>Issue scoped API key</strong><p>The secret is returned once and is never written to browser storage.</p></div><button type="button" aria-label="Close API key form" onClick={() => setFormOpen(false)}><X size={16} /></button></div><div className="v2-form-grid"><Field label="Key label"><input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="fraud-service-prod" required /></Field><Field label="Application"><select value={form.applicationId} onChange={(e) => setForm({ ...form, applicationId: e.target.value })} required><option value="">Select application</option>{operations?.operations.applications.map((app) => <option key={app.id} value={app.id}>{app.name} · {app.environment}</option>)}</select></Field><Field label="Owner"><input value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} required /></Field><Field label="Monthly request limit"><input type="number" min="1" value={form.monthlyLimit} onChange={(e) => setForm({ ...form, monthlyLimit: e.target.value })} required /></Field><Field label="Scopes"><input value={form.scopes} onChange={(e) => setForm({ ...form, scopes: e.target.value })} required /><small>Comma-separated, for example query:run, models:read.</small></Field><Field label="Reason"><textarea value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} minLength={3} required /></Field></div><FormActions busy={busy} submitLabel="Issue key" onCancel={() => setFormOpen(false)} /></form> : null}
    {loading ? <LoadingBlock label="Loading OpenAI-compatible API capabilities…" /> : <><div className="v2-api-grid"><section><h3>Supported endpoints</h3>{portal?.apiCompatibility.map((item) => <article key={item.endpoint}><div><code>{item.endpoint}</code><p>{item.notes}</p></div><span className={`v2-table-status is-${item.status}`}>{item.status}</span></article>)}</section><section><h3>Approved API models</h3>{models.map((model) => <article key={model.id}><div><strong>{model.id}</strong><p>Owned by {model.owned_by}</p></div><span className="v2-table-status is-approved">APPROVED</span></article>)}{!models.length ? <div className="v2-table-empty">No approved models are exposed by GET /v1/models.</div> : null}</section></div><section className="v2-sdk-section"><h3>SDK configuration</h3><div>{portal?.sdkSnippets.map((snippet) => <article key={snippet.language}><span>{snippet.language} · {snippet.packageName}</span><pre>{snippet.snippet}</pre></article>)}</div></section><section><SectionHeader title="Issued API keys" description="Only prefixes and governance metadata remain visible after issuance." /><div className="v2-table-wrap"><table className="v2-data-table"><thead><tr><th>Label</th><th>Prefix</th><th>Application</th><th>Status</th><th>Scopes</th><th>Usage / limit</th></tr></thead><tbody>{operations?.operations.apiKeys.map((key) => <tr key={key.id}><td><strong>{key.label}</strong><code>{key.id}</code></td><td><code>{key.keyPrefix ?? "Hidden"}</code></td><td>{key.applicationId}</td><td><span className={`v2-table-status is-${key.status.toLowerCase()}`}>{key.status}</span></td><td>{key.scopes.join(", ")}</td><td>{key.monthlyUsage.toLocaleString("en-IN")} / {key.monthlyLimit.toLocaleString("en-IN")}</td></tr>)}</tbody></table></div></section></>}
  </div>;
}
