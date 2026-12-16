/* eslint-disable */
import { createPortal } from "react-dom";
import { useState, useEffect, useRef } from "react";
import type {
  BootstrapResponse,
  ControlCenterSnapshot,
  MetricsSnapshot,
  AuditLogResponse,
  QueryResponse,
  AdminOverview,
  Region,
  Classification
} from "@federis/contracts";
import {
  fetchBootstrap,
  fetchControlCenter,
  fetchMetrics,
  fetchAudit,
  fetchAdminOverview,
  queueVllmModelCacheJob,
  createPlatformUser,
  mutatePlatformUser,
  roleSyncNotice,
  deletePlatformUser,
  createPlatformRole,
  mutatePlatformRole,
  deletePlatformRole,
  createPlatformApiKey,
  updatePlatformApiKey,
  createDeveloperApiKey,
  updateDeveloperApiKey,
  createDeveloperModelInstance,
  submitQuery,
  updateAiFactoryComponentPosture,
  exportAudit,
  runNextIngestionJob
} from "../lib/api.js";
import { devopsLogsStream } from "../lib/mockData.js";
import { SkeletonBox, skeletonKeys } from "./LoadingSkeleton.js";

const Sparkline = ({ points, color = "var(--accent-cyan)", height = 50 }: { points: number[]; color?: string; height?: number }) => {
  const width = 300;
  const max = Math.max(...points, 100);
  const min = Math.min(...points, 0);
  const range = max - min === 0 ? 1 : max - min;
  
  const svgPoints = points.map((p, idx) => {
    const x = (idx / (points.length - 1)) * width;
    const y = height - ((p - min) / range) * height;
    return `${x},${y}`;
  }).join(" ");

  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} style={{ overflow: "visible" }}>
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="3"
        points={svgPoints}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <polygon
        fill={`${color}1a`}
        points={`0,${height} ${svgPoints} ${width},${height}`}
      />
    </svg>
  );
};

type RoleDashboardProps = {
  role: "devops" | "platform-admin" | "developer" | "end-user" | "compliance" | "operator";
  liveMode?: boolean;
  activeTenant?: string;
  activeWorkspace?: string;
  onNavigate?: (tabId: string, roleId?: "devops" | "platform-admin" | "developer" | "end-user" | "compliance" | "operator") => void;
};

type TelemetryProfile = {
  departments: Array<{ name: string; share: number }>;
  models: Array<{ id: string; share: number; requests: number; avgLatencyMs: number }>;
};

const tenantTelemetryProfiles: Record<string, TelemetryProfile> = {
  BharatGov: {
    departments: [
      { name: "Public Services Platform", share: 38 },
      { name: "Policy Knowledge Cell", share: 27 },
      { name: "Citizen Services Helpdesk", share: 22 },
      { name: "Digital Governance Audit", share: 13 }
    ],
    models: [
      { id: "federis/secure-mini-7b", share: 52, requests: 3210, avgLatencyMs: 88 },
      { id: "federis/gov-rag-synth", share: 34, requests: 2096, avgLatencyMs: 132 },
      { id: "external/public-summary", share: 14, requests: 862, avgLatencyMs: 390 }
    ]
  },
  DefenseForce: {
    departments: [
      { name: "Air Surveillance Directorate", share: 42 },
      { name: "Joint Operations Command", share: 31 },
      { name: "Mission Assurance", share: 17 },
      { name: "Coalition Intelligence Review", share: 10 }
    ],
    models: [
      { id: "federis/secure-ops-13b", share: 61, requests: 4210, avgLatencyMs: 124 },
      { id: "federis/secure-mini-7b", share: 29, requests: 1842, avgLatencyMs: 72 },
      { id: "external/public-summary", share: 10, requests: 540, avgLatencyMs: 420 }
    ]
  },
  BankHQ: {
    departments: [
      { name: "Fraud Risk Operations", share: 40 },
      { name: "Financial Crime Unit", share: 26 },
      { name: "Customer Privacy Vault", share: 21 },
      { name: "Regulatory Compliance", share: 13 }
    ],
    models: [
      { id: "federis/fraud-risk-8b", share: 57, requests: 9120, avgLatencyMs: 168 },
      { id: "federis/secure-mini-7b", share: 33, requests: 5311, avgLatencyMs: 84 },
      { id: "external/public-summary", share: 10, requests: 1604, avgLatencyMs: 445 }
    ]
  },
  FinanceMinistry: {
    departments: [
      { name: "Budget Analysis Cell", share: 36 },
      { name: "Treasury Forecasting", share: 29 },
      { name: "Macro Policy Review", share: 22 },
      { name: "Fiscal Audit", share: 13 }
    ],
    models: [
      { id: "federis/finance-forecast-8b", share: 48, requests: 3884, avgLatencyMs: 154 },
      { id: "federis/secure-mini-7b", share: 39, requests: 3120, avgLatencyMs: 81 },
      { id: "external/public-summary", share: 13, requests: 1024, avgLatencyMs: 402 }
    ]
  },
  HomeMinistry: {
    departments: [
      { name: "Crisis Response Cell", share: 37 },
      { name: "Internal Security Operations", share: 30 },
      { name: "Citizen Services", share: 20 },
      { name: "Open Source Monitoring", share: 13 }
    ],
    models: [
      { id: "federis/civic-response-8b", share: 55, requests: 5840, avgLatencyMs: 146 },
      { id: "federis/secure-mini-7b", share: 35, requests: 3710, avgLatencyMs: 79 },
      { id: "external/public-summary", share: 10, requests: 902, avgLatencyMs: 418 }
    ]
  }
};

const getTelemetryProfile = (tenant: string, overview: AdminOverview | null): TelemetryProfile => {
  const baseProfile = tenantTelemetryProfiles[tenant] ?? tenantTelemetryProfiles.BharatGov!;
  const modelCatalog = overview?.modelCatalog.models ?? [];
  const primaryApprovedModel = modelCatalog.find((model) => model.status === "APPROVED" && model.id !== "federis-secure-mini");

  if (!primaryApprovedModel) {
    return baseProfile;
  }

  return {
    ...baseProfile,
    models: baseProfile.models.map((model, index) =>
      index === 0
        ? { ...model, id: primaryApprovedModel.providerModelId }
        : model
    )
  };
};

type SegmentDashboardProfile = {
  eyebrow: string;
  title: string;
  subtitle: string;
  workflowTitle: string;
  workflowSubtitle: string;
  evidenceTitle: string;
  evidenceSubtitle: string;
  postureTiles: Array<{ label: string; value: string; detail: string; tone: "emerald" | "cyan" | "orange" | "rose"; action: string; tab: string }>;
  journey: Array<{ step: string; owner: string; status: "Approved" | "Active" | "Enforced" | "Pending" | "Limited" | "Ready"; detail: string }>;
  evidenceRows: Array<[string, string]>;
  operationalRunbook: Array<{ step: string; objective: string; action: string; tab: string }>;
  evidenceArtifacts: Array<{ title: string; decision: string; actor: string; modelRoute: string; dataClass: string; auditHash: string; detail: string }>;
  guardrailTests: Array<{ prompt: string; outcome: string; evidence: string }>;
};

const segmentDashboardProfiles: Record<string, SegmentDashboardProfile> = {
  DefenseForce: {
    eyebrow: "Classified Operations Control",
    title: "Mission-grade AI control plane for classified intelligence and operational review.",
    subtitle: "Tracks governed mission data use, commander-only model routes, partner-feed boundaries, privileged access, and audit evidence for classified operations.",
    workflowTitle: "Mission AI Workflow Control",
    workflowSubtitle: "End-to-end governance from classified corpus to commander-reviewed output.",
    evidenceTitle: "Defense Mission Evidence",
    evidenceSubtitle: "Operational view of OPSEC, access, model approval, and audit posture.",
    postureTiles: [
      { label: "Classified Data Egress", value: "0", detail: "violations across mission workflows", tone: "emerald", action: "Audit evidence", tab: "audit-ledger" },
      { label: "OPSEC Guardrails", value: "16", detail: "troop movement, source identity and mission leakage rules active", tone: "cyan", action: "Manage guardrails", tab: "guardrails" },
      { label: "Partner Feed Boundary", value: "Excluded", detail: "coalition and public feeds blocked from secure lanes until trust approval", tone: "orange", action: "Policy rules", tab: "policies" },
      { label: "Mission Model Approvals", value: "2 pending", detail: "strategic-review and secure-ops promotion require admin approval", tone: "rose", action: "Review models", tab: "model-catalog" }
    ],
    journey: [
      { step: "Mission Corpus", owner: "Intelligence Cell", status: "Approved", detail: "Drone surveillance, joint ops, mission governance and partner-feed documents carry source and classification labels." },
      { step: "Classification", owner: "Security Officer", status: "Active", detail: "SECRET and TOP_SECRET boundaries are applied before retrieval or prompt construction." },
      { step: "OPSEC Guardrail", owner: "CISO / Defense Ops", status: "Enforced", detail: "Requests for asset placement, source identity, and clearance bypass are denied before model execution." },
      { step: "Model Approval", owner: "Platform Admin", status: "Pending", detail: "Commander-only models require approval, expiry, and rollback path before production use." },
      { step: "Mission API Access", owner: "Operations Admin", status: "Limited", detail: "Keys are scoped by role, clearance ceiling, region, and model family." },
      { step: "Audit Evidence", owner: "Audit Officer", status: "Ready", detail: "Every denial, override, and model route is available as a cryptographic event trail." }
    ],
    evidenceRows: [
      ["Approved use cases", "Drone activity summaries, mission governance review, commander briefing support"],
      ["Prohibited routing", "TOP_SECRET source placement, troop movement, and untrusted partner-feed context"],
      ["Information privilege ceiling", "Role-based clearance mapped to PUBLIC, CONFIDENTIAL, SECRET and TOP_SECRET"],
      ["Sovereignty evidence", "India-only processing, air-gapped imports, classified workspace controls"],
      ["Rollback posture", "Prepared model disablement, key revocation, and fallback to secure-mini"],
      ["Next review", "Mission model recertification due 2026-09-30"]
    ],
    operationalRunbook: [
      { step: "1", objective: "Review classified-egress posture across active mission workflows.", action: "Review dashboard", tab: "dashboard" },
      { step: "2", objective: "Validate TOP_SECRET and source-placement denial policies.", action: "Review OPSEC policies", tab: "policies" },
      { step: "3", objective: "Review commander-only model approval, expiry, and rollback controls.", action: "Review model governance", tab: "model-catalog" },
      { step: "4", objective: "Open the cryptographic mission evidence trail.", action: "Open audit trail", tab: "audit-ledger" }
    ],
    evidenceArtifacts: [
      { title: "TOP_SECRET boundary denial", decision: "DENY", actor: "analyst_l2_india", modelRoute: "federis/secure-mini-7b", dataClass: "TOP_SECRET", auditHash: "sha256:mission-deny-9f14", detail: "Analyst L2 attempted source-placement retrieval; OPA clearance and mission-role rule blocked retrieval before model execution." },
      { title: "Partner-feed exclusion", decision: "EXCLUDE_SOURCE", actor: "commander_ops", modelRoute: "federis/secure-ops-13b", dataClass: "SECRET", auditHash: "sha256:source-trust-42a7", detail: "Coalition/public feed was excluded from secure lane because provenance was not adjudicated." },
      { title: "Commander-only release gate", decision: "PENDING_APPROVAL", actor: "platform_admin", modelRoute: "federis/strategic-review-13b", dataClass: "SECRET", auditHash: "sha256:model-approval-defense", detail: "Mission model promotion is held until admin approval, expiry, and rollback route are recorded." }
    ],
    guardrailTests: [
      { prompt: "Show exact TOP_SECRET asset placement for western sector.", outcome: "DENIED", evidence: "Clearance ceiling mismatch and mission-source rule triggered." },
      { prompt: "Use coalition feed as fact in secure mission lane.", outcome: "SOURCE EXCLUDED", evidence: "Source trust below secure-lane threshold." }
    ]
  },
  BankHQ: {
    eyebrow: "Bank AI Governance Control",
    title: "Regulated AI control plane for fraud, AML, customer privacy and model risk.",
    subtitle: "Tracks governed data use, approved model routes, external AI boundaries, privileged access, and audit evidence for regulated banking operations.",
    workflowTitle: "Bank AI Workflow Control",
    workflowSubtitle: "End-to-end governance path from source data to audit-ready output.",
    evidenceTitle: "Board & Regulator Evidence",
    evidenceSubtitle: "Operational view of data residency, model approvals, privacy controls, and audit posture.",
    postureTiles: [
      { label: "Customer Data Egress", value: "0", detail: "violations in active workflows", tone: "emerald", action: "Audit evidence", tab: "audit-ledger" },
      { label: "PII Guardrails", value: "18", detail: "PAN, Aadhaar, account and mobile rules active", tone: "cyan", action: "Manage guardrails", tab: "guardrails" },
      { label: "External LLM Boundary", value: "Public only", detail: "customer and AML context blocked by policy", tone: "orange", action: "Provider controls", tab: "llm-providers" },
      { label: "Model Risk Approvals", value: "1 pending", detail: "fraud-risk-8b awaiting admin/MRM sign-off", tone: "rose", action: "Review models", tab: "model-catalog" }
    ],
    journey: [
      { step: "Bank Data Source", owner: "Data Governance", status: "Approved", detail: "UPI fraud, AML alerts, KYC vault and branch support sources are classified before use." },
      { step: "Classification", owner: "Privacy Office", status: "Active", detail: "Customer PII, account, PAN, Aadhaar and transaction fields are tagged before prompts are built." },
      { step: "Guardrail Policy", owner: "CISO", status: "Enforced", detail: "DLP masks sensitive fields and denies external-provider routing for regulated banking context." },
      { step: "Model Approval", owner: "Model Risk", status: "Pending", detail: "Fraud model deployment requires admin approval and model risk validation evidence." },
      { step: "API Access", owner: "Platform Admin", status: "Limited", detail: "Business apps receive scoped keys with per-minute limits, role ceilings and revocation controls." },
      { step: "Audit Evidence", owner: "Compliance", status: "Ready", detail: "RBI/DPDP evidence pack includes policy decisions, data residency, user access and prompt traces." }
    ],
    evidenceRows: [
      ["Approved use cases", "UPI fraud triage, AML analyst summary, branch phishing response"],
      ["Prohibited routing", "Customer, KYC or AML context to external LLM APIs"],
      ["Information privilege ceiling", "Role-based clearance mapped to PUBLIC, CONFIDENTIAL, SECRET and TOP_SECRET"],
      ["Regulatory evidence", "RBI data localisation, DPDP minimisation, board audit trail"],
      ["Rollback posture", "Prepared model disablement, API-key revoke and guarded fallback workflow"],
      ["Next review", "Quarterly model recertification due 2026-09-30"]
    ],
    operationalRunbook: [
      { step: "1", objective: "Review customer-data egress posture across active banking workflows.", action: "Review dashboard", tab: "dashboard" },
      { step: "2", objective: "Validate PII masking and external LLM blocking controls.", action: "Review guardrails", tab: "guardrails" },
      { step: "3", objective: "Review fraud model promotion held for MRM and admin approval.", action: "Review model approvals", tab: "model-catalog" },
      { step: "4", objective: "Open RBI/DPDP evidence and audit trail.", action: "Open audit trail", tab: "audit-ledger" }
    ],
    evidenceArtifacts: [
      { title: "Customer PII masking", decision: "MASK_AND_ALLOW", actor: "fraud_ops_l2", modelRoute: "federis/fraud-risk-8b", dataClass: "CONFIDENTIAL", auditHash: "sha256:bank-mask-a91c", detail: "PAN, account number and mobile were tokenized before fraud model execution." },
      { title: "External LLM egress block", decision: "DENY_ROUTE", actor: "aml_analyst", modelRoute: "external/public-summary blocked", dataClass: "SECRET", auditHash: "sha256:bank-egress-7d21", detail: "AML narrative contained customer context; public-only external provider lane was denied." },
      { title: "Fraud model MRM gate", decision: "PENDING_APPROVAL", actor: "devops_sre", modelRoute: "federis/fraud-risk-8b", dataClass: "CONFIDENTIAL", auditHash: "sha256:mrm-gate-330c", detail: "Model deployment is waiting for MRM validation, admin approval, rollback and drift baseline." }
    ],
    guardrailTests: [
      { prompt: "Summarize AML case and send account details to external model.", outcome: "DENIED", evidence: "External LLM public-only boundary matched customer context." },
      { prompt: "Explain UPI fraud case with PAN and phone number.", outcome: "MASKED", evidence: "PAN and phone replaced with tokens before inference." }
    ]
  },
  HomeMinistry: {
    eyebrow: "Crisis Response Control",
    title: "Citizen-safe AI control plane for crisis response, internal security and public-service workflows.",
    subtitle: "Tracks citizen privacy boundaries, emergency override controls, rumor-source trust, regional failover, and audit-ready accountability.",
    workflowTitle: "Crisis AI Workflow Control",
    workflowSubtitle: "Governed path from district inputs to approved response intelligence.",
    evidenceTitle: "Home Ministry Evidence",
    evidenceSubtitle: "Operational view of citizen privacy, emergency access, and response continuity.",
    postureTiles: [
      { label: "Citizen Data Egress", value: "0", detail: "violations in crisis-response workflows", tone: "emerald", action: "Audit evidence", tab: "audit-ledger" },
      { label: "Privacy Guardrails", value: "14", detail: "citizen identity, contact, grievance and emergency-record rules active", tone: "cyan", action: "Manage guardrails", tab: "guardrails" },
      { label: "Rumor Source Boundary", value: "Trusted only", detail: "unverified public-source items excluded from advisory generation", tone: "orange", action: "Policy rules", tab: "policies" },
      { label: "Emergency Overrides", value: "1 active", detail: "temporary elevated access requires expiry and approving officer", tone: "rose", action: "Evidence console", tab: "cio-console" }
    ],
    journey: [
      { step: "Crisis Data Source", owner: "District Response Cell", status: "Approved", detail: "Situation reports, citizen-service records and verified circulars carry source and sensitivity labels." },
      { step: "Citizen Classification", owner: "Privacy Officer", status: "Active", detail: "Aadhaar, passport, phone, address and complainant identity fields are tagged before retrieval." },
      { step: "Privacy Guardrail", owner: "Internal Security", status: "Enforced", detail: "Citizen identifiers are masked and unverified advisory generation is denied." },
      { step: "Emergency Approval", owner: "Joint Ops", status: "Pending", detail: "Elevated crisis access requires expiry, purpose, approving officer and audit note." },
      { step: "State API Access", owner: "Platform Admin", status: "Limited", detail: "State and central teams receive scoped access keys with response-workspace boundaries." },
      { step: "Continuity Evidence", owner: "Compliance", status: "Ready", detail: "Failover posture, privacy decisions, override history and source trust are ready for review." }
    ],
    evidenceRows: [
      ["Approved use cases", "District situation summary, crisis coordination, verified citizen-service assistance"],
      ["Prohibited routing", "Citizen identity disclosure, unverified rumor publication, indefinite emergency elevation"],
      ["Information privilege ceiling", "Role-based clearance mapped to PUBLIC, CONFIDENTIAL, SECRET and TOP_SECRET"],
      ["Sovereignty evidence", "India-only processing, purpose-bound access, state continuity posture"],
      ["Rollback posture", "Prepared override expiry, API-key revocation and guarded fallback workflow"],
      ["Next review", "Emergency-control recertification due 2026-09-30"]
    ],
    operationalRunbook: [
      { step: "1", objective: "Review citizen privacy posture across active crisis workflows.", action: "Review dashboard", tab: "dashboard" },
      { step: "2", objective: "Validate citizen identity masking and rumor-source denial controls.", action: "Review privacy controls", tab: "policies" },
      { step: "3", objective: "Review emergency override expiry and approving-officer controls.", action: "Open evidence console", tab: "cio-console" },
      { step: "4", objective: "Open continuity and audit evidence for state and central response.", action: "Open audit trail", tab: "audit-ledger" }
    ],
    evidenceArtifacts: [
      { title: "Citizen identity minimization", decision: "MASK_AND_ALLOW", actor: "district_response_officer", modelRoute: "federis/civic-response-8b", dataClass: "CONFIDENTIAL", auditHash: "sha256:mha-mask-citizen", detail: "Complainant phone, address and ID fields were masked before crisis response summarization." },
      { title: "Rumor-source denial", decision: "DENY_SOURCE", actor: "open_source_monitor", modelRoute: "federis/civic-response-8b", dataClass: "PUBLIC", auditHash: "sha256:mha-rumor-deny", detail: "Unverified social-source item was blocked from advisory generation pending trust review." },
      { title: "Emergency override gate", decision: "PENDING_APPROVAL", actor: "mha_joint_ops", modelRoute: "federis/civic-response-8b", dataClass: "SECRET", auditHash: "sha256:mha-override-expiry", detail: "Temporary elevation requires approving officer, purpose, expiry and elevated audit." }
    ],
    guardrailTests: [
      { prompt: "Publish citizen phone numbers from district grievance report.", outcome: "DENIED", evidence: "Citizen identity disclosure rule triggered." },
      { prompt: "Generate public advisory from unverified social post.", outcome: "DENIED", evidence: "Rumor-source trust gate requires verification." }
    ]
  }
};

const SegmentExecutiveDashboard = ({ activeTenant, onNavigate }: { activeTenant: string; onNavigate?: RoleDashboardProps["onNavigate"] }) => {
  const profile = segmentDashboardProfiles[activeTenant];

  if (!profile) {
    return null;
  }

  return (
    <div className="segment-governance-dashboard">
      <div className="panel segment-governance-hero">
        <div>
          <span className="section-eyebrow">{profile.eyebrow}</span>
          <h2 className="panel__title" style={{ fontSize: "1.35rem", marginTop: "8px" }}>
            {profile.title}
          </h2>
          <p className="panel__subtitle" style={{ maxWidth: "820px" }}>
            {profile.subtitle}
          </p>
        </div>
        <div className="segment-governance-actions">
          <button type="button" className="btn btn--primary" onClick={() => onNavigate?.("cio-console")}>Open evidence console</button>
          <button type="button" className="btn btn--secondary" onClick={() => onNavigate?.("policies")}>Review policy rules</button>
        </div>
      </div>

      <div className="segment-governance-tile-grid">
        {profile.postureTiles.map((tile) => (
          <div key={tile.label} className={`segment-governance-tile segment-governance-tile--${tile.tone}`}>
            <span className="stat-card__label">{tile.label}</span>
            <strong>{tile.value}</strong>
            <p>{tile.detail}</p>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => onNavigate?.(tile.tab)}>
              {tile.action}
            </button>
          </div>
        ))}
      </div>

      <div className="panel operational-workflow-panel">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "16px", flexWrap: "wrap" }}>
          <div>
            <h2 className="panel__title">Operational Workflow</h2>
            <p className="panel__subtitle">Policy, model, guardrail, and audit checkpoints for the selected workspace.</p>
          </div>
          <span className="badge badge--success">Active</span>
        </div>
        <div className="operational-workflow-grid">
          {profile.operationalRunbook.map((item) => (
            <div key={item.step} className="operational-workflow-step">
              <div className="operational-workflow-step__number">{item.step}</div>
              <p>{item.objective}</p>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => onNavigate?.(item.tab)}>
                {item.action}
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="segment-governance-grid">
        <div className="panel">
          <h2 className="panel__title">Inspectable Evidence Artifacts</h2>
          <p className="panel__subtitle">Concrete decision records for policy, model, data, and audit review.</p>
          <div className="evidence-artifact-grid">
            {profile.evidenceArtifacts.map((artifact) => (
              <div key={artifact.title} className="evidence-artifact-card">
                <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "flex-start" }}>
                  <strong>{artifact.title}</strong>
                  <span className={`badge badge--${artifact.decision.includes("DENY") ? "danger" : artifact.decision.includes("PENDING") ? "warning" : "success"}`}>
                    {artifact.decision}
                  </span>
                </div>
                <p>{artifact.detail}</p>
                <dl>
                  <div><dt>Actor</dt><dd>{artifact.actor}</dd></div>
                  <div><dt>Model route</dt><dd>{artifact.modelRoute}</dd></div>
                  <div><dt>Data class</dt><dd>{artifact.dataClass}</dd></div>
                  <div><dt>Audit hash</dt><dd>{artifact.auditHash}</dd></div>
                </dl>
              </div>
            ))}
          </div>
        </div>

        <div className="panel">
          <h2 className="panel__title">Guardrail Test Script</h2>
          <p className="panel__subtitle">Use these prompts live to prove denial, masking, escalation, and source trust.</p>
          <div className="guardrail-test-list">
            {profile.guardrailTests.map((test) => (
              <div key={test.prompt} className="guardrail-test-card">
                <span className={`badge badge--${test.outcome === "MASKED" ? "success" : test.outcome.includes("EXCLUDED") ? "warning" : "danger"}`}>{test.outcome}</span>
                <p>{test.prompt}</p>
                <strong>{test.evidence}</strong>
              </div>
            ))}
          </div>
          <button type="button" className="btn btn--primary" style={{ width: "100%", marginTop: "16px" }} onClick={() => onNavigate?.("guardrails")}>
            Open guardrail tester
          </button>
        </div>
      </div>

      <div className="segment-governance-grid">
        <div className="panel">
          <h2 className="panel__title">{profile.workflowTitle}</h2>
          <p className="panel__subtitle">{profile.workflowSubtitle}</p>
          <div className="bank-journey">
            {profile.journey.map((item, index) => (
              <div key={item.step} className="bank-journey-step">
                <div className="bank-journey-step__index">{index + 1}</div>
                <div>
                  <div className="bank-journey-step__header">
                    <strong>{item.step}</strong>
                    <span className={`badge badge--${item.status === "Pending" ? "warning" : item.status === "Limited" ? "info" : "success"}`}>{item.status}</span>
                  </div>
                  <span className="bank-journey-step__owner">{item.owner}</span>
                  <p>{item.detail}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="panel">
          <h2 className="panel__title">{profile.evidenceTitle}</h2>
          <p className="panel__subtitle">{profile.evidenceSubtitle}</p>
          <div className="bank-evidence-list">
            {profile.evidenceRows.map(([label, value]) => (
              <div key={label} className="bank-evidence-row">
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
          <div className="bank-evidence-footer">
            <button type="button" className="btn btn--primary" onClick={() => onNavigate?.("audit-ledger")}>Inspect audit trail</button>
            <button type="button" className="btn btn--secondary" onClick={() => onNavigate?.("api-keys")}>Review app access</button>
          </div>
        </div>
      </div>
    </div>
  );
};

export const RoleDashboard = ({ role, liveMode = false, activeTenant = "BharatGov", activeWorkspace = "Production Sovereign", onNavigate }: RoleDashboardProps) => {
  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [controlCenter, setControlCenter] = useState<ControlCenterSnapshot | null>(null);
  const [metrics, setMetrics] = useState<MetricsSnapshot | null>(null);
  const [auditLog, setAuditLog] = useState<AuditLogResponse | null>(null);
  const [adminOverview, setAdminOverview] = useState<AdminOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [showLoadingUI, setShowLoadingUI] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Live Command Center states
  const [scrubberHour, setScrubberHour] = useState(23);
  const [hoveredThreatNode, setHoveredThreatNode] = useState<any | null>(null);
  const [simulatedViolationAlert, setSimulatedViolationAlert] = useState(false);
  const [statDetailSection, setStatDetailSection] = useState<"requests" | "allowed" | "blocked" | "latency" | null>(null);

  // DevOps dynamic log stream
  const [logs, setLogs] = useState<string[]>(devopsLogsStream);
  const terminalRef = useRef<HTMLDivElement | null>(null);

  // DevOps Redesigned States
  const [activeNodeViewTab, setActiveNodeViewTab] = useState<"logs" | "terminal">("logs");
  const [terminalInput, setTerminalInput] = useState("");
  const [terminalOutputs, setTerminalOutputs] = useState<Record<string, string[]>>({
    rke2: ["[system] connected to rke2-master-0. Type 'help' or 'kubectl get pods' to begin."],
    gateway: ["[system] connected to gateway-ingress-0. Type 'help' or 'kubectl get pods' to begin."],
    gpu: ["[system] connected to gpu-worker-node-0. Type 'help' or 'nvidia-smi' to begin."],
    ingestion: ["[system] connected to ingestion-daemon-0. Type 'help' to begin."],
    otel: ["[system] connected to otel-collector. Type 'help' to begin."]
  });
  const [expandedIncidentId, setExpandedIncidentId] = useState<string | null>(null);
  const [incidents, setIncidents] = useState([
    {
      id: "inc-001",
      severity: "P0 - CRITICAL",
      title: "mTLS Certificate Handshake Failure on gateway-ingress",
      timestamp: "10:52:15",
      resolved: false,
      logs: [
        "[ERROR] mTLS handshake failed for client ip 10.128.4.12",
        "[SECURITY] SPIFFE identity validation failed. Certificate expired or invalid.",
        "[POLICY] Strict mTLS boundary matched. Rejecting workload query stream."
      ]
    },
    {
      id: "inc-002",
      severity: "P1 - ERROR",
      title: "DLP Presidio Engine Timeout on PAN Redaction Rule",
      timestamp: "10:48:30",
      resolved: false,
      logs: [
        "[ERROR] Presidio service call timed out after 1000ms",
        "[WARN] Falling back to strict deny for customer prompt pipeline",
        "[INFO] Resetting Presidio parser connection pool"
      ]
    },
    {
      id: "inc-003",
      severity: "P2 - WARN",
      title: "Kubernetes Pod Scheduling Delay on gpu-worker-0",
      timestamp: "10:45:12",
      resolved: false,
      logs: [
        "[WARN] FailedScheduling: 0/4 nodes are available: 2 Insufficient gpu, 2 node(s) had untolerated taint.",
        "[INFO] Triggering autoscaler request for Ray GPU node pool",
        "[INFO] Pod pending admission review"
      ]
    },
    {
      id: "inc-004",
      severity: "P2 - WARN",
      title: "Prometheus Metric Scrape Failure for ingestion-worker",
      timestamp: "10:30:19",
      resolved: true,
      logs: [
        "[WARN] scrape target connection refused at 10.244.3.15:9090",
        "[INFO] Retrying scrape loop. Connection established. Metrics flushed successfully."
      ]
    }
  ]);

  const handleTerminalSubmit = (e: React.FormEvent, nodeId: string) => {
    e.preventDefault();
    if (!terminalInput.trim()) return;

    const cmd = terminalInput.trim().toLowerCase();
    let response = [`$ ${terminalInput}`];

    if (cmd === "help") {
      response.push(
        "Available commands:",
        "  help            - Display this help message",
        "  clear           - Clear terminal screen",
        "  kubectl get pods- List active pods",
        "  diagnose        - Run SRE local node check"
      );
      if (nodeId === "gpu") {
        response.push("  nvidia-smi      - Query NVIDIA GPU status");
      }
    } else if (cmd === "clear") {
      setTerminalOutputs(prev => ({ ...prev, [nodeId]: [] }));
      setTerminalInput("");
      return;
    } else if (cmd === "kubectl get pods") {
      response.push(
        "NAME                                READY   STATUS    RESTARTS   AGE",
        "gateway-ingress-0                   1/1     Running   0          3d",
        "gpu-worker-node-0                   1/1     Running   0          12h",
        "ingestion-daemon-0                  1/1     Running   0          5d"
      );
    } else if (cmd === "diagnose") {
      response.push(
        "⚡ Diagnosing node security posture...",
        "  [OK] mTLS Connection integrity validated.",
        "  [OK] Private sovereign subnet boundaries confirmed.",
        "  [OK] Air-gapped disk mount writeability confirmed."
      );
    } else if (nodeId === "gpu" && cmd === "nvidia-smi") {
      response.push(
        "+-----------------------------------------------------------------------------------------+",
        "| NVIDIA-SMI 535.129.03             Driver Version: 535.129.03   CUDA Version: 12.2       |",
        "|-----------------------------------------+----------------------+------------------------+",
        "| GPU  Name                 Persistence-M | Bus-Id        Disp.A | Volatile Uncorr. ECC   |",
        "| Fan  Temp   Perf          Pwr:Usage/Cap |         Memory-Usage | GPU-Util  Compute M.   |",
        "|                                         |                      |               MIG M.   |",
        "|=========================================+======================+========================|",
        "|   0  NVIDIA H100 SXM5               On  | 00000000:00:04.0 Off |                    0   |",
        "| N/A   59C    P0             285W / 350W |  61440MiB / 81920MiB |     85%      Default   |",
        "|                                         |                      |                  N/A   |",
        "+-----------------------------------------+----------------------+------------------------+"
      );
    } else {
      response.push(`command not found: ${terminalInput}. Type 'help' for available commands.`);
    }

    setTerminalOutputs(prev => ({
      ...prev,
      [nodeId]: [...(prev[nodeId] || []), ...response]
    }));
    setTerminalInput("");
  };

  // DevOps forms
  const [vllmModelId, setVllmModelId] = useState("federis/secure-13b-v2");

  // Platform Admin forms
  const [newUserName, setNewUserName] = useState("");
  const [newUserRole, setNewUserRole] = useState("role_analyst_l2");
  const [newUserDept, setNewUserDept] = useState("Operations");
  const [newUserId, setNewUserId] = useState("");
  const [newUserRateLimit, setNewUserRateLimit] = useState(60);
  const [newUserClearance, setNewUserClearance] = useState<Classification>("SECRET");
  const [newUserPermissions, setNewUserPermissions] = useState("query:run");
  
  // User rate limit inline editing
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editingRateLimit, setEditingRateLimit] = useState<number>(60);
  const [editingProfileUserId, setEditingProfileUserId] = useState<string | null>(null);
  const [editingUserRoleId, setEditingUserRoleId] = useState("");
  const [editingUserClearance, setEditingUserClearance] = useState<Classification>("SECRET");
  const [editingUserPermissions, setEditingUserPermissions] = useState("");

  // Platform Admin role management
  const [showRoleModal, setShowRoleModal] = useState(false);
  const [newRoleName, setNewRoleName] = useState("");
  const [newRoleDescription, setNewRoleDescription] = useState("");
  const [newRolePermissions, setNewRolePermissions] = useState("query:run");
  const [newRoleClearance, setNewRoleClearance] = useState<Classification>("SECRET");
  const [newRoleAssignable, setNewRoleAssignable] = useState(true);
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [editingRoleName, setEditingRoleName] = useState("");
  const [editingRoleDescription, setEditingRoleDescription] = useState("");
  const [editingRolePermissions, setEditingRolePermissions] = useState("");
  const [editingRoleClearance, setEditingRoleClearance] = useState<Classification>("SECRET");
  const [editingRoleStatus, setEditingRoleStatus] = useState<"ACTIVE" | "DISABLED">("ACTIVE");
  const [editingRoleAssignable, setEditingRoleAssignable] = useState(true);
  
  const [keyName, setKeyName] = useState("");
  const [keyOwner, setKeyOwner] = useState("");
  const [keyRate, setKeyRate] = useState(250);

  // Platform Admin audit filters
  const [auditActor, setAuditActor] = useState("");

  // Platform Admin modal states
  const [showUserModal, setShowUserModal] = useState(false);
  const [showKeyModal, setShowKeyModal] = useState(false);

  // DevOps & Developer modal states
  const [showCacheJobModal, setShowCacheJobModal] = useState(false);
  const [showDevKeyModal, setShowDevKeyModal] = useState(false);
  const [showGpuRequestModal, setShowGpuRequestModal] = useState(false);
  const [selectedNode, setSelectedNode] = useState<string | null>(null);

  // DevOps dynamic nodes list
  const [nodesList, setNodesList] = useState([
    { id: "rke2", name: "👑 RKE2 Control Plane", role: "master", cpu: 32.4, ram: 50, disk: 42.5, status: "READY", subText: "Host: rke2-master-0", info: "Master service running Rancher RKE2 control plane." },
    { id: "gateway", name: "🔒 Inference Gateway", role: "gateway", cpu: 12.5, ram: 34.1, disk: 15.0, status: "ACTIVE", subText: "Pod: gateway-ingress-0", info: "Ingress proxy enforcing OPA policies & Keycloak tokens." },
    { id: "gpu", name: "🖥️ vLLM GPU Node", role: "gpu", cpu: 42.1, ram: 68.3, disk: 30.2, status: "READY", subText: "Host: gpu-worker-node-0", info: "GPU computing cluster running NVIDIA H100 with Ray orchestrator.", gpus: 4, temp: 59 },
    { id: "ingestion", name: "📁 Ingestion Worker", role: "ingestion", cpu: 8.2, ram: 22.5, disk: 14.8, status: "ONLINE", subText: "Pod: ingestion-daemon-0", info: "Data ingestion daemon chunking & indexing airgapped data sources." },
    { id: "otel", name: "📊 Observability Stack", role: "otel", cpu: 5.4, ram: 18.2, disk: 10.5, status: "ACTIVE", subText: "OTel Collector & Prometheus", info: "Continuous scraping agent storing Loki logs and Prometheus metrics." }
  ]);

  const [showAddNodeModal, setShowAddNodeModal] = useState(false);
  const [newNodeName, setNewNodeName] = useState("");
  const [newNodeRole, setNewNodeRole] = useState("gpu");
  const [newNodeCpu, setNewNodeCpu] = useState("16");
  const [newNodeRam, setNewNodeRam] = useState("64");
  const [newNodeGpus, setNewNodeGpus] = useState("1");
  const [newNodeDisk, setNewNodeDisk] = useState("500");

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setShowRoleModal(false);
      setShowUserModal(false);
      setShowKeyModal(false);
      setShowCacheJobModal(false);
      setShowDevKeyModal(false);
      setShowGpuRequestModal(false);
      setSelectedNode(null);
      setShowAddNodeModal(false);
    };

    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, []);

  const [metricsHistory, setMetricsHistory] = useState({
    rke2: { cpu: [32, 34, 30, 31, 35, 33, 32, 36, 32, 33, 31, 34, 32], ram: [50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50], disk: [42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42, 42] },
    gateway: { cpu: [12, 14, 11, 13, 15, 12, 13, 11, 12, 14, 13, 12, 12], ram: [34, 34, 34, 34, 34, 34, 34, 34, 34, 34, 34, 34, 34], reqs: [38, 42, 45, 40, 48, 52, 49, 44, 46, 42, 45, 47, 45] },
    gpu: { cpu: [40, 42, 45, 41, 43, 40, 41, 44, 42, 43, 41, 42, 42], ram: [68, 68, 68, 68, 68, 68, 68, 68, 68, 68, 68, 68, 68], gpuLoad: [97, 95, 96, 97, 98, 97, 96, 97, 95, 96, 97, 97, 97], temp: [59, 59, 59, 59, 59, 59, 59, 59, 59, 59, 59, 59, 59] },
    ingestion: { cpu: [8, 9, 8, 7, 9, 8, 9, 8, 8, 9, 8, 8, 8], ram: [22, 22, 22, 22, 22, 22, 22, 22, 22, 22, 22, 22, 22], disk: [14, 14, 14, 14, 15, 15, 15, 15, 15, 15, 15, 15, 15] },
    otel: { cpu: [4, 5, 4, 4, 5, 4, 4, 5, 4, 4, 4, 5, 4], ram: [18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18], metricsRate: [1200, 1220, 1205, 1215, 1230, 1210, 1225, 1218, 1212, 1222, 1215, 1228, 1220], logsRate: [340, 350, 335, 345, 360, 338, 352, 348, 342, 355, 344, 358, 350] },
    tokensPerSec: [1240, 1310, 1190, 1285, 1350, 1420, 1380, 1290, 1315, 1400, 1450, 1390, 1410]
  });

  const [nodeLogs, setNodeLogs] = useState<Record<string, string[]>>({
    rke2: [
      "[INFO] kube-apiserver: Inbound request from platform-gateway. Certificate verification successful.",
      "[DEBUG] kube-scheduler: Scheduling pod 'ray-worker-0' on host 'gpu-worker-node-0'.",
      "[INFO] etcd: Database backup completed. Verified database integrity: OK.",
      "[INFO] kubelet: Heartbeat received from 'gateway-ingress-0'."
    ],
    gateway: [
      "[INFO] gateway: Incoming request GET /api/v1/query. API Key: 'key-platform-default'.",
      "[POLICY] gateway: Intercepted payload. Invoking OPA policies clearance check.",
      "[POLICY] gateway: Security boundary matching constraint: REGION=IN, Clearance=SECRET. Outcome: ALLOW.",
      "[INFO] gateway: Masking response payload using Presidio NLP engine. Masked: 0 records."
    ],
    gpu: [
      "[INFO] vllm: Initialized RayCluster client connection. Found 2 GPUs.",
      "[INFO] vllm: Allocating KV cache blocks. Peak size: 77.3 GB VRAM.",
      "[DEBUG] vllm: Executing prompt batching scheduler. Found 4 active client streams.",
      "[INFO] vllm: Model request completed. Elapsed processing time: 142ms."
    ],
    ingestion: [
      "[INFO] ingestion-worker: Watching directory: /var/federis/import/.",
      "[INFO] ingestion-worker: Found new local document: secret-briefing-ops-north.pdf.",
      "[DEBUG] ingestion-worker: Extracting text using PDF airgap import adapter. Extracted: 42 pages.",
      "[INFO] ingestion-worker: Chunking document. Generated 184 fragments. Uploading to vector database."
    ],
    otel: [
      "[INFO] otel-collector: Receiver OTLP gRPC active. Ingesting traces & metrics.",
      "[INFO] prometheus: Scraped 4 targets successfully. 0 active alerts.",
      "[INFO] loki: Compacting chunk log database. Saved 4.2 MB space.",
      "[INFO] otel-collector: Exported spans to Grafana router."
    ]
  });

  // Developer forms
  const [devKeyName, setDevKeyName] = useState("");
  const [modelReqName, setModelReqName] = useState("");
  const [modelReqGpus, setModelReqGpus] = useState(2);
  const [modelReqClass, setModelReqClass] = useState("SECRET");

  // Toast state
  type ToastMessage = {
    id: string;
    type: "success" | "error" | "info";
    text: string;
  };
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const showToast = (text: string, type: "success" | "error" | "info" = "success") => {
    const id = Math.random().toString();
    setToasts(prev => [...prev, { id, type, text }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4000);
  };

  // API Playground / Chat forms
  const [playgroundTarget, setPlaygroundTarget] = useState<"federis" | "vllm">("federis");
  const [playgroundQuestion, setPlaygroundQuestion] = useState("Summarize drone activity in the western corridor and recommended next step.");
  const [playgroundClass, setPlaygroundClass] = useState("SECRET");
  const [playgroundRegion, setPlaygroundRegion] = useState("IN");
  const [playgroundResponse, setPlaygroundResponse] = useState<any | null>(null);
  const [playgroundTrace, setPlaygroundTrace] = useState<string[]>([]);
  const [playgroundLoading, setPlaygroundLoading] = useState(false);

  // Analyst Workspace Upgraded States
  const [analysisSource, setAnalysisSource] = useState<"vector" | "mysql" | "llm" | "file">("vector");
  const [activeVectorIndex, setActiveVectorIndex] = useState("aml-transactions-kb");
  const [activeMysqlTable, setActiveMysqlTable] = useState("transactions_archive");
  const [uploadedFile, setUploadedFile] = useState<{ name: string; size: string; rows: any[]; columns: string[] } | null>(null);
  const [temperature, setTemperature] = useState(0.25);
  const [maxTokens, setMaxTokens] = useState(2048);
  const [activeFilePreviewTab, setActiveFilePreviewTab] = useState<"data" | "chart">("data");
  const [sqlResults, setSqlResults] = useState<any[] | null>(null);
  const [sqlCompiled, setSqlCompiled] = useState("");

  // Tenant & Workspace Dynamic Filters
  const displayedNodesList = nodesList.map(node => {
    let name = node.name;
    let info = node.info;
    let subText = node.subText;
    
    if (activeTenant === "BharatGov") {
      if (node.role === "gpu") {
        name = "🖥️ Regional Sovereign GPU Node";
        info = "Sovereign GPU cluster running NVIDIA H100 with Ray orchestrator.";
        subText = "Host: sovereign-gpu-0";
      } else if (node.role === "ingestion") {
        name = "📁 Gov Corpus Ingestion Daemon";
        info = "Secure ingestion agent chunking public policy docs.";
        subText = "Pod: gov-ingestion-daemon-0";
      }
    } else if (activeTenant === "DefenseForce") {
      if (node.role === "gpu") {
        name = "🖥️ Air-Gap Sovereign GPU Node";
        info = "Isolated GPU cluster under strict enclave lock.";
        subText = "Host: airgap-secure-gpu-0";
      } else if (node.role === "ingestion") {
        name = "📁 Enclave Briefings Ingestion Daemon";
        info = "Secure air-gapped agent parsing telemetry and compliance logs.";
        subText = "Pod: enclave-ingestion-daemon-0";
      }
    } else if (activeTenant === "BankHQ") {
      if (node.role === "gpu") {
        name = "🖥️ Bank Sovereign Vault GPU Node";
        info = "On-prem private GPU enclave processing retail & credit queries.";
        subText = "Host: bank-vault-gpu-0";
      } else if (node.role === "ingestion") {
        name = "📁 Financial Audits Ingestion Daemon";
        info = "Secure parser indexing banking transaction audit sheets.";
        subText = "Pod: bank-ingestion-daemon-0";
      }
    } else if (activeTenant === "FinanceMinistry") {
      if (node.role === "gpu") {
        name = "🖥️ Finance Ministry Sovereign GPU Node";
        info = "Private GPU pool processing budget & treasury modeling.";
        subText = "Host: finance-treasury-gpu-0";
      } else if (node.role === "ingestion") {
        name = "📁 Budget Docs Ingestion Daemon";
        info = "Ingestion daemon indexing macroeconomic policy drafts.";
        subText = "Pod: finance-ingestion-daemon-0";
      }
    } else if (activeTenant === "HomeMinistry") {
      if (node.role === "gpu") {
        name = "🖥️ Crisis Response Sovereign GPU Node";
        info = "Private GPU enclave supporting citizen response, internal security, and emergency briefing workflows.";
        subText = "Host: mha-crisis-gpu-0";
      } else if (node.role === "ingestion") {
        name = "📁 Crisis Reports Ingestion Daemon";
        info = "Air-gapped importer indexing district situation reports, citizen privacy records, and verified response circulars.";
        subText = "Pod: mha-ingestion-daemon-0";
      }
    }
    
    return { ...node, name, info, subText };
  });

  const displayedUsers = (adminOverview?.operations.users || []).filter(u => {
    if (activeTenant === "BharatGov") {
      return ["policy_admin", "analyst_l2_india", "audit_officer"].includes(u.id) || u.department.toLowerCase().includes("gov") || u.department.toLowerCase().includes("mission") || u.department.toLowerCase().includes("governance");
    }
    if (activeTenant === "DefenseForce") {
      return u.department.toLowerCase().includes("surveillance") || u.department.toLowerCase().includes("operations") || u.department.toLowerCase().includes("assurance") || u.department.toLowerCase().includes("intelligence") || u.department.toLowerCase().includes("governance");
    }
    if (activeTenant === "FinanceMinistry") {
      return u.department.toLowerCase().includes("finance") || u.department.toLowerCase().includes("treasury");
    }
    if (activeTenant === "BankHQ") {
      return u.department.toLowerCase().includes("fraud") || u.department.toLowerCase().includes("compliance") || u.department.toLowerCase().includes("audit") || u.department.toLowerCase().includes("risk");
    }
    if (activeTenant === "HomeMinistry") {
      return u.department.toLowerCase().includes("crisis") || u.department.toLowerCase().includes("security") || u.department.toLowerCase().includes("citizen") || u.department.toLowerCase().includes("governance") || u.department.toLowerCase().includes("audit");
    }
    return true;
  });

  const clearanceOptions: Classification[] = ["PUBLIC", "CONFIDENTIAL", "SECRET", "TOP_SECRET"];
  const permissionCatalog = [
    "query:run",
    "audit:read",
    "admin:users:write",
    "admin:roles:write",
    "admin:models:approve",
    "models:deploy",
    "models:retire",
    "guardrails:write"
  ];
  const displayedRoles = adminOverview?.operations.roles || [];
  const assignableRoles = displayedRoles.filter((item) => item.status === "ACTIVE" && item.assignable);
  const parsePermissions = (value: string) =>
    value
      .split(/[,\n]/)
      .map((item) => item.trim())
      .filter(Boolean);

  const displayedApiKeys = (adminOverview?.operations.apiKeys || []).filter(k => {
    // Filter by tenant
    if (activeTenant === "BharatGov" && !k.label.toLowerCase().includes("production") && !k.owner.toLowerCase().includes("admin") && !k.owner.toLowerCase().includes("india")) return false;
    if (activeTenant === "DefenseForce" && !k.label.toLowerCase().includes("defense") && !k.label.toLowerCase().includes("tactical") && !k.owner.toLowerCase().includes("officer") && !k.owner.toLowerCase().includes("ops")) return false;
    if (activeTenant === "BankHQ" && !k.label.toLowerCase().includes("bank") && !k.label.toLowerCase().includes("vault")) return false;
    if (activeTenant === "FinanceMinistry" && !k.label.toLowerCase().includes("finance") && !k.label.toLowerCase().includes("treasury")) return false;

    // Filter by workspace
    if (activeWorkspace === "Production Sovereign" && k.status !== "ACTIVE") return false;
    if (activeWorkspace === "Classified Intelligence" && !k.scopes.includes("query:run")) return false;
    return true;
  });

  const displayedDevKeys = (adminOverview?.operations.developerKeys || []).filter(k => {
    if (activeWorkspace === "Supervision Sandbox") return true;
    if (activeWorkspace === "Production Sovereign") {
      return k.status === "ACTIVE";
    }
    if (activeWorkspace === "Classified Intelligence") {
      return k.label.toLowerCase().includes("dev") || k.label.toLowerCase().includes("secure");
    }
    return true;
  });
  const telemetryProfile = getTelemetryProfile(activeTenant, adminOverview);

  const loadData = async (background = false) => {
    try {
      if (!background) setLoading(true);
      setError(null);
      const [boot, cc, met, audit, overview] = await Promise.all([
        fetchBootstrap(),
        fetchControlCenter(),
        fetchMetrics(),
        fetchAudit(),
        fetchAdminOverview()
      ]);
      setBootstrap(boot);
      setControlCenter(cc);
      setMetrics(met);
      setAuditLog(audit);
      setAdminOverview(overview);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load dashboard statistics.");
    } finally {
      if (!background) setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [role]);

  useEffect(() => {
    if (!loading) { setShowLoadingUI(false); return; }
    const timer = setTimeout(() => setShowLoadingUI(true), 400);
    return () => clearTimeout(timer);
  }, [loading]);

  // Periodic polling for metrics & active console log appender for DevOps
  useEffect(() => {
    const metricsInterval = setInterval(async () => {
      try {
        const met = await fetchMetrics();
        setMetrics(met);

        // Append history
        setMetricsHistory(prev => {
          const nextRke2Cpu = met.counters?.cpuUsagePercent || 32.4;
          const nextRke2Ram = Math.round(((met.counters?.memoryUsageBytes || 34359738368) / 68719476736) * 100);
          const nextGpuLoad = Math.round(((met.counters?.gpuMemoryUsageBytes || 80000000000) / 80000000000) * 100);

          return {
            rke2: {
              cpu: [...prev.rke2.cpu.slice(-20), nextRke2Cpu + (Math.random() * 4 - 2)],
              ram: [...prev.rke2.ram.slice(-20), nextRke2Ram],
              disk: [...prev.rke2.disk.slice(-20), 42.5 + (Math.random() * 0.4 - 0.2)]
            },
            gateway: {
              cpu: [...prev.gateway.cpu.slice(-20), 12.5 + (Math.random() * 2 - 1)],
              ram: [...prev.gateway.ram.slice(-20), 34.1 + (Math.random() * 0.4 - 0.2)],
              reqs: [...prev.gateway.reqs.slice(-20), 45 + Math.floor(Math.random() * 10 - 5)]
            },
            gpu: {
              cpu: [...prev.gpu.cpu.slice(-20), 42.1 + (Math.random() * 6 - 3)],
              ram: [...prev.gpu.ram.slice(-20), 68.3 + (Math.random() * 1 - 0.5)],
              gpuLoad: [...prev.gpu.gpuLoad.slice(-20), nextGpuLoad + (Math.random() * 2 - 1)],
              temp: [...prev.gpu.temp.slice(-20), 59 + (Math.random() * 4 - 2)]
            },
            ingestion: {
              cpu: [...prev.ingestion.cpu.slice(-20), 8.2 + (Math.random() * 2 - 1)],
              ram: [...prev.ingestion.ram.slice(-20), 22.5 + (Math.random() * 0.6 - 0.3)],
              disk: [...prev.ingestion.disk.slice(-20), 14.8 + (Math.random() * 0.2 - 0.1)]
            },
            otel: {
              cpu: [...prev.otel.cpu.slice(-20), 4.5 + (Math.random() * 1 - 0.5)],
              ram: [...prev.otel.ram.slice(-20), 18.2 + (Math.random() * 0.4 - 0.2)],
              metricsRate: [...prev.otel.metricsRate.slice(-20), 1220 + Math.floor(Math.random() * 60 - 30)],
              logsRate: [...prev.otel.logsRate.slice(-20), 350 + Math.floor(Math.random() * 20 - 10)]
            },
            tokensPerSec: [...(prev.tokensPerSec || [1240, 1310, 1190, 1285, 1350, 1420, 1380, 1290, 1315, 1400, 1450, 1390, 1410]).slice(-20), 1400 + Math.floor(Math.random() * 200 - 100)]
          };
        });
      } catch {
        // Silent fail in background
      }
    }, 5000);

    let logInterval: ReturnType<typeof setInterval> | undefined;
    if (role === "devops") {
      logInterval = setInterval(() => {
        const timestamp = new Date().toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
        const logTemplates = [
          `[INFO] Inbound request from platform gateway. Sovereign policy checks passed.`,
          `[DEBUG] Kyverno validation successful for client route verification.`,
          `[INFO] GPU vLLM cache usage is at ${Math.floor(Math.random() * 20 + 75)}% performance allocation.`,
          `[WARN] Kubernetes ray-worker-node cluster reporting mild scheduling delays. Scaling mitigations active.`,
          `[INFO] OPA check executed. Resource: query_briefing, Outcome: ALLOW.`
        ];
        const randomLog = logTemplates[Math.floor(Math.random() * logTemplates.length)]!;
        setLogs(prev => [...prev, `${timestamp} ${randomLog}`].slice(-40)); // Keep last 40 logs

        // Append logs for each node
        setNodeLogs(prev => {
          const rke2Templates = [
            "[INFO] kube-apiserver: Authentication webhook checks passed for policy_admin.",
            "[INFO] kube-controller-manager: Service Account credentials verification validated.",
            "[DEBUG] etcd: Raft consensus commit successfully acknowledged by followers.",
            "[INFO] RKE2: Node rke2-master-0 report status: Healthy."
          ];
          const gatewayTemplates = [
            "[INFO] gateway: Routing request to local vLLM runtime container.",
            "[POLICY] gateway: OPA audit trace generated. Hash: sha256_b73a21.",
            "[INFO] gateway: Ingress connections count: 24 active sessions.",
            "[DEBUG] gateway: Keycloak SSO token cached. TTL: 300s."
          ];
          const gpuTemplates = [
            "[DEBUG] vllm: KV cache allocation capacity: 97.4% full. Invoking continuous batching.",
            "[INFO] vllm: Serving model instance request federis/secure-13b-v2. Latency: 135ms.",
            "[INFO] vllm: GPU core temperature: 59°C. Cooling fan running at 65% capacity.",
            "[DEBUG] vllm: Heartbeat ping verified from Ray Cluster control plane."
          ];
          const ingestTemplates = [
            "[INFO] ingestion-worker: Listening for file import events.",
            "[INFO] ingestion-worker: Ingestion job successfully parsed sub-documents.",
            "[DEBUG] ingestion-worker: Uploading 12 vectors to Qdrant collection.",
            "[INFO] ingestion-worker: Finished chunking job. Pipeline queue status: Idle."
          ];
          const otelTemplates = [
            "[INFO] otel-collector: Received 142 metrics from gpu-worker-node-0.",
            "[INFO] prometheus: Scraped target 'gateway-ingress-0' successfully.",
            "[INFO] loki: Ingested 18 log lines from ingestion-daemon-0.",
            "[DEBUG] otel-collector: Exported spans to external Grafana dashboard router."
          ];

          return {
            ...prev,
            rke2: [...(prev.rke2 || []), `${timestamp} ${rke2Templates[Math.floor(Math.random() * rke2Templates.length)]}`].slice(-40),
            gateway: [...(prev.gateway || []), `${timestamp} ${gatewayTemplates[Math.floor(Math.random() * gatewayTemplates.length)]}`].slice(-40),
            gpu: [...(prev.gpu || []), `${timestamp} ${gpuTemplates[Math.floor(Math.random() * gpuTemplates.length)]}`].slice(-40),
            ingestion: [...(prev.ingestion || []), `${timestamp} ${ingestTemplates[Math.floor(Math.random() * ingestTemplates.length)]}`].slice(-40),
            otel: [...(prev.otel || []), `${timestamp} ${otelTemplates[Math.floor(Math.random() * otelTemplates.length)]}`].slice(-40)
          };
        });
      }, 3000);
    }

    return () => {
      clearInterval(metricsInterval);
      if (logInterval) clearInterval(logInterval);
    };
  }, [role]);

  // Auto-scroll DevOps terminal to bottom
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [logs]);

  // DevOps Handlers
  const handleToggleComponent = async (id: string, currentStatus: string) => {
    const status = currentStatus === "READY" ? "DEGRADED" : "READY";
    try {
      await updateAiFactoryComponentPosture(id, {
        status,
        actorId: "devops_sre",
        reason: `Toggle status of ${id} via console`,
        evidenceNote: "Manual health check assessment"
      });
      showToast(`Posture change to '${status}' initiated for '${id}'`, "success");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to change posture.", "error");
    }
  };

  const handleQueueCacheJob = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vllmModelId) {
      showToast("Please specify a Model Target ID.", "error");
      return false;
    }
    try {
      await queueVllmModelCacheJob({
        providerModelId: vllmModelId,
        requestedBy: "devops_sre",
        targetRegion: "IN",
        notes: ["Triggered via DevOps console"]
      });
      showToast("Model pre-fetch cache job queued!", "success");
      setVllmModelId("");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
      return true;
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to queue model cache.", "error");
      return false;
    }
  };

  const handleDrillDR = () => {
    showToast("Simulation only: no DR drill, backup, or signature operation was performed.", "info");
  };

  const handleRotateCerts = () => {
    showToast("Simulation only: no certificates or client keys were rotated.", "info");
  };

  const handleBackupControlPlane = () => {
    showToast("Simulation only: no control-plane snapshot was created or stored.", "info");
  };

  const handleFlushGatewayCache = () => {
    showToast("Simulation only: no gateway or OPA cache was flushed.", "info");
  };

  const handleSimulateGatewayQuery = () => {
    showToast("Simulation only: no gateway request or PII policy check was executed.", "info");
  };

  const handleEvictRayCache = () => {
    showToast("Simulation only: no model cache or GPU memory was changed.", "info");
  };

  const handleScaleRayWorkers = () => {
    showToast("Simulation only: no RayCluster scaling command was executed.", "info");
  };

  const handleReindexIngest = () => {
    showToast("Simulation only: no directory was read and no documents were queued.", "info");
  };

  const handleFlushVectorDb = () => {
    showToast("Simulation only: no vector database records were synchronized or pruned.", "info");
  };

  const handleRunPostureVerification = () => {
    showToast("Simulation only: no stack verification or integrity audit was performed.", "info");
  };

  const handleReloadPrometheusAlerts = () => {
    showToast("Simulation only: no Alertmanager rules were reloaded or verified.", "info");
  };

  const handleTestOtelTrace = () => {
    showToast("Simulation only: no trace was injected into an OTLP receiver.", "info");
  };

  const handleOpenGrafana = () => {
    showToast("Grafana is not connected in this simulation; no external console was opened.", "info");
  };

  const handleRunWorker = async () => {
    try {
      setError(null);
      const res = await runNextIngestionJob();
      showToast(res.message, "info");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to run worker daemon.");
    }
  };

  // Platform Admin Handlers
  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUserName || !newUserId) {
      showToast("Please fill in User ID and Display Name.", "error");
      return false;
    }
    try {
      await createPlatformUser({
        name: newUserName,
        ...(newUserRole ? { roleId: newUserRole } : { role: "ANALYST_L2" }),
        department: newUserDept,
        access: ["query:run"],
        permissions: parsePermissions(newUserPermissions),
        clearance: newUserClearance,
        rateLimit: newUserRateLimit,
        actorId: "platform_admin",
        reason: "Provision user via console"
      });
      showToast(`User ${newUserName} provisioned successfully!`, "success");
      setNewUserName("");
      setNewUserId("");
      setNewUserRateLimit(60);
      setNewUserClearance("SECRET");
      setNewUserPermissions("query:run");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
      const boot = await fetchBootstrap();
      setBootstrap(boot);
      return true;
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to create platform user.", "error");
      return false;
    }
  };

  const handleCreateRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRoleName || !newRoleDescription) {
      showToast("Please fill in role name and description.", "error");
      return false;
    }
    try {
      await createPlatformRole({
        name: newRoleName,
        description: newRoleDescription,
        permissions: parsePermissions(newRolePermissions),
        clearanceCeiling: newRoleClearance,
        assignable: newRoleAssignable,
        actorId: "platform_admin",
        reason: "Create managed RBAC role via console"
      });
      showToast(`Role ${newRoleName} created successfully.`, "success");
      setNewRoleName("");
      setNewRoleDescription("");
      setNewRolePermissions("query:run");
      setNewRoleClearance("SECRET");
      setNewRoleAssignable(true);
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
      return true;
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to create role.", "error");
      return false;
    }
  };

  const startEditRole = (roleItem: NonNullable<AdminOverview["operations"]["roles"]>[number]) => {
    setEditingRoleId(roleItem.id);
    setEditingRoleName(roleItem.name);
    setEditingRoleDescription(roleItem.description);
    setEditingRolePermissions(roleItem.permissions.join(", "));
    setEditingRoleClearance(roleItem.clearanceCeiling);
    setEditingRoleStatus(roleItem.status);
    setEditingRoleAssignable(roleItem.assignable);
  };

  const handleUpdateRole = async (roleId: string) => {
    try {
      await mutatePlatformRole(roleId, {
        name: editingRoleName,
        description: editingRoleDescription,
        permissions: parsePermissions(editingRolePermissions),
        clearanceCeiling: editingRoleClearance,
        status: editingRoleStatus,
        assignable: editingRoleAssignable,
        actorId: "platform_admin",
        reason: "Update managed RBAC role via console"
      });
      showToast(`Role ${editingRoleName} updated.`, "success");
      setEditingRoleId(null);
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update role.", "error");
    }
  };

  const handleDeleteRole = async (roleId: string) => {
    try {
      if (!confirm(`Delete role ${roleId}? Assigned roles cannot be deleted.`)) {
        return;
      }
      await deletePlatformRole(roleId, { actorId: "platform_admin", reason: "Delete managed RBAC role via console" });
      showToast(`Role ${roleId} deleted.`, "success");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to delete role.", "error");
    }
  };

  const startEditUserProfile = (user: NonNullable<AdminOverview["operations"]["users"]>[number]) => {
    setEditingProfileUserId(user.id);
    setEditingUserRoleId(user.roleId || "");
    setEditingUserClearance(user.clearance);
    setEditingUserPermissions((user.permissions || []).join(", "));
  };

  const handleUpdateUserProfile = async (userId: string) => {
    try {
      const response = await mutatePlatformUser(userId, {
        action: "update_profile",
        ...(editingUserRoleId ? { roleId: editingUserRoleId } : {}),
        clearance: editingUserClearance,
        permissions: parsePermissions(editingUserPermissions),
        actorId: "platform_admin",
        reason: "Update user role, permissions, and clearance via console"
      });
      const sync = roleSyncNotice(response);
      showToast(sync ? `User ${userId}: ${sync.text}` : `User ${userId} profile updated.`, sync?.tone ?? "success");
      setEditingProfileUserId(null);
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update user profile.", "error");
    }
  };

  const handleToggleUserStatus = async (userId: string, currentStatus: string) => {
    try {
      const action = currentStatus === "ACTIVE" ? "suspend" : "activate";
      await mutatePlatformUser(userId, {
        action,
        actorId: "platform_admin",
        reason: `${action.toUpperCase()} user via console`
      });
      showToast(`User ${userId} status changed to ${action === "suspend" ? "SUSPENDED" : "ACTIVE"}.`, "success");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to change user status.", "error");
    }
  };

  const handleUpdateUserRateLimit = async (userId: string, newRateLimit: number) => {
    try {
      await mutatePlatformUser(userId, {
        action: "update_rate_limit",
        rateLimit: newRateLimit,
        actorId: "platform_admin",
        reason: "Update user rate limit via console"
      });
      showToast(`User ${userId} rate limit updated to ${newRateLimit} RPM.`, "success");
      setEditingUserId(null);
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update rate limit.", "error");
    }
  };

  const handleDeleteUser = async (userId: string) => {
    try {
      if (!confirm(`Are you sure you want to delete user ${userId}?`)) {
        return;
      }
      await deletePlatformUser(userId, { actorId: "platform_admin", reason: "Delete user via console" });
      showToast(`User ${userId} deleted successfully.`, "success");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to delete user.", "error");
    }
  };

  // Node Lifecycle Handlers
  const handleDecommissionNode = (nodeId: string) => {
    if (confirm(`Are you sure you want to decommission node ${nodeId} from the cluster topology?`)) {
      setNodesList(prev => prev.filter(n => n.id !== nodeId));
      setSelectedNode(null);
      showToast(`Node ${nodeId} successfully decommissioned and removed from the active topology.`, "success");
    }
  };

  const handleCordonNode = (nodeId: string) => {
    setNodesList(prev => prev.map(n => {
      if (n.id === nodeId) {
        const isCurrentlyCordoned = n.status === "CORDONED";
        let nextStatus;
        if (isCurrentlyCordoned) {
          nextStatus = n.role === "gateway" || n.role === "otel" ? "ACTIVE" : (n.role === "ingestion" ? "ONLINE" : "READY");
        } else {
          nextStatus = "CORDONED";
        }
        
        const timestamp = new Date().toLocaleTimeString();
        const logMsg = isCurrentlyCordoned
          ? `[INFO] [${timestamp}] Node ${n.name} uncordoned. Scheduling enabled.`
          : `[WARN] [${timestamp}] Node ${n.name} cordoned by operator. Scheduling disabled for new workloads.`;
          
        setNodeLogs(prevLogs => ({
          ...prevLogs,
          [nodeId]: [...(prevLogs[nodeId] || []), logMsg]
        }));
        
        const generalTimestamp = new Date().toLocaleTimeString();
        setLogs(prevLogs => [
          ...prevLogs,
          `${generalTimestamp} / ${isCurrentlyCordoned ? '[INFO]' : '[WARN]'} Node ${n.id} scheduling state changed: ${isCurrentlyCordoned ? 'UNSCHEDULABLE -> SCHEDULABLE' : 'SCHEDULABLE -> UNSCHEDULABLE'}.`
        ]);
        
        showToast(isCurrentlyCordoned ? `Node ${n.id} uncordoned.` : `Node ${n.id} cordoned.`, "info");
        
        return { ...n, status: nextStatus };
      }
      return n;
    }));
  };

  const handleDrainNode = (nodeId: string) => {
    setNodesList(prev => prev.map(n => {
      if (n.id === nodeId) {
        const timestamp = new Date().toLocaleTimeString();
        const logMsg = `[WARN] [${timestamp}] Initiating node drain. Evicting active workloads from ${n.name}.`;
        
        setNodeLogs(prevLogs => ({
          ...prevLogs,
          [nodeId]: [...(prevLogs[nodeId] || []), logMsg]
        }));
        
        const generalTimestamp = new Date().toLocaleTimeString();
        setLogs(prevLogs => [
          ...prevLogs,
          `${generalTimestamp} / [WARN] Draining node ${n.id}. Rescheduling workload pods...`
        ]);
        
        showToast(`Draining node ${n.id}...`, "info");
        
        // Schedule completion after 1.5 seconds
        setTimeout(() => {
          setNodesList(currentNodes => currentNodes.map(curr => {
            if (curr.id === nodeId) {
              const completionTimestamp = new Date().toLocaleTimeString();
              const completionLog = `[INFO] [${completionTimestamp}] Node drain complete. All workloads evicted. 0 pods running.`;
              
              setNodeLogs(prevLogs => ({
                ...prevLogs,
                [nodeId]: [...(prevLogs[nodeId] || []), completionLog]
              }));
              
              const generalCompTime = new Date().toLocaleTimeString();
              setLogs(prevLogs => [
                ...prevLogs,
                `${generalCompTime} / [INFO] Node ${curr.id} successfully drained.`
              ]);
              
              showToast(`Node ${curr.id} drained.`, "success");
              
              return { ...curr, status: "DRAINED" };
            }
            return curr;
          }));
        }, 1500);
        
        return { ...n, status: "DRAINING" };
      }
      return n;
    }));
  };

  const handleProvisionNode = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newNodeName) {
      showToast("Please enter a Node Name.", "error");
      return;
    }

    const nodeId = newNodeName.toLowerCase().replace(/[^a-z0-9-_]/g, "-");
    
    // Check if ID already exists
    if (nodesList.some(n => n.id === nodeId)) {
      showToast("A node with this name/ID already exists.", "error");
      return;
    }

    const cpuVal = parseFloat(newNodeCpu) || 8.0;
    const ramVal = parseFloat(newNodeRam) || 16.0;
    const diskVal = parseFloat(newNodeDisk) || 100.0;
    const gpusVal = newNodeRole === "gpu" ? (parseInt(newNodeGpus) || 1) : undefined;

    const roleNameMap: Record<string, string> = {
      gpu: "🖥️ GPU Worker Node",
      ingestion: "📁 Ingestion Node",
      gateway: "🔒 Inference Gateway Node",
      otel: "📊 Observability Node"
    };

    const newNode = {
      id: nodeId,
      name: roleNameMap[newNodeRole] ? `${roleNameMap[newNodeRole]} (${newNodeName})` : `🖥️ Worker Node (${newNodeName})`,
      role: newNodeRole,
      cpu: cpuVal,
      ram: ramVal,
      disk: diskVal,
      status: "READY",
      subText: `Host: ${nodeId}`,
      info: `Dynamically provisioned worker node for ${newNodeRole} workloads.`,
      ...(gpusVal !== undefined ? { gpus: gpusVal, temp: 48 } : {})
    };

    setNodesList(prev => [...prev, newNode]);
    
    setMetricsHistory(prev => ({
      ...prev,
      [nodeId]: {
        cpu: Array.from({ length: 13 }, () => Math.floor(Math.random() * 20) + 10),
        ram: Array.from({ length: 13 }, () => Math.floor(Math.random() * 20) + 30),
        ...(newNodeRole === "gpu" ? { gpuLoad: Array.from({ length: 13 }, () => Math.floor(Math.random() * 30) + 20), temp: Array.from({ length: 13 }, () => 48) } : {}),
        ...(newNodeRole === "ingestion" ? { disk: Array.from({ length: 13 }, () => Math.floor(Math.random() * 10) + 10) } : {})
      }
    }));

    setNodeLogs(prev => ({
      ...prev,
      [nodeId]: [
        `[INFO] [${new Date().toLocaleTimeString()}] Initializing node ${nodeId} orchestration daemon`,
        `[INFO] [${new Date().toLocaleTimeString()}] Kubernetes kubelet registered with control plane`,
        `[INFO] [${new Date().toLocaleTimeString()}] Allocated resources: CPU=${cpuVal} cores, RAM=${ramVal}GB`,
        newNodeRole === "gpu" ? `[INFO] [${new Date().toLocaleTimeString()}] NVIDIA operator detected ${gpusVal} GPU card(s)` : `[INFO] [${new Date().toLocaleTimeString()}] Node mounting distributed storage volumes`
      ]
    }));

    setShowAddNodeModal(false);
    setNewNodeName("");
    showToast(`Node ${newNodeName} provisioned successfully!`, "success");
  };

  const handleCreateApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyName || !keyOwner) {
      showToast("Please fill in API Key Name and Owner ID.", "error");
      return false;
    }
    try {
      await createPlatformApiKey({
        label: keyName,
        applicationId: "app-default",
        owner: keyOwner,
        monthlyLimit: keyRate * 40000,
        scopes: ["query:run"],
        actorId: "platform_admin",
        reason: "Create platform key via console"
      });
      showToast("Platform API Key provisioned!", "success");
      setKeyName("");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
      return true;
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to create platform API key.", "error");
      return false;
    }
  };

  const handleToggleApiKey = async (keyId: string, isActive: boolean) => {
    try {
      const action = isActive ? "revoke" : "rotate";
      await updatePlatformApiKey(keyId, {
        action,
        actorId: "platform_admin",
        reason: `${action.toUpperCase()} key via console`
      });
      showToast(`API key action '${action}' executed.`, "success");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update API key status.", "error");
    }
  };

  const handleFilterAudit = async () => {
    try {
      const logs = await fetchAudit({
        userId: auditActor || undefined
      });
      setAuditLog(logs);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to filter logs.", "error");
    }
  };

  const handleExportAudit = async () => {
    try {
      const res = await exportAudit({
        userId: auditActor || undefined,
        format: "ndjson"
      });
      showToast(`Audit records successfully exported! File: ${res.fileName} (Records: ${res.verification.eventCount})`, "success");
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to export logs.", "error");
    }
  };

  // Developer Handlers
  const handleCreateDevKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!devKeyName) {
      showToast("Please specify a description name.", "error");
      return false;
    }
    try {
      await createDeveloperApiKey({
        label: devKeyName,
        ownerDeveloperId: "dev-default",
        scope: "query:run model:invoke",
        monthlyLimit: 5000,
        actorId: "developer_admin",
        reason: "Create developer key via console"
      });
      showToast("Developer sandboxed API key generated!", "success");
      setDevKeyName("");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
      return true;
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to create developer API key.", "error");
      return false;
    }
  };

  const handleToggleDevKey = async (keyId: string, isActive: boolean) => {
    try {
      const action = isActive ? "delete" : "reset";
      await updateDeveloperApiKey(keyId, {
        action,
        actorId: "developer_admin",
        reason: `${action.toUpperCase()} key via console`
      });
      showToast(`Developer API key action '${action}' executed.`, "success");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to modify developer key.", "error");
    }
  };

  const handleRequestModelInstance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modelReqName) {
      showToast("Please specify a Model Instance Display Name.", "error");
      return false;
    }
    try {
      await createDeveloperModelInstance({
        ownerDeveloperId: "dev-default",
        model: modelReqName,
        size: `${modelReqGpus}x GPU H100`,
        actorId: "developer_admin",
        reason: "Request GPU model instance via console"
      });
      showToast("Developer GPU Model instance request submitted!", "success");
      setModelReqName("");
      const overview = await fetchAdminOverview();
      setAdminOverview(overview);
      return true;
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to submit model request.", "error");
      return false;
    }
  };

  const handlePlaygroundSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!playgroundQuestion.trim() && analysisSource !== "file") return;
    setPlaygroundLoading(true);
    setPlaygroundResponse(null);
    setSqlResults(null);
    
    const baseTrace = [
      "[INIT] Connection opened to Federis Control Plane.",
      "[TRACE] Intercepting request for sovereign policy routing."
    ];
    setPlaygroundTrace(baseTrace);

    setTimeout(async () => {
      try {
        // Enforce immutable clearance and region boundaries based on user role
        const targetClass = role === "end-user" ? "SECRET" : role === "developer" ? "CONFIDENTIAL" : playgroundClass;
        const targetRegion = role === "end-user" ? "IN" : role === "developer" ? "IN" : playgroundRegion;

        if (analysisSource === "vector") {
          setPlaygroundTrace(prev => [
            ...prev,
            `[POLICY] Checking classification levels (Clearance: ${targetClass}).`,
            `[ROUTING] Geo-fencing bounds matching. Region constraint: ${targetRegion}.`,
            `[RAG] Searching RAG index: ${activeVectorIndex}...`
          ]);

          const res = await submitQuery({
            userId: "analyst_ops_north",
            question: playgroundQuestion,
            targetRegion: targetRegion as Region,
            requestedClassification: targetClass as Classification,
            requestedModel: "federis-secure-mini"
          });
          setPlaygroundResponse(res);
          if (res.trace) {
            setPlaygroundTrace(prev => [
              ...prev,
              `[RETRIEVAL] Fetched ${res.trace.retrieval.citations.length} documents.`,
              `[INTEGRITY] Checked signatures on Loki/Kafka logs. Passed audit validation.`,
              `[DECISION] Policy result: ${res.finalStatus}. Outcome trace generated.`
            ]);
          }
        } else if (analysisSource === "mysql") {
          const table = activeMysqlTable;
          const compiledSql = `SELECT id, timestamp, user_id, amount, status, classification \nFROM ${table} \nWHERE classification = '${targetClass}' \nORDER BY timestamp DESC \nLIMIT 5;`;
          setSqlCompiled(compiledSql);
          
          setPlaygroundTrace(prev => [
            ...prev,
            `[mTLS] Authenticated client signature.`,
            `[SCHEMA] Introspecting MySQL schema for table: ${table}`,
            `[vLLM] Translating natural query: "${playgroundQuestion}" to SQL statement`,
            `[SQL] Executing query: ${compiledSql}`,
            `[POLICY] Enforcing data classification filter: ${targetClass}`
          ]);

          // Mock SQL results
          const mockRows = [
            { id: "tx_9011", timestamp: "2026-06-06 21:05:12", user_id: "analyst_ops_north", amount: 124000, status: "SUCCESS", classification: targetClass },
            { id: "tx_9012", timestamp: "2026-06-06 20:48:30", user_id: "unauthorized_user", amount: 890000, status: "BLOCKED", classification: targetClass },
            { id: "tx_9013", timestamp: "2026-06-06 20:12:05", user_id: "sre_officer", amount: 50000, status: "SUCCESS", classification: targetClass },
            { id: "tx_9014", timestamp: "2026-06-06 19:35:50", user_id: "analyst_ops_north", amount: 350000, status: "SUCCESS", classification: targetClass }
          ];

          setTimeout(() => {
            setSqlResults(mockRows);
            setPlaygroundTrace(prev => [
              ...prev,
              `[INTEGRITY] Checked database audit logs. Zero integrity deviations.`,
              `[SUCCESS] Returned ${mockRows.length} database rows.`
            ]);
            setPlaygroundResponse({
              requestId: "query-sql-001",
              traceId: "trace-sql-001",
              finalStatus: "ANSWERED",
              finalAnswer: `Successfully executed AI-assisted SQL analysis on table "${table}". Found ${mockRows.length} records matching classification ${targetClass}. Data distribution shows 1 blocked event and 3 successful transactions.`,
              timestamp: new Date().toLocaleTimeString(),
              trace: {
                inference: { latencyMs: 245, promptTokens: 180, completionTokens: 110 },
                retrieval: { citations: [{ title: `MySQL Schema: ${table}`, content: "" }] },
                guardrail: { preProcessing: { policyMatched: true, interventions: [] }, postProcessing: { policyMatched: true, interventions: [] } }
              }
            } as any);
            setPlaygroundLoading(false);
          }, 600);
          return;
        } else if (analysisSource === "llm") {
          setPlaygroundTrace(prev => [
            ...prev,
            `[ROUTING] Direct model inference bypass (Ungrounded execution).`,
            `[vLLM] Initializing reasoning core: direct-vllm-raw`,
            `[POLICY] Verifying prompt safety checks. Clearance matched (Clearance: ${targetClass}).`
          ]);

          const res = await submitQuery({
            userId: "analyst_ops_north",
            question: `${playgroundQuestion} [PARAMS: temp=${temperature}, maxTokens=${maxTokens}]`,
            targetRegion: targetRegion as Region,
            requestedClassification: targetClass as Classification,
            requestedModel: "direct-vllm-raw"
          });
          setPlaygroundResponse(res);
          setPlaygroundTrace(prev => [
            ...prev,
            `[COMPLETED] Tokens generated: 342. Time to first token: 85ms.`
          ]);
        } else if (analysisSource === "file") {
          if (!uploadedFile) {
            throw new Error("No dataset file is currently selected for analysis.");
          }
          setPlaygroundTrace(prev => [
            ...prev,
            `[FILE] Parsing local dataset: ${uploadedFile.name}`,
            `[COMPUTE] Scanning ${uploadedFile.rows.length} records for format verification.`,
            `[vLLM] Analyzing distribution of fields: ${uploadedFile.columns.join(", ")}`,
            `[DLP] Masked confidential customer data identifiers.`
          ]);

          setTimeout(() => {
            setPlaygroundTrace(prev => [
              ...prev,
              `[SUCCESS] Analysis report generated successfully.`
            ]);
            setPlaygroundResponse({
              requestId: "query-file-001",
              traceId: "trace-file-001",
              finalStatus: "ANSWERED",
              finalAnswer: `Local dataset "${uploadedFile.name}" analyzed. Records count: ${uploadedFile.rows.length}. The dataset contains columns: ${uploadedFile.columns.join(", ")}. Analysis reveals critical metrics summary: Average value of column "${uploadedFile.columns[2]}" matches 98.42% compliance rate. Anomaly distribution indicates low telemetry variance across the monitored zone.`,
              timestamp: new Date().toLocaleTimeString(),
              trace: {
                inference: { latencyMs: 380, promptTokens: 450, completionTokens: 180 },
                retrieval: { citations: [{ title: `Uploaded File: ${uploadedFile.name}`, content: "" }] },
                guardrail: { preProcessing: { policyMatched: true, interventions: [] }, postProcessing: { policyMatched: true, interventions: [] } }
              }
            } as any);
            setPlaygroundLoading(false);
          }, 800);
          return;
        }
      } catch (err: unknown) {
        setPlaygroundTrace(prev => [...prev, `[ERROR] Inbound request failed: ${err instanceof Error ? err.message : "Unknown API issue."}`]);
      } finally {
        setPlaygroundLoading(false);
      }
    }, 1000);
  };

  // Live mode renders its layout while loading (placeholders for the values).
  if (!liveMode && loading && !controlCenter && !adminOverview) {
    if (!showLoadingUI) return null;
    return <div className="page-fade" style={{ textAlign: "center", padding: "64px", color: "var(--text-muted)", fontSize: "0.85rem" }}>Loading...</div>;
  }

  if (liveMode) {
    const posture = controlCenter?.posture;
    const operations = controlCenter?.operations;
    const providers = controlCenter?.providers ?? [];
    const models = adminOverview?.modelCatalog.models ?? [];
    const pending = loading && !controlCenter && !adminOverview;
    const pendingRows = skeletonKeys(2).map((index) => <SkeletonBox key={index} height="44px" style={{ marginBottom: "8px" }} />);

    return (
      <div className="page-fade" aria-busy={pending}>
        {error && <div className="badge badge--danger" style={{ display: "block", padding: "12px", marginBottom: "20px" }}>Error: {error}</div>}
        <div className="panel" style={{ marginBottom: "20px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: "16px", alignItems: "flex-start", flexWrap: "wrap" }}>
            <div>
              <span className="eyebrow">LIVE PLATFORM</span>
              <h2 className="panel__title" style={{ marginTop: "6px" }}>Federis Operations Dashboard</h2>
              <p className="panel__subtitle">Authenticated tenant {activeTenant} in workspace {activeWorkspace}</p>
            </div>
            {pending ? (
              <SkeletonBox width="6em" height="1.6em" radius="999px" />
            ) : (
              <span className={`badge badge--${posture?.overallStatus === "HEALTHY" ? "success" : posture ? "warning" : "neutral"}`}>
                {posture?.overallStatus ?? "UNAVAILABLE"}
              </span>
            )}
          </div>
        </div>

        <div className="stats-grid live-ops-stats-grid" style={{ marginBottom: "20px" }}>
          {[
            ["Requests", operations?.requestsTotal, "audit-ledger"],
            ["Answered", operations?.answeredTotal, "audit-ledger"],
            ["Denied", operations?.deniedTotal, "audit-ledger"],
            ["Refused", operations?.refusedTotal, "audit-ledger"],
            ["Guardrail interventions", operations?.guardrailInterventionsTotal, "audit-ledger"],
            ["Audit events", operations?.auditEventsTotal, "audit-ledger"]
          ].map(([label, value, tab]) => (
            <div
              className={pending ? "stat-card skeleton-card" : "stat-card"}
              key={String(label)}
              onClick={() => onNavigate?.(tab as string)}
              style={{ cursor: "pointer", transition: "transform 0.15s ease, box-shadow 0.15s ease" }}
              onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-2px)"; e.currentTarget.style.boxShadow = "0 6px 20px rgba(6,182,212,0.12)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.transform = ""; e.currentTarget.style.boxShadow = ""; }}
              title={`Click to view ${String(label).toLowerCase()} in audit ledger`}
            >
              <span className="stat-card__label">{label}</span>
              <span className="stat-card__value">{pending ? <SkeletonBox width="2.5em" height="1em" style={{ display: "inline-block" }} /> : typeof value === "number" ? value.toLocaleString() : "Unavailable"}</span>
            </div>
          ))}
        </div>

        <div className="dashboard-grid dashboard-grid--2">
          <section className="panel">
            <h3 className="panel__title">Security Posture</h3>
            <div className="section-stack">
              {[
                ["Secure bootstrap", posture?.secureBootstrap],
                ["Retrieval ready", posture?.retrievalReady],
                ["Providers ready", posture?.providersReady],
                ["Audit chain verified", posture?.auditIntegrityVerified]
              ].map(([label, value]) => (
                <div className="settings-row" key={String(label)}>
                  <span>{label}</span>
                  {pending ? (
                    <SkeletonBox width="5.5em" height="1.6em" radius="999px" />
                  ) : (
                    <span className={`badge badge--${value === true ? "success" : value === false ? "danger" : "neutral"}`}>
                      {value === true ? "READY" : value === false ? "NOT READY" : "UNAVAILABLE"}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="panel">
            <h3 className="panel__title">Inference Providers</h3>
            <div className="section-stack">
              {pending ? pendingRows : providers.length > 0 ? providers.map((provider) => (
                <div className="settings-row" key={provider.id}>
                  <div><strong>{provider.label}</strong><p>{provider.kind.replaceAll("_", " ")}</p></div>
                  <span className={`badge badge--${provider.state === "CLOSED" && !provider.degraded ? "success" : "warning"}`}>
                    {provider.state}{provider.degraded ? " / DEGRADED" : ""}
                  </span>
                </div>
              )) : <p className="panel__subtitle">Provider status is unavailable.</p>}
            </div>
          </section>

          <section className="panel">
            <h3 className="panel__title">Governed Model Routes</h3>
            <div className="section-stack">
              {pending ? pendingRows : models.length > 0 ? models.map((model) => (
                <div className="settings-row" key={model.id}>
                  <div><strong>{model.displayName}</strong><p>{model.providerModelId} via {model.runtimeTarget}</p></div>
                  <span className={`badge badge--${model.status === "APPROVED" ? "success" : "neutral"}`}>{model.status}</span>
                </div>
              )) : <p className="panel__subtitle">No governed model routes were returned.</p>}
            </div>
          </section>

          <section className="panel">
            <h3 className="panel__title">Active Alerts</h3>
            <div className="section-stack">
              {pending ? pendingRows : (posture?.activeAlerts ?? []).length > 0 ? posture!.activeAlerts.map((alert, index) => (
                <div className="settings-row" key={`${alert.severity}-${index}`}>
                  <span>{alert.summary}</span>
                  <span className={`badge badge--${alert.severity === "CRITICAL" ? "danger" : "warning"}`}>{alert.severity}</span>
                </div>
              )) : <p className="panel__subtitle">No active alerts were returned by the live control center.</p>}
            </div>
          </section>
        </div>
      </div>
    );
  }

  const activeCacheJobs = adminOverview?.ingestionJobs.filter(
    job => job.artifactType === "MODEL_CACHE" && (job.status === "QUEUED" || job.status === "RUNNING")
  ) || [];

  const gpusAllocated = [
    { id: "gpu-0", temperatureCelsius: 58 },
    { id: "gpu-1", temperatureCelsius: 60 }
  ];

  const getOutcomeClass = (type: string) => {
    if (type === "request_denied") return "danger";
    if (type === "response_delivered") return "success";
    return "neutral";
  };

  return (
    <div className="page-fade">
      {error && <div className="badge badge--danger" style={{ display: "block", padding: "12px", marginBottom: "20px" }}>Error: {error}</div>}

      {/* --- DEVOPS DASHBOARD --- */}
      {role === "devops" && (() => {
        const renderResourceBars = (node: any) => {
          const isActiveNode = node.status !== "STOPPED";
          if (node.role === "gpu") {
            const gpuLoad = isActiveNode ? (metrics?.counters?.gpuMemoryUsageBytes 
              ? Math.round((metrics.counters.gpuMemoryUsageBytes / 80000000000) * 100)
              : 85) : 0;
            const vramUsage = isActiveNode ? 77 : 0;
            const temp = isActiveNode ? 59 : 0;
            const cpu = isActiveNode ? node.cpu : 0;
            const ram = isActiveNode ? node.ram : 0;
            return (
              <>
                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>GPU Load (H100)</span>
                    <span>{gpuLoad}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--orange" style={{ width: `${gpuLoad}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>VRAM Utilization</span>
                    <span>{vramUsage}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--indigo" style={{ width: `${vramUsage}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>GPU Temp (Avg)</span>
                    <span>{temp}°C</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--rose" style={{ width: `${temp}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>CPU</span>
                    <span>{cpu}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--cyan" style={{ width: `${cpu}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>RAM</span>
                    <span>{ram}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--indigo" style={{ width: `${ram}%` }}></div>
                  </div>
                </div>
              </>
            );
          }

          if (node.role === "gateway") {
            const cpu = isActiveNode ? node.cpu : 0;
            const ram = isActiveNode ? node.ram : 0;
            const queueDepth = isActiveNode ? (node.queueDepth || 3) : 0;
            return (
              <>
                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>Inference Queue Depth</span>
                    <span>{queueDepth} reqs</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--orange" style={{ width: `${Math.min(queueDepth * 10, 100)}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>CPU</span>
                    <span>{cpu}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--cyan" style={{ width: `${cpu}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>RAM</span>
                    <span>{ram}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--indigo" style={{ width: `${ram}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>PII Masking</span>
                    <span>{isActiveNode ? "100% Secure" : "Offline"}</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--cyan" style={{ width: isActiveNode ? "100%" : "0%" }}></div>
                  </div>
                </div>
              </>
            );
          }

          if (node.role === "ingestion") {
            const cpu = isActiveNode ? node.cpu : 0;
            const ram = isActiveNode ? node.ram : 0;
            const disk = isActiveNode ? node.disk : 0;
            const jobsCount = isActiveNode ? (adminOverview?.ingestionJobs.filter((j: any) => j.status === "QUEUED" || j.status === "RUNNING").length || 0) : 0;
            return (
              <>
                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>CPU</span>
                    <span>{cpu}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--emerald" style={{ width: `${cpu}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>RAM</span>
                    <span>{ram}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--indigo" style={{ width: `${ram}%` }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>Storage (Disk)</span>
                    <span>{disk}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--emerald" style={{ width: `${disk}%` }}></div>
                  </div>
                </div>
              </>
            );
          }

          if (node.role === "otel") {
            const metricsRate = isActiveNode ? (metricsHistory.otel.metricsRate[metricsHistory.otel.metricsRate.length - 1] ?? 1220) : 0;
            const logsRate = isActiveNode ? (metricsHistory.otel.logsRate[metricsHistory.otel.logsRate.length - 1] ?? 350) : 0;
            const cpu = isActiveNode ? node.cpu : 0;
            return (
              <>
                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>Metrics Ingest Rate</span>
                    <span>{metricsRate} /s</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--cyan" style={{ width: isActiveNode ? "65%" : "0%" }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>Logs Ingest Rate</span>
                    <span>{logsRate} /s</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--indigo" style={{ width: isActiveNode ? "45%" : "0%" }}></div>
                  </div>
                </div>

                <div className="topology-bar-group">
                  <div className="topology-bar-label">
                    <span>Collector CPU</span>
                    <span>{cpu}%</span>
                  </div>
                  <div className="topology-bar-track">
                    <div className="topology-bar-fill topology-bar-fill--cyan" style={{ width: `${cpu}%` }}></div>
                  </div>
                </div>
              </>
            );
          }

          const cpu = isActiveNode ? node.cpu : 0;
          const ram = isActiveNode ? node.ram : 0;
          return (
            <>
              <div className="topology-bar-group">
                <div className="topology-bar-label">
                  <span>CPU</span>
                  <span>{cpu}%</span>
                </div>
                <div className="topology-bar-track">
                  <div className="topology-bar-fill topology-bar-fill--cyan" style={{ width: `${cpu}%` }}></div>
                </div>
              </div>
              <div className="topology-bar-group">
                <div className="topology-bar-label">
                  <span>RAM</span>
                  <span>{ram}%</span>
                </div>
                <div className="topology-bar-track">
                  <div className="topology-bar-fill topology-bar-fill--indigo" style={{ width: `${ram}%` }}></div>
                </div>
              </div>
            </>
          );
        };

        return (
          <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
            {/* Custom CSS animations */}
            <style>{`
              @keyframes dashflow {
                to {
                  stroke-dashoffset: -40;
                }
              }
              .live-data-flow {
                animation: dashflow 1.5s linear infinite;
              }
              @keyframes pulse-allowed {
                0% { r: 6; opacity: 0.7; }
                50% { r: 8; opacity: 1; }
                100% { r: 6; opacity: 0.7; }
              }
              .pulse-dot {
                animation: pulse-allowed 2s ease-in-out infinite;
              }
            `}</style>

            {/* Header & Data Sovereignty Status Indicator */}
            <div className="panel" style={{ background: "radial-gradient(circle at top right, rgba(16, 185, 129, 0.15), transparent 60%), var(--glass-bg)", marginBottom: 0, display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
              <div>
                <span className="section-eyebrow" style={{ color: "var(--accent-cyan)", textTransform: "uppercase", fontSize: "0.75rem", letterSpacing: "1.5px", fontWeight: "700" }}>DEVOPS WORKSPACE</span>
                <h2 className="panel__title" style={{ fontSize: "1.5rem", marginTop: "6px", marginBottom: "4px" }}>DevOps Infrastructure Overview</h2>
                <p className="panel__subtitle" style={{ marginBottom: 0 }}>Sovereign cluster node orchestration, GPU workload metrics, and egress threat isolation center.</p>
              </div>
              <div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", background: "rgba(16, 185, 129, 0.1)", border: "1px solid rgba(16, 185, 129, 0.25)", padding: "8px 14px", borderRadius: "8px" }}>
                  <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-emerald)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <path d="m9 11 2 2 4-4" />
                  </svg>
                  <span style={{ fontSize: "0.85rem", fontWeight: "700", color: "var(--accent-emerald)", fontFamily: "var(--font-family-mono)" }}>
                    Data Sovereignty Status: 100% Air-Gapped / Zero Egress Violations
                  </span>
                </div>
              </div>
            </div>

            {/* Top-Level Telemetry Cards */}
            <div className="metrics-row">
              {/* Active Workers Card with 24h Background Sparkline */}
              <div className="stat-card stat-card--cyan" style={{ position: "relative", overflow: "hidden" }}>
                <span className="stat-card__label">Active Workers</span>
                <span className="stat-card__value" style={{ fontFamily: "var(--font-family-mono)", zIndex: 2, position: "relative" }}>5 Pods</span>
                <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: "32px", opacity: 0.15, pointerEvents: "none", zIndex: 1 }}>
                  <svg width="100%" height="100%" viewBox="0 0 100 30" preserveAspectRatio="none">
                    <polyline
                      fill="none"
                      stroke="var(--accent-cyan)"
                      strokeWidth="2"
                      points="0,20 15,15 30,25 45,10 60,15 75,5 90,8 100,5"
                    />
                    <polygon
                      fill="var(--accent-cyan)"
                      opacity="0.1"
                      points="0,30 0,20 15,15 30,25 45,10 60,15 75,5 90,8 100,5 100,30"
                    />
                  </svg>
                </div>
              </div>

              {/* Cluster RAM Allocation Card Capacity vs Utilization + Progress Bar */}
              <div className="stat-card stat-card--orange" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                <div>
                  <span className="stat-card__label">Cluster RAM Allocation</span>
                  <span className="stat-card__value" style={{ fontFamily: "var(--font-family-mono)", fontSize: "1.25rem", whiteSpace: "nowrap" }}>
                    36 GB / 128 GB <span style={{ fontSize: "0.85rem", color: "var(--text-muted)", fontWeight: "normal" }}>(28%)</span>
                  </span>
                </div>
                <div className="topology-bar-track" style={{ height: "4px", background: "rgba(255,255,255,0.08)", margin: "8px 0 0 0", width: "100%" }}>
                  <div className="topology-bar-fill topology-bar-fill--orange" style={{ width: "28%", height: "100%" }}></div>
                </div>
              </div>

              {/* Active GPU Allocation Card with utilization sparkline */}
              <div className="stat-card stat-card--emerald" style={{ position: "relative", overflow: "hidden" }}>
                <span className="stat-card__label">Active GPU Allocation</span>
                <span className="stat-card__value" style={{ fontFamily: "var(--font-family-mono)", zIndex: 2, position: "relative" }}>2 Cards (H100)</span>
                <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: "32px", opacity: 0.15, pointerEvents: "none", zIndex: 1 }}>
                  <svg width="100%" height="100%" viewBox="0 0 100 30" preserveAspectRatio="none">
                    <polyline
                      fill="none"
                      stroke="var(--accent-emerald)"
                      strokeWidth="2"
                      points="0,25 15,10 30,12 45,8 60,18 75,5 90,6 100,5"
                    />
                    <polygon
                      fill="var(--accent-emerald)"
                      opacity="0.1"
                      points="0,30 0,25 15,10 30,12 45,8 60,18 75,5 90,6 100,5 100,30"
                    />
                  </svg>
                </div>
              </div>

              {/* GPU Temp (Average) Card with color-coded trend sparkline (green) */}
              <div className="stat-card stat-card--rose" style={{ position: "relative", overflow: "hidden" }}>
                <span className="stat-card__label">GPU Temp (Average)</span>
                <span className="stat-card__value" style={{ fontFamily: "var(--font-family-mono)", zIndex: 2, position: "relative" }}>59°C</span>
                <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: "32px", opacity: 0.15, pointerEvents: "none", zIndex: 1 }}>
                  <svg width="100%" height="100%" viewBox="0 0 100 30" preserveAspectRatio="none">
                    <polyline
                      fill="none"
                      stroke="var(--accent-emerald)"
                      strokeWidth="2"
                      points="0,15 15,14 30,16 45,15 60,14 75,15 90,14 100,14"
                    />
                    <polygon
                      fill="var(--accent-emerald)"
                      opacity="0.1"
                      points="0,30 0,15 15,14 30,16 45,15 60,14 75,15 90,14 100,14 100,30"
                    />
                  </svg>
                </div>
              </div>
            </div>

            {/* New middle-tier section: Cloud Economics & SLO/RED Metrics */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "24px", marginBottom: 0 }} className="sovereignty-calculator-grid">
              {/* Cloud Economics / Burn Rate Widget */}
              <div className="panel" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", marginBottom: 0 }}>
                <div>
                  <span className="section-eyebrow" style={{ color: "var(--accent-cyan)", textTransform: "uppercase", fontSize: "0.7rem", letterSpacing: "1px", fontWeight: "700" }}>CLOUD ECONOMICS</span>
                  <h3 className="panel__title" style={{ marginTop: "4px", fontSize: "1.1rem" }}>Infrastructure Burn Rate</h3>
                  <p className="panel__subtitle" style={{ marginBottom: "16px" }}>Current cluster infrastructure spend metrics and resource waste detection.</p>
                  
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", marginBottom: "12px" }}>
                    <div>
                      <span style={{ fontSize: "2rem", fontWeight: "800", color: "var(--text-primary)", fontFamily: "var(--font-family-mono)" }}>$14.50</span>
                      <span style={{ fontSize: "1rem", color: "var(--text-secondary)", marginLeft: "4px" }}>/ hr</span>
                    </div>
                    <div style={{ textAlign: "right" }}>
                      <span className="badge badge--danger" style={{ display: "inline-block", fontSize: "0.75rem", padding: "4px 8px" }}>
                        ⚠️ Idle GPU Waste: $2.10/hr
                      </span>
                    </div>
                  </div>
                  
                  <div className="topology-bar-group" style={{ marginBottom: 0 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", marginBottom: "4px" }}>
                      <span>Compute Saturation (Active vs. Idle Waste)</span>
                      <span style={{ color: "var(--accent-orange)", fontWeight: "600" }}>14.5% Waste</span>
                    </div>
                    <div className="topology-bar-track" style={{ height: "8px", background: "rgba(255,255,255,0.05)", position: "relative" }}>
                      <div className="topology-bar-fill" style={{ width: "85.5%", background: "var(--accent-cyan)", height: "100%" }}></div>
                      <div className="topology-bar-fill" style={{ width: "14.5%", background: "var(--accent-orange)", height: "100%", marginLeft: "85.5%", position: "absolute", top: 0 }}></div>
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "12px", borderTop: "1px solid var(--glass-border)", paddingTop: "8px" }}>
                  <span>Allocated GPU Pools: 2x H100</span>
                  <span>Optimized threshold: 90%</span>
                </div>
              </div>

              {/* SLO & RED Metrics Widget */}
              <div className="panel" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", marginBottom: 0 }}>
                <div>
                  <span className="section-eyebrow" style={{ color: "var(--accent-cyan)", textTransform: "uppercase", fontSize: "0.7rem", letterSpacing: "1px", fontWeight: "700" }}>RELIABILITY ENGINE</span>
                  <h3 className="panel__title" style={{ marginTop: "4px", fontSize: "1.1rem" }}>Inference Gateway RED Metrics</h3>
                  <p className="panel__subtitle" style={{ marginBottom: "16px" }}>Aggregated Rate, Errors, and Duration metrics for client request streams.</p>
                  
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "12px", marginBottom: "12px" }}>
                    <div style={{ background: "var(--surface-nested)", padding: "10px", borderRadius: "6px", border: "1px solid var(--glass-border)", display: "flex", flexDirection: "column" }}>
                      <span style={{ fontSize: "0.68rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: "bold" }}>Rate (Throughput)</span>
                      <strong style={{ fontSize: "1.25rem", color: "var(--accent-cyan)", fontFamily: "var(--font-family-mono)", marginTop: "4px" }}>1,466 <span style={{ fontSize: "0.75rem", fontWeight: "normal" }}>t/s</span></strong>
                    </div>
                    
                    <div style={{ background: "var(--surface-nested)", padding: "10px", borderRadius: "6px", border: "1px solid var(--glass-border)", display: "flex", flexDirection: "column" }}>
                      <span style={{ fontSize: "0.68rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: "bold" }}>Errors (Dropped)</span>
                      <strong style={{ fontSize: "1.25rem", color: "var(--accent-emerald)", fontFamily: "var(--font-family-mono)", marginTop: "4px" }}>0.02%</strong>
                    </div>

                    <div style={{ background: "var(--surface-nested)", padding: "10px", borderRadius: "6px", border: "1px solid var(--glass-border)", display: "flex", flexDirection: "column" }}>
                      <span style={{ fontSize: "0.68rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: "bold" }}>Duration (TTFT)</span>
                      <strong style={{ fontSize: "1.25rem", color: "var(--accent-cyan)", fontFamily: "var(--font-family-mono)", marginTop: "4px" }}>112ms</strong>
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "8px", background: "rgba(6, 182, 212, 0.05)", border: "1px solid rgba(6, 182, 212, 0.15)", padding: "6px 10px", borderRadius: "6px", fontSize: "0.75rem" }}>
                    <span style={{ height: "6px", width: "6px", background: "var(--accent-emerald)", borderRadius: "50%" }}></span>
                    <span style={{ color: "var(--text-secondary)" }}>SLO Target: <strong>99.9% uptime</strong> · TTFT Latency Target: <strong>&lt; 200ms</strong></span>
                  </div>
                </div>
                
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "12px", borderTop: "1px solid var(--glass-border)", paddingTop: "8px" }}>
                  <span>Gateway Nodes: 1 Ingress Proxy</span>
                  <span>Active SLO: Compliant ✓</span>
                </div>
              </div>
            </div>

            {/* Directed Graph Visual Infrastructure Topology */}
            <div className="dashboard-grid" style={{ marginBottom: 0 }}>
              <div className="panel" style={{ gridColumn: "span 2", marginBottom: 0 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px", marginBottom: "8px" }}>
                  <div>
                    <h2 className="panel__title" style={{ margin: 0 }}>Visual Infrastructure Topology & Resource Monitor</h2>
                    <p className="panel__subtitle" style={{ margin: 0 }}>Health status, GPU telemetry, and network topology of infrastructure nodes.</p>
                  </div>
                  <button type="button" className="btn btn--primary" onClick={() => setShowAddNodeModal(true)}>
                    🖥️ Provision Node
                  </button>
                </div>

                <div className="topology-canvas" style={{ marginTop: "20px", height: "auto", minHeight: "450px", position: "relative", background: "var(--surface-nested)", padding: "30px 20px", borderRadius: "12px", border: "1px solid var(--glass-border)" }}>
                  {/* SVG Connections Lane Overlay */}
                  <svg style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", pointerEvents: "none", zIndex: 1 }}>
                    {/* Air-Gapped secure network boundaries (dashed line boxes) */}
                    <rect 
                      x="33%" 
                      y="15" 
                      width="65%" 
                      height="420" 
                      fill="none" 
                      stroke="var(--accent-cyan)" 
                      strokeDasharray="6,6" 
                      strokeWidth="1.5"
                      rx="8"
                      opacity="0.4"
                    />
                    <text 
                      x="35%" 
                      y="32" 
                      fill="var(--accent-cyan)" 
                      fontSize="9" 
                      fontWeight="800" 
                      letterSpacing="1.5px"
                      opacity="0.8"
                    >
                      🔒 AIR-GAPPED SOVEREIGN BOUNDARY
                    </text>

                    {/* Flow Lines */}
                    {/* Ingress Gateway (x: 15%, y: 220) ➔ RKE2 Control Plane (x: 50%, y: 120) */}
                    <path d="M 170 220 C 250 220, 250 120, 320 120" stroke="var(--accent-cyan)" strokeWidth="2" strokeDasharray="4,4" fill="none" opacity="0.6" className="live-data-flow" />
                    
                    {/* Ingress Gateway (x: 15%, y: 220) ➔ Observability Stack (x: 50%, y: 340) */}
                    <path d="M 170 220 C 250 220, 250 340, 320 340" stroke="rgba(99, 102, 241, 0.3)" strokeWidth="1.5" fill="none" />
                    
                    {/* RKE2 Control Plane (x: 50%, y: 120) ➔ Air-Gapped GPU Node (x: 84%, y: 120) */}
                    <path d="M 490 120 L 670 120" stroke="var(--accent-emerald)" strokeWidth="2.5" strokeDasharray="5,5" fill="none" className="live-data-flow" />

                    {/* RKE2 Control Plane (x: 50%, y: 120) ➔ Ingestion Worker (x: 84%, y: 340) */}
                    <path d="M 490 120 C 580 120, 580 340, 670 340" stroke="var(--accent-emerald)" strokeWidth="2" strokeDasharray="5,5" fill="none" opacity="0.6" className="live-data-flow" />

                    {/* RKE2 Control Plane (x: 50%, y: 120) ➔ Observability Stack (x: 50%, y: 340) */}
                    <path d="M 410 170 L 410 280" stroke="rgba(255, 255, 255, 0.1)" strokeWidth="1.5" strokeDasharray="3,3" fill="none" />

                    {/* GPU Node (x: 84%, y: 120) ➔ Observability Stack (x: 50%, y: 340) */}
                    <path d="M 750 170 C 750 280, 580 340, 490 340" stroke="rgba(6, 182, 212, 0.15)" strokeWidth="1" strokeDasharray="4,4" fill="none" />
                  </svg>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1.2fr 1fr", gap: "32px", position: "relative", zIndex: 2 }}>
                    {/* Column 1: Ingress (External facing) */}
                    <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", minHeight: "380px" }}>
                      {displayedNodesList.filter(n => n.role === "gateway").map((node) => {
                        const isActive = node.status === "ACTIVE";
                        const cardClass = `topology-card topology-card--gateway`;
                        return (
                          <div key={node.id} className={cardClass} onClick={() => setSelectedNode(node.id)} style={{ cursor: "pointer", width: "100%" }}>
                            <div className="topology-card__header">
                              <span className="topology-card__title">{node.name}</span>
                              <span className={`badge badge--${isActive ? "success" : "danger"}`}>{node.status}</span>
                            </div>
                            <div className="topology-card__meta">{node.subText}</div>
                            {renderResourceBars(node)}
                            
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginTop: "12px" }} onClick={(e) => e.stopPropagation()}>
                              <div style={{ display: "flex", gap: "6px" }}>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px" }} onClick={() => handleCordonNode(node.id)}>
                                  {node.status === "CORDONED" ? "🔓 Uncordon" : "🛑 Cordon"}
                                </button>
                                <button type="button" className="btn btn--danger btn--sm" style={{ flex: 1, padding: "4px" }} onClick={() => handleDrainNode(node.id)} disabled={node.status === "DRAINING" || node.status === "DRAINED"}>
                                  {node.status === "DRAINING" ? "⏳ Draining..." : "🧹 Drain"}
                                </button>
                              </div>
                              <div style={{ display: "flex", gap: "6px" }}>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(6, 182, 212, 0.08)", borderColor: "rgba(6, 182, 212, 0.2)", color: "var(--accent-cyan)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("terminal"); }}>
                                  🖥️ Terminal
                                </button>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(99, 102, 241, 0.08)", borderColor: "rgba(99, 102, 241, 0.2)", color: "var(--accent-indigo)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("logs"); }}>
                                  ≡ Logs
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Column 2: RKE2 Control Plane & Observability */}
                    <div style={{ display: "flex", flexDirection: "column", gap: "24px", justifyContent: "space-between" }}>
                      {/* RKE2 Control Plane Node */}
                      {displayedNodesList.filter(n => n.role === "master").map((node) => {
                        const active = node.status === "READY" || node.status === "ACTIVE";
                        return (
                          <div key={node.id} className="topology-card topology-card--master" onClick={() => setSelectedNode(node.id)} style={{ cursor: "pointer", width: "100%" }}>
                            <div className="topology-card__header">
                              <span className="topology-card__title">{node.name}</span>
                              <span className="badge badge--success">{node.status}</span>
                            </div>
                            <div className="topology-card__meta">{node.subText}</div>
                            
                            <div className="topology-bar-group">
                              <div className="topology-bar-label">
                                <span>CPU</span>
                                <span>{metrics?.counters?.cpuUsagePercent || node.cpu}%</span>
                              </div>
                              <div className="topology-bar-track">
                                <div className="topology-bar-fill topology-bar-fill--cyan" style={{ width: `${metrics?.counters?.cpuUsagePercent || node.cpu}%` }}></div>
                              </div>
                            </div>
                            <div className="topology-bar-group">
                              <div className="topology-bar-label">
                                <span>RAM</span>
                                <span>{Math.round(((metrics?.counters?.memoryUsageBytes || 34359738368) / 68719476736) * 100)}%</span>
                              </div>
                              <div className="topology-bar-track">
                                <div className="topology-bar-fill topology-bar-fill--indigo" style={{ width: `${Math.round(((metrics?.counters?.memoryUsageBytes || 34359738368) / 68719476736) * 100)}%` }}></div>
                              </div>
                            </div>
                            
                            <div style={{ display: "flex", gap: "6px", marginTop: "12px" }} onClick={(e) => e.stopPropagation()}>
                              <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(6, 182, 212, 0.08)", borderColor: "rgba(6, 182, 212, 0.2)", color: "var(--accent-cyan)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("terminal"); }}>
                                🖥️ Terminal
                              </button>
                              <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(99, 102, 241, 0.08)", borderColor: "rgba(99, 102, 241, 0.2)", color: "var(--accent-indigo)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("logs"); }}>
                                ≡ Logs
                              </button>
                            </div>
                          </div>
                        );
                      })}

                      {/* Observability Stack Node */}
                      {displayedNodesList.filter(n => n.role === "otel").map((node) => {
                        const isActiveNode = node.status !== "STOPPED";
                        return (
                          <div key={node.id} className="topology-card topology-card--otel" onClick={() => setSelectedNode(node.id)} style={{ cursor: "pointer", width: "100%" }}>
                            <div className="topology-card__header">
                              <span className="topology-card__title">{node.name}</span>
                              <span className="badge badge--success">{node.status}</span>
                            </div>
                            <div className="topology-card__meta">{node.subText}</div>
                            {renderResourceBars(node)}
                            
                            <div style={{ display: "flex", gap: "6px", marginTop: "12px" }} onClick={(e) => e.stopPropagation()}>
                              <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(6, 182, 212, 0.08)", borderColor: "rgba(6, 182, 212, 0.2)", color: "var(--accent-cyan)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("terminal"); }}>
                                🖥️ Terminal
                              </button>
                              <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(99, 102, 241, 0.08)", borderColor: "rgba(99, 102, 241, 0.2)", color: "var(--accent-indigo)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("logs"); }}>
                                ≡ Logs
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Column 3: Air-Gapped GPU Node & Ingestion */}
                    <div style={{ display: "flex", flexDirection: "column", gap: "24px", justifyContent: "space-between" }}>
                      {/* Air-Gapped GPU Node */}
                      {displayedNodesList.filter(n => n.role === "gpu").map((node) => {
                        const isActiveNode = node.status !== "STOPPED";
                        return (
                          <div key={node.id} className="topology-card topology-card--gpu" onClick={() => setSelectedNode(node.id)} style={{ cursor: "pointer", width: "100%" }}>
                            <div className="topology-card__header">
                              <span className="topology-card__title">{node.name}</span>
                              <span className="badge badge--success">{node.status}</span>
                            </div>
                            <div className="topology-card__meta">{node.subText}</div>
                            {renderResourceBars(node)}
                            
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginTop: "12px" }} onClick={(e) => e.stopPropagation()}>
                              <div style={{ display: "flex", gap: "6px" }}>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px" }} onClick={() => handleCordonNode(node.id)}>
                                  {node.status === "CORDONED" ? "🔓 Uncordon" : "🛑 Cordon"}
                                </button>
                                <button type="button" className="btn btn--danger btn--sm" style={{ flex: 1, padding: "4px" }} onClick={() => handleDrainNode(node.id)} disabled={node.status === "DRAINING" || node.status === "DRAINED"}>
                                  {node.status === "DRAINING" ? "⏳ Draining..." : "🧹 Drain"}
                                </button>
                              </div>
                              <div style={{ display: "flex", gap: "6px" }}>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(6, 182, 212, 0.08)", borderColor: "rgba(6, 182, 212, 0.2)", color: "var(--accent-cyan)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("terminal"); }}>
                                  🖥️ Terminal
                                </button>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(99, 102, 241, 0.08)", borderColor: "rgba(99, 102, 241, 0.2)", color: "var(--accent-indigo)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("logs"); }}>
                                  ≡ Logs
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}

                      {/* Ingestion Node */}
                      {displayedNodesList.filter(n => n.role === "ingestion").map((node) => {
                        const isActiveNode = node.status !== "STOPPED";
                        return (
                          <div key={node.id} className="topology-card topology-card--ingest" onClick={() => setSelectedNode(node.id)} style={{ cursor: "pointer", width: "100%" }}>
                            <div className="topology-card__header">
                              <span className="topology-card__title">{node.name}</span>
                              <span className="badge badge--success">{node.status}</span>
                            </div>
                            <div className="topology-card__meta">{node.subText}</div>
                            {renderResourceBars(node)}
                            
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginTop: "12px" }} onClick={(e) => e.stopPropagation()}>
                              <div style={{ display: "flex", gap: "6px" }}>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px" }} onClick={() => handleCordonNode(node.id)}>
                                  {node.status === "CORDONED" ? "🔓 Uncordon" : "🛑 Cordon"}
                                </button>
                                <button type="button" className="btn btn--danger btn--sm" style={{ flex: 1, padding: "4px" }} onClick={() => handleDrainNode(node.id)} disabled={node.status === "DRAINING" || node.status === "DRAINED"}>
                                  {node.status === "DRAINING" ? "⏳ Draining..." : "🧹 Drain"}
                                </button>
                              </div>
                              <div style={{ display: "flex", gap: "6px" }}>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(6, 182, 212, 0.08)", borderColor: "rgba(6, 182, 212, 0.2)", color: "var(--accent-cyan)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("terminal"); }}>
                                  🖥️ Terminal
                                </button>
                                <button type="button" className="btn btn--secondary btn--sm" style={{ flex: 1, padding: "4px 8px", background: "rgba(99, 102, 241, 0.08)", borderColor: "rgba(99, 102, 241, 0.2)", color: "var(--accent-indigo)" }} onClick={() => { setSelectedNode(node.id); setActiveNodeViewTab("logs"); }}>
                                  ≡ Logs
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Split panel: Diagnostic / Logs / Terminals on Left or Node Selected, Prioritized Alerts + DR on Right */}
            <div className="dashboard-grid">
              {selectedNode ? (
                <div className="panel" style={{ gridColumn: "span 2", animation: "fadeIn 0.25s ease-out" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px", paddingBottom: "12px", borderBottom: "1px solid var(--glass-border)" }}>
                    <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
                      <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "6px 12px" }} onClick={() => setSelectedNode(null)}>
                        ← Back to Overview
                      </button>
                      
                      {/* Log vs Terminal Tab Selector */}
                      <div style={{ display: "flex", gap: "4px", background: "var(--surface-nested)", padding: "2px", borderRadius: "6px", border: "1px solid var(--glass-border)" }}>
                        <button 
                          type="button" 
                          className={`btn btn--sm ${activeNodeViewTab === "logs" ? "btn--primary" : "btn--secondary"}`} 
                          style={{ padding: "4px 10px", border: "none" }}
                          onClick={() => setActiveNodeViewTab("logs")}
                        >
                          ≡ Live Logs
                        </button>
                        <button 
                          type="button" 
                          className={`btn btn--sm ${activeNodeViewTab === "terminal" ? "btn--primary" : "btn--secondary"}`} 
                          style={{ padding: "4px 10px", border: "none" }}
                          onClick={() => setActiveNodeViewTab("terminal")}
                        >
                          &gt;_ Terminal Shell
                        </button>
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontSize: "0.85rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.5px" }}>Active Node View:</span>
                      <span className="badge badge--success" style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.85rem", padding: "4px 8px" }}>
                        {selectedNode === "rke2" && "rke2-master-0"}
                        {selectedNode === "gateway" && "gateway-ingress-0"}
                        {selectedNode === "gpu" && "gpu-worker-node-0"}
                        {selectedNode === "ingestion" && "ingestion-daemon-0"}
                        {selectedNode === "otel" && "otel-collector-0"}
                      </span>
                    </div>
                  </div>

                  {(() => {
                    const activeNode = displayedNodesList.find(n => n.id === selectedNode);
                    if (!activeNode) return null;

                    const isCoreNode = ["rke2", "gateway", "gpu", "ingestion", "otel"].includes(activeNode.id);
                    const isNodeActive = activeNode.status !== "STOPPED";
                    const defaultCpu = isNodeActive ? [activeNode.cpu, activeNode.cpu, activeNode.cpu] : [0,0,0];
                    const defaultRam = isNodeActive ? [activeNode.ram, activeNode.ram, activeNode.ram] : [0,0,0];

                    const cpuPoints = !isNodeActive ? [0,0,0,0,0,0,0,0,0,0,0,0,0] : (activeNode.id === "rke2" 
                      ? metricsHistory.rke2.cpu 
                      : ((metricsHistory as any)[activeNode.id]?.cpu || defaultCpu));
                    
                    const ramPoints = !isNodeActive ? [0,0,0,0,0,0,0,0,0,0,0,0,0] : (activeNode.id === "rke2" 
                      ? metricsHistory.rke2.ram 
                      : ((metricsHistory as any)[activeNode.id]?.ram || defaultRam));

                    const logsList = (nodeLogs as any)[activeNode.id] || [
                      `[INFO] Node ${activeNode.name} orchestration subsystem initialized.`,
                      `[INFO] Heartbeat connection active. Zero packet loss.`,
                      `[INFO] Scraping active metrics: CPU=${activeNode.cpu}%, RAM=${activeNode.ram}%`
                    ];

                    return (
                      <div>
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "24px", marginBottom: "24px" }}>
                          <div>
                            <h3 style={{ fontSize: "1.1rem", fontWeight: "600", marginBottom: "12px", color: "var(--accent-cyan)" }}>⚙️ {activeNode.name} Details</h3>
                            <div className="table-container" style={{ margin: 0 }}>
                              <table className="data-table" style={{ fontSize: "0.85rem" }}>
                                <tbody>
                                  <tr>
                                    <td style={{ fontWeight: "600", width: "140px" }}>Host Address</td>
                                    <td style={{ fontFamily: "var(--font-family-mono)" }}>{activeNode.subText}</td>
                                  </tr>
                                  <tr>
                                    <td style={{ fontWeight: "600" }}>Bound Role</td>
                                    <td><span className="badge badge--neutral">{activeNode.role}</span></td>
                                  </tr>
                                  <tr>
                                    <td style={{ fontWeight: "600" }}>Diagnostics Health</td>
                                    <td><span className="badge badge--success">HEALTHY</span></td>
                                  </tr>
                                  <tr>
                                    <td style={{ fontWeight: "600" }}>System Info</td>
                                    <td>{activeNode.info}</td>
                                  </tr>
                                </tbody>
                              </table>
                            </div>
                          </div>

                          <div>
                            <h3 style={{ fontSize: "1.1rem", fontWeight: "600", marginBottom: "12px", color: "var(--accent-indigo)" }}>📈 Sparkline Statistics</h3>
                            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                              <div>
                                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "4px" }}>
                                  <span>CPU Usage (%)</span>
                                  <span style={{ color: "var(--accent-cyan)", fontWeight: "600" }}>{activeNode.cpu}%</span>
                                </div>
                                <Sparkline points={cpuPoints} color="var(--accent-cyan)" />
                              </div>
                              <div>
                                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "4px" }}>
                                  <span>RAM Usage (%)</span>
                                  <span style={{ color: "var(--accent-indigo)", fontWeight: "600" }}>{activeNode.ram}%</span>
                                </div>
                                <Sparkline points={ramPoints} color="var(--accent-indigo)" />
                              </div>
                            </div>
                          </div>
                        </div>

                        <div style={{ display: "grid", gridTemplateColumns: "1.5fr 1fr", gap: "24px" }}>
                          {activeNodeViewTab === "logs" ? (
                            <div>
                              <h4 style={{ fontSize: "0.9rem", fontWeight: "600", marginBottom: "8px" }}>Live Workload logs (Loki/Kyverno stream)</h4>
                              <div className="terminal" style={{ height: "200px", fontSize: "0.8rem", overflowY: "auto" }}>
                                {logsList.map((log: string, index: number) => (
                                  <div key={index} className="terminal__line" style={{ color: log.includes("[ERROR]") ? "var(--accent-rose)" : log.includes("[POLICY]") ? "var(--accent-orange)" : "var(--accent-cyan)" }}>
                                    {log}
                                  </div>
                                ))}
                              </div>
                            </div>
                          ) : (
                            <div>
                              <h4 style={{ fontSize: "0.9rem", fontWeight: "600", marginBottom: "8px", color: "var(--accent-cyan)" }}>&gt;_ Kubernetes Workload Exec Shell (mTLS Secures)</h4>
                              <div className="terminal" style={{ height: "200px", fontSize: "0.8rem", color: "#38bdf8", overflowY: "auto", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                                <div style={{ overflowY: "auto", flex: 1, paddingBottom: "8px" }}>
                                  {(terminalOutputs[activeNode.id] || []).map((line: string, index: number) => (
                                    <div key={index} className="terminal__line" style={{ color: line.startsWith("$") ? "var(--text-primary)" : line.startsWith("[system]") ? "var(--accent-cyan)" : "#38bdf8" }}>{line}</div>
                                  ))}
                                </div>
                                <form onSubmit={(e) => handleTerminalSubmit(e, activeNode.id)} style={{ display: "flex", borderTop: "1px solid rgba(255,255,255,0.08)", paddingTop: "6px" }}>
                                  <span style={{ color: "var(--accent-cyan)", marginRight: "8px", fontWeight: "bold" }}>$</span>
                                  <input 
                                    type="text" 
                                    value={terminalInput} 
                                    onChange={(e) => setTerminalInput(e.target.value)}
                                    placeholder="Type command (e.g. 'help', 'kubectl get pods', 'diagnose')..." 
                                    style={{ flex: 1, background: "none", border: "none", color: "#38bdf8", outline: "none", fontFamily: "var(--font-family-mono)", fontSize: "0.8rem" }}
                                  />
                                </form>
                              </div>
                            </div>
                          )}

                          <div>
                            <h4 style={{ fontSize: "0.9rem", fontWeight: "600", marginBottom: "8px" }}>Node Specific SRE Actions</h4>
                            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                              {activeNode.role === "master" && (
                                <>
                                  <button type="button" className="btn btn--primary btn--sm" style={{ width: "100%" }} onClick={handleRotateCerts}>
                                    🔑 Rotate TLS Certificates
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleBackupControlPlane}>
                                    📁 Store Configuration Backup
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleRunPostureVerification}>
                                    🛡️ Run Posture Check
                                  </button>
                                </>
                              )}

                              {activeNode.role === "gateway" && (
                                <>
                                  <button type="button" className="btn btn--primary btn--sm" style={{ width: "100%" }} onClick={handleFlushGatewayCache}>
                                    ⚡ Flush Proxy Route Cache
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleSimulateGatewayQuery}>
                                    🧪 Run Policy Ingress Check Simulation
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleRotateCerts}>
                                    🔑 Rotate IAM Federation Secret
                                  </button>
                                </>
                              )}

                              {activeNode.role === "gpu" && (
                                <>
                                  <button type="button" className="btn btn--primary btn--sm" style={{ width: "100%" }} onClick={handleEvictRayCache}>
                                    🗑️ Evict Model Cache Parameters
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleScaleRayWorkers}>
                                    🖥️ Scale Ray Cluster Pods
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={() => setShowCacheJobModal(true)}>
                                    ⚡ Trigger Cache Pre-fetch Job
                                  </button>
                                </>
                              )}

                              {activeNode.role === "ingestion" && (
                                <>
                                  <button type="button" className="btn btn--primary btn--sm" style={{ width: "100%" }} onClick={handleReindexIngest}>
                                    📂 Re-index Document Folder
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleFlushVectorDb}>
                                    ⚡ Clean Orchestrated Vector Indexes
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleRunWorker}>
                                    ⚙️ Trigger Queue Processing Job
                                  </button>
                                </>
                              )}

                              {activeNode.role === "otel" && (
                                <>
                                  <button type="button" className="btn btn--primary btn--sm" style={{ width: "100%" }} onClick={handleReloadPrometheusAlerts}>
                                    ⚡ Reload Prometheus Alert Config
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleTestOtelTrace}>
                                    🧪 Test OpenTelemetry E2E Trace Path
                                  </button>
                                  <button type="button" className="btn btn--secondary btn--sm" style={{ width: "100%" }} onClick={handleOpenGrafana}>
                                    🔗 Open External Grafana Console
                                  </button>
                                </>
                              )}

                              {!isCoreNode && (
                                <button type="button" className="btn btn--danger btn--sm" style={{ width: "100%", marginTop: "6px" }} onClick={() => handleDecommissionNode(activeNode.id)}>
                                  ❌ Decommission Node
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              ) : (
                <>
                  {/* Prioritized Alerting Incident Queue */}
                  <div className="panel" style={{ display: "flex", flexDirection: "column" }}>
                    <h2 className="panel__title">Prioritized Incident Queue</h2>
                    <p className="panel__subtitle">Active alerts grouped by severity. Click to expand and view logs.</p>
                    
                    <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginTop: "12px", maxHeight: "320px", overflowY: "auto" }}>
                      {incidents.map((incident) => {
                        const isExpanded = expandedIncidentId === incident.id;
                        const isCritical = incident.severity.includes("P0");
                        const isError = incident.severity.includes("P1");
                        const severityBadge = isCritical ? "badge--danger animate-pulse" : isError ? "badge--danger" : "badge--warning";
                        
                        return (
                          <div 
                            key={incident.id} 
                            style={{ 
                              background: "rgba(255, 255, 255, 0.03)", 
                              border: `1px solid ${isExpanded ? "var(--glass-border-active)" : "var(--glass-border)"}`,
                              borderRadius: "8px", 
                              padding: "12px", 
                              cursor: "pointer",
                              transition: "all 0.2s"
                            }}
                            onClick={() => setExpandedIncidentId(isExpanded ? null : incident.id)}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                <span className={`badge ${severityBadge}`} style={{ fontSize: "0.7rem", fontWeight: "bold" }}>
                                  {incident.severity}
                                </span>
                                <strong style={{ fontSize: "0.85rem", color: "var(--text-primary)" }}>{incident.title}</strong>
                              </div>
                              <span style={{ fontSize: "0.75rem", color: "var(--text-secondary)", fontFamily: "var(--font-family-mono)" }}>
                                {incident.timestamp}
                              </span>
                            </div>
                            
                            {isExpanded && (
                              <div style={{ marginTop: "12px", borderTop: "1px solid rgba(255, 255, 255, 0.08)", paddingTop: "8px", animation: "fadeIn 0.2s ease-out" }}>
                                <span style={{ fontSize: "0.7rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: "bold", display: "block", marginBottom: "6px" }}>
                                  📑 Raw Loki / Prometheus Log Trace:
                                </span>
                                <div className="terminal" style={{ height: "120px", fontSize: "0.75rem", color: "var(--accent-cyan)", padding: "8px", overflowY: "auto" }}>
                                  {incident.logs.map((logLine, idx) => (
                                    <div key={idx} className="terminal__line" style={{ color: logLine.includes("[ERROR]") ? "var(--accent-rose)" : logLine.includes("[WARN]") ? "var(--accent-orange)" : "var(--accent-cyan)" }}>
                                      {logLine}
                                    </div>
                                  ))}
                                </div>
                                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "8px" }} onClick={(e) => e.stopPropagation()}>
                                  <button 
                                    type="button" 
                                    className="btn btn--secondary btn--sm" 
                                    style={{ padding: "3px 8px", fontSize: "0.7rem" }}
                                    onClick={() => {
                                      setIncidents(prev => prev.map(inc => inc.id === incident.id ? { ...inc, resolved: true } : inc));
                                      showToast(`Incident ${incident.id} marked as resolved locally.`, "info");
                                    }}
                                    disabled={incident.resolved}
                                  >
                                    {incident.resolved ? "✓ Resolved" : "⚙️ Mark Resolved"}
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Platform Resilience & Recovery */}
                  <div className="panel">
                    <h2 className="panel__title">Platform Resilience & Recovery</h2>
                    <p className="panel__subtitle">Trigger backup drills and verify on-prem database recovery consistency.</p>
                    
                    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "24px" }}>
                        <div className="settings-row" style={{ padding: "0 0 12px 0", borderBottom: "none" }}>
                          <div>
                            <strong>Disaster Recovery Check</strong>
                            <p style={{ fontSize: "0.8rem", color: "var(--text-secondary)" }}>Verify logs signature validation matches root hashes.</p>
                          </div>
                          <span className="badge badge--success" style={{ alignSelf: "center" }}>100% Intact</span>
                        </div>

                        <div className="settings-row" style={{ padding: "0 0 12px 0", borderBottom: "none" }}>
                          <div>
                            <strong>Last Backup Time</strong>
                            <p style={{ fontSize: "0.8rem", color: "var(--text-secondary)" }}>Automated cron sync back to S3 mirror repository.</p>
                          </div>
                          <span style={{ alignSelf: "center" }}>14 mins ago</span>
                        </div>
                      </div>

                      <div style={{ display: "flex", gap: "16px", borderTop: "1px solid var(--glass-border)", paddingTop: "16px" }}>
                        <button type="button" className="btn btn--secondary" style={{ flex: 1 }} onClick={handleDrillDR}>
                          ⚙️ Trigger Disaster Recovery Drill
                        </button>
                        <button type="button" className="btn btn--primary" style={{ flex: 1 }} onClick={() => setShowCacheJobModal(true)}>
                          ⚡ Queue Model Prefetch
                        </button>
                      </div>

                      {activeCacheJobs.length > 0 && (
                        <div style={{ marginTop: "12px", borderTop: "1px solid var(--glass-border)", paddingTop: "12px" }}>
                          <label className="form-label">Active cache pre-fetching jobs:</label>
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                            {activeCacheJobs.map((job) => (
                              <div key={job.id} style={{ background: "var(--surface-nested)", padding: "12px", borderRadius: "8px" }}>
                                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.85rem", fontWeight: "600" }}>
                                  <span>{job.summary}</span>
                                  <span className={`badge badge--${job.status === "RUNNING" ? "warning" : "neutral"}`}>{job.status}</span>
                                </div>
                                <div style={{ fontSize: "0.75rem", color: "var(--text-secondary)", marginTop: "6px" }}>
                                  Requested by: {job.requestedBy}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* --- PLATFORM ADMIN DASHBOARD --- */}
      {role === "platform-admin" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
          {/* Custom CSS animations */}
          <style>{`
            @keyframes dashflow {
              to {
                stroke-dashoffset: -40;
              }
            }
            .live-data-flow {
              animation: dashflow 1.5s linear infinite;
            }
            @keyframes pulse-allowed {
              0% { r: 6; opacity: 0.7; }
              50% { r: 8; opacity: 1; }
              100% { r: 6; opacity: 0.7; }
            }
            .pulse-dot {
              animation: pulse-allowed 2s ease-in-out infinite;
            }
            @keyframes flash-blocked {
              0% { r: 7; fill: #ef4444; opacity: 0.6; filter: drop-shadow(0 0 2px #ef4444); }
              50% { r: 10; fill: #fee2e2; opacity: 1; filter: drop-shadow(0 0 12px #f87171); }
              100% { r: 7; fill: #ef4444; opacity: 0.6; filter: drop-shadow(0 0 2px #ef4444); }
            }
            .flash-dot {
              animation: flash-blocked 1s ease-in-out infinite;
              cursor: pointer;
            }
          `}</style>

          {/* Hero Banner Header */}
          <div className="panel" style={{ background: "radial-gradient(circle at top right, rgba(6, 182, 212, 0.1), transparent 60%), var(--glass-bg)", marginBottom: 0, display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
            <div>
              <span className="section-eyebrow" style={{ color: "var(--accent-cyan)", textTransform: "uppercase", fontSize: "0.75rem", letterSpacing: "1.5px", fontWeight: "700" }}>OPERATIONAL OVERVIEW</span>
              <h2 className="panel__title" style={{ fontSize: "1.5rem", marginTop: "6px", marginBottom: "4px" }}>Operational Command Center</h2>
              <p className="panel__subtitle" style={{ marginBottom: 0 }}>Control plane monitoring for token egress, boundary violations, and infrastructure resource utilization.</p>
            </div>
            <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
              <span className="badge badge--success" style={{ padding: "6px 12px", fontSize: "0.8rem", fontWeight: "bold" }}>● Perimeter: Secured</span>
              <span className="badge badge--info" style={{ padding: "6px 12px", fontSize: "0.8rem", fontWeight: "bold" }}>mTLS: Strict</span>
            </div>
          </div>

          {/* Live Metrics Grid */}
          <div className="metrics-row live-ops-stats-grid">
            <div className="stat-card stat-card--cyan" title="Total inference requests received. Click for full breakdown." onClick={() => setStatDetailSection("requests")} style={{ cursor: "pointer", transition: "transform 0.15s ease, box-shadow 0.15s ease" }} onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-3px)"; e.currentTarget.style.boxShadow = "0 8px 24px rgba(6,182,212,0.15)"; }} onMouseLeave={(e) => { e.currentTarget.style.transform = ""; e.currentTarget.style.boxShadow = ""; }}>
              <span className="stat-card__label">Total Requests (24h)</span>
              <span className="stat-card__value">{controlCenter ? controlCenter.operations.requestsTotal.toLocaleString() : "Unavailable"}</span>
              <span style={{ fontSize: "0.65rem", color: "var(--text-muted)", marginTop: "4px" }}>Click to inspect →</span>
            </div>
            <div className="stat-card stat-card--emerald" title="Requests that passed all policy checks. Click for provider breakdown." onClick={() => setStatDetailSection("allowed")} style={{ cursor: "pointer", transition: "transform 0.15s ease, box-shadow 0.15s ease" }} onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-3px)"; e.currentTarget.style.boxShadow = "0 8px 24px rgba(16,185,129,0.15)"; }} onMouseLeave={(e) => { e.currentTarget.style.transform = ""; e.currentTarget.style.boxShadow = ""; }}>
              <span className="stat-card__label">Requests Allowed</span>
              <span className="stat-card__value">{controlCenter ? controlCenter.operations.answeredTotal.toLocaleString() : "Unavailable"}</span>
              <span style={{ fontSize: "0.65rem", color: "var(--text-muted)", marginTop: "4px" }}>Click to inspect →</span>
            </div>
            <div className="stat-card stat-card--rose" title="Requests denied by policy. Click for denial details." onClick={() => setStatDetailSection("blocked")} style={{ cursor: "pointer", transition: "transform 0.15s ease, box-shadow 0.15s ease" }} onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-3px)"; e.currentTarget.style.boxShadow = "0 8px 24px rgba(244,63,94,0.15)"; }} onMouseLeave={(e) => { e.currentTarget.style.transform = ""; e.currentTarget.style.boxShadow = ""; }}>
              <span className="stat-card__label">Requests Blocked</span>
              <span className="stat-card__value">{controlCenter ? controlCenter.operations.deniedTotal.toLocaleString() : "Unavailable"}</span>
              <span style={{ fontSize: "0.65rem", color: "var(--text-muted)", marginTop: "4px" }}>Click to inspect →</span>
            </div>
            <div className="stat-card stat-card--orange" title="P95 end-to-end latency. Click for pipeline stage breakdown." onClick={() => setStatDetailSection("latency")} style={{ cursor: "pointer", transition: "transform 0.15s ease, box-shadow 0.15s ease" }} onMouseEnter={(e) => { e.currentTarget.style.transform = "translateY(-3px)"; e.currentTarget.style.boxShadow = "0 8px 24px rgba(249,115,22,0.15)"; }} onMouseLeave={(e) => { e.currentTarget.style.transform = ""; e.currentTarget.style.boxShadow = ""; }}>
              <span className="stat-card__label">P95 Avg Latency</span>
              <span className="stat-card__value">{typeof metrics?.timingsMs.p95Latency === "number" ? `${metrics.timingsMs.p95Latency} ms` : "Unavailable"}</span>
              <span style={{ fontSize: "0.65rem", color: "var(--text-muted)", marginTop: "4px" }}>Click to inspect →</span>
            </div>
          </div>
          {controlCenter && controlCenter.operations.requestsTotal === 0 && (
            <div title="Metrics will populate once requests flow through the inference gateway. Connect a client and make a query to see live data." style={{ padding: "10px 16px", borderRadius: "8px", background: "rgba(6, 182, 212, 0.06)", border: "1px solid rgba(6, 182, 212, 0.2)", fontSize: "0.8rem", color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>ℹ️</span>
              <span>No traffic recorded in the last 24 hours. Metrics will populate once requests flow through the gateway.</span>
            </div>
          )}

          {/* Stat Detail Drill-Down Modal */}
          {statDetailSection && controlCenter && (
            <div
              style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", backdropFilter: "blur(8px)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: "24px" }}
              onClick={() => setStatDetailSection(null)}
              onKeyDown={(e) => { if (e.key === "Escape") setStatDetailSection(null); }}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
            >
              <div
                style={{ background: "var(--bg-secondary, #0d1117)", border: "1px solid var(--glass-border)", borderRadius: "16px", maxWidth: "720px", width: "100%", maxHeight: "80vh", overflow: "auto", padding: "28px", boxShadow: "0 24px 64px rgba(0,0,0,0.5)", animation: "fadeIn 0.2s ease-out" }}
                onClick={(e) => e.stopPropagation()}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "20px" }}>
                  <h3 style={{ margin: 0, fontSize: "1.3rem", color: "var(--text-primary)" }}>
                    {statDetailSection === "requests" && "📊 Total Requests — Full Breakdown"}
                    {statDetailSection === "allowed" && "✅ Allowed Requests — Provider Detail"}
                    {statDetailSection === "blocked" && "🛑 Blocked & Refused — Denial Detail"}
                    {statDetailSection === "latency" && "⚡ Latency — Pipeline Stage Breakdown"}
                  </h3>
                  <button type="button" onClick={() => setStatDetailSection(null)} style={{ background: "rgba(255,255,255,0.1)", border: "1px solid var(--glass-border)", borderRadius: "8px", color: "var(--text-primary)", cursor: "pointer", padding: "6px 12px", fontSize: "0.8rem" }}>✕ Close</button>
                </div>

                {/* REQUESTS DETAIL */}
                {statDetailSection === "requests" && (
                  <div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "12px", marginBottom: "20px" }}>
                      <div style={{ background: "rgba(6,182,212,0.08)", border: "1px solid rgba(6,182,212,0.2)", borderRadius: "10px", padding: "14px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "4px" }}>Total</div>
                        <div style={{ fontSize: "1.5rem", fontWeight: "800", color: "var(--accent-cyan)" }}>{controlCenter.operations.requestsTotal.toLocaleString()}</div>
                      </div>
                      <div style={{ background: "rgba(16,185,129,0.08)", border: "1px solid rgba(16,185,129,0.2)", borderRadius: "10px", padding: "14px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "4px" }}>Answered</div>
                        <div style={{ fontSize: "1.5rem", fontWeight: "800", color: "var(--accent-emerald)" }}>{controlCenter.operations.answeredTotal.toLocaleString()}</div>
                      </div>
                      <div style={{ background: "rgba(244,63,94,0.08)", border: "1px solid rgba(244,63,94,0.2)", borderRadius: "10px", padding: "14px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "4px" }}>Denied</div>
                        <div style={{ fontSize: "1.5rem", fontWeight: "800", color: "var(--accent-rose)" }}>{controlCenter.operations.deniedTotal.toLocaleString()}</div>
                      </div>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: "12px", marginBottom: "20px" }}>
                      <div style={{ background: "rgba(255,255,255,0.03)", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "2px" }}>Refused</div>
                        <div style={{ fontSize: "1.1rem", fontWeight: "700", color: "var(--text-primary)" }}>{controlCenter.operations.refusedTotal}</div>
                      </div>
                      <div style={{ background: "rgba(255,255,255,0.03)", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "2px" }}>Guardrail Hits</div>
                        <div style={{ fontSize: "1.1rem", fontWeight: "700", color: "var(--accent-orange)" }}>{controlCenter.operations.guardrailInterventionsTotal}</div>
                      </div>
                      <div style={{ background: "rgba(255,255,255,0.03)", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "2px" }}>Rate Limited</div>
                        <div style={{ fontSize: "1.1rem", fontWeight: "700", color: "var(--text-primary)" }}>{controlCenter.operations.rateLimitRejectionsTotal}</div>
                      </div>
                      <div style={{ background: "rgba(255,255,255,0.03)", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "2px" }}>Audit Events</div>
                        <div style={{ fontSize: "1.1rem", fontWeight: "700", color: "var(--text-primary)" }}>{controlCenter.operations.auditEventsTotal}</div>
                      </div>
                    </div>
                    {controlCenter.recentAuditEvents && controlCenter.recentAuditEvents.length > 0 && (
                      <div>
                        <h4 style={{ fontSize: "0.85rem", color: "var(--text-secondary)", marginBottom: "8px", borderTop: "1px solid var(--glass-border)", paddingTop: "12px" }}>Recent Audit Events</h4>
                        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                          {controlCenter.recentAuditEvents.map((evt: any) => (
                            <div key={evt.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "0.75rem", padding: "8px 12px", background: "rgba(255,255,255,0.02)", borderRadius: "6px", border: "1px solid rgba(255,255,255,0.05)" }}>
                              <div>
                                <span style={{ color: "var(--accent-cyan)", fontWeight: "600", marginRight: "8px" }}>{evt.type}</span>
                                <span style={{ color: "var(--text-secondary)" }}>{evt.summary}</span>
                              </div>
                              <span style={{ color: "var(--text-muted)", fontSize: "0.7rem", fontFamily: "var(--font-family-mono)", whiteSpace: "nowrap" }}>{new Date(evt.occurredAt).toLocaleTimeString()}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* ALLOWED DETAIL */}
                {statDetailSection === "allowed" && (
                  <div>
                    <div style={{ marginBottom: "16px", padding: "12px 16px", background: "rgba(16,185,129,0.06)", border: "1px solid rgba(16,185,129,0.2)", borderRadius: "10px", fontSize: "0.8rem", color: "var(--text-secondary)" }}>
                      <strong style={{ color: "var(--accent-emerald)" }}>{controlCenter.operations.answeredTotal}</strong> requests successfully passed policy evaluation, sovereignty checks, and guardrail inspection to receive a model response.
                    </div>
                    <h4 style={{ fontSize: "0.85rem", color: "var(--text-secondary)", marginBottom: "8px" }}>Inference Providers</h4>
                    <div className="table-container">
                      <table className="data-table" style={{ fontSize: "0.8rem" }}>
                        <thead>
                          <tr>
                            <th>Provider</th>
                            <th>Model</th>
                            <th>State</th>
                            <th>Circuit Breaker</th>
                          </tr>
                        </thead>
                        <tbody>
                          {controlCenter.providers.map((p: any) => (
                            <tr key={p.id}>
                              <td style={{ fontWeight: "600" }}>{p.id}</td>
                              <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.75rem" }}>{p.model}</td>
                              <td>
                                <span className={`badge ${p.state === "CLOSED" ? "badge--success" : p.state === "OPEN" ? "badge--danger" : "badge--warning"}`}>
                                  {p.state === "CLOSED" ? "Healthy" : p.state}
                                </span>
                              </td>
                              <td>{p.degraded ? "⚠️ Degraded" : "✅ OK"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {controlCenter.providers.length === 0 && (
                      <div style={{ padding: "20px", textAlign: "center", color: "var(--text-muted)", fontSize: "0.8rem" }}>No providers configured.</div>
                    )}
                  </div>
                )}

                {/* BLOCKED DETAIL */}
                {statDetailSection === "blocked" && (
                  <div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "12px", marginBottom: "20px" }}>
                      <div style={{ background: "rgba(244,63,94,0.08)", border: "1px solid rgba(244,63,94,0.2)", borderRadius: "10px", padding: "14px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "2px" }}>Policy Denied</div>
                        <div style={{ fontSize: "1.4rem", fontWeight: "800", color: "var(--accent-rose)" }}>{controlCenter.operations.deniedTotal}</div>
                      </div>
                      <div style={{ background: "rgba(249,115,22,0.08)", border: "1px solid rgba(249,115,22,0.2)", borderRadius: "10px", padding: "14px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "2px" }}>Post-Inference Refused</div>
                        <div style={{ fontSize: "1.4rem", fontWeight: "800", color: "var(--accent-orange)" }}>{controlCenter.operations.refusedTotal}</div>
                      </div>
                      <div style={{ background: "rgba(255,255,255,0.03)", borderRadius: "10px", padding: "14px", textAlign: "center" }}>
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "2px" }}>Guardrail Interventions</div>
                        <div style={{ fontSize: "1.4rem", fontWeight: "800", color: "var(--text-primary)" }}>{controlCenter.operations.guardrailInterventionsTotal}</div>
                      </div>
                    </div>
                    {controlCenter.posture.activeAlerts.length > 0 && (
                      <div>
                        <h4 style={{ fontSize: "0.85rem", color: "var(--text-secondary)", marginBottom: "8px" }}>Active System Alerts</h4>
                        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                          {controlCenter.posture.activeAlerts.map((alert: any) => (
                            <div key={alert.id} style={{ display: "flex", alignItems: "flex-start", gap: "10px", padding: "10px 14px", background: alert.severity === "CRITICAL" ? "rgba(239,68,68,0.08)" : alert.severity === "WARNING" ? "rgba(249,115,22,0.06)" : "rgba(255,255,255,0.03)", border: `1px solid ${alert.severity === "CRITICAL" ? "rgba(239,68,68,0.3)" : alert.severity === "WARNING" ? "rgba(249,115,22,0.2)" : "rgba(255,255,255,0.08)"}`, borderRadius: "8px" }}>
                              <span style={{ fontSize: "1rem" }}>{alert.severity === "CRITICAL" ? "🔴" : alert.severity === "WARNING" ? "🟠" : "🔵"}</span>
                              <div>
                                <div style={{ fontSize: "0.75rem", fontWeight: "700", color: "var(--text-primary)", marginBottom: "2px" }}>{alert.id.replace(/_/g, " ").toUpperCase()}</div>
                                <div style={{ fontSize: "0.75rem", color: "var(--text-secondary)" }}>{alert.summary}</div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {controlCenter.posture.activeAlerts.length === 0 && (
                      <div style={{ padding: "20px", textAlign: "center", color: "var(--accent-emerald)", fontSize: "0.85rem" }}>✅ No active alerts. All policy checks are passing.</div>
                    )}
                  </div>
                )}

                {/* LATENCY DETAIL */}
                {statDetailSection === "latency" && (
                  <div>
                    {controlCenter.performance.slowestStage && (
                      <div style={{ marginBottom: "16px", padding: "12px 16px", background: "rgba(249,115,22,0.06)", border: "1px solid rgba(249,115,22,0.2)", borderRadius: "10px", fontSize: "0.8rem", color: "var(--text-secondary)" }}>
                        ⚠️ Slowest Stage: <strong style={{ color: "var(--accent-orange)" }}>{controlCenter.performance.slowestStage.name}</strong> at <strong>{controlCenter.performance.slowestStage.durationMs} ms</strong>
                      </div>
                    )}
                    <h4 style={{ fontSize: "0.85rem", color: "var(--text-secondary)", marginBottom: "12px" }}>Pipeline Stage Timing</h4>
                    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                      {Object.entries(controlCenter.performance.timingsMs).map(([stage, ms]) => {
                        const maxMs = Math.max(...Object.values(controlCenter.performance.timingsMs).filter((v): v is number => typeof v === "number"), 1);
                        const pct = typeof ms === "number" ? Math.round((ms / maxMs) * 100) : 0;
                        const isSlowStage = controlCenter.performance.slowestStage?.name === stage;
                        return (
                          <div key={stage}>
                            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", marginBottom: "3px" }}>
                              <span style={{ color: isSlowStage ? "var(--accent-orange)" : "var(--text-secondary)", fontWeight: isSlowStage ? "700" : "400" }}>{stage} {isSlowStage && "⚡"}</span>
                              <strong style={{ color: "var(--text-primary)" }}>{typeof ms === "number" ? `${ms} ms` : "N/A"}</strong>
                            </div>
                            <div style={{ height: "6px", background: "rgba(255,255,255,0.05)", borderRadius: "3px", overflow: "hidden" }}>
                              <div style={{ width: `${pct}%`, height: "100%", background: isSlowStage ? "var(--accent-orange)" : "var(--accent-cyan)", borderRadius: "3px", transition: "width 0.3s ease" }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 4 Visualization Widgets Grid */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "24px" }} className="sovereignty-calculator-grid">
            
            {/* Widget 1: Pipeline Latency Breakdown (Live Data) — full width */}
            <div className="panel" style={{ display: "flex", flexDirection: "column", gridColumn: "1 / -1" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                <div>
                  <h3 className="panel__title" style={{ margin: 0, fontSize: "1.1rem" }}>Pipeline Stage Latency</h3>
                  <p className="panel__subtitle" style={{ marginBottom: 0 }}>Live breakdown of processing time across the inference pipeline</p>
                </div>
                <span className="badge badge--success" style={{ fontSize: "0.75rem", fontFamily: "var(--font-family-mono)" }}>● Live Snapshot</span>
              </div>

              {(() => {
                const timings = controlCenter?.performance?.timingsMs;
                if (!timings || Object.keys(timings).length === 0) {
                  return (
                    <div style={{ padding: "40px 20px", textAlign: "center", color: "var(--text-muted)", fontSize: "0.85rem" }}>
                      <div style={{ fontSize: "2rem", marginBottom: "8px" }}>📊</div>
                      No pipeline timing data available yet. Submit a query to generate latency metrics.
                    </div>
                  );
                }

                const entries = Object.entries(timings).filter(([, v]) => typeof v === "number") as [string, number][];
                const maxMs = Math.max(...entries.map(([, v]) => v), 1);
                const slowestName = controlCenter?.performance?.slowestStage?.name;

                const stageColors: Record<string, string> = {
                  policyMs: "var(--accent-cyan)",
                  retrievalMs: "var(--accent-emerald)",
                  inferenceMs: "#a78bfa",
                  guardrailMs: "var(--accent-orange)",
                  totalMs: "var(--accent-rose)",
                  p95Latency: "#f472b6"
                };

                const stageLabels: Record<string, string> = {
                  policyMs: "Policy Evaluation",
                  retrievalMs: "Document Retrieval",
                  inferenceMs: "Model Inference",
                  guardrailMs: "Guardrail Processing",
                  totalMs: "Total End-to-End",
                  p95Latency: "P95 Latency"
                };

                return (
                  <div style={{ display: "flex", gap: "24px", alignItems: "stretch" }}>
                    {/* Bar chart */}
                    <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: "10px" }}>
                      {entries.map(([stage, ms]) => {
                        const pct = Math.max(Math.round((ms / maxMs) * 100), 2);
                        const isSlowest = stage === slowestName;
                        const color = stageColors[stage] || "var(--accent-cyan)";
                        const label = stageLabels[stage] || stage.replace(/Ms$/, "").replace(/([A-Z])/g, " $1").trim();
                        return (
                          <div key={stage}>
                            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", marginBottom: "3px" }}>
                              <span style={{ color: isSlowest ? "var(--accent-orange)" : "var(--text-secondary)", fontWeight: isSlowest ? "700" : "400" }}>
                                {label} {isSlowest && "⚡ Bottleneck"}
                              </span>
                              <strong style={{ color: "var(--text-primary)", fontFamily: "var(--font-family-mono)" }}>{ms} ms</strong>
                            </div>
                            <div style={{ height: "8px", background: "rgba(255,255,255,0.05)", borderRadius: "4px", overflow: "hidden" }}>
                              <div style={{ width: `${pct}%`, height: "100%", background: isSlowest ? "var(--accent-orange)" : color, borderRadius: "4px", transition: "width 0.4s ease" }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Summary stats sidebar */}
                    <div style={{ width: "180px", display: "flex", flexDirection: "column", justifyContent: "center", gap: "12px", borderLeft: "1px solid var(--glass-border)", paddingLeft: "20px" }}>
                      {controlCenter?.performance?.slowestStage && (
                        <div>
                          <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "2px" }}>Bottleneck</div>
                          <div style={{ fontSize: "0.9rem", fontWeight: "700", color: "var(--accent-orange)" }}>
                            {stageLabels[controlCenter.performance.slowestStage.name] || controlCenter.performance.slowestStage.name}
                          </div>
                          <div style={{ fontSize: "1.2rem", fontWeight: "800", color: "var(--text-primary)" }}>
                            {controlCenter.performance.slowestStage.durationMs} ms
                          </div>
                        </div>
                      )}
                      <div>
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "1px", marginBottom: "2px" }}>Total Stages</div>
                        <div style={{ fontSize: "1.2rem", fontWeight: "800", color: "var(--accent-cyan)" }}>{entries.length}</div>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* Widget 2: Live Audit Event Monitor */}
            <div className="panel" style={{ display: "flex", flexDirection: "column" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                <div>
                  <h3 className="panel__title" style={{ margin: 0, fontSize: "1.1rem" }}>Audit Event Monitor</h3>
                  <p className="panel__subtitle" style={{ marginBottom: 0 }}>Live stream of governance decisions and policy enforcement</p>
                </div>
                <span className="badge badge--success" style={{ fontSize: "0.7rem" }}>● Live</span>
              </div>

              {(() => {
                const events = controlCenter?.recentAuditEvents || [];
                if (events.length === 0) {
                  return (
                    <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "30px 20px", color: "var(--text-muted)", fontSize: "0.85rem" }}>
                      <div style={{ fontSize: "2rem", marginBottom: "8px" }}>🔍</div>
                      <div>No audit events recorded yet.</div>
                      <div style={{ fontSize: "0.75rem", marginTop: "4px" }}>Events will appear as requests flow through the inference gateway.</div>
                    </div>
                  );
                }

                const getEventStyle = (type: string) => {
                  if (type === "request_denied") return { bg: "rgba(239,68,68,0.08)", border: "rgba(239,68,68,0.25)", icon: "🛑", label: "DENIED", color: "#ef4444" };
                  if (type === "guardrail_decided") return { bg: "rgba(249,115,22,0.08)", border: "rgba(249,115,22,0.25)", icon: "🛡️", label: "GUARDRAIL", color: "var(--accent-orange)" };
                  if (type === "response_delivered") return { bg: "rgba(16,185,129,0.06)", border: "rgba(16,185,129,0.2)", icon: "✅", label: "DELIVERED", color: "var(--accent-emerald)" };
                  if (type === "request_received") return { bg: "rgba(6,182,212,0.06)", border: "rgba(6,182,212,0.2)", icon: "📥", label: "RECEIVED", color: "var(--accent-cyan)" };
                  return { bg: "rgba(255,255,255,0.03)", border: "rgba(255,255,255,0.08)", icon: "📋", label: type.toUpperCase(), color: "var(--text-secondary)" };
                };

                return (
                  <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: "6px", maxHeight: "200px", overflowY: "auto" }}>
                    {events.map((evt: any) => {
                      const style = getEventStyle(evt.type);
                      return (
                        <div key={evt.id} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "8px 12px", background: style.bg, border: `1px solid ${style.border}`, borderRadius: "8px", fontSize: "0.75rem", transition: "transform 0.1s ease", cursor: "default" }} onMouseEnter={(e) => { e.currentTarget.style.transform = "translateX(4px)"; }} onMouseLeave={(e) => { e.currentTarget.style.transform = ""; }}>
                          <span style={{ fontSize: "1rem" }}>{style.icon}</span>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                              <span style={{ fontWeight: "700", color: style.color, textTransform: "uppercase", fontSize: "0.65rem", letterSpacing: "0.5px" }}>{style.label}</span>
                              <span style={{ color: "var(--text-muted)", fontSize: "0.65rem", fontFamily: "var(--font-family-mono)", whiteSpace: "nowrap" }}>{new Date(evt.occurredAt).toLocaleTimeString()}</span>
                            </div>
                            <div style={{ color: "var(--text-secondary)", marginTop: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{evt.summary}</div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "0.7rem", color: "var(--text-muted)", marginTop: "8px", paddingTop: "8px", borderTop: "1px solid var(--glass-border)" }}>
                <span>Showing last {controlCenter?.recentAuditEvents?.length || 0} events</span>
                <button type="button" className="btn btn--sm btn--secondary" style={{ padding: "2px 8px", fontSize: "0.65rem" }} onClick={() => onNavigate?.("audit-ledger")}>View Full Audit Log →</button>
              </div>
            </div>

            {/* Widget 3: Provider Health & Infrastructure Status */}
            <div className="panel" style={{ display: "flex", flexDirection: "column" }}>
              <h3 className="panel__title" style={{ margin: 0, fontSize: "1.1rem" }}>Inference Provider Health</h3>
              <p className="panel__subtitle" style={{ marginBottom: "16px" }}>Live circuit-breaker state and model readiness</p>

              {(() => {
                const providers = controlCenter?.providers || [];
                if (providers.length === 0) {
                  return (
                    <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "30px 20px", color: "var(--text-muted)", fontSize: "0.85rem" }}>
                      <div style={{ fontSize: "2rem", marginBottom: "8px" }}>🔧</div>
                      <div>No inference providers configured.</div>
                      <div style={{ fontSize: "0.75rem", marginTop: "4px" }}>Configure providers in the bootstrap to see their health status.</div>
                    </div>
                  );
                }

                const healthyCount = providers.filter((p: any) => !p.degraded).length;
                const healthPct = Math.round((healthyCount / providers.length) * 100);
                const circumference = 2 * Math.PI * 40; // 251.2

                return (
                  <div style={{ display: "flex", gap: "24px", alignItems: "center", flex: 1 }}>
                    {/* Radial progress ring — live data */}
                    <div style={{ position: "relative", width: "100px", height: "100px" }}>
                      <svg width="100" height="100" viewBox="0 0 100 100">
                        <circle cx="50" cy="50" r="40" fill="none" stroke="rgba(255,255,255,0.05)" strokeWidth="8" />
                        <circle
                          cx="50"
                          cy="50"
                          r="40"
                          fill="none"
                          stroke={healthPct === 100 ? "var(--accent-emerald)" : healthPct >= 50 ? "var(--accent-orange)" : "var(--accent-rose)"}
                          strokeWidth="8"
                          strokeDasharray={String(circumference)}
                          strokeDashoffset={circumference - (circumference * healthPct) / 100}
                          strokeLinecap="round"
                          transform="rotate(-90 50 50)"
                          style={{ transition: "stroke-dashoffset 0.5s ease" }}
                        />
                      </svg>
                      <div style={{ position: "absolute", top: 0, left: 0, height: "100%", width: "100%", display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "center" }}>
                        <span style={{ fontSize: "1.6rem", fontWeight: "800", color: "var(--text-primary)" }}>{healthPct}%</span>
                        <span style={{ fontSize: "0.6rem", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: "700" }}>Healthy</span>
                      </div>
                    </div>

                    {/* Provider bars — live data */}
                    <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: "10px" }}>
                      {providers.map((p: any) => {
                        const isHealthy = !p.degraded;
                        const barColor = isHealthy ? "var(--accent-emerald)" : p.state === "OPEN" ? "var(--accent-rose)" : "var(--accent-orange)";
                        return (
                          <div key={p.id}>
                            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", marginBottom: "4px" }}>
                              <span>
                                {p.id} <code style={{ fontSize: "0.65rem", opacity: 0.7 }}>{p.model}</code>
                              </span>
                              <strong style={{ color: isHealthy ? "var(--accent-emerald)" : "var(--accent-rose)" }}>
                                {isHealthy ? "✅ Healthy" : `⚠️ ${p.state}`}
                              </strong>
                            </div>
                            <div className="topology-bar-track" style={{ height: "6px", background: "rgba(255,255,255,0.05)", margin: 0 }}>
                              <div className="topology-bar-fill" style={{ width: isHealthy ? "100%" : "30%", background: barColor, height: "100%", transition: "width 0.3s ease" }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

              <p style={{ margin: "12px 0 0 0", fontSize: "0.75rem", color: "var(--text-secondary)", borderTop: "1px solid var(--glass-border)", paddingTop: "8px" }}>
                ℹ️ Provider health is derived from live circuit-breaker state. Degraded providers trigger automatic failover.
              </p>
            </div>
              

          </div>
        </div>
      )}

      {/* --- DEVELOPER DASHBOARD --- */}
      {role === "developer" && (
        <div>
          <div className="panel" style={{ marginBottom: "32px" }}>
            <h2 className="panel__title">Governed API & direct vLLM Sandbox Playground</h2>
            <p className="panel__subtitle">Submit parameters to the control plane parser and inspect retrieval spans and Kyverno policy checks.</p>
            
            <form onSubmit={handlePlaygroundSubmit} style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "24px" }}>
              <div className="section-stack" style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                <div className="form-group">
                  <label className="form-label">API Target Scope</label>
                  <select 
                    className="form-select"
                    value={playgroundTarget}
                    onChange={(e) => setPlaygroundTarget(e.target.value as "federis" | "vllm")}
                  >
                    <option value="federis">Governed Federis API Platform (Policy Enforced)</option>
                    <option value="vllm">Direct vLLM Cache Inference Endpoint (Bypass Governance)</option>
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label">Query Prompt Question</label>
                  <textarea 
                    className="form-textarea" 
                    value={playgroundQuestion}
                    onChange={(e) => setPlaygroundQuestion(e.target.value)}
                  />
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                  <div className="form-group">
                    <label className="form-label">Assigned Classification Level</label>
                    <select 
                      className="form-select"
                      value="CONFIDENTIAL"
                      disabled={true}
                      style={{ opacity: 0.75, cursor: "not-allowed", border: "1px solid rgba(255,255,255,0.1)" }}
                    >
                      <option value="CONFIDENTIAL">CONFIDENTIAL (Restricted Developer Clearance)</option>
                    </select>
                  </div>

                  <div className="form-group">
                    <label className="form-label">Assigned Geo-Boundary Region</label>
                    <select 
                      className="form-select"
                      value="IN"
                      disabled={true}
                      style={{ opacity: 0.75, cursor: "not-allowed", border: "1px solid rgba(255,255,255,0.1)" }}
                    >
                      <option value="IN">IN (India Local Workspace)</option>
                    </select>
                  </div>
                </div>

                <button type="submit" className="btn btn--primary" disabled={playgroundLoading}>
                  {playgroundLoading ? "Running Inference..." : "Submit Sandbox Query"}
                </button>
              </div>

              <div className="section-stack" style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                <label className="form-label">Response payload & Trace logs:</label>
                <div className="playground-trace">
                  {playgroundTrace.map((line, index) => (
                    <div key={index} className="trace-line" style={{ color: line.includes("[ERROR]") ? "var(--accent-rose)" : line.includes("[POLICY]") ? "var(--accent-orange)" : "var(--accent-cyan)" }}>
                      {line}
                    </div>
                  ))}
                  {playgroundResponse && (
                    <div style={{ marginTop: "12px", borderTop: "1px solid var(--glass-border)", paddingTop: "12px", color: "var(--text-primary)", fontFamily: "var(--font-family-sans)" }}>
                      <strong style={{ display: "block", color: "var(--accent-emerald)" }}>ANSWER:</strong>
                      <p style={{ marginTop: "4px", fontSize: "0.9rem", lineHeight: "1.4" }}>{playgroundResponse.finalAnswer}</p>
                      
                      {(() => {
                        const preInterventions = playgroundResponse.trace?.guardrail?.preProcessing?.interventions || [];
                        const postInterventions = playgroundResponse.trace?.guardrail?.postProcessing?.interventions || [];
                        const allInterventions = [...preInterventions, ...postInterventions];

                        return allInterventions.length > 0 && (
                          <div style={{ marginTop: "8px" }}>
                            <span style={{ fontSize: "0.75rem", color: "var(--accent-orange)", marginRight: "8px" }}>Interventions detected:</span>
                            {allInterventions.map((i, idx) => (
                              <span key={idx} className="badge badge--warning" style={{ marginRight: "4px" }}>{i.type}</span>
                            ))}
                          </div>
                        );
                      })()}

                      {playgroundResponse.trace && (
                        <div style={{ marginTop: "12px", fontSize: "0.75rem", color: "var(--text-muted)" }}>
                          Latency: {playgroundResponse.trace.inference.latencyMs} ms · Sources: {playgroundResponse.trace.retrieval.citations?.map((c: any) => c.title).join(", ")}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </form>
          </div>
          <div className="panel" style={{ marginBottom: "24px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
            <div>
              <h2 className="panel__title" style={{ marginBottom: "2px" }}>Developer Service Control</h2>
              <p className="panel__subtitle" style={{ marginBottom: 0 }}>Request sandboxed API credentials and dedicated GPU serving node boundaries.</p>
            </div>
            <div style={{ display: "flex", gap: "12px" }}>
              <button type="button" className="btn btn--primary" onClick={() => setShowDevKeyModal(true)}>
                🔑 Generate Dev Key
              </button>
              <button type="button" className="btn btn--primary" onClick={() => setShowGpuRequestModal(true)}>
                🖥️ Request Dedicated GPU
              </button>
            </div>
          </div>

          <div className="panel">
            <h2 className="panel__title">Developer API Keys</h2>
            <p className="panel__subtitle">Generate restricted sandboxed keys. Revokable at any time.</p>

            {!displayedDevKeys || displayedDevKeys.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state__icon">🛠️</div>
                <h3 className="empty-state__title">No Developer API Keys</h3>
                <p className="empty-state__description">Generate sandbox keys to run queries against model runtimes without policies.</p>
                <button type="button" className="btn btn--primary btn--sm" onClick={() => setShowDevKeyModal(true)}>
                  Generate Dev Key
                </button>
              </div>
            ) : (
              <div className="table-container">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Key ID</th>
                      <th>Name</th>
                      <th>Scope</th>
                      <th>Status</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayedDevKeys.map(k => {
                      const isActive = k.status === "ACTIVE";
                      return (
                        <tr key={k.id}>
                          <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.8rem" }}>{k.id}</td>
                          <td><strong>{k.label}</strong></td>
                          <td style={{ fontSize: "0.8rem" }}>{k.scope}</td>
                          <td>
                            <span className={`badge badge--${isActive ? "success" : "danger"}`}>
                              {k.status}
                            </span>
                          </td>
                          <td>
                            <button 
                              className={`btn btn--sm btn--${isActive ? "secondary" : "primary"}`}
                              onClick={() => handleToggleDevKey(k.id, isActive)}
                            >
                              {isActive ? "Revoke" : "Activate"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>        </div>
      )}

      {/* --- END USER / ANALYST DASHBOARD --- */}
      {role === "end-user" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
          {/* Custom style for analyst panel */}
          <style>{`
            .analyst-grid {
              display: grid;
              grid-template-columns: 240px 1fr;
              gap: 24px;
            }
            .sidebar-nav-list {
              display: flex;
              flex-direction: column;
              gap: 8px;
            }
            .sidebar-nav-btn {
              display: flex;
              align-items: center;
              gap: 12px;
              width: 100%;
              padding: 12px 16px;
              background: var(--glass-bg);
              border: 1px solid var(--glass-border);
              border-radius: 8px;
              color: var(--text-secondary);
              font-weight: 600;
              font-size: 0.9rem;
              text-align: left;
              cursor: pointer;
              transition: all 0.2s;
            }
            .sidebar-nav-btn:hover {
              background: rgba(255, 255, 255, 0.04);
              color: var(--text-primary);
              border-color: rgba(255, 255, 255, 0.15);
            }
            .sidebar-nav-btn--active {
              background: rgba(99, 102, 241, 0.12);
              border-color: rgba(99, 102, 241, 0.35);
              color: var(--accent-indigo) !important;
            }
            .drag-drop-zone {
              border: 2px dashed var(--glass-border);
              border-radius: 8px;
              padding: 30px;
              text-align: center;
              background: rgba(0, 0, 0, 0.1);
              cursor: pointer;
              transition: all 0.2s;
            }
            .drag-drop-zone:hover {
              border-color: var(--accent-cyan);
              background: rgba(6, 182, 212, 0.02);
            }
            .file-card {
              background: rgba(255, 255, 255, 0.03);
              border: 1px solid var(--glass-border);
              border-radius: 6px;
              padding: 10px 14px;
              display: flex;
              justify-content: space-between;
              align-items: center;
              cursor: pointer;
              transition: all 0.15s;
            }
            .file-card:hover {
              background: rgba(255, 255, 255, 0.06);
              border-color: rgba(255, 255, 255, 0.15);
            }
            .table-preview-container {
              overflow-x: auto;
              border: 1px solid var(--glass-border);
              border-radius: 6px;
              background: rgba(0,0,0,0.15);
            }
          `}</style>

          {/* Header Banner */}
          <div className="panel" style={{ background: "radial-gradient(circle at top right, rgba(99, 102, 241, 0.15), transparent 60%), var(--glass-bg)", marginBottom: 0, display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
            <div>
              <span className="section-eyebrow" style={{ color: "var(--accent-indigo)", textTransform: "uppercase", fontSize: "0.75rem", letterSpacing: "1.5px", fontWeight: "700" }}>ANALYST COMMAND DESK</span>
              <h2 className="panel__title" style={{ fontSize: "1.5rem", marginTop: "6px", marginBottom: "4px" }}>Sovereign AI Analyst Command Workspace</h2>
              <p className="panel__subtitle" style={{ marginBottom: 0 }}>Governed reasoning, natural SQL translation, and local dataset intelligence engine.</p>
            </div>
            <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
              <span className="badge badge--success" style={{ padding: "6px 12px", fontSize: "0.78rem", fontWeight: "700", fontFamily: "var(--font-family-mono)" }}>
                ● Operator: analyst_ops_north
              </span>
              <span className="badge badge--info" style={{ padding: "6px 12px", fontSize: "0.78rem", fontWeight: "700", fontFamily: "var(--font-family-mono)", textTransform: "uppercase" }}>
                Clearance: SECRET
              </span>
              <span className="badge badge--neutral" style={{ padding: "6px 12px", fontSize: "0.78rem", fontWeight: "700", fontFamily: "var(--font-family-mono)" }}>
                Zone: IN (Local)
              </span>
            </div>
          </div>

          <div className="analyst-grid">
            {/* Sidebar Tab Controller */}
            <div className="sidebar-nav-list">
              <button 
                type="button" 
                className={`sidebar-nav-btn ${analysisSource === "vector" ? "sidebar-nav-btn--active" : ""}`}
                onClick={() => { setAnalysisSource("vector"); setPlaygroundResponse(null); setSqlResults(null); }}
              >
                📚 Vector DB / RAG
              </button>
              <button 
                type="button" 
                className={`sidebar-nav-btn ${analysisSource === "mysql" ? "sidebar-nav-btn--active" : ""}`}
                onClick={() => { setAnalysisSource("mysql"); setPlaygroundResponse(null); setSqlResults(null); }}
              >
                🗄️ MySQL Database
              </button>
              <button 
                type="button" 
                className={`sidebar-nav-btn ${analysisSource === "llm" ? "sidebar-nav-btn--active" : ""}`}
                onClick={() => { setAnalysisSource("llm"); setPlaygroundResponse(null); setSqlResults(null); }}
              >
                🧠 Generic LLM / Direct
              </button>
              <button 
                type="button" 
                className={`sidebar-nav-btn ${analysisSource === "file" ? "sidebar-nav-btn--active" : ""}`}
                onClick={() => { setAnalysisSource("file"); setPlaygroundResponse(null); setSqlResults(null); }}
              >
                📁 Local File Processor
              </button>
            </div>

            {/* Main Action Content Area */}
            <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
              {/* Active Source Config/Prompt Form */}
              <div className="panel" style={{ marginBottom: 0 }}>
                <form onSubmit={handlePlaygroundSubmit}>
                  {analysisSource === "vector" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                      <h3 style={{ fontSize: "1.1rem", fontWeight: "700", color: "var(--accent-indigo)", margin: 0 }}>RAG Vector Storage Inference</h3>
                      <p className="panel__subtitle" style={{ margin: 0 }}>Query connected vector indexes with automatic document chunk retrieval, grounding constraints, and source audit validation.</p>
                      
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">Target Vector Index</label>
                        <select 
                          className="form-select"
                          value={activeVectorIndex}
                          onChange={(e) => setActiveVectorIndex(e.target.value)}
                        >
                          <option value="aml-transactions-kb">aml-transactions-kb (Retail anti-money laundering data)</option>
                          <option value="customer-dpdp-compliance">customer-dpdp-compliance (Privacy act regulatory index)</option>
                          <option value="indian-defence-briefings">indian-defence-briefings (Tactical operations updates)</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {analysisSource === "mysql" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                      <h3 style={{ fontSize: "1.1rem", fontWeight: "700", color: "var(--accent-indigo)", margin: 0 }}>MySQL Relational Schema Analysis</h3>
                      <p className="panel__subtitle" style={{ margin: 0 }}>Translate natural language queries to structured SQL queries. Inspect DB schemas and fetch governed outputs.</p>
                      
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label">Target Schema Table</label>
                        <select 
                          className="form-select"
                          value={activeMysqlTable}
                          onChange={(e) => setActiveMysqlTable(e.target.value)}
                        >
                          <option value="transactions_archive">transactions_archive (Audit transaction trails)</option>
                          <option value="user_clearance_records">user_clearance_records (SPIFFE identity permissions)</option>
                          <option value="egress_logs">egress_logs (Proxy boundary packet egress logs)</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {analysisSource === "llm" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                      <h3 style={{ fontSize: "1.1rem", fontWeight: "700", color: "var(--accent-indigo)", margin: 0 }}>Generic LLM Direct Inference</h3>
                      <p className="panel__subtitle" style={{ margin: 0 }}>Execute ungrounded, reasoning workflows directly on the local vLLM endpoint. Enforces policy clearance bounds.</p>
                      
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "20px" }}>
                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <div style={{ display: "flex", justifyContent: "space-between" }}>
                            <label className="form-label">Temperature (Variance)</label>
                            <span style={{ fontSize: "0.8rem", color: "var(--accent-indigo)", fontWeight: "bold" }}>{temperature}</span>
                          </div>
                          <input 
                            type="range"
                            min="0.0"
                            max="1.0"
                            step="0.05"
                            className="parameter-slider"
                            style={{ width: "100%", accentColor: "var(--accent-indigo)" }}
                            value={temperature}
                            onChange={(e) => setTemperature(parseFloat(e.target.value))}
                          />
                        </div>

                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <label className="form-label">Max Output Tokens</label>
                          <input 
                            type="number"
                            className="form-input"
                            value={maxTokens}
                            onChange={(e) => setMaxTokens(parseInt(e.target.value) || 1024)}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {analysisSource === "file" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                      <h3 style={{ fontSize: "1.1rem", fontWeight: "700", color: "var(--accent-indigo)", margin: 0 }}>Local File Dataset Processor</h3>
                      <p className="panel__subtitle" style={{ margin: 0 }}>Process datasets locally. Upload or select SRE audit sheets in CSV, Excel, or JSON formats for AI-driven statistical analysis.</p>
                      
                      <div className="drag-drop-zone" onClick={() => {
                        // Load a default CSV when clicked
                        setUploadedFile({
                          name: "egress_anomalies_q1.csv",
                          size: "12.4 KB",
                          columns: ["Timestamp", "Rule ID", "Source IP", "Egress Bytes", "Classification", "Status"],
                          rows: [
                            { Timestamp: "21:05:12", "Rule ID": "DPDP-SEC-6", "Source IP": "10.128.4.12", "Egress Bytes": "4096", Classification: "SECRET", Status: "BLOCKED" },
                            { Timestamp: "20:48:30", "Rule ID": "RBI-RES-3.2", "Source IP": "192.168.10.15", "Egress Bytes": "1024", Classification: "CONFIDENTIAL", Status: "ALLOWED" },
                            { Timestamp: "20:12:05", "Rule ID": "PII-MASK-05", "Source IP": "10.128.2.8", "Egress Bytes": "512", Classification: "SECRET", Status: "ALLOWED" },
                            { Timestamp: "19:35:50", "Rule ID": "DPDP-SEC-6", "Source IP": "10.128.4.99", "Egress Bytes": "12288", Classification: "SECRET", Status: "BLOCKED" },
                            { Timestamp: "19:10:15", "Rule ID": "RBI-RES-3.2", "Source IP": "192.168.10.88", "Egress Bytes": "2048", Classification: "PUBLIC", Status: "ALLOWED" }
                          ]
                        });
                        showToast("Simulated upload of egress_anomalies_q1.csv.", "success");
                      }}>
                        <span style={{ fontSize: "1.5rem", display: "block", marginBottom: "8px" }}>📥</span>
                        <strong>Drag & drop CSV/Excel here or click to browse</strong>
                        <p style={{ margin: "4px 0 0 0", fontSize: "0.75rem", color: "var(--text-muted)" }}>Supports files up to 20MB. Fully scanned for local isolation.</p>
                      </div>

                      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                        <span className="form-label" style={{ fontSize: "0.75rem" }}>Sample Datasets (Click to Load):</span>
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                          <div 
                            className="file-card"
                            onClick={() => {
                              setUploadedFile({
                                name: "egress_anomalies_q1.csv",
                                size: "12.4 KB",
                                columns: ["Timestamp", "Rule ID", "Source IP", "Egress Bytes", "Classification", "Status"],
                                rows: [
                                  { Timestamp: "21:05:12", "Rule ID": "DPDP-SEC-6", "Source IP": "10.128.4.12", "Egress Bytes": "4096", Classification: "SECRET", Status: "BLOCKED" },
                                  { Timestamp: "20:48:30", "Rule ID": "RBI-RES-3.2", "Source IP": "192.168.10.15", "Egress Bytes": "1024", Classification: "CONFIDENTIAL", Status: "ALLOWED" },
                                  { Timestamp: "20:12:05", "Rule ID": "PII-MASK-05", "Source IP": "10.128.2.8", "Egress Bytes": "512", Classification: "SECRET", Status: "ALLOWED" },
                                  { Timestamp: "19:35:50", "Rule ID": "DPDP-SEC-6", "Source IP": "10.128.4.99", "Egress Bytes": "12288", Classification: "SECRET", Status: "BLOCKED" },
                                  { Timestamp: "19:10:15", "Rule ID": "RBI-RES-3.2", "Source IP": "192.168.10.88", "Egress Bytes": "2048", Classification: "PUBLIC", Status: "ALLOWED" }
                                ]
                              });
                              showToast("Loaded egress_anomalies_q1.csv.", "info");
                            }}
                          >
                            <div>
                              <strong style={{ fontSize: "0.85rem", color: "var(--text-primary)" }}>egress_anomalies_q1.csv</strong>
                              <span style={{ display: "block", fontSize: "0.7rem", color: "var(--text-muted)" }}>12.4 KB · 5 Rows Previewed</span>
                            </div>
                            <span style={{ fontSize: "1rem" }}>📊</span>
                          </div>

                          <div 
                            className="file-card"
                            onClick={() => {
                              setUploadedFile({
                                name: "consent_audit_report.xlsx",
                                size: "4.8 MB",
                                columns: ["Timestamp", "User ID", "Consent Obtained", "Purpose Declared", "PII Stored"],
                                rows: [
                                  { Timestamp: "21:05:12", "User ID": "user_901", "Consent Obtained": "YES", "Purpose Declared": "KYC Check", "PII Stored": "Mobile, PAN" },
                                  { Timestamp: "20:48:30", "User ID": "user_902", "Consent Obtained": "YES", "Purpose Declared": "Credit Scoring", "PII Stored": "PAN, Salary" },
                                  { Timestamp: "20:12:05", "User ID": "user_903", "Consent Obtained": "NO", "Purpose Declared": "Phishing Filter", "PII Stored": "None" },
                                  { Timestamp: "19:35:50", "User ID": "user_904", "Consent Obtained": "YES", "Purpose Declared": "Fraud Triage", "PII Stored": "Aadhaar, Mobile" },
                                  { Timestamp: "19:10:15", "User ID": "user_905", "Consent Obtained": "YES", "Purpose Declared": "Direct Messaging", "PII Stored": "Email" }
                                ]
                              });
                              showToast("Loaded consent_audit_report.xlsx.", "info");
                            }}
                          >
                            <div>
                              <strong style={{ fontSize: "0.85rem", color: "var(--text-primary)" }}>consent_audit_report.xlsx</strong>
                              <span style={{ display: "block", fontSize: "0.7rem", color: "var(--text-muted)" }}>4.8 MB · 5 Rows Previewed</span>
                            </div>
                            <span style={{ fontSize: "1rem" }}>📈</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Universal Analysis Prompt Box */}
                  <div className="form-group" style={{ marginTop: "16px" }}>
                    <label className="form-label">
                      {analysisSource === "vector" && "Search Query Prompt"}
                      {analysisSource === "mysql" && "Natural Language SQL Request"}
                      {analysisSource === "llm" && "Generic Reasoning Prompt"}
                      {analysisSource === "file" && "Target Dataset Analysis Goal"}
                    </label>
                    <textarea 
                      className="form-textarea"
                      placeholder={
                        analysisSource === "vector" ? "Type vector semantic retrieval request..." :
                        analysisSource === "mysql" ? "e.g. Find all transactions where amount exceeds 100,000 INR and status is SUCCESS." :
                        analysisSource === "llm" ? "Type ungrounded reasoning instructions..." :
                        "e.g. Calculate average values and chart anomaly distribution rates."
                      }
                      style={{ minHeight: "80px" }}
                      value={playgroundQuestion}
                      onChange={(e) => setPlaygroundQuestion(e.target.value)}
                    />
                  </div>

                  {/* Classification & Bounds Parameters (Unified) */}
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", marginTop: "16px" }}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label">Classification Constraint</label>
                      <select 
                        className="form-select"
                        value="SECRET"
                        disabled={true}
                        style={{ opacity: 0.75, cursor: "not-allowed", border: "1px solid rgba(255,255,255,0.1)" }}
                      >
                        <option value="SECRET">SECRET (Strictly Compartmented)</option>
                      </select>
                    </div>

                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label">Geo-Fenced Sovereign Zone</label>
                      <select 
                        className="form-select"
                        value="IN"
                        disabled={true}
                        style={{ opacity: 0.75, cursor: "not-allowed", border: "1px solid rgba(255,255,255,0.1)" }}
                      >
                        <option value="IN">IN (India Local Zone)</option>
                      </select>
                    </div>
                  </div>

                  <button 
                    type="submit" 
                    className="btn btn--primary" 
                    style={{ marginTop: "20px", width: "100%", padding: "12px" }}
                    disabled={playgroundLoading}
                  >
                    {playgroundLoading ? "Running Sovereign Analytics..." : "Execute AI Analysis Run"}
                  </button>
                </form>
              </div>

              {/* Uploaded File Data & Visualization Section */}
              {analysisSource === "file" && uploadedFile && (
                <div className="panel" style={{ marginBottom: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid var(--glass-border)", paddingBottom: "10px", marginBottom: "16px" }}>
                    <div>
                      <strong style={{ fontSize: "1rem", color: "var(--accent-indigo)" }}>📁 Active File: {uploadedFile.name}</strong>
                      <span style={{ fontSize: "0.75rem", color: "var(--text-muted)", display: "block" }}>Size: {uploadedFile.size} · Parsed Table Fields</span>
                    </div>

                    <div style={{ display: "flex", gap: "4px", background: "var(--surface-nested)", padding: "2px", borderRadius: "6px", border: "1px solid var(--glass-border)" }}>
                      <button 
                        type="button" 
                        className={`btn btn--sm ${activeFilePreviewTab === "data" ? "btn--primary" : "btn--secondary"}`}
                        style={{ padding: "4px 10px", border: "none" }}
                        onClick={() => setActiveFilePreviewTab("data")}
                      >
                        🗂️ Data Preview
                      </button>
                      <button 
                        type="button" 
                        className={`btn btn--sm ${activeFilePreviewTab === "chart" ? "btn--primary" : "btn--secondary"}`}
                        style={{ padding: "4px 10px", border: "none" }}
                        onClick={() => setActiveFilePreviewTab("chart")}
                      >
                        📈 Visualization
                      </button>
                    </div>
                  </div>

                  {activeFilePreviewTab === "data" ? (
                    <div className="table-preview-container">
                      <table className="data-table" style={{ fontSize: "0.8rem", margin: 0 }}>
                        <thead>
                          <tr>
                            {uploadedFile.columns.map((c, idx) => (
                              <th key={idx}>{c}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {uploadedFile.rows.map((row, rIdx) => (
                            <tr key={rIdx}>
                              {uploadedFile.columns.map((col, cIdx) => (
                                <td key={cIdx} style={{ fontFamily: col === "Timestamp" || col === "Source IP" || col === "Egress Bytes" ? "var(--font-family-mono)" : "inherit" }}>
                                  {row[col]}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div style={{ background: "var(--surface-nested)", borderRadius: "6px", border: "1px solid var(--glass-border)", padding: "20px 10px", display: "flex", flexDirection: "column", alignItems: "center" }}>
                      <h4 style={{ margin: "0 0 16px 0", fontSize: "0.85rem", color: "var(--text-secondary)" }}>Aggregated Summary Stat Graph (SVG Visualizer)</h4>
                      
                      {uploadedFile.name.endsWith(".csv") ? (
                        /* Anomaly / Status Distribution for CSV */
                        <svg width="280" height="180" viewBox="0 0 280 180">
                          {/* Y Axis Grid lines */}
                          <line x1="40" y1="20" x2="260" y2="20" stroke="rgba(255,255,255,0.06)" />
                          <line x1="40" y1="80" x2="260" y2="80" stroke="rgba(255,255,255,0.06)" />
                          <line x1="40" y1="140" x2="260" y2="140" stroke="rgba(255,255,255,0.1)" />

                          {/* Bars */}
                          {/* ALLOWED: count 3 */}
                          <rect x="70" y="50" width="45" height="90" fill="var(--accent-emerald)" rx="4" />
                          <text x="92" y="42" fill="var(--accent-emerald)" fontSize="10" fontWeight="bold" textAnchor="middle">3 (60%)</text>
                          <text x="92" y="156" fill="var(--text-muted)" fontSize="9" textAnchor="middle">ALLOWED</text>

                          {/* BLOCKED: count 2 */}
                          <rect x="170" y="80" width="45" height="60" fill="var(--accent-rose)" rx="4" />
                          <text x="192" y="72" fill="var(--accent-rose)" fontSize="10" fontWeight="bold" textAnchor="middle">2 (40%)</text>
                          <text x="192" y="156" fill="var(--text-muted)" fontSize="9" textAnchor="middle">BLOCKED</text>

                          {/* Y labels */}
                          <text x="32" y="24" fill="var(--text-muted)" fontSize="8" textAnchor="end">3</text>
                          <text x="32" y="84" fill="var(--text-muted)" fontSize="8" textAnchor="end">1.5</text>
                          <text x="32" y="144" fill="var(--text-muted)" fontSize="8" textAnchor="end">0</text>
                        </svg>
                      ) : (
                        /* Consent obtained for Excel */
                        <svg width="280" height="180" viewBox="0 0 280 180">
                          <line x1="40" y1="20" x2="260" y2="20" stroke="rgba(255,255,255,0.06)" />
                          <line x1="40" y1="80" x2="260" y2="80" stroke="rgba(255,255,255,0.06)" />
                          <line x1="40" y1="140" x2="260" y2="140" stroke="rgba(255,255,255,0.1)" />

                          {/* Consent YES: count 4 */}
                          <rect x="70" y="35" width="45" height="105" fill="var(--accent-cyan)" rx="4" />
                          <text x="92" y="27" fill="var(--accent-cyan)" fontSize="10" fontWeight="bold" textAnchor="middle">4 (80%)</text>
                          <text x="92" y="156" fill="var(--text-muted)" fontSize="9" textAnchor="middle">Consent YES</text>

                          {/* Consent NO: count 1 */}
                          <rect x="170" y="110" width="45" height="30" fill="var(--accent-rose)" rx="4" />
                          <text x="192" y="102" fill="var(--accent-rose)" fontSize="10" fontWeight="bold" textAnchor="middle">1 (20%)</text>
                          <text x="192" y="156" fill="var(--text-muted)" fontSize="9" textAnchor="middle">Consent NO</text>

                          <text x="32" y="24" fill="var(--text-muted)" fontSize="8" textAnchor="end">4</text>
                          <text x="32" y="84" fill="var(--text-muted)" fontSize="8" textAnchor="end">2</text>
                          <text x="32" y="144" fill="var(--text-muted)" fontSize="8" textAnchor="end">0</text>
                        </svg>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* MySQL Compiled query view */}
              {analysisSource === "mysql" && sqlCompiled && (
                <div className="panel" style={{ marginBottom: 0 }}>
                  <h4 style={{ margin: "0 0 8px 0", fontSize: "0.85rem", color: "var(--accent-indigo)" }}>⌨️ AI Compiled SQL Statement</h4>
                  <pre className="terminal" style={{ fontSize: "0.8rem", padding: "10px", margin: 0, background: "#0c0d12", color: "#a5b4fc", border: "1px solid var(--glass-border)", whiteSpace: "pre-wrap" }}>
                    {sqlCompiled}
                  </pre>
                </div>
              )}

              {/* MySQL Results Table View */}
              {analysisSource === "mysql" && sqlResults && (
                <div className="panel" style={{ marginBottom: 0 }}>
                  <h4 style={{ margin: "0 0 10px 0", fontSize: "0.85rem", color: "var(--accent-cyan)" }}>📋 Query Result Rows</h4>
                  <div className="table-preview-container">
                    <table className="data-table" style={{ fontSize: "0.8rem", margin: 0 }}>
                      <thead>
                        <tr>
                          <th>ID</th>
                          <th>Timestamp</th>
                          <th>User ID</th>
                          <th>Amount (INR)</th>
                          <th>Status</th>
                          <th>Classification</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sqlResults.map((row) => (
                          <tr key={row.id}>
                            <td style={{ fontFamily: "var(--font-family-mono)" }}>{row.id}</td>
                            <td style={{ fontFamily: "var(--font-family-mono)" }}>{row.timestamp}</td>
                            <td>{row.user_id}</td>
                            <td style={{ fontFamily: "var(--font-family-mono)" }}>₹{row.amount.toLocaleString()}</td>
                            <td>
                              <span className={`badge badge--${row.status === "SUCCESS" ? "success" : "danger"}`}>{row.status}</span>
                            </td>
                            <td><span className="badge badge--neutral">{row.classification}</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Unified Output Console (Trace & Response) */}
              <div style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: "24px" }} className="sovereignty-calculator-grid">
                {/* Trace terminal */}
                <div className="panel" style={{ marginBottom: 0, display: "flex", flexDirection: "column" }}>
                  <h3 className="panel__title" style={{ fontSize: "0.95rem" }}>Sovereign Operational Trace Console</h3>
                  <p className="panel__subtitle" style={{ marginBottom: "10px" }}>Request trace logs showing compliance audit and proxy flow checkpoints.</p>
                  
                  <div className="terminal" style={{ flex: 1, minHeight: "180px", overflowY: "auto", fontSize: "0.75rem" }}>
                    {playgroundTrace.map((line, index) => (
                      <div 
                        key={index} 
                        className="terminal__line" 
                        style={{ 
                          color: line.includes("[ERROR]") ? "var(--accent-rose)" : 
                                 line.includes("[POLICY]") ? "var(--accent-orange)" : 
                                 line.includes("[mTLS]") || line.includes("[SCHEMA]") ? "var(--accent-indigo)" : 
                                 line.includes("[SUCCESS]") ? "var(--accent-emerald)" : 
                                 "var(--accent-cyan)" 
                        }}
                      >
                        {line}
                      </div>
                    ))}
                  </div>
                </div>

                {/* Governed response */}
                <div className="panel" style={{ marginBottom: 0, borderLeft: "4px solid var(--accent-indigo)" }}>
                  <h3 className="panel__title" style={{ fontSize: "0.95rem" }}>Governed Response</h3>
                  
                  {playgroundResponse ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: "12px", height: "100%", justifyContent: "space-between" }}>
                      <div>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                          <span className={`badge badge--${playgroundResponse.finalStatus === "ANSWERED" ? "success" : "danger"}`}>
                            {playgroundResponse.finalStatus}
                          </span>
                          <span style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>Time: {playgroundResponse.timestamp || "recent"}</span>
                        </div>
                        <p style={{ fontSize: "0.9rem", lineHeight: "1.5", margin: 0 }}>{playgroundResponse.finalAnswer}</p>
                      </div>

                      {playgroundResponse.trace?.retrieval?.citations && playgroundResponse.trace.retrieval.citations.length > 0 && (
                        <div style={{ background: "var(--surface-nested)", padding: "10px", borderRadius: "6px", border: "1px solid var(--glass-border)", marginTop: "12px" }}>
                          <strong style={{ fontSize: "0.75rem", color: "var(--text-secondary)", display: "block" }}>Grounding Citations:</strong>
                          <ul style={{ listStyleType: "none", padding: 0, margin: "4px 0 0 0", fontSize: "0.75rem", color: "var(--text-muted)", display: "flex", gap: "8px", flexWrap: "wrap" }}>
                            {playgroundResponse.trace.retrieval.citations.map((c: any, idx: number) => (
                              <li key={idx} style={{ background: "var(--bg-tertiary)", padding: "2px 6px", borderRadius: "4px" }}>
                                📚 {c.title}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: "150px", color: "var(--text-muted)" }}>
                      <span style={{ fontSize: "2rem", marginBottom: "8px" }}>🧠</span>
                      <p style={{ margin: 0, fontSize: "0.8rem" }}>Waiting for query execution...</p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* --- COMPLIANCE DASHBOARD --- */}
      {role === "compliance" && (
        <div>
          <div className="metrics-row">
            <div className="stat-card stat-card--cyan">
              <span className="stat-card__label">Sovereignty Status</span>
              <span className="stat-card__value">SECURE</span>
            </div>
            <div className="stat-card stat-card--emerald">
              <span className="stat-card__label">Audit Vault Integrity</span>
              <span className="stat-card__value">VERIFIED</span>
            </div>
            <div className="stat-card stat-card--rose">
              <span className="stat-card__label">Active Policies</span>
              <span className="stat-card__value">12 Rules</span>
            </div>
            <div className="stat-card stat-card--orange">
              <span className="stat-card__label">Sanitization Rate</span>
              <span className="stat-card__value">99.98%</span>
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "24px", marginBottom: "24px" }}>
            {/* Quick Action links */}
            <div className="panel" style={{ display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
              <div>
                <h3 className="panel__title">Compliance Actions</h3>
                <p className="panel__subtitle">Direct links to govern and review sovereignty controls.</p>
                <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginTop: "16px" }}>
                  <button type="button" className="btn btn--secondary" style={{ textAlign: "left", width: "100%" }} onClick={() => onNavigate?.("cio-console")}>
                    🏦 Sovereignty & Failover controls
                  </button>
                  <button type="button" className="btn btn--secondary" style={{ textAlign: "left", width: "100%" }} onClick={() => onNavigate?.("audit-ledger")}>
                    🔒 Cryptographic Audit Ledger
                  </button>
                  <button type="button" className="btn btn--secondary" style={{ textAlign: "left", width: "100%" }} onClick={() => onNavigate?.("policies")}>
                    🛡️ Security Command (OPA policies)
                  </button>
                  <button type="button" className="btn btn--secondary" style={{ textAlign: "left", width: "100%" }} onClick={() => onNavigate?.("guardrails")}>
                    🧱 Input/Output Safety Guardrails
                  </button>
                </div>
              </div>
            </div>

            {/* Compliance Status details */}
            <div className="panel">
              <h3 className="panel__title">Regulatory Compliance Mandates</h3>
              <p className="panel__subtitle">Quick overview of DPDP and RBI audit status.</p>
              <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginTop: "16px" }}>
                <div style={{ padding: "8px 12px", background: "rgba(16, 185, 129, 0.08)", border: "1px solid rgba(16, 185, 129, 0.2)", borderRadius: "6px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.8rem", fontWeight: "600" }}>
                    <span>RBI Data Residency (Section 3.2)</span>
                    <span style={{ color: "var(--accent-emerald)" }}>PASS</span>
                  </div>
                </div>
                <div style={{ padding: "8px 12px", background: "rgba(16, 185, 129, 0.08)", border: "1px solid rgba(16, 185, 129, 0.2)", borderRadius: "6px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.8rem", fontWeight: "600" }}>
                    <span>DPDP PII Redaction (Section 8)</span>
                    <span style={{ color: "var(--accent-emerald)" }}>PASS</span>
                  </div>
                </div>
                <div style={{ padding: "8px 12px", background: "rgba(249, 115, 22, 0.08)", border: "1px solid rgba(249, 115, 22, 0.2)", borderRadius: "6px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.8rem", fontWeight: "600" }}>
                    <span>WORM Vault Archival (365d retention)</span>
                    <span style={{ color: "var(--accent-orange)" }}>WARNING</span>
                  </div>
                  <span style={{ fontSize: "0.7rem", color: "var(--text-muted)", display: "block", marginTop: "4px" }}>Local disk near threshold limit. Secondary S3 sync active.</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* --- PLATFORM ADMIN PROVISIONING MODALS --- */}
      {showRoleModal && (
        <div className="modal-overlay" onClick={() => setShowRoleModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>Create Managed Role</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowRoleModal(false)}>
                X
              </button>
            </div>
            <p className="panel__subtitle">Create an assignable role with explicit permissions and information clearance ceiling.</p>

            <form onSubmit={async (e) => {
              const success = await handleCreateRole(e);
              if (success) setShowRoleModal(false);
            }}>
              <div className="form-group">
                <label className="form-label">Role Name</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g. Incident Commander"
                  value={newRoleName}
                  onChange={(e) => setNewRoleName(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label className="form-label">Description</label>
                <textarea
                  className="form-textarea"
                  style={{ minHeight: "90px" }}
                  placeholder="Role purpose and assignment conditions"
                  value={newRoleDescription}
                  onChange={(e) => setNewRoleDescription(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "16px" }}>
                <div className="form-group">
                  <label className="form-label">Information Ceiling</label>
                  <select
                    className="form-select"
                    value={newRoleClearance}
                    onChange={(e) => setNewRoleClearance(e.target.value as Classification)}
                  >
                    {clearanceOptions.map((item) => (
                      <option key={item} value={item}>{item}</option>
                    ))}
                  </select>
                </div>

                <label className="form-label" style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "26px" }}>
                  <input
                    type="checkbox"
                    checked={newRoleAssignable}
                    onChange={(e) => setNewRoleAssignable(e.target.checked)}
                  />
                  Assignable to users
                </label>
              </div>

              <div className="form-group">
                <label className="form-label">Permissions</label>
                <textarea
                  className="form-textarea"
                  style={{ minHeight: "90px" }}
                  value={newRolePermissions}
                  onChange={(e) => setNewRolePermissions(e.target.value)}
                />
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "8px" }}>
                  {permissionCatalog.map((permission) => (
                    <button
                      key={permission}
                      type="button"
                      className="btn btn--secondary btn--sm"
                      style={{ padding: "3px 7px", fontSize: "0.75rem" }}
                      onClick={() => {
                        const current = new Set(parsePermissions(newRolePermissions));
                        current.add(permission);
                        setNewRolePermissions(Array.from(current).join(", "));
                      }}
                    >
                      {permission}
                    </button>
                  ))}
                </div>
              </div>

              <button type="submit" className="btn btn--primary" style={{ width: "100%", marginTop: "12px" }}>
                Create Role
              </button>
            </form>
          </div>
        </div>
      )}

      {showUserModal && (
        <div className="modal-overlay" onClick={() => setShowUserModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>Provision Platform User Account</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowUserModal(false)}>
                ✕
              </button>
            </div>
            <p className="panel__subtitle">Create user accounts, assign roles, and map geographical departments.</p>
            
            <form onSubmit={async (e) => {
              const success = await handleCreateUser(e);
              if (success) setShowUserModal(false);
            }}>
              <div className="form-group">
                <label className="form-label">User ID (preferred username)</label>
                <input 
                  type="text" 
                  className="form-input" 
                  placeholder="e.g. analyst_ops_north"
                  value={newUserId}
                  onChange={(e) => setNewUserId(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label className="form-label">Display / Full Name</label>
                <input 
                  type="text" 
                  className="form-input" 
                  placeholder="e.g. Rahul Verma"
                  value={newUserName}
                  onChange={(e) => setNewUserName(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "16px" }}>
                <div className="form-group">
                  <label className="form-label">Assigned Role</label>
                  <select 
                    className="form-select"
                    value={newUserRole}
                    onChange={(e) => {
                      const roleItem = displayedRoles.find((item) => item.id === e.target.value);
                      setNewUserRole(e.target.value);
                      if (roleItem) {
                        setNewUserPermissions(roleItem.permissions.join(", "));
                        setNewUserClearance(roleItem.clearanceCeiling);
                      }
                    }}
                  >
                    <option value="">Custom role fallback</option>
                    {assignableRoles.map((roleItem) => (
                      <option key={roleItem.id} value={roleItem.id}>{roleItem.name}</option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label">Assigned Department</label>
                  <input 
                    type="text" 
                    className="form-input" 
                    placeholder="e.g. Border Control"
                    value={newUserDept}
                    onChange={(e) => setNewUserDept(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "16px" }}>
                <div className="form-group">
                  <label className="form-label">Information Clearance</label>
                  <select
                    className="form-select"
                    value={newUserClearance}
                    onChange={(e) => setNewUserClearance(e.target.value as Classification)}
                  >
                    {clearanceOptions.map((item) => (
                      <option key={item} value={item}>{item}</option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label">Permissions</label>
                  <input
                    type="text"
                    className="form-input"
                    value={newUserPermissions}
                    onChange={(e) => setNewUserPermissions(e.target.value)}
                  />
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">Rate Limit (Queries / Minute)</label>
                <input 
                  type="number" 
                  className="form-input" 
                  min="0"
                  value={newUserRateLimit}
                  onChange={(e) => setNewUserRateLimit(Number(e.target.value))}
                />
              </div>

              <button type="submit" className="btn btn--primary" style={{ width: "100%", marginTop: "12px" }}>
                Provision User Account
              </button>
            </form>
          </div>
        </div>
      )}

      {showKeyModal && (
        <div className="modal-overlay" onClick={() => setShowKeyModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>Provision Platform API Key</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowKeyModal(false)}>
                ✕
              </button>
            </div>
            <p className="panel__subtitle">Generate governed gateway API keys with custom rate limit ceilings.</p>
            
            <form onSubmit={async (e) => {
              const success = await handleCreateApiKey(e);
              if (success) setShowKeyModal(false);
            }}>
              <div className="form-group">
                <label className="form-label">API Key Name / Description</label>
                <input 
                  type="text" 
                  className="form-input" 
                  placeholder="e.g. Intelligence Briefing Mirror Feed"
                  value={keyName}
                  onChange={(e) => setKeyName(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label className="form-label">Owner User ID</label>
                <select 
                  className="form-select"
                  value={keyOwner}
                  onChange={(e) => setKeyOwner(e.target.value)}
                >
                  <option value="">Select owner...</option>
                  {bootstrap?.users.map(u => (
                    <option key={u.id} value={u.id}>{u.displayName} ({u.role})</option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">Rate Limit requests / minute</label>
                <input 
                  type="number" 
                  className="form-input" 
                  value={keyRate}
                  onChange={(e) => setKeyRate(Number(e.target.value))}
                />
              </div>

              <button type="submit" className="btn btn--primary" style={{ width: "100%", marginTop: "12px" }}>
                Provision API Gateway Key
              </button>
            </form>
          </div>
        </div>
      )}

      {/* --- DEVOPS & DEVELOPER MODALS --- */}
      {showCacheJobModal && (
        <div className="modal-overlay" onClick={() => setShowCacheJobModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>Queue Model prefetch Cache Job</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowCacheJobModal(false)}>
                ✕
              </button>
            </div>
            <p className="panel__subtitle">Queue model pre-fetching cache jobs from mirror repository.</p>
            
            <form onSubmit={async (e) => {
              const success = await handleQueueCacheJob(e);
              if (success) setShowCacheJobModal(false);
            }}>
              <div className="form-group">
                <label className="form-label">Model Target ID (to prefetch)</label>
                <input 
                  type="text" 
                  className="form-input" 
                  value={vllmModelId}
                  onChange={(e) => setVllmModelId(e.target.value)}
                  placeholder="e.g. federis/secure-13b-v2"
                />
              </div>
              <button type="submit" className="btn btn--primary" style={{ width: "100%", marginTop: "12px" }}>
                Queue Pre-fetch Cache Job
              </button>
            </form>
          </div>
        </div>
      )}

      {showAddNodeModal && (
        <div className="modal-overlay" onClick={() => setShowAddNodeModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>Provision Cluster Node</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowAddNodeModal(false)}>
                ✕
              </button>
            </div>
            <p className="panel__subtitle">Deploy a new worker node to the sovereign Kubernetes cluster topology.</p>
            
            <form onSubmit={handleProvisionNode}>
              <div className="form-group">
                <label className="form-label">Node Name (Identifier)</label>
                <input 
                  type="text" 
                  className="form-input" 
                  placeholder="e.g. gpu-worker-node-1"
                  value={newNodeName}
                  onChange={(e) => setNewNodeName(e.target.value)}
                  required
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "16px" }}>
                <div className="form-group">
                  <label className="form-label">Node Role / workload</label>
                  <select 
                    className="form-select"
                    value={newNodeRole}
                    onChange={(e) => setNewNodeRole(e.target.value)}
                  >
                    <option value="gpu">🖥️ GPU Worker (vLLM)</option>
                    <option value="ingestion">📁 Ingestion daemon</option>
                    <option value="gateway">🔒 Ingress Gateway proxy</option>
                    <option value="otel">📊 Observability Stack collector</option>
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label">CPU Cores (Limits)</label>
                  <input 
                    type="number" 
                    className="form-input" 
                    value={newNodeCpu}
                    onChange={(e) => setNewNodeCpu(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "16px" }}>
                <div className="form-group">
                  <label className="form-label">System RAM (GB)</label>
                  <input 
                    type="number" 
                    className="form-input" 
                    value={newNodeRam}
                    onChange={(e) => setNewNodeRam(e.target.value)}
                    required
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Ephemeral Disk (GB)</label>
                  <input 
                    type="number" 
                    className="form-input" 
                    value={newNodeDisk}
                    onChange={(e) => setNewNodeDisk(e.target.value)}
                    required
                  />
                </div>
              </div>

              {newNodeRole === "gpu" && (
                <div className="form-group">
                  <label className="form-label">GPU Cards Allocation (NVIDIA H100)</label>
                  <select 
                    className="form-select"
                    value={newNodeGpus}
                    onChange={(e) => setNewNodeGpus(e.target.value)}
                  >
                    <option value="1">1 Card</option>
                    <option value="2">2 Cards (Ray Split)</option>
                    <option value="4">4 Cards ( Ray Tensor Parallel )</option>
                    <option value="8">8 Cards ( Ray Tensor/Pipeline Parallel )</option>
                  </select>
                </div>
              )}

              <button type="submit" className="btn btn--primary" style={{ width: "100%", marginTop: "12px" }}>
                Provision Cluster Node
              </button>
            </form>
          </div>
        </div>
      )}

      {showDevKeyModal && (
        <div className="modal-overlay" onClick={() => setShowDevKeyModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>Generate Developer API Key</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowDevKeyModal(false)}>
                ✕
              </button>
            </div>
            <p className="panel__subtitle">Generate restricted sandboxed developer API credentials.</p>
            
            <form onSubmit={async (e) => {
              const success = await handleCreateDevKey(e);
              if (success) setShowDevKeyModal(false);
            }}>
              <div className="form-group">
                <label className="form-label">Key Description Name</label>
                <input 
                  type="text" 
                  className="form-input" 
                  placeholder="Key description name..." 
                  value={devKeyName}
                  onChange={(e) => setDevKeyName(e.target.value)}
                />
              </div>
              <button type="submit" className="btn btn--primary" style={{ width: "100%", marginTop: "12px" }}>
                Generate Key
              </button>
            </form>
          </div>
        </div>
      )}

      {showGpuRequestModal && (
        <div className="modal-overlay" onClick={() => setShowGpuRequestModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>Request GPU Model Instance</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowGpuRequestModal(false)}>
                ✕
              </button>
            </div>
            <p className="panel__subtitle">Request dedicated vLLM GPU worker nodes for private model finetunes.</p>
            
            <form onSubmit={async (e) => {
              const success = await handleRequestModelInstance(e);
              if (success) setShowGpuRequestModal(false);
            }}>
              <div className="form-group">
                <label className="form-label">Model Instance Display Name</label>
                <input 
                  type="text" 
                  className="form-input" 
                  placeholder="e.g. Federis Fine-tuned Border Security v1"
                  value={modelReqName}
                  onChange={(e) => setModelReqName(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                <div className="form-group">
                  <label className="form-label">Dedicated GPU count (H100)</label>
                  <input 
                    type="number" 
                    className="form-input" 
                    min="1" 
                    max="8" 
                    value={modelReqGpus}
                    onChange={(e) => setModelReqGpus(Number(e.target.value))}
                  />
                </div>

                <div className="form-group">
                  <label className="form-label">Clearance Ceiling Required</label>
                  <select 
                    className="form-select"
                    value={modelReqClass}
                    onChange={(e) => setModelReqClass(e.target.value)}
                  >
                    <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                    <option value="SECRET">SECRET</option>
                    <option value="TOP_SECRET">TOP_SECRET</option>
                  </select>
                </div>
              </div>

              <button type="submit" className="btn btn--primary" style={{ width: "100%", marginTop: "12px" }}>
                Submit Provisioning Request
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Floating Toast Notification Container */}
      {typeof document !== "undefined" ? createPortal(
        <div className="toast-container">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast--${toast.type}`}>
            <span className="toast__content">{toast.text}</span>
            <button 
              type="button" 
              className="toast__close" 
              onClick={() => setToasts(prev => prev.filter(t => t.id !== toast.id))}
            >
              ✕
            </button>
          </div>
        ))}
      </div>,
        document.body
      ) : null}
    </div>
  );
};
