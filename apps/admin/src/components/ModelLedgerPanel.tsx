import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileArchive,
  FileText,
  ShieldAlert,
  XCircle
} from "lucide-react";
import { isInventoryModel, type ApprovedModelRecord, type ModelLifecycleProofResponse, type ModelRiskTier } from "@federis/contracts";
import {
  decideDecommission,
  decommissionModel,
  fetchModelCatalog,
  fetchModelLifecycleProof,
  fetchModelLifecycleProofPdf,
  purgeModel,
  updateModelSuspension
} from "../lib/api.js";
import { restoreAuthSession } from "../lib/auth.js";
import { Skeleton, skeletonKeys } from "./LoadingSkeleton.js";
import { ENTERPRISE_BADGE_TITLE, ENTERPRISE_CONTACT_URL } from "../lib/enterprise-features.js";
import { PersonName } from "./PersonName.js";
import { DecommissionPending, DecommissionRequestForm, ReasonForm } from "./ModelGovernanceForms.js";
import { GovernanceModal } from "./GovernanceModal.js";
import { useRealtime } from "@federis/realtime-client";
import { useCapabilities } from "../lib/capabilities.js";
import { consoleRealtime } from "../lib/realtime.js";
import {
  GovButton,
  GovButtonGroup,
  GovCard,
  GovChecklist,
  GovDetailSection,
  GovDetails,
  GovField,
  GovKeyValueStrip,
  GovNotice,
  GovPill,
  GovRecordActions,
  GovRecordHeader,
  GovScope,
  GovSectionHead,
  GovStatGrid,
  statusTone,
  type GovCheckState,
  type GovTone
} from "./governance-ui.js";

// The model inventory cards on the Model Catalog page: every governed model with its
// lifecycle, risk tier, owners, review clocks and kill switch, and the Community
// lifecycle actions (suspend or reactivate the route, lifecycle proof and signed PDF,
// two-person decommissioning, purge). Validation, monitoring, evidence and board
// workflows are Enterprise Edition and are not included.

const glassCard: React.CSSProperties = {
  background: "rgba(22, 28, 45, 0.6)",
  backdropFilter: "blur(12px)",
  border: "1px solid var(--glass-border)",
  borderRadius: "8px",
  padding: "20px"
};

const riskTierTone: Record<ModelRiskTier, GovTone> = {
  CRITICAL: "danger",
  HIGH: "warning",
  MEDIUM: "info",
  LOW: "success"
};

const statusColor = (status: string): string => {
  if (status === "ACTIVE" || status === "APPROVED" || status === "PASS" || status === "SUCCEEDED" || status === "DEPLOYED") return "var(--accent-emerald)";
  if (status === "PENDING" || status === "PENDING_APPROVAL" || status === "WATCH" || status === "CANDIDATE" || status === "QUEUED") return "var(--accent-orange)";
  if (status === "RUNNING" || status === "DEPLOYING") return "var(--accent-cyan)";
  if (status === "DECOMMISSIONED" || status === "RETIRED") return "var(--text-muted)";
  if (status === "FAIL" || status === "FAILED" || status === "OVERDUE" || status === "REJECTED") return "var(--accent-rose)";
  return "var(--text-secondary)";
};

const displayDate = (value: string | null | undefined): string => {
  if (!value) return "Not recorded";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString();
};

const daysUntil = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return Math.ceil((parsed.getTime() - Date.now()) / 86_400_000);
};

const isDueSoon = (value: string | null | undefined, days: number): boolean => {
  const delta = daysUntil(value);
  return delta !== null && delta >= 0 && delta <= days;
};

const isOverdue = (value: string | null | undefined): boolean => {
  const delta = daysUntil(value);
  return delta !== null && delta < 0;
};

const downloadJSON = (data: unknown, filename: string) => {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
};

const Badge = ({ label, color, title }: { label: string; color?: string; title?: string }) => (
  <span
    title={title}
    style={{
      padding: "4px 10px",
      borderRadius: "6px",
      fontSize: "11px",
      fontWeight: 700,
      background: `${color ?? statusColor(label)}20`,
      color: color ?? statusColor(label),
      letterSpacing: "0.03em",
      whiteSpace: "nowrap"
    }}
  >
    {label.replace(/_/g, " ")}
  </span>
);

// Name big, actor id small underneath — matches the existing convention in
// the build-requests queue list (operation.requestedByName / requestedBy).
// Falls back to showing just the id (no small line) when no display name
// was ever captured.
/** "name (1.0.0)" → title and version, as the catalog writes display names. */
const splitDisplayName = (displayName: string): { title: string; version: string | undefined } => {
  const match = /^(.*\S)\s+\(([^()]+)\)$/u.exec(displayName);
  return match ? { title: match[1]!, version: match[2]! } : { title: displayName, version: undefined };
};

/** "Retail Banking Product Owner (federis-user)" → the name, and the part in brackets under it. */
const splitParenthetical = (value: string): { main: string; detail: string | undefined } => {
  const match = /^(.*\S)\s+\(([^()]+)\)$/u.exec(value);
  return match ? { main: match[1]!, detail: match[2]! } : { main: value, detail: undefined };
};

/** A fairness/hallucination result as a pill: running, scored, or its status. */
const assessmentPill = (
  name: string,
  inProgress: boolean,
  score: number | null | undefined,
  status: string,
  notAssessedTone: GovTone
): { tone: GovTone; dot?: boolean; icon?: "check"; children: string } => {
  if (inProgress) return { tone: "info", dot: true, children: `${name} ASSESSING` };
  if (score !== null && score !== undefined) {
    return { tone: statusTone(status), ...(status === "PASS" ? { icon: "check" as const } : {}), children: `${name} ${score.toFixed(2)}/1 (${status})` };
  }
  if (status && status !== "NOT_ASSESSED") return { tone: statusTone(status), children: `${name} ${status.replace(/_/g, " ")}` };
  return { tone: notAssessedTone, children: `${name} NOT ASSESSED` };
};

/** A control status as a checklist state. */
const checkState = (status: string | null | undefined): GovCheckState => {
  const tone = statusTone(status);
  if (tone === "success") return "pass";
  if (tone === "danger") return "fail";
  if (tone === "warning") return "watch";
  return "none";
};

/** A person in the record: their name (or directory name), and when. */
const PersonFieldValue = ({ label, name, id, at }: { label: string; name?: string | null | undefined; id?: string | null | undefined; at?: string | null | undefined }) => {
  if (!id && !name) return <GovField label={label} />;
  return (
    <GovField
      label={label}
      value={
        <>
          {name || <PersonName id={id} />}
          {at && <span className="gov-mono" style={{ color: "var(--text-muted)", fontSize: "11.5px" }}> ({displayDate(at)})</span>}
        </>
      }
      sub={name && id && id !== name ? id : undefined}
    />
  );
};

const MiniMetric = ({ label, value, color }: { label: string; value: React.ReactNode; color?: string }) => (
  <div style={glassCard}>
    <div style={{ color: "var(--text-muted)", fontSize: "11px", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: "8px" }}>
      {label}
    </div>
    <div style={{ color: color ?? "var(--text-primary)", fontSize: "24px", fontWeight: 700 }}>{value}</div>
  </div>
);

// The Governance Actions dialog's tabs; Purge is added for a decommissioned model.
export function ModelLedgerPanel({
  role,
  onCount
}: {
  role?: "devops" | "platform-admin" | "developer" | "end-user" | "compliance" | "operator" | "model-validator" | "rmcb-admin" | undefined;
  /** Told how many models the inventory holds (the page shows it on its tab). */
  onCount?: ((count: number) => void) | undefined;
}) {
  const session = restoreAuthSession();
  const activeRole = role || (session.role as typeof role) || "platform-admin";
  // What this person may do, from the API's own role gates: an action they
  // may not take is not shown at all (capabilities.ts).
  const { can } = useCapabilities();
  const may = {
    suspend: can("PATCH", "/api/admin/models/:modelId/suspension"),
    decommission: can("POST", "/api/admin/models/:modelId/decommission"),
    decideDecommission: can("POST", "/api/admin/models/:modelId/decommission/decision"),
    purge: can("DELETE", "/api/admin/models/:modelId")
  };

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [models, setModels] = useState<ApprovedModelRecord[]>([]);
  // The tab counts inventory models: a Model Factory request that was never
  // approved is listed but is not in the inventory.
  const inventoryCount = models.filter(isInventoryModel).length;
  useEffect(() => {
    onCount?.(inventoryCount);
  }, [inventoryCount, onCount]);
  const [catalogVersion, setCatalogVersion] = useState<string>("unavailable");
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [mutatingModelId, setMutatingModelId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [proof, setProof] = useState<ModelLifecycleProofResponse | null>(null);
  const [proofLoadingModelId, setProofLoadingModelId] = useState<string | null>(null);
  const [actionSuccessMessage, setActionSuccessMessage] = useState<string | null>(null);
  // Floating toasts for lifecycle actions (decommission, purge) — same
  // hand-built pattern as ReviewQueuePanel.tsx/ConfigPages.tsx/Settings.tsx.
  type ToastMessage = { id: string; type: "success" | "error" | "info"; text: string };
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const showToast = (text: string, type: ToastMessage["type"] = "success") => {
    const id = Math.random().toString();
    setToasts((prev) => [...prev, { id, type, text }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), type === "error" ? 8000 : 5000);
  };

  const closeDecommission = useCallback(() => setDecommissionModalTarget(null), []);
  const closeDecommissionDecision = useCallback(() => setDecommissionDecisionTarget(null), []);
  const closeSuspend = useCallback(() => setSuspendTarget(null), []);
  const [purgeTarget, setPurgeTarget] = useState<ApprovedModelRecord | null>(null);
  const closePurge = useCallback(() => setPurgeTarget(null), []);
  // Governance Actions (validation, monitoring, board, evidence) are Enterprise
  // Edition: the button stays, and opens a notice instead of the workflows.
  const [enterpriseTarget, setEnterpriseTarget] = useState<ApprovedModelRecord | null>(null);
  const closeEnterprise = useCallback(() => setEnterpriseTarget(null), []);

  // Suspension, decommissioning and its approval are real forms (reason,
  // approver chosen by name), not browser prompt dialogs.
  const [suspendTarget, setSuspendTarget] = useState<{ model: ApprovedModelRecord; suspend: boolean } | null>(null);
  const [decommissionModalTarget, setDecommissionModalTarget] = useState<ApprovedModelRecord | null>(null);
  const [decommissionDecisionTarget, setDecommissionDecisionTarget] = useState<ApprovedModelRecord | null>(null);

  const load = async (background = false) => {
    try {
      if (!background) setLoading(true);
      setError(null);
      const response = await fetchModelCatalog();
      setModels(response.catalog.models);
      setCatalogVersion(response.catalog.catalogVersion);
      setUpdatedAt(response.catalog.updatedAt);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load model ledger.");
    } finally {
      if (!background) setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [activeRole, session.userId]);
  useRealtime(consoleRealtime(), ["catalog", "lifecycle"], () => void load(true));

  const submitPurge = async (reason: string): Promise<string> => {
    if (!purgeTarget) throw new Error("No model is open.");
    const model = purgeTarget;
    try {
      await purgeModel(model.id, { reason });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Purge not eligible: the model must be decommissioned.";
      showToast(`Purge failed: ${message}`, "error");
      throw err;
    }
    setProof((current) => (current?.model.id === model.id ? null : current));
    showToast(`${model.displayName} purged: removed from the catalog, its providers and its serving resources.`, "success");
    setPurgeTarget(null);
    await load(true);
    return "Model purged.";
  };

  // mutatingModelId (Suspend/Reactivate vs. Decommission) and
  // proofLoadingModelId (Proof vs. Export Signed PDF) below both hold
  // composite `${model.id}:${action}` keys, not a bare model id — two
  // distinct buttons for the same model must not share one busy flag.
  // The reason is typed into a form (no suggested text); the actor is the signed-in principal on the server.
  const submitSuspension = async (reason: string): Promise<string> => {
    if (!suspendTarget) throw new Error("No model is open.");
    const { model, suspend } = suspendTarget;
    setMutatingModelId(`${model.id}:suspend`);
    try {
      const response = await updateModelSuspension(model.id, { productionSuspended: suspend, reason });
      setModels(response.catalog.models);
      setCatalogVersion(response.catalog.catalogVersion);
      setUpdatedAt(response.catalog.updatedAt);
      setSuspendTarget(null);
      showToast(`${model.displayName} ${suspend ? "suspended" : "reactivated"}.`, "success");
      return suspend ? "Model suspended." : "Model reactivated.";
    } finally {
      setMutatingModelId(null);
    }
  };

  const loadLifecycleProof = async (model: ApprovedModelRecord) => {
    try {
      setProofLoadingModelId(`${model.id}:proof`);
      setError(null);
      const response = await fetchModelLifecycleProof(model.id);
      setProof(response);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate lifecycle proof.");
    } finally {
      setProofLoadingModelId(null);
    }
  };

  // Exports the signed PDF (lifecycle-proof-pdf.ts / lifecycle-proof-signing.ts)
  // rather than a raw JSON dump — the whole point of an "export" here is a
  // document that still means something once it's left the system.
  const exportLifecycleProof = async (model: ApprovedModelRecord) => {
    try {
      setProofLoadingModelId(`${model.id}:export`);
      setError(null);
      const { blob, filename } = await fetchModelLifecycleProofPdf(model.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to export signed lifecycle proof.");
    } finally {
      setProofLoadingModelId(null);
    }
  };

  const decommission = (model: ApprovedModelRecord) => {
    const mrmf = model.mrmf;
    if (!mrmf) {
      setError("This model has no MRMF metadata and cannot be decommissioned through the lifecycle workflow.");
      return;
    }
    if (mrmf.lifecycleState === "DECOMMISSIONED") return;
    setDecommissionModalTarget(model);
    setError(null);
  };

  // Opens the DECOMMISSIONING request: the requester is the signed-in person,
  // the approver is the person they chose by name.
  const submitDecommission = async (values: { approverId: string; reason: string; archiveRef?: string }): Promise<string> => {
    const model = decommissionModalTarget;
    if (!model) throw new Error("No model is open.");
    setMutatingModelId(`${model.id}:decommission`);
    try {
      const response = await decommissionModel(model.id, {
        approverId: values.approverId,
        reason: values.reason,
        ...(values.archiveRef ? { archiveRef: values.archiveRef } : {})
      });
      setModels(response.catalog.models);
      setCatalogVersion(response.catalog.catalogVersion);
      setUpdatedAt(response.catalog.updatedAt);
      setDecommissionModalTarget(null);
      showToast(`Decommissioning of ${model.displayName} requested. The chosen approver must now approve it.`, "success");
      return "Decommissioning requested.";
    } catch (err) {
      showToast(`Decommissioning request failed: ${err instanceof Error ? err.message : "unknown error"}`, "error");
      throw err;
    } finally {
      setMutatingModelId(null);
    }
  };

  const submitDecommissionDecision = async (decision: { outcome: "APPROVED" | "REJECTED"; note: string }): Promise<string> => {
    const model = decommissionDecisionTarget;
    if (!model) throw new Error("No model is open.");
    try {
      const response = await decideDecommission(model.id, decision);
      setModels(response.catalog.models);
      setCatalogVersion(response.catalog.catalogVersion);
      setUpdatedAt(response.catalog.updatedAt);
      setDecommissionDecisionTarget(null);
      if (decision.outcome === "APPROVED") {
        const updated = response.catalog.models.find((entry) => entry.id === model.id);
        if (updated) void loadLifecycleProof(updated);
        showToast(`${model.displayName} decommissioned: it no longer serves requests and can now be purged.`, "success");
        return "Decommissioning approved.";
      }
      showToast(`Decommissioning of ${model.displayName} rejected.`, "success");
      return "Decommissioning rejected.";
    } catch (err) {
      showToast(`Decision failed: ${err instanceof Error ? err.message : "unknown error"}`, "error");
      throw err;
    }
  };

  const enriched = useMemo(
    () => models.map((model) => ({ model, mrmf: model.mrmf ?? null })),
    [models]
  );

  // A proof is about one model: once that model leaves the ledger (purged),
  // its proof goes with it.
  useEffect(() => {
    if (proof && !models.some((model) => model.id === proof.model.id)) setProof(null);
  }, [models, proof]);

  const activeModels = enriched.filter(({ mrmf }) => mrmf?.lifecycleState === "ACTIVE");
  const highRisk = enriched.filter(({ mrmf }) => mrmf?.riskTier === "HIGH" || mrmf?.riskTier === "CRITICAL");
  const rmcbDue = enriched.filter(
    ({ mrmf }) =>
      mrmf && (mrmf.riskTier === "HIGH" || mrmf.riskTier === "CRITICAL") &&
      mrmf.oversightApprovalStatus !== "APPROVED" &&
      (isDueSoon(mrmf.oversightSubmissionDueAt, 30) || isOverdue(mrmf.oversightSubmissionDueAt))
  );
  const annualReviewsDue = enriched.filter(({ mrmf }) => mrmf && (isDueSoon(mrmf.annualReviewDueAt, 45) || isOverdue(mrmf.annualReviewDueAt)));
  const suspended = enriched.filter(({ mrmf }) => mrmf?.productionSuspended);

  return (
    <GovScope>
      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "16px", flexWrap: "wrap", marginBottom: "16px" }}>
        <div style={{ minWidth: 0, flex: "1 1 420px" }}>
          <p style={{ color: "var(--text-secondary)", margin: 0, fontSize: "12.5px", maxWidth: "820px", lineHeight: 1.55 }}>
            Live enterprise model inventory for RBI Model Risk Management Framework readiness. Federis enforces the
            operating principle: no active model route should exist without a registered ledger record, risk tier,
            validation owner, and review clock.
          </p>
          <p style={{ color: "var(--text-muted)", margin: "4px 0 0", fontSize: "11.5px" }}>
            Last updated: <span className="gov-mono">{updatedAt ? new Date(updatedAt).toLocaleString() : "unavailable"}</span>
          </p>
        </div>
        <GovButton
          variant="primary"
          icon={<Download size={15} />}
          onClick={() => downloadJSON({ catalogVersion, updatedAt, models }, `mrmf-model-ledger-${new Date().toISOString().slice(0, 10)}.json`)}
          disabled={loading || models.length === 0}
        >
          Export Ledger
        </GovButton>
      </div>

      {actionSuccessMessage && (
        <div style={{ ...glassCard, border: "1px solid rgba(16, 185, 129, 0.45)", background: "rgba(16, 185, 129, 0.1)", marginBottom: "20px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", gap: "10px", alignItems: "center", color: "var(--accent-emerald)", fontWeight: 700, fontSize: "13px" }}>
            <CheckCircle2 size={18} /> {actionSuccessMessage}
          </div>
          <button onClick={() => setActionSuccessMessage(null)} style={{ background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: "12px" }}>✕</button>
        </div>
      )}

      {loading && models.length === 0 && !error && (
        <div aria-busy="true" aria-label="Loading live model ledger">
          <div className="skeleton-cards" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: "16px", marginBottom: "26px" }}>
            {["Ledger Records", "Active Models", "High/Critical Risk", "RMCB SLA Watch", "Annual Review Watch", "Suspended/Kill Switch"].map((label) => (
              <MiniMetric key={label} label={label} value={<Skeleton width="1.4em" />} />
            ))}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            {skeletonKeys(3).map((index) => (
              <div key={index} className="skeleton-card" style={glassCard}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
                  <div style={{ flex: 1, minWidth: "min(100%, 280px)" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                      <FileText size={18} style={{ color: "var(--accent-indigo)", flexShrink: 0 }} />
                      <div>
                        <div style={{ fontWeight: 700, fontSize: "16px" }}><Skeleton width={`${12 - index * 2}em`} /></div>
                        <div style={{ fontSize: "12px", marginTop: "2px" }}><Skeleton width="20em" /></div>
                      </div>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    {["5.5em", "6.5em", "6em", "11em"].map((width, badge) => (
                      <Skeleton key={badge} width={width} height="1.8em" radius="6px" />
                    ))}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {error && (
        <div style={{ ...glassCard, border: "1px solid rgba(244, 63, 94, 0.45)", marginBottom: "20px" }}>
          <div style={{ display: "flex", gap: "10px", alignItems: "center", color: "var(--accent-rose)", fontWeight: 700 }}>
            <XCircle size={18} /> Live model ledger unavailable
          </div>
          <p style={{ color: "var(--text-secondary)", margin: "8px 0 0" }}>{error}</p>
        </div>
      )}

      {(!loading || models.length > 0) && !error && (
        <>
          <GovStatGrid
            items={[
              { label: "Ledger records", value: models.length },
              { label: "Active models", value: activeModels.length, tone: "success", dot: true },
              highRisk.length > 0
                ? { label: "High/critical risk", value: highRisk.length, caption: "Requires watch", tone: "warning", dot: true }
                : { label: "High/critical risk", value: 0, caption: "None" },
              rmcbDue.length > 0
                ? { label: "RMCB SLA watch", value: rmcbDue.length, caption: "Due or overdue", tone: "danger", dot: true }
                : { label: "RMCB SLA watch", value: 0, caption: "On track" },
              annualReviewsDue.length > 0
                ? { label: "Annual review watch", value: annualReviewsDue.length, caption: "Due soon", tone: "warning", dot: true }
                : { label: "Annual review watch", value: 0, caption: "Compliant" },
              suspended.length > 0
                ? { label: "Suspended / kill switch", value: suspended.length, caption: "Suspended", tone: "danger", dot: true }
                : { label: "Suspended / kill switch", value: 0, caption: "All live" }
            ]}
          />

          {(rmcbDue.length > 0 || annualReviewsDue.length > 0 || suspended.length > 0) && (
            <div style={{ ...glassCard, border: "1px solid rgba(251, 146, 60, 0.35)", marginBottom: "22px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", color: "var(--accent-orange)", fontWeight: 700, marginBottom: "8px" }}>
                <ShieldAlert size={18} /> MRMF action queue
              </div>
              <div style={{ display: "grid", gap: "6px", color: "var(--text-secondary)", fontSize: "13px" }}>
                {rmcbDue.map(({ model, mrmf }) => (
                  <div key={`${model.id}-rmcb`}>
                    <strong>{model.displayName}</strong>: RMCB submission {isOverdue(mrmf?.oversightSubmissionDueAt) ? "overdue" : "due soon"} ({displayDate(mrmf?.oversightSubmissionDueAt)}).
                  </div>
                ))}
                {annualReviewsDue.map(({ model, mrmf }) => (
                  <div key={`${model.id}-review`}>
                    <strong>{model.displayName}</strong>: annual re-tiering review {isOverdue(mrmf?.annualReviewDueAt) ? "overdue" : "due soon"} ({displayDate(mrmf?.annualReviewDueAt)}).
                  </div>
                ))}
                {suspended.map(({ model }) => (
                  <div key={`${model.id}-suspended`}>
                    <strong>{model.displayName}</strong>: production route is suspended by kill-switch or approval gate.
                  </div>
                ))}
              </div>
            </div>
          )}

          {proof && (
            <LifecycleProofModal
              proof={proof}
              onClose={() => setProof(null)}
            />
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            {enriched.map(({ model, mrmf }) => {
              if (!mrmf) {
                return (
                  <div key={model.id} style={{ ...glassCard, border: "1px solid rgba(244, 63, 94, 0.45)" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
                      <div>
                        <div style={{ color: "var(--text-primary)", fontWeight: 700, fontSize: "16px" }}>{model.displayName}</div>
                        <div style={{ color: "var(--text-muted)", fontSize: "12px", marginTop: "2px" }}>
                          {model.id} · {model.runtimeTarget} · {model.providerModelId}
                        </div>
                      </div>
                      <Badge label="MRMF METADATA MISSING" color="var(--accent-rose)" />
                    </div>
                    <p style={{ color: "var(--text-secondary)", fontSize: "13px", margin: "14px 0 0", lineHeight: 1.5 }}>
                      This registered model cannot be represented as validated, approved, or deployable until its real lifecycle, ownership, risk-tier, and control evidence is recorded in the governed ledger.
                    </p>
                  </div>
                );
              }
              const expanded = expandedId === model.id;
              const rmcbOverdue = isOverdue(mrmf.oversightSubmissionDueAt) && mrmf.oversightApprovalStatus !== "APPROVED";
              const reviewOverdue = isOverdue(mrmf.annualReviewDueAt);
              const isThirdPartyOrHybrid = mrmf.origin === "THIRD_PARTY" || mrmf.origin === "HYBRID";
              const hasMissingEvidence = isThirdPartyOrHybrid && (
                mrmf.vendorDueDiligenceStatus !== "PASS" ||
                !mrmf.contractualAuditRights ||
                !mrmf.exitStrategyDocumented
              );
              // Fairness, Hallucination, Red Team, and Explainability are informative observability metrics and do not block production traffic eligibility
              const isNotEligible = model.status !== "APPROVED" || mrmf.lifecycleState !== "ACTIVE" || mrmf.productionSuspended || hasMissingEvidence;
              const riskTone: GovTone = mrmf.riskTier === "HIGH" || mrmf.riskTier === "CRITICAL" ? "danger" : mrmf.riskTier === "MEDIUM" ? "warning" : "success";
              const { title: modelTitle, version: modelVersion } = splitDisplayName(model.displayName);
              const owner = splitParenthetical(mrmf.businessOwner);
              const fairnessPill = assessmentPill("Fairness", mrmf.fairnessAssessmentInProgress, mrmf.fairnessScore, mrmf.fairnessEvaluationStatus, "neutral");
              const hallucinationPill = assessmentPill("Hallucination", mrmf.hallucinationAssessmentInProgress, mrmf.hallucinationAccuracy, mrmf.hallucinationEvaluationStatus, "warning");
              const checks: Array<{ label: string; state: GovCheckState }> = [
                { label: `RMCB ${mrmf.oversightApprovalStatus}`, state: checkState(mrmf.oversightApprovalStatus) },
                ...(model.task !== "embed"
                  ? [
                      { label: mrmf.fairnessAssessmentInProgress ? "Fairness assessing" : `Fairness ${mrmf.fairnessEvaluationStatus}`, state: mrmf.fairnessAssessmentInProgress ? ("watch" as const) : checkState(mrmf.fairnessEvaluationStatus) },
                      { label: mrmf.hallucinationAssessmentInProgress ? "Hallucination assessing" : `Hallucination ${mrmf.hallucinationEvaluationStatus}`, state: mrmf.hallucinationAssessmentInProgress ? ("watch" as const) : checkState(mrmf.hallucinationEvaluationStatus) }
                    ]
                  : []),
                { label: `Drift ${mrmf.driftStatus}`, state: checkState(mrmf.driftStatus) },
                { label: `Red team ${mrmf.redTeamStatus}`, state: checkState(mrmf.redTeamStatus) },
                { label: `Auto update ${mrmf.autoUpdateGuardrailStatus}`, state: checkState(mrmf.autoUpdateGuardrailStatus) }
              ];
              const busy = (key: string) => mutatingModelId === `${model.id}:${key}`;

              return (
                <GovCard key={model.id} highlight={expanded} tone={!expanded && (isNotEligible || rmcbOverdue || reviewOverdue) ? "danger" : undefined}>
                  <GovRecordHeader
                    icon={<FileText size={16} />}
                    title={modelTitle}
                    version={modelVersion}
                    subtitle={`${model.id} · ${model.runtimeTarget} · ${model.providerModelId}`}
                    badges={
                      <>
                        <GovPill tone={statusTone(mrmf.lifecycleState)}>{mrmf.lifecycleState.replace(/_/g, " ")}</GovPill>
                        <GovPill tone={riskTone} solid={riskTone === "danger"}>{mrmf.riskTier} RISK</GovPill>
                        <GovPill tone={statusTone(model.status)}>{model.status}</GovPill>
                        {hasMissingEvidence && <GovPill tone="danger" dot>EVIDENCE MISSING</GovPill>}
                        {isNotEligible && <GovPill tone="danger" dot>NOT ELIGIBLE</GovPill>}
                        {model.task !== "embed" && (
                          <>
                            <GovPill {...fairnessPill} title="Informative fairness result (blocks only where the approved framework says so)" />
                            <GovPill {...hallucinationPill} title="Informative hallucination result (blocks only where the approved framework says so)" />
                          </>
                        )}
                      </>
                    }
                  />

                  <GovRecordActions
                    left={
                      <>
                        {may.suspend && (mrmf.killSwitchEnabled || mrmf.productionSuspended) && mrmf.lifecycleState !== "DECOMMISSIONED" && (
                          <GovButton tone={mrmf.productionSuspended ? "success" : "danger"} disabled={busy("suspend")} onClick={() => setSuspendTarget({ model, suspend: !mrmf.productionSuspended })}>
                            {busy("suspend") ? "Updating…" : mrmf.productionSuspended ? "Reactivate" : "Suspend"}
                          </GovButton>
                        )}
                        <GovButton tone="purple" onClick={() => setEnterpriseTarget(model)} title={ENTERPRISE_BADGE_TITLE}>
                          Governance Actions <span className="snav__badge snav__badge--ee">EE</span>
                        </GovButton>
                        <GovButton
                          tone="info"
                          icon={<FileArchive size={13} />}
                          disabled={proofLoadingModelId === `${model.id}:proof`}
                          onClick={() => void loadLifecycleProof(model)}
                        >
                          {proofLoadingModelId === `${model.id}:proof` ? "Proof…" : "Proof"}
                        </GovButton>
                        {mrmf.lifecycleState === "DECOMMISSIONED" ? (
                          may.purge && <GovButton tone="danger" onClick={() => setPurgeTarget(model)} title="Model is decommissioned — permanently purge and remove completely from everywhere">
                            Purge Model
                          </GovButton>
                        ) : mrmf.pendingDecommission ? (
                          <GovButton tone="warning" onClick={() => setDecommissionDecisionTarget(model)}>
                            Decommissioning awaiting approval
                          </GovButton>
                        ) : (
                          may.decommission && (
                            <GovButton tone="warning" disabled={busy("decommission")} onClick={() => decommission(model)}>
                              Request decommissioning
                            </GovButton>
                          )
                        )}
                      </>
                    }
                    right={
                      <GovButtonGroup>
                        <GovButton
                          tone="neutral"
                          icon={<Download size={13} />}
                          disabled={proofLoadingModelId === `${model.id}:export`}
                          onClick={() => void exportLifecycleProof(model)}
                          title="Exports a certificate-signed PDF — a real, viewer-verifiable digital signature over the full document, tampering after export is detectable"
                        >
                          {proofLoadingModelId === `${model.id}:export` ? "Exporting…" : "Export Signed PDF"}
                        </GovButton>
                        <GovButton
                          tone="neutral"
                          onClick={() => setExpandedId(expanded ? null : model.id)}
                          aria-expanded={expanded}
                          aria-label={expanded ? `Collapse ${modelTitle}` : `Expand ${modelTitle}`}
                          title={expanded ? "Collapse record" : "Expand record"}
                          style={{ padding: "6px 8px" }}
                        >
                          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                        </GovButton>
                      </GovButtonGroup>
                    }
                  />

                  <GovKeyValueStrip
                    items={[
                      { label: "Owner", value: owner.main, sub: owner.detail, title: mrmf.businessOwner },
                      { label: "Validator", value: mrmf.independentValidator, title: mrmf.independentValidator },
                      { label: "Materiality", value: mrmf.materiality, ...(mrmf.materiality === "HIGH" || mrmf.materiality === "CRITICAL" ? { tone: "danger" as const } : {}) },
                      { label: "Complexity", value: mrmf.complexity },
                      { label: "Autonomy", value: mrmf.autonomy },
                      ...(mrmf.annualReviewDueAt ? [{ label: "Annual review", value: <span className="gov-mono">{displayDate(mrmf.annualReviewDueAt)}</span>, ...(reviewOverdue ? { tone: "danger" as const } : {}) }] : []),
                      ...(mrmf.oversightSubmissionDueAt ? [{ label: "RMCB SLA", value: <span className="gov-mono">{displayDate(mrmf.oversightSubmissionDueAt)}</span>, ...(rmcbOverdue ? { tone: "danger" as const } : {}) }] : []),
                      {
                        label: "Kill switch",
                        value: mrmf.killSwitchEnabled ? <GovPill tone="success" dot solid>Enabled</GovPill> : <GovPill tone="danger" dot solid>Missing</GovPill>
                      }
                    ]}
                  />

                  {expanded && (
                    <GovDetails>
                      <GovDetailSection title="Lifecycle & ownership" tone="success">
                        <GovField label="Origin" value={<span className="gov-code">{mrmf.origin}</span>} />
                        <GovField label="Developer" value={mrmf.modelDeveloper} />
                        <GovField label="Dataset" value={mrmf.datasetRef} empty="None named by the request" />
                        <PersonFieldValue label="Requested by" name={model.requestedByName} id={model.requestedBy} />
                        <PersonFieldValue label="Approved by" name={model.approvedByName} id={model.approvedBy} at={model.approvedAt} />
                        <PersonFieldValue label="Deployed by" name={model.deployedByName} id={model.deployedBy} at={model.deployedAt} />
                        <GovField label="10-year archive retain until" value={mrmf.archivalRetainUntil ? displayDate(mrmf.archivalRetainUntil) : undefined} empty="Not set" />
                      </GovDetailSection>

                      <GovDetailSection title="Lineage & vendor risk" tone={hasMissingEvidence ? "warning" : "neutral"}>
                        <GovField label="Upstream" value={mrmf.upstreamDependencies.length ? mrmf.upstreamDependencies.join(", ") : undefined} empty="None recorded" />
                        <GovField label="Downstream" value={mrmf.downstreamConsumers.length ? mrmf.downstreamConsumers.join(", ") : undefined} empty="None recorded" />
                        <GovField
                          label="Vendor due diligence"
                          value={<GovPill tone={statusTone(mrmf.vendorDueDiligenceStatus)} icon={mrmf.vendorDueDiligenceStatus === "PASS" ? "check" : undefined} solid>{mrmf.vendorDueDiligenceStatus.replace(/_/g, " ")}</GovPill>}
                        />
                        <GovField label="Audit rights" value={mrmf.contractualAuditRights ? "Captured" : undefined} empty="Missing" />
                        <GovField label="Exit strategy" value={mrmf.exitStrategyDocumented ? "Documented" : undefined} empty="Missing" />
                      </GovDetailSection>

                      <GovDetailSection title="Risk tier rationale" tone={checks.some((check) => check.state === "fail") ? "danger" : checks.every((check) => check.state === "pass") ? "success" : "warning"}>
                        <p style={{ margin: 0, fontSize: "12.5px", fontStyle: "italic", color: "var(--text-muted)", lineHeight: 1.55 }}>{mrmf.tierRationale}</p>
                        <GovChecklist items={checks} />
                      </GovDetailSection>

                      <GovDetailSection title="Responsible AI controls" tone={mrmf.productionSuspended ? "danger" : "success"}>
                        <GovField label="Explainability score" value={mrmf.explainabilityScore === null ? undefined : `${Math.round(mrmf.explainabilityScore * 100)}%`} empty="Not measured" />
                        <GovField label="XAI methods" value={mrmf.xaiMethods.length ? mrmf.xaiMethods.join(", ") : undefined} empty="Not set" />
                        <GovField label="Human override rate" value={mrmf.humanOverrideRatePercent === null ? undefined : `${mrmf.humanOverrideRatePercent}%`} empty="Not measured" />
                        <GovField
                          label="Production suspended"
                          value={
                            mrmf.productionSuspended ? (
                              <span style={{ color: "var(--accent-rose)", fontWeight: 600 }}>Yes (suspended)</span>
                            ) : (
                              <span style={{ color: "var(--accent-emerald)", fontWeight: 600 }}>No (operational)</span>
                            )
                          }
                        />
                      </GovDetailSection>
                    </GovDetails>
                  )}
                </GovCard>
              );
            })}
          </div>

        </>
      )}

      {enterpriseTarget && (
        <GovernanceModal title="Governance Actions" subtitle={enterpriseTarget.displayName} onClose={closeEnterprise}>
          <GovScope>
            <GovNotice tone="info">
              Validation reports, fairness, hallucination, red-team, out-of-sample and stress tests, drift monitoring, evidence and vendor
              due-diligence review, and board approvals are part of the Federis AI Enterprise Edition, which is commercially licensed and
              not included in the Apache-2.0 Community Edition you are running.
            </GovNotice>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "12px" }}>
              <a className="btn btn--primary" href={ENTERPRISE_CONTACT_URL} target="_blank" rel="noreferrer">
                Contact AI Arsenal
              </a>
              <GovButton tone="neutral" onClick={closeEnterprise}>
                Close
              </GovButton>
            </div>
          </GovScope>
        </GovernanceModal>
      )}

      {purgeTarget && (
        <GovernanceModal title="Purge model" subtitle={purgeTarget.displayName} onClose={closePurge}>
          <GovScope>
            <GovNotice tone="danger">Permanently removes this model's record, its provider registrations and its serving resources. Only a decommissioned model can be purged.</GovNotice>
            <ReasonForm label="Reason for purging (kept in the audit trail)" submitLabel="Purge Model" tone="danger" onSubmit={submitPurge} onCancel={closePurge} />
          </GovScope>
        </GovernanceModal>
      )}

      {decommissionModalTarget && (
        <GovernanceModal title="Request decommissioning" subtitle={decommissionModalTarget.displayName} onClose={closeDecommission} wide>
          <GovScope>
            <DecommissionRequestForm currentUserId={session.userId} onSubmit={submitDecommission} onCancel={closeDecommission} />
          </GovScope>
        </GovernanceModal>
      )}

      {decommissionDecisionTarget?.mrmf?.pendingDecommission && (
        <GovernanceModal title="Decommissioning approval" subtitle={decommissionDecisionTarget.displayName} onClose={closeDecommissionDecision} wide>
          <GovScope>
            <DecommissionPending
              pending={decommissionDecisionTarget.mrmf.pendingDecommission}
              currentUserId={session.userId}
              canDecide={may.decideDecommission}
              onDecide={submitDecommissionDecision}
            />
          </GovScope>
        </GovernanceModal>
      )}

      {suspendTarget && (
        <GovernanceModal title={suspendTarget.suspend ? "Suspend model route" : "Reactivate model route"} subtitle={suspendTarget.model.displayName} onClose={closeSuspend}>
          <GovScope>
            <ReasonForm
              label={suspendTarget.suspend ? "Reason for suspending this model route" : "Reason for reactivating this model route"}
              submitLabel={suspendTarget.suspend ? "Suspend" : "Reactivate"}
              tone={suspendTarget.suspend ? "danger" : "success"}
              onSubmit={submitSuspension}
              onCancel={closeSuspend}
            />
          </GovScope>
        </GovernanceModal>
      )}

      {typeof document !== "undefined" ? createPortal(
        <div className="toast-container">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast toast--${toast.type}`}>
              <span className="toast__content">{toast.text}</span>
              <button
                type="button"
                className="toast__close"
                onClick={() => setToasts((prev) => prev.filter((t) => t.id !== toast.id))}
              >
                ✕
              </button>
            </div>
          ))}
        </div>,
        document.body
      ) : null}
    </GovScope>
  );
}

export default ModelLedgerPanel;

// ── Lifecycle proof ─────────────────────────────────────────────────────────

// Status → pill tone: PASS green, WATCH amber, BLOCKED/FAIL rose, not
// applicable muted.
const proofStatusTone = (status: string): GovTone =>
  status === "BLOCKED" ? "danger" : status === "NOT_APPLICABLE" || status === "NOT APPLICABLE" ? "neutral" : statusTone(status);

const ProofTile = ({ title, status, text }: { title: string; status: string; text: string }) => (
  <div
    style={{
      background: "var(--gov-strip-bg)",
      borderRadius: "var(--gov-radius-sm)",
      padding: "12px 14px",
      display: "flex",
      flexDirection: "column",
      gap: "6px",
      minWidth: 0
    }}
  >
    <strong style={{ color: "var(--text-primary)", fontSize: "13px", lineHeight: 1.35, overflowWrap: "anywhere" }}>{title}</strong>
    <span style={{ alignSelf: "flex-start" }}>
      <GovPill tone={proofStatusTone(status)}>{status.replace(/_/g, " ")}</GovPill>
    </span>
    <p style={{ color: "var(--text-secondary)", fontSize: "12px", lineHeight: 1.5, margin: 0, overflowWrap: "anywhere" }}>{text}</p>
  </div>
);

const ProofSection = ({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) => (
  <GovCard as="section">
    <GovSectionHead title={title} actions={aside} />
    {children}
  </GovCard>
);

/**
 * Records the end of backup/benchmark use and sets or clears a legal hold
 * (RBI MRMF §§23-24). The backend allows Compliance and Platform Admin only.
 */
const LifecycleProofModal = ({
  proof,
  onClose
}: {
  proof: ModelLifecycleProofResponse;
  onClose: () => void;
}) => {
  // The dialog wires Escape and focus once per open; a stable close keeps a
  // parent re-render (realtime refresh) from re-running that.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const close = useCallback(() => onCloseRef.current(), []);
  const count = (status: string) => proof.regulatoryCoverage.filter((item) => item.evidenceStatus === status).length;
  const archive = proof.archiveEvidence;
  const facts: Array<[string, string]> = [
    ["Deployment gate", proof.deploymentGate.eligible ? "Eligible" : proof.deploymentGate.reasons.join(" ")],
    [
      "Archive retained until",
      !archive.retainUntil && archive.retainedAsBackupReference && !archive.backupReferenceEndedAt
        ? "Starts when backup/benchmark use ends"
        : displayDate(archive.retainUntil)
    ],
    ["Retention period", `${archive.retentionYears} years`],
    [
      "Backup/benchmark use ended",
      archive.backupReferenceEndedAt
        ? displayDate(archive.backupReferenceEndedAt)
        : archive.retainedAsBackupReference
          ? "Still in use"
          : "Not applicable"
    ],
    ["Legal hold", archive.legalHold?.active ? `Active: ${archive.legalHold.reason}` : "None"],
    ["Purge allowed", archive.purgeAllowed ? "Yes" : "No"],
    ["Archive reference", archive.archiveRef ?? "Not applicable"],
    ["Audit events", String(proof.auditTrail.length)]
  ];
  return (
    <GovernanceModal title="API Proof of Model Lifecycle" subtitle={proof.model.displayName} onClose={close} wide>
      <GovScope>
        <div className="gov-stack">
          <div>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
              <GovPill tone={proof.proof.checklistPassed ? "success" : "danger"}>{proof.proof.checklistPassed ? "CHECKLIST PASS" : "CHECKLIST BLOCKED"}</GovPill>
              <GovPill tone={riskTierTone[proof.calculatedRiskTier]}>{`RISK ${proof.model.mrmf?.riskTier ?? proof.calculatedRiskTier}`}</GovPill>
              <GovPill>{`RELEASES ${proof.releasePlans.length}`}</GovPill>
              <GovPill>{`APPROVALS ${proof.approvalTrail.length}`}</GovPill>
            </div>
            <GovKeyValueStrip
              items={[
                { label: "Proof", value: <span className="gov-mono">{proof.proof.proofId}</span>, wrap: true },
                { label: "Event hash", value: <span className="gov-mono">{proof.proof.eventHash ?? "validation-mode"}</span>, wrap: true }
              ]}
            />
          </div>

          <ProofSection title="Lifecycle stages">
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 220px), 1fr))", gap: "10px" }}>
              {proof.lifecycleStages.map((item) => (
                <ProofTile key={item.id} title={item.label} status={item.status} text={item.summary} />
              ))}
            </div>
          </ProofSection>

          <ProofSection
            title="MRMF coverage matrix"
            aside={
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                <GovPill tone="success">{`PASS ${count("PASS")}`}</GovPill>
                <GovPill tone="warning">{`WATCH ${count("WATCH")}`}</GovPill>
                <GovPill tone="danger">{`BLOCKED ${count("BLOCKED")}`}</GovPill>
              </div>
            }
          >
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 240px), 1fr))", gap: "10px" }}>
              {proof.regulatoryCoverage.map((item) => (
                <ProofTile key={item.controlId} title={`${item.controlId} · ${item.area}`} status={item.evidenceStatus} text={item.requirement} />
              ))}
            </div>
          </ProofSection>

          <ProofSection title="Deployment and archive">
            <dl className="gov-kv" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", margin: 0 }}>
              {facts.map(([label, value]) => (
                <div key={label} style={{ minWidth: 0 }}>
                  <dt className="gov-kv__label">{label}</dt>
                  <dd className="gov-kv__value" style={{ margin: "4px 0 0", lineHeight: 1.5 }}>{value}</dd>
                </div>
              ))}
            </dl>
          </ProofSection>
        </div>
      </GovScope>
    </GovernanceModal>
  );
};