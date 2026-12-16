/* eslint-disable */
import React, { useState, useEffect, useRef, useCallback, Suspense } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { RoleDashboard } from "./components/RoleDashboard.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { ConfigPages } from "./components/ConfigPages.js";
import { AssistantPanel } from "./components/AssistantPanel.js";
import { SystemStatusPage } from "./pages/SystemStatusPage.js";
import { EmbeddingProvidersPage } from "./pages/EmbeddingProvidersPage.js";
import { GuardrailsRulesPage } from "./pages/GuardrailsRulesPage.js";
import { SovereigntyEnforcementPage } from "./pages/SovereigntyEnforcementPage.js";
import { IngestionPage } from "./pages/IngestionPage.js";
import { PlatformDashboardPage } from "./pages/PlatformDashboardPage.js";
import { LlmProvidersPage } from "./pages/LlmProvidersPage.js";
import { AccessIamPage } from "./pages/AccessIamPage.js";
import { AuditLogPage } from "./pages/AuditLogPage.js";
import { TenantIsolationPage } from "./pages/TenantIsolationPage.js";
import { PoliciesPage } from "./pages/PoliciesPage.js";
import { FederisChatWorkspace } from "../../chat/src/App.js";
import { TokenUsageAnalyticsPage } from "./pages/TokenUsageAnalyticsPage.js";
import { PanelLeftOpen } from "lucide-react";
import { AppSidebar } from "./components/AppSidebar.js";
import { InspectorModal } from "./components/InspectorModal.js";
import { NotificationsPopover } from "./components/NotificationsPopover.js";
import { ProfileModal } from "./components/ProfileModal.js";
import { ModelCatalogPage } from "./pages/ModelCatalogPage.js";
import { HeaderSearch } from "./components/HeaderSearch.js";
import "./styles/header.css";
import "./styles/login.css";
import { OpaRegoDebuggerPage } from "./pages/OpaRegoDebuggerPage.js";
import { PolicySimulationPage } from "./pages/PolicySimulationPage.js";
import { restoreAuthSession, signOutFederisSession, beginFederisSignOut, finishFederisSignOut, SIGNED_OUT_PATH, loginWithCredentials, refreshSessionAuthorization, ensureFreshAccessToken, beginKeycloakLogin, completeKeycloakLogin, isKeycloakAuthConfigured, type AuthSession } from "./lib/auth.js";
import { useIdleTimeout } from "./hooks/useIdleTimeout.js";
import { 
  fetchControlCenter, 
  fetchBootstrap,
  setApiBearerToken, 
  isLiveMode, 
  setLiveMode, 
  applyDemoDataset,
  getActiveDemoDatasetId,
  isMockModeAllowed,
  recordUiSettingsAudit,
  fetchModelBuildNotifications,
  fetchWorkspaces,
  type ModelBuildNotification
} from "./lib/api.js";
import { adminDemoDatasetOptions } from "./lib/demoDataPacks.js";
import { getRuntimeConfig } from "./lib/runtime-config.js";
import { isEnterpriseFeature, withEnterpriseNav } from "./lib/enterprise-features.js";
import { EnterpriseFeaturePage } from "./components/enterprise/EnterpriseFeaturePage.js";
import { useRealtime } from "@federis/realtime-client";
import { consoleRealtime, stopConsoleRealtime } from "./lib/realtime.js";
import {
  fetchNotifications,
  notificationTitle,
  notificationGovernanceTab,
  notificationSubjectText,
  requestGovernanceTab,
  type GovernanceNotification
} from "./lib/mrmf-notifications-api.js";

/** Unacknowledged governance notifications the bell lists. */
const BELL_INBOX_LIMIT = 20;
/** The bell re-reads this often only while the realtime socket is down. */
const BELL_FALLBACK_POLL_MS = 60_000;
import type { ControlCenterSnapshot } from "@federis/contracts";
import "../../chat/src/styles.css";
import "./styles/app.css";
import "./styles/copilot.css";

// Agent Studio module (AGENTS.md §11): its page is code-split and only fetched
// when the module is on and the server grants its tab.
/** Where the desktop sidebar's collapsed state is remembered. */
const SIDEBAR_COLLAPSED_KEY = "federis.admin.sidebarCollapsed";
/** Below this width the sidebar slides over the page (matches the 1024px breakpoint in app.css). */
const NARROW_LAYOUT_QUERY = "(max-width: 1024px)";

type Role = "devops" | "platform-admin" | "developer" | "end-user" | "compliance" | "operator" | "model-validator" | "rmcb-admin";

// The control-center API contains platform-wide operational telemetry and is
// intentionally restricted to operator, audit, and administration roles.
const canReadControlCenter = (role: Role): boolean =>
  role === "devops" ||
  role === "platform-admin" ||
  role === "compliance" ||
  role === "operator";

// These modules currently contain in-browser scenario data or simulators and do
// not yet have a complete control-plane adapter. Production never renders that
// data as live state; the module is withheld until its adapter is implemented.
//
// "policy-lifecycle" and "opa-bundle-sync" were removed from this list after
// their pages were rewired to the real backend (GET/POST/PUT /api/admin/policies
// and /api/admin/opa/*) and verified end-to-end against a live server + OPA.
// "cio-console" was removed after its fabricated-fallback bugs were fixed:
// the compliance matrix no longer substitutes hardcoded per-tenant evidence
// text when the live control-center fetch fails (shows an explicit
// unavailable state instead), the DR drill history is now backed by
// AdminRegistry.recordDrDrill (previously the "Trigger Drill" buttons and
// the history table read from two disconnected stores), and the export
// button no longer embeds a fabricated constant hash. Note this same
// component also renders, unguarded, as the "Sovereignty & Failover
// Controls" sub-tab under "forensics" — keep both entry points consistent.
// "opa-debugger" stays: its fetch to /api/admin/policy/simulate is a bare
// same-origin call with no auth header and no configurable base URL, so it
// will 401/fail against a real deployment. "policy-synthesis" stays: its
// backend (policy-synthesis.ts) explicitly returns 501 outside the
// local-demo profile — there is no real synthesis provider to show yet.
const LIVE_API_INCOMPLETE_TABS = new Set([
  // "sovereignty-enforcement",
  "sovereignty-hub",
  "agent-studio",
  "promptops",
  "embedding-providers",
  // "spire-identity",
  "opa-debugger",
  //after demo remove these 2 below
  "tenant-isolation",
  "policy-simulation",
  // "federated-learning"
]);

const LiveApiRequiredNotice = ({ tabId }: { tabId: string }) => (
  <section className="panel" style={{ maxWidth: "860px", margin: "36px auto" }}>
    <p className="panel__subtitle" style={{ color: "var(--accent-orange)", fontWeight: 700, letterSpacing: "0.08em" }}>
      LIVE INTEGRATION REQUIRED
    </p>
    <h2 className="panel__title">This module is unavailable in Live API mode.</h2>
    <p className="panel__subtitle" style={{ maxWidth: "720px", lineHeight: 1.6 }}>
      Federis does not substitute scenario data, generated telemetry, or browser-local configuration for a bank control-plane record. Configure and verify the server-side adapter for <code>{tabId}</code> before enabling this module in production.
    </p>
  </section>
);

// Isolated on purpose: useIdleTimeout's internal setInterval calls
// setTimeRemaining once a second. Calling that hook directly inside
// the dashboard (as this used to) meant that per-second state
// update re-rendered the ENTIRE app — sidebar/NavGroups included, since
// nothing memoized those props — every second, for the whole session.
// Confirmed live via React DevTools' profiler. Living in its own tiny
// component means the tick only ever re-renders this, not its siblings.
const IdleSessionBanner = ({
  isAuthenticated,
  onTimeout
}: {
  isAuthenticated: boolean;
  onTimeout: () => void;
}) => {
  const { timeRemaining } = useIdleTimeout({ idleMinutes: 60, onTimeout });
  const showIdleWarning = isAuthenticated && timeRemaining <= 5 * 60 && timeRemaining > 0;

  if (!showIdleWarning) return null;

  return (
    <div
      role="alert"
      aria-live="polite"
      style={{
        position: "sticky",
        top: 0,
        zIndex: 9999,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
        padding: "10px 24px",
        background: "rgba(251, 146, 60, 0.15)",
        borderBottom: "1px solid rgba(251, 146, 60, 0.4)",
        color: "var(--accent-orange)",
        fontSize: "0.82rem",
        fontWeight: "600"
      }}
    >
      <span>
        Session expiring in{" "}
        {Math.ceil(timeRemaining / 60) > 1
          ? `${Math.ceil(timeRemaining / 60)} minutes`
          : `${timeRemaining} second${timeRemaining !== 1 ? "s" : ""}`}
        . Move your mouse or press a key to stay signed in.
      </span>
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        style={{ padding: "4px 10px", whiteSpace: "nowrap" }}
        onClick={onTimeout}
      >
        Sign out now
      </button>
    </div>
  );
};

const roleAllowedTabs: Record<Role, string[]> = {
  // Same as the API's per-role tabs (access-control.ts): the MRMF second line
  // and the board committee read the governance views and the assistant.
  "model-validator": ["dashboard", "ai-assistant", "agent-studio-federis", "federis-ai", "model-risk-register", "mrmf-governance", "audit-ledger", "forensics", "audit-integrity"],
  "rmcb-admin": ["dashboard", "ai-assistant", "agent-studio-federis", "federis-ai", "model-risk-register", "mrmf-governance"],
  devops: [
    "dashboard",
    "ai-assistant",
    "agent-studio-federis",
    "federis-ai",
    "llm-providers",
    "model-catalog",
    // "model-risk-register",
    "ingestion",
    "sovereignty-hub",
    "incidents",
    "backup-dr",
    "system-status",
    "siem-integration",
    "anomaly-detection",
    "gitops-workflows",
    "cicd-pipelines",
    "ingestion-scheduler",
    "opa-bundle-sync",
    "opa-debugger",
    "analytics",
    "capacity-planning",
    "change-management",
    "environment-management",
    "oncall-runbook",
    "cloud-fabric",
    "ai-studio",
    "gpu-provisioning",
    "ciso-readiness"
  ],
  "platform-admin": [
    // Core — available in all flavours
    "dashboard",
    "ai-assistant",
    "agent-studio-federis",
    "federis-ai",
    "llm-providers",
    "agent-studio",
    "model-catalog",
    "release-management",
    "forensics",
    "access-iam",
    "policies",
    "guardrails",
    "promptops",
    "ingestion",
    "api-keys",
    "audit-ledger",
    "cio-console",
    "audit-integrity",
    "backup-dr",
    "system-status",
    "tenant-isolation",
    "compliance-controls",
    "policy-lifecycle",
    "guardrails-rules",
    "sovereignty-enforcement",
    "department-management",
    "token-usage-analytics",
    "policy-reports",
    "policy-simulation",
    "settings",
    // Full-control-plane only — still declared so canAccessTab works; nav hides them in smaller deployments.
    "analytics",
    "exec-ops-report",
    "evidence-quality",
    "model-provenance",
    "regulatory-evidence",
    "breach-notification",
    "board-security-dashboard",
    "spire-identity",
    "privileged-access",
    "directory-integration",
    "incidents",
    "siem-integration",
    "anomaly-detection",
    "threat-intelligence",
    "zero-trust-posture",
    "sovereignty-hub",
    "cloud-fabric",
    "ai-studio",
    "gpu-provisioning",
    "environment-management",
    "capacity-planning",
    "gitops-workflows",
    "cicd-pipelines",
    "federated-learning",
    "change-management",
    "vendor-sla",
    "oncall-runbook",
    "it-roadmap",
    "loan-document-review",
    "ingestion-scheduler",
    "opa-bundle-sync",
    "opa-debugger",
    "embedding-providers",
    "model-risk-register",
    "mrmf-governance",
    "data-lineage",
    "governed-actions",
    "policy-synthesis",
    "ciso-readiness",
  ],
  developer: ["dashboard", "ai-assistant", "agent-studio-federis", "federis-ai", "agent-studio", "ai-studio", "promptops", "api-keys", "model-risk-register"],
  "end-user": ["dashboard", "ai-assistant", "federis-ai", "sovereignty-hub", "model-risk-register"],
  compliance: ["dashboard", "ai-assistant", "federis-ai", "forensics", "policies", "guardrails", "audit-integrity", "incidents", "tenant-isolation", "compliance-controls", "policy-lifecycle", "evidence-quality", "sovereignty-enforcement", "anomaly-detection", "policy-synthesis", "policy-reports", "policy-simulation", "ciso-readiness", "mrmf-governance"],
  operator: ["dashboard", "ai-assistant", "federis-ai", "llm-providers", "model-catalog", "model-risk-register", "sovereignty-hub", "system-status", "incidents", "backup-dr", "siem-integration", "anomaly-detection", "opa-bundle-sync", "cloud-fabric", "ai-studio", "gpu-provisioning", "capacity-planning", "environment-management", "oncall-runbook", "ciso-readiness"]
};

const roleLabels: Record<Role, string> = {
  devops: "DevOps Operator",
  "platform-admin": "Platform Admin",
  developer: "Developer Sandbox",
  "end-user": "Analyst End-User",
  compliance: "Compliance Officer",
  operator: "Operator",
  "model-validator": "Model Validator",
  "rmcb-admin": "RMCB Admin"
};

const normalizeSessionRole = (session: AuthSession): Role => {
  if (session.status !== "authenticated") {
    return "end-user";
  }
  if (
    session.role === "devops" ||
    session.role === "platform-admin" ||
    session.role === "developer" ||
    session.role === "end-user" ||
    session.role === "compliance" ||
    session.role === "operator" ||
    session.role === "model-validator" ||
    session.role === "rmcb-admin"
  ) {
    return session.role;
  }
  const normalizedRoles = new Set(
    [session.role, ...(session.roles ?? [])]
      .filter((role): role is string => Boolean(role))
      .map((role) => role.trim().toUpperCase().replace(/^[A-Z0-9]+[._-]/, "").replaceAll("-", "_"))
  );
  if (normalizedRoles.has("PLATFORM_ADMIN") || normalizedRoles.has("POLICY_ADMIN") || normalizedRoles.has("ADMIN")) return "platform-admin";
  if (normalizedRoles.has("DEVOPS") || normalizedRoles.has("COMMANDER_OPS")) return "devops";
  if (normalizedRoles.has("DEVELOPER") || normalizedRoles.has("MODEL_DEVELOPER") || normalizedRoles.has("ML_ENGINEER")) return "developer";
  if (normalizedRoles.has("RMCB_ADMIN") || normalizedRoles.has("RMCB_MEMBER")) return "rmcb-admin";
  if (normalizedRoles.has("MODEL_VALIDATOR") || normalizedRoles.has("INTELLIGENCE_REVIEWER")) return "model-validator";
  if (normalizedRoles.has("COMPLIANCE") || normalizedRoles.has("AUDIT_OFFICER") || normalizedRoles.has("AUDITOR")) return "compliance";
  if (normalizedRoles.has("OPERATOR") || normalizedRoles.has("OPERATIONS")) return "operator";
  return "end-user";
};

const canRoleAccessTab = (role: Role, tabId: string): boolean =>
  (tabId === "settings" && role === "platform-admin") || roleAllowedTabs[role].includes(tabId);

const normalizeTabId = (tabId: string): string =>
  tabId === "federis-ai" || tabId === "employee-ai-chat" ? "ai-assistant" : tabId;

interface SearchItem {
  type: string;
  name: string;
  desc: string;
  link?: string;
  details?: string;
}

interface NotificationItem {
  id: number;
  title: string;
  desc: string;
  time: string;
  type: "critical" | "info" | "success" | "warning";
  targetTab?: string | undefined;
  /** An MRMF Governance tab to open on arrival (governance notifications). */
  governanceTab?: ReturnType<typeof notificationGovernanceTab> | undefined;
}

const contextLabels: Record<string, string> = {
  army: "Defense Operations",
  banking: "Banking / BankHQ",
  "home-ministry": "Home Ministry"
};


const contextNotifications: Record<string, NotificationItem[]> = {
  army: [
    { id: 1, title: "TOP_SECRET query attempt blocked", desc: "OPA Rule enforced on User analyst_l2_india.", time: "2m ago", type: "critical" },
    { id: 2, title: "SPIRE cert rotation complete", desc: "mTLS strict handshake verified across 6 clusters.", time: "15m ago", type: "info" },
    { id: 3, title: "DR backup replication successful", desc: "Snapshot sync to Mumbai secondary site completed.", time: "1h ago", type: "success" },
    { id: 4, title: "High GPU utilization warning", desc: "IN-North node cluster exceeds 85% capacity.", time: "2h ago", type: "warning" }
  ],
  banking: [
    { id: 1, title: "Customer PII masked before model call", desc: "PAN, account number, and mobile fields redacted in fraud workflow.", time: "1m ago", type: "success" },
    { id: 2, title: "External LLM egress blocked", desc: "AML case narrative contained regulated customer context.", time: "8m ago", type: "critical" },
    { id: 3, title: "Fraud model rollout awaiting MRM sign-off", desc: "DevOps deployment request is pending admin and model risk approval.", time: "27m ago", type: "warning" },
    { id: 4, title: "RBI audit evidence pack ready", desc: "Policy, data residency, and access logs exported for compliance review.", time: "1h ago", type: "info" }
  ],
  "home-ministry": [
    { id: 1, title: "Citizen PII minimization enforced", desc: "Crisis response prompt removed personal identifiers.", time: "3m ago", type: "success" },
    { id: 2, title: "State access elevation pending", desc: "Temporary crisis operator role requires approval.", time: "14m ago", type: "warning" },
    { id: 3, title: "Secondary region readiness verified", desc: "Failover control reports state continuity target met.", time: "45m ago", type: "info" },
    { id: 4, title: "Unverified source blocked", desc: "Open-source monitoring item failed trust policy.", time: "1h ago", type: "critical" }
  ]
};

// SVG Icon Helper
const Icon = ({ name, className = "", style = {} }: { name: string; className?: string; style?: React.CSSProperties }) => {
  const baseStyle: React.CSSProperties = { display: "inline-block", verticalAlign: "middle", ...style };
  switch (name) {
    case "bell":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
      );
    case "search":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.3-4.3" />
        </svg>
      );
    case "database":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <ellipse cx="12" cy="5" rx="9" ry="3" />
          <path d="M3 5V19A9 3 0 0 0 21 19V5" />
          <path d="M3 12A9 3 0 0 0 21 12" />
        </svg>
      );
    case "bot":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <path d="M12 8V4H8" />
          <rect width="16" height="12" x="4" y="8" rx="2" />
          <path d="M2 14h2" />
          <path d="M20 14h2" />
          <path d="M15 13v2" />
          <path d="M9 13v2" />
        </svg>
      );
    case "message":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z" />
          <path d="M8 9h8" />
          <path d="M8 13h5" />
        </svg>
      );
    case "user":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
          <circle cx="12" cy="7" r="4" />
        </svg>
      );
    case "close":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      );
    case "globe":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <circle cx="12" cy="12" r="10" />
          <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20" />
        </svg>
      );
    case "lock":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
        </svg>
      );
    case "activity":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
        </svg>
      );
    case "shield":
      return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} style={baseStyle}>
          <path d="M20 13c0 5-3.5 7.5-7.66 9.7a1 1 0 0 1-.68 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 .76-.97l8-2a1 1 0 0 1 .48 0l8 2A1 1 0 0 1 20 6Z" />
        </svg>
      );
    default:
      return null;
  }
};

export const App = () => {
  const navigate = useNavigate();
  const location = useLocation();

  const activeTab = normalizeTabId(location.pathname.replace(/^\//, "") || "dashboard");
  const setActiveTab = useCallback((tab: string) => {
    navigate(`/${tab}`);
  }, [navigate]);

  const initialDemoDatasetId = getActiveDemoDatasetId();
  const initialDemoDatasetOption = adminDemoDatasetOptions.find((option) => option.id === initialDemoDatasetId);
  const [authSession, setAuthSession] = useState<AuthSession>(() => {
    const session = restoreAuthSession();
    if (session.accessToken) {
      setApiBearerToken(session.accessToken);
    }
    return session;
  });
  const [activeRole, setActiveRole] = useState<Role>(() => normalizeSessionRole(restoreAuthSession()));
  const [authorizationResolved, setAuthorizationResolved] = useState(
    () => restoreAuthSession().status !== "authenticated"
  );
  const [authorizationError, setAuthorizationError] = useState<string | null>(null);
  const [controlCenter, setControlCenter] = useState<ControlCenterSnapshot | null>(null);
  const [controlCenterError, setControlCenterError] = useState<string | null>(null);

  // Login form state
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isKeycloakRedirecting, setIsKeycloakRedirecting] = useState(false);
  // Ref prevents double code exchange (StrictMode remount or router navigation)
  const keycloakCallbackHandled = useRef(false);

  // Coming back to this page with the browser's Back button restores it exactly as it was left,
  // button stuck on "Redirecting to SSO...". A restored page is signed out again and may sign in again.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setIsKeycloakRedirecting(false);
    };
    globalThis.addEventListener("pageshow", onPageShow);
    return () => globalThis.removeEventListener("pageshow", onPageShow);
  }, []);

  // Handle Keycloak OAuth callback — exchange code for token on page load
  useEffect(() => {
    if (!isKeycloakAuthConfigured()) return;
    const url = new URL(globalThis.location.href);
    if (!url.searchParams.has("code")) return;
    if (keycloakCallbackHandled.current) return;
    keycloakCallbackHandled.current = true;
    completeKeycloakLogin()
      .then((sess) => {
        if (sess) {
          // Set token immediately before state update to avoid race
          if (sess.accessToken) setApiBearerToken(sess.accessToken);
          // Token roles are identity-provider claims; wait for the Federis
          // directory to return the authoritative authorization assignment.
          setAuthorizationResolved(false);
          setAuthorizationError(null);
          setAuthSession(sess);
        }
      })
      .catch((err: unknown) => {
        keycloakCallbackHandled.current = false; // Allow retry on error
        setLoginError((err instanceof Error ? err.message : String(err)));
      });
  }, []);

  // Cleanup any stringified "undefined", "null", or malformed non-JWT custom tokens in localStorage on load
  useEffect(() => {
    if (typeof window !== "undefined") {
      const customToken = localStorage.getItem("federis.admin.custom_bearer_token");
      if (
        customToken === "undefined" ||
        customToken === "null" ||
        customToken === "" ||
        (customToken && customToken.split(".").length !== 3)
      ) {
        localStorage.removeItem("federis.admin.custom_bearer_token");
      }
    }
  }, []);

  const [isSubmitting, setIsSubmitting] = useState(false);

  // Multi-tenant & connection configuration states
  const [activeTenant, setActiveTenant] = useState(() => initialDemoDatasetOption?.tenant ?? localStorage.getItem("federis.admin.active_tenant") ?? "BharatGov");
  // Display-only tenant name from federis_tenants (via /api/auth/session) —
  // activeTenant itself stays the raw tenant_id, since it's used for API
  // calls/filters elsewhere (e.g. tenantId: activeTenant in ConfigPages).
  const [activeTenantName, setActiveTenantName] = useState<string | undefined>(undefined);
  // Live mode never fabricates a workspace — including ignoring a stale
  // localStorage value saved before this was fixed. It stays empty (chip
  // hidden) until a real membership is resolved below. Simulation/demo mode
  // keeps its own picker default untouched.
  const [activeWorkspace, setActiveWorkspace] = useState(() =>
    isLiveMode()
      ? ""
      : initialDemoDatasetOption?.workspace ?? localStorage.getItem("federis.admin.active_workspace") ?? "Production Sovereign"
  );
  // Every workspace this user is actually a member of (federis_user_workspaces),
  // not just the single one `activeWorkspace` currently has selected — the
  // header chip used to only ever render `user.workspaceIds?.[0]`, so a user
  // assigned to 2+ workspaces only ever saw (and could act in) the first one,
  // with no way to tell more existed or switch to them.
  const [userWorkspaceIds, setUserWorkspaceIds] = useState<string[]>([]);
  const [workspaceNameById, setWorkspaceNameById] = useState<Record<string, string>>({});
  const mockModeAllowed = isMockModeAllowed();
  const [connectionMode, setConnectionMode] = useState<"simulation" | "live">(() => isLiveMode() ? "live" : "simulation");
  const [activeDemoDataset, setActiveDemoDataset] = useState(() => initialDemoDatasetId);
  const [demoReloadNonce, setDemoReloadNonce] = useState(0);
  
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const notificationsRef = useRef<HTMLDivElement | null>(null);

  // The alerts popover closes on a click outside it (bell included) or Escape.
  useEffect(() => {
    if (!notificationsOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (!notificationsRef.current?.contains(event.target as Node)) setNotificationsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNotificationsOpen(false);
    };
    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [notificationsOpen]);
  const [drilldownItem, setDrilldownItem] = useState<SearchItem | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  // Desktop: the sidebar can be collapsed for more room; remembered per
  // browser (a convenience, so storage failures just mean "expanded").
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true";
    } catch {
      return false;
    }
  });
  const toggleSidebar = useCallback(() => {
    // Narrow screens slide the sidebar over the page; wide ones collapse it.
    if (window.matchMedia(NARROW_LAYOUT_QUERY).matches) {
      setMobileSidebarOpen((open) => !open);
      return;
    }
    setSidebarCollapsed((collapsed) => {
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(!collapsed));
      } catch {
        // Not remembered; still toggles.
      }
      return !collapsed;
    });
  }, []);
  const [modelNotifications, setModelNotifications] = useState<ModelBuildNotification[]>([]);
  const [governanceInbox, setGovernanceInbox] = useState<GovernanceNotification[]>([]);
  // Exact count of what is addressed to this person and open, not the length of the page the bell lists.
  const [governanceUnacknowledged, setGovernanceUnacknowledged] = useState(0);
  const signedIn = authSession.status === "authenticated" || !isLiveMode();

  // The bell: Model Factory requests needing this person, and governance
  // notifications addressed to them that they have not acknowledged.
  // Re-read when the realtime socket says either changed (polling only
  // while it is down); a failure leaves the bell as it was.
  const loadModelNotifications = useCallback(() => {
    void fetchModelBuildNotifications()
      .then((res) => {
        if (res?.notifications) setModelNotifications(res.notifications);
      })
      .catch(() => undefined);
  }, []);
  const loadGovernanceInbox = useCallback(() => {
    void fetchNotifications({ scope: "mine", unacknowledged: true, limit: BELL_INBOX_LIMIT, offset: 0 })
      .then((page) => {
        setGovernanceInbox(page.items);
        setGovernanceUnacknowledged(page.unacknowledged);
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!signedIn) return;
    loadModelNotifications();
  }, [signedIn, activeRole, loadModelNotifications]);
  useEffect(() => {
    // The API addresses notifications by user and role, so anyone signed in may ask; those with none get an empty list.
    if (!signedIn) {
      setGovernanceInbox([]);
      setGovernanceUnacknowledged(0);
      return;
    }
    loadGovernanceInbox();
  }, [signedIn, activeRole, loadGovernanceInbox]);
  useRealtime(consoleRealtime(), ["model-builds"], loadModelNotifications, { enabled: signedIn, fallbackPollMs: BELL_FALLBACK_POLL_MS });
  useRealtime(consoleRealtime(), ["governance-notifications"], loadGovernanceInbox, {
    enabled: signedIn,
    fallbackPollMs: BELL_FALLBACK_POLL_MS
  });

  const canAccessTab = useCallback((tabId: string): boolean => {
    const normalized = normalizeTabId(tabId);
    if (authSession.allowedTabs?.length) {
      const normalizedAllowedTabs = authSession.allowedTabs.map(normalizeTabId);
      return normalizedAllowedTabs.includes(normalized);
    }

    return canRoleAccessTab(activeRole, normalized);
  }, [activeRole, authSession.allowedTabs]);

  // Save selectors to localStorage
  useEffect(() => {
    localStorage.setItem("federis.admin.active_tenant", activeTenant);
  }, [activeTenant]);

  useEffect(() => {
    localStorage.setItem("federis.admin.active_workspace", activeWorkspace);
  }, [activeWorkspace]);


  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setDrilldownItem(null);
    };

    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, []);

  const auditShellSettingChange = async (
    settingName: string,
    values: Record<string, unknown>,
    reason: string,
    action = "update"
  ) => {
    try {
      await recordUiSettingsAudit({
        settingGroup: "connection_control_plane",
        settingName,
        action,
        reason,
        values,
        metadata: {
          source: "admin_app_shell"
        }
      });
    } catch (error) {
      console.warn("Failed to record app-shell settings audit event.", error);
    }
  };

  const handleConnectionModeChange = (mode: "simulation" | "live") => {
    if (mode === "simulation" && !mockModeAllowed) {
      setConnectionMode("live");
      setLiveMode(true);
      loadControlCenter();
      return;
    }

    setConnectionMode(mode);
    setLiveMode(mode === "live");
    void auditShellSettingChange(
      "connection_mode",
      { mode },
      "Changed admin console connection mode.",
      "toggle"
    );
    loadControlCenter();
  };

  const handleDemoDatasetChange = (datasetId: string) => {
    if (!mockModeAllowed) return;

    const state = applyDemoDataset(datasetId);
    setActiveDemoDataset(state.id);
    setActiveTenant(state.tenant);
    setActiveWorkspace(state.workspace);
    setConnectionMode("simulation");
    setDemoReloadNonce((value) => value + 1);
    void auditShellSettingChange(
      "validation_data_profile",
      {
        datasetId: state.id,
        tenant: state.tenant,
        workspace: state.workspace
      },
      "Changed admin validation data profile.",
      "select"
    );
    loadControlCenter();
  };

  const activeContextLabel = connectionMode === "live"
    ? "Federis"
    : contextLabels[activeDemoDataset] ?? contextLabels.army!;
  const activeNotifications: NotificationItem[] = [
    ...governanceInbox.map((item, idx) => ({
      id: 3000 + idx,
      title: notificationTitle(item),
      desc: notificationSubjectText(item) ?? "Addressed to you — open MRMF Governance → Notifications to act and acknowledge.",
      time: item.deliveredAt ?? item.createdAt,
      type: "warning" as NotificationItem["type"],
      targetTab: "mrmf-governance",
      governanceTab: notificationGovernanceTab(item) ?? "Notifications"
    })),
    ...modelNotifications.map((mn, idx) => ({
      id: 2000 + idx,
      title: mn.title,
      desc: mn.desc,
      time: mn.time,
      type: mn.type as NotificationItem["type"],
      targetTab: mn.targetTab
    })),
    ...(connectionMode === "live"
      ? (controlCenter?.posture.activeAlerts ?? []).map((alert, index) => ({
          id: index + 1,
          title: alert.summary,
          desc: "Live control-center alert",
          time: controlCenter?.generatedAt ?? "Unavailable",
          type: (alert.severity === "CRITICAL" ? "critical" : alert.severity === "WARNING" ? "warning" : "info") as NotificationItem["type"]
        }))
      : contextNotifications[activeDemoDataset] ?? contextNotifications.army!)
  ];
  // Governance notifications are counted exactly by the API; the other alerts are the lists shown.
  const bellCount = governanceUnacknowledged + activeNotifications.length - governanceInbox.length;
  const isBankingContext = activeDemoDataset === "banking" || activeTenant === "BankHQ";
  const segmentNavCopy = connectionMode === "live" ? {
    dashboard: "Platform Operations Dashboard",
    dashboardHint: "Live posture, requests & evidence",
    runtime: "Inference Runtime Control",
    runtimeHint: "Live provider and GPU routes",
    model: "Model Governance",
    modelHint: "Approved model routes",
    resilience: "Sovereign Resilience",
    resilienceHint: "Deployment and continuity posture",
    policy: "Policy Controls",
    policyHint: "Active enforcement policies",
    evidence: "Evidence Console",
    evidenceHint: "Live audit and control evidence",
    audit: "Audit Ledger",
    access: "API Access Controls",
    ingestion: "Data Sources",
    compliance: "Compliance Dashboard",
    complianceHint: "Live control and audit posture",
    endUser: "Governed AI Workspace",
    endUserHint: "Policy-controlled model access"
  } : ({
    army: {
      dashboard: "Defense Command Dashboard",
      dashboardHint: "Mission risk, approvals & evidence",
      runtime: "Mission AI Runtime Control",
      runtimeHint: "Secure GPU and external-feed boundaries",
      model: "Mission Model Governance",
      modelHint: "Commander-only approvals and retirements",
      resilience: "Air-Gap & Regional Resilience",
      resilienceHint: "India-only regions and mission continuity",
      policy: "OPSEC Policy Controls",
      policyHint: "Clearance, source-trust and mission rules",
      evidence: "Mission Evidence Console",
      evidenceHint: "OPSEC, audit and failover posture",
      audit: "Mission Audit Ledger",
      access: "Mission/API Access Controls",
      ingestion: "Mission Data Sources",
      compliance: "Defense Compliance Command",
      complianceHint: "Sovereignty, clearance and audit status",
      endUser: "Mission Intelligence Workspace",
      endUserHint: "Governed briefing and source review"
    },
    banking: {
      dashboard: "Bank Governance Dashboard",
      dashboardHint: "Risk, approvals & evidence",
      runtime: "AI Provider & Egress Control",
      runtimeHint: "Internal GPU and external LLM boundaries",
      model: "Model Risk Governance",
      modelHint: "MRM approvals and retirements",
      resilience: "In-Country Resilience",
      resilienceHint: "RBI residency and failover posture",
      policy: "Regulatory Policy Controls",
      policyHint: "RBI, DPDP and internal policy rules",
      evidence: "RBI/DPDP Evidence Console",
      evidenceHint: "Evidence packs, quotas and continuity",
      audit: "Audit Evidence Ledger",
      access: "App/API Access Controls",
      ingestion: "Bank Data Sources",
      compliance: "Bank Compliance Command",
      complianceHint: "RBI, DPDP, audit logs & status",
      endUser: "Risk Analyst Workspace",
      endUserHint: "Governed fraud and AML briefing"
    },
    "home-ministry": {
      dashboard: "Home Ministry Dashboard",
      dashboardHint: "Crisis, privacy & evidence",
      runtime: "Crisis AI Runtime Control",
      runtimeHint: "Private GPU and public-source boundaries",
      model: "Civic Model Governance",
      modelHint: "Emergency approvals and retirements",
      resilience: "National Crisis Resilience",
      resilienceHint: "State continuity and sovereign failover",
      policy: "Privacy & Rumor Controls",
      policyHint: "Citizen privacy, source trust and emergency rules",
      evidence: "Crisis Evidence Console",
      evidenceHint: "Privacy, overrides and continuity posture",
      audit: "Crisis Audit Ledger",
      access: "State/API Access Controls",
      ingestion: "Crisis Data Sources",
      compliance: "MHA Compliance Command",
      complianceHint: "Citizen privacy, overrides and audit status",
      endUser: "Crisis Response Workspace",
      endUserHint: "Governed response and source review"
    }
  }[activeDemoDataset] ?? {
    dashboard: "Operations Dashboard",
    dashboardHint: "User access & metrics",
    runtime: "Inference & API Control",
    runtimeHint: "Configure GPU/vLLM targets",
    model: "Model Governance",
    modelHint: "Model clearances & approvals",
    resilience: "Sovereign Deployments",
    resilienceHint: "National nodes & economics",
    policy: "Security Command",
    policyHint: "Manage OPA global policy rules",
    evidence: "Sovereignty & Failover Control",
    evidenceHint: "Compliance, quotas & failover posture",
    audit: "Audit Ledger",
    access: "Client API Keys",
    ingestion: "Ingestion Pipelines",
    compliance: "Compliance Command",
    complianceHint: "Sovereignty, audit logs & status",
    endUser: "Intelligence Workspace",
    endUserHint: "Mission-briefing search workspace"
  });


  const loadControlCenter = async () => {
    if (!authorizationResolved || !canReadControlCenter(activeRole)) {
      setControlCenter(null);
      setControlCenterError(null);
      return;
    }

    try {
      const cc = await fetchControlCenter();
      console.log(cc);
      setControlCenter(cc);
      setControlCenterError(null);
    } catch (error) {
      setControlCenter(null);
      setControlCenterError(error instanceof Error ? error.message : "Control-center snapshot unavailable.");
    }
  };

  const authenticateCredentials = async (nextUsername: string, nextPassword: string) => {
    setLoginError(null);
    setIsSubmitting(true);
    try {
      const sess = await loginWithCredentials(nextUsername, nextPassword);
      setActiveRole(normalizeSessionRole(sess));
      setAuthSession(sess);
      setAuthorizationResolved(true);
      setAuthorizationError(null);
    } catch (err: any) {
      const msg: string = err.message ?? "Authentication failed";
      // If the server says to use the identity provider, redirect to Keycloak
      // immediately rather than showing a dead error (handles stale page loads).
      if (msg.toLowerCase().includes("identity provider") || msg.toLowerCase().includes("credential login is disabled")) {
        try {
          await beginKeycloakLogin();
          return;
        } catch {
          // beginKeycloakLogin failed too — fall through to show original error
        }
      }
      setLoginError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await authenticateCredentials(username, password);
  };

  useEffect(() => {
    if (authorizationResolved && authSession.status === "authenticated") {
      loadControlCenter();
    }
  }, [authSession, activeRole, authorizationResolved]);

  // Reflect the caller's real tenant everywhere in the UI, for every role —
  // `/api/auth/session` returns `tenantId` for any authenticated principal,
  // unlike the admin-only `/api/bootstrap` the effect below depends on. This
  // runs first so non-admin roles (who can't call fetchBootstrap at all) still
  // see their actual tenant instead of the leftover demo-picker default.
  // `activeTenant` stays the real tenant_id (used for API calls/filters, e.g.
  // tenantId: activeTenant elsewhere) — `activeTenantName` is display-only.
  useEffect(() => {
    if (
      connectionMode !== "live" ||
      authSession.status !== "authenticated" ||
      !authSession.tenantId
    ) return;
    setActiveTenant(authSession.tenantId);
  }, [connectionMode, authSession.status, authSession.tenantId]);

  useEffect(() => {
    if (connectionMode !== "live" || authSession.status !== "authenticated") return;
    // The tenant's display name from federis_tenants — falls back to the
    // raw id below (in the render) only until this resolves, never shown
    // as a permanent substitute for the real name.
    setActiveTenantName(authSession.tenantName);
  }, [connectionMode, authSession.status, authSession.tenantName]);

  // Pulled out of the effect below so it can also be called on-demand —
  // e.g. right after this admin assigns themselves (or is assigned) a new
  // workspace via a modal elsewhere in the console. Without a way to
  // re-trigger it, the header chip only ever reflected whatever was true
  // at the last auth resolution/role change, not a live assignment made
  // later in the same session.
  const refreshWorkspaceContext = useCallback(async () => {
    if (
      !authorizationResolved ||
      !canReadControlCenter(activeRole) ||
      connectionMode !== "live" ||
      authSession.status !== "authenticated"
    ) return;

    // Extract tenant_id from JWT permissions claim (set by Keycloak mapper)
    const jwtTenantId = authSession.tenantId ?? authSession.permissions
      ?.find((p) => p.startsWith("tenant:"))
      ?.replace("tenant:", "");

    try {
      const snapshot = await fetchBootstrap();
      const user = snapshot.users.find((candidate) => candidate.id === authSession.userId);
      if (user) {
        setActiveTenant(user.tenantId ?? jwtTenantId ?? "BankHQ");
        const workspaceIds = user.workspaceIds ?? [];
        setUserWorkspaceIds(workspaceIds);
        // Keep the previously-selected workspace if it's still one of this
        // user's memberships (e.g. after a background refresh); otherwise
        // default to the first assigned workspace. Don't fabricate one —
        // stays empty until the user is actually granted membership.
        setActiveWorkspace((current) =>
          current && workspaceIds.includes(current) ? current : workspaceIds[0] ?? ""
        );
      } else if (jwtTenantId) {
        // SSO user not in bootstrap list — use JWT claims directly
        setActiveTenant(jwtTenantId);
        setUserWorkspaceIds([]);
        setActiveWorkspace("");
      }
    } catch {
      // Fallback: use JWT tenant claim or sensible default
      setActiveTenant(jwtTenantId ?? "BankHQ");
      setUserWorkspaceIds([]);
      setActiveWorkspace("");
    }

    // Best-effort name resolution for the header chip/switcher — falls back
    // to showing raw workspace IDs (still correct, just less readable) if
    // this fails or the caller lacks visibility into the workspace catalog.
    try {
      const result = await fetchWorkspaces();
      if (result?.success && Array.isArray(result.data)) {
        const byId: Record<string, string> = {};
        for (const workspace of result.data) {
          if (workspace?.workspace_id && workspace?.name) {
            byId[workspace.workspace_id] = workspace.name;
          }
        }
        setWorkspaceNameById(byId);
      }
    } catch {
      // Non-fatal — the chip/switcher shows raw IDs instead of names.
    }
  }, [activeRole, authorizationResolved, authSession.status, authSession.userId, authSession.tenantId, authSession.permissions, connectionMode]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!cancelled) await refreshWorkspaceContext();
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRole, authorizationResolved, authSession.status, authSession.userId, connectionMode]);

  useEffect(() => {
    if (authSession.status !== "authenticated" || !authSession.accessToken) {
      return;
    }

    let cancelled = false;
    // This effect also re-fires on every silent token refresh (accessToken
    // changes every ~13 min under the 15-min token lifespan) — it must NOT
    // force authorizationResolved back to false here, or the full-page
    // "Verifying access" gate below flashes on every refresh even though
    // the current session's permissions are already known and still valid.
    // Only the genuine first-login path (the Keycloak OAuth-callback effect
    // above) should ever set it false. Re-verification below still runs in
    // the background on every refresh and corrects state once it resolves.
    setAuthorizationError(null);
    refreshSessionAuthorization()
      .then((session) => {
        if (!cancelled) {
          setActiveRole(normalizeSessionRole(session));
          setAuthSession(session);
          setAuthorizationResolved(true);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setAuthorizationError(
            error instanceof Error ? error.message : "Unable to verify session permissions."
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [authSession.accessToken, authSession.status]);

  // A role or access change (this person's or anyone's in the tenant) is
  // re-verified at once rather than at the next token refresh.
  useRealtime(
    consoleRealtime(),
    ["access"],
    () => {
      void refreshSessionAuthorization()
        .then((session) => {
          setActiveRole(normalizeSessionRole(session));
          setAuthSession(session);
        })
        .catch(() => undefined);
    },
    { enabled: authSession.status === "authenticated" }
  );

  useEffect(() => {
    if (authSession.status !== "authenticated") return;

    const refresh = () => {
      void ensureFreshAccessToken()
        .then((session) => {
          if (session.status === "authenticated") {
            if (session.accessToken !== authSession.accessToken) {
              // ensureFreshAccessToken()'s session comes straight from a
              // raw Keycloak token exchange (buildSessionFromToken) — it
              // knows the new accessToken/expiresAt/role-guessed-from-JWT,
              // but not allowedTabs/tenantId/tenantName, which only ever
              // come from /api/auth/session. Overwriting authSession
              // wholesale here dropped those for the ~1 request round-trip
              // before the accessToken-change effect's background
              // re-verification finished, which was enough for
              // canAccessTab's allowedTabs?.length check to fall through
              // to the stale-role fallback and force a redirect to
              // /dashboard on every single refresh. Merge instead —
              // preserve the still-valid prior values until the
              // authoritative re-verification corrects them.
              setAuthSession((prev) => ({ ...prev, ...session }));
            }
          } else {
            setAuthSession(session);
          }
        })
        .catch(() => {
          // API authorization remains fail closed if the identity provider is unavailable.
        });
    };

    refresh();
    const interval = globalThis.setInterval(refresh, 15_000);
    return () => globalThis.clearInterval(interval);
  }, [authSession.accessToken, authSession.status]);

  useEffect(() => {
    if (authSession.status === "authenticated" && authSession.accessToken) {
      setApiBearerToken(authSession.accessToken);
      setActiveRole(normalizeSessionRole(authSession));
    } else {
      setApiBearerToken(undefined);
    }
  }, [authSession]);

  useEffect(() => {
    if (authSession.status !== "authenticated") return;
    if (!canAccessTab(activeTab)) {
      setActiveTab("dashboard");
    }
  }, [activeTab, authSession.status, canAccessTab]);

  const handleRoleChange = (val: Role) => {
    if (val !== activeRole) {
      setDrilldownItem({
        name: "Role change blocked",
        type: "authorization",
        desc: `Current session is locked to ${roleLabels[activeRole]}. Sign in with a different account to access ${roleLabels[val]}.`
      });
      return;
    }
    setActiveTab("dashboard");
  };

  const handleLogout = () => {
    stopConsoleRealtime();
    signOutFederisSession();
    setAuthSession({ mode: "disabled", status: "anonymous" });
  };

  // Exit asks first, on Keycloak's own sign-out page (its Return goes back here).
  const requestSignOut = () => beginFederisSignOut();

  // Keycloak returns here once sign-out is confirmed: forget the console's
  // sign-in, then sign in again.
  const signedOut = location.pathname === SIGNED_OUT_PATH;
  useEffect(() => {
    if (!signedOut) return;
    finishFederisSignOut();
    setAuthSession({ mode: "disabled", status: "anonymous" });
    navigate("/", { replace: true });
  }, [signedOut, navigate]);

  // Idle-session countdown lives in its own component (below) — see the
  // comment there for why: useIdleTimeout ticks a state update every
  // second, and calling it directly here forced this entire component
  // (sidebar/NavGroups included) to re-render once a second for the whole
  // session, confirmed live in React DevTools' profiler.

  // ── Grouped navigation ──────────────────────────────────────────────────────
  type NavItem = { id: string; label: string; hint: string; badge?: string; badgeTitle?: string };
  type NavGroup = { title: string; items: NavItem[]; moreGroup?: boolean };

  const getNavGroups = (): NavGroup[] => {
    switch (activeRole) {
      case "devops":
        return [
          {
            title: "Operations",
            items: [
              { id: "dashboard",           label: "DevOps Overview",      hint: "Metrics, cluster nodes & logs" },
              { id: "ai-assistant",         label: "AI Assistant",         hint: "ChatGPT-style governed workspace" },
              { id: "ingestion",           label: "Ingestion Pipelines",  hint: "Source corpus & queue jobs" },
              { id: "ingestion-scheduler", label: "Ingestion Scheduler",  hint: "Chunking & vector indexing" },
              { id: "system-status",       label: "System Status",        hint: "Platform health & components" },
            ],
          },
          {
            title: "AI Models & Deployment",
            items: [
              { id: "model-catalog",       label: "Model Catalog & Deploy", hint: "DevOps model deployment, vLLM / Triton cluster & pull" },
              // { id: "model-risk-register", label: "Model Factory & Approvals", hint: "MRMF model ledger, approvals & governed factory" },
              { id: "llm-providers",       label: "Inference Gateways",   hint: "Configure GPU/vLLM targets" },
            ],
          },
          {
            title: "Analytics",
            items: [
              { id: "analytics", label: "Analytics", hint: "Usage, cost, billing & observability — unified" },
            ],
          },
          {
            title: "Infrastructure",
            items: [
              { id: "sovereignty-hub",       label: "Sovereign Deployments", hint: "National nodes & economics" },
              { id: "cloud-fabric",          label: "Cloud Fabric",          hint: "Physical hardware inventory & reconciliation" },
              { id: "ai-studio",             label: "AI Studio",             hint: "Jupyter notebooks, datasets & model training" },
              { id: "gpu-provisioning",      label: "GPU Provisioning",      hint: "MIG slicing, fractional GPU allocation" },
              { id: "backup-dr",             label: "Backup & DR",           hint: "Backups & disaster recovery" },
              { id: "environment-management",label: "Environments",          hint: "Dev/staging/prod parity & promotion gates" },
              { id: "capacity-planning",     label: "Capacity Planning",     hint: "30/60/90-day GPU & storage forecasts" },
              { id: "opa-bundle-sync",       label: "OPA / Governance",      hint: "Workspace isolation & policy engine" },
              { id: "opa-debugger",          label: "Rego Debugger",         hint: "Interactive Rego policy evaluation" },
              { id: "gitops-workflows",      label: "GitOps Workflows",      hint: "Automated infra delivery" },
              { id: "cicd-pipelines",        label: "CI/CD Pipelines",       hint: "Build & deploy pipelines" },
            ],
          },
          {
            title: "IT Operations",
            items: [
              { id: "change-management", label: "Change Management",  hint: "CAB approvals, risk, blackout windows" },
              { id: "oncall-runbook",    label: "On-Call & Runbooks", hint: "On-call roster, runbook library, shift handover" },
            ],
          },
          {
            title: "Security",
            items: [
              { id: "incidents",        label: "Incident Center",    hint: "Response orchestration" },
              { id: "siem-integration", label: "SIEM Integration",   hint: "Event forwarding to Splunk/ELK" },
              { id: "anomaly-detection",label: "Anomaly Detection",  hint: "ML-driven anomaly alerts" },
            ],
          },
        ];

      case "platform-admin": {
        const flavour = getRuntimeConfig().deploymentFlavour ?? "bedrock-federis";
        const isFullControlPlane = flavour === "aws-full" || flavour === "full-control-plane";
        return [
          // ── Primary (always visible) ─────────────────────────────────────
          {
            title: "Home",
            items: [
              { id: "dashboard",    label: "Dashboard",    hint: "Platform health, usage & alerts at a glance" },
              { id: "ai-assistant", label: "AI Assistant", hint: "Governed AI workspace" },
              { id: "analytics",    label: "Analytics",    hint: "Usage, cost & observability" },
            ],
          },
          {
            title: "AI Models",
            items: [
              { id: "llm-providers",      label: "Inference Providers", hint: "Models, routing & inference engines" },
              { id: "model-risk-register", label: "Model Factory",       hint: "Request, review & deploy governed model operations" },
              { id: "mrmf-governance",    label: "MRMF Governance",     hint: "RBI MRMF control posture, inventory & oversight" },
              { id: "agent-studio",       label: "Agent Studio",        hint: "Visual agentic workflow builder" },
              { id: "ingestion",          label: "Knowledge Base",      hint: "Documents, ingestion & vector index" },
            ],
          },
          {
            title: "Governance",
            items: [
              { id: "policies",       label: "Policies",    hint: "Access & safety policies" },
              { id: "audit-ledger",   label: "Audit Log",   hint: "Immutable cryptographic event trail" },
              { id: "guardrails",       label: "Guardrails",       hint: "Safety rules, DLP & content filters" },
              { id: "guardrails-rules", label: "Guardrails Rules", hint: "Custom rule authoring, testing & enforcement mode" },
              { id: "incidents",        label: "Incidents",        hint: "Active incidents & response status" },
            ],
          },
          {
            title: "Access",
            items: [
              { id: "access-iam",            label: "Users & Roles",   hint: "Provision users, assign roles & API keys" },
              { id: "department-management", label: "Departments",     hint: "Departments, token budgets & quotas" },
              { id: "token-usage-analytics", label: "Token Usage",     hint: "Per-user/department token analytics & quota overrides" },
            ],
          },
          {
            title: "Platform",
            items: [
              { id: "system-status", label: "System Status", hint: "Component health & uptime" },
              { id: "settings",      label: "Settings",       hint: "Global platform configuration" },
            ],
          },

          // ── More (collapsed by default) ──────────────────────────────────
          {
            title: "Compliance",
            moreGroup: true,
            items: [
              { id: "audit-integrity",      label: "Audit Integrity",   hint: "Hash chain & WORM verification" },
              { id: "compliance-controls",  label: "Compliance",        hint: "SOC2, ISO 27001, RBI mapping" },
              { id: "policy-reports",       label: "Policy Reports",    hint: "Decision analytics & change history" },
              { id: "ciso-readiness",       label: "CISO Readiness",    hint: "Security posture evidence" },
              ...(isFullControlPlane ? [
                { id: "regulatory-evidence", label: "Regulatory Evidence", hint: "RBI, DPDP, ISO 27001 evidence packs" },
                { id: "breach-notification", label: "Breach Register",    hint: "RBI/DPDP/GDPR incident reporting" },
              ] : []),
            ],
          },
          {
            title: "Advanced Governance",
            moreGroup: true,
            items: [
              { id: "governed-actions",        label: "Action Firewall",    hint: "Approve, contain & evidence agent actions" },
              { id: "sovereignty-enforcement", label: "Sovereignty",        hint: "Data residency & geofencing" },
              { id: "policy-lifecycle",        label: "Policy Lifecycle",   hint: "Versioned policy approvals" },
              { id: "policy-simulation",       label: "Policy Simulation",  hint: "Batch simulate 1000 request contexts" },
              { id: "tenant-isolation",        label: "Tenant Isolation",   hint: "Multi-tenant security & RLS" },
              ...(isFullControlPlane ? [
                { id: "policy-synthesis",    label: "Policy Synthesis",  hint: "AI-assisted policy generation" },
                { id: "model-risk-register", label: "Model Factory",     hint: "Request, review & deploy governed model operations" },
                { id: "data-lineage",        label: "Data Lineage",      hint: "Who accessed what data, when, why" },
                { id: "evidence-quality",    label: "Evidence Quality",  hint: "RAG document quality scoring" },
                { id: "model-provenance",    label: "Model Provenance",  hint: "Signing, SBOM & supply chain" },
              ] : []),
            ],
          },
          ...(isFullControlPlane ? [{
            title: "Security",
            moreGroup: true as const,
            items: [
              { id: "anomaly-detection",        label: "Anomaly Detection",   hint: "ML-driven anomaly alerts" },
              { id: "siem-integration",         label: "SIEM",                hint: "Splunk, ELK, Datadog forwarding" },
              { id: "threat-intelligence",      label: "Threat Intelligence", hint: "MITRE ATT&CK, IOC feeds" },
              { id: "zero-trust-posture",       label: "Zero-Trust",          hint: "Continuous ZT validation" },
              { id: "board-security-dashboard", label: "Board Report",        hint: "Executive security KPIs" },
            ],
          }] : []),
          {
            title: "Infrastructure",
            moreGroup: true,
            items: [
              { id: "backup-dr",  label: "Backup & DR",  hint: "Disaster recovery & snapshots" },
              { id: "cloud-fabric", label: "Cloud Fabric", hint: "Physical hardware inventory & reconciliation" },
              { id: "ai-studio", label: "AI Studio", hint: "Jupyter notebooks, datasets & model training" },
              ...(isFullControlPlane ? [
                { id: "sovereignty-hub",        label: "Sovereign Nodes",  hint: "National node deployments" },
                { id: "gpu-provisioning",       label: "GPU Provisioning", hint: "MIG slicing & fractional GPU" },
                { id: "environment-management", label: "Environments",     hint: "Dev/staging/prod parity" },
                { id: "capacity-planning",      label: "Capacity Planning",hint: "30/60/90-day forecasts" },
                { id: "federated-learning",     label: "Federated Learning",hint: "Cross-silo model training" },
              ] : []),
            ],
          },
          {
            title: "Developer & Ops",
            moreGroup: true,
            items: [
              { id: "promptops",           label: "PromptOps",         hint: "Prompt registry & A/B evals" },
              ...(isFullControlPlane ? [
                { id: "ingestion-scheduler", label: "Ingestion Scheduler", hint: "Chunking & vector indexing jobs" },
                { id: "opa-bundle-sync",     label: "OPA / Policy Engine", hint: "Workspace isolation & Rego" },
                { id: "opa-debugger",        label: "Rego Debugger",       hint: "Interactive Rego evaluation" },
                { id: "embedding-providers", label: "Embeddings",          hint: "Embedding services & routing" },
                { id: "gitops-workflows",    label: "GitOps",              hint: "Automated infra delivery" },
                { id: "cicd-pipelines",      label: "CI/CD",               hint: "Build & deploy pipelines" },
                { id: "change-management",   label: "Change Management",   hint: "CAB approvals & blackout windows" },
                { id: "oncall-runbook",      label: "On-Call / Runbooks",  hint: "Roster, runbook library, handover" },
                { id: "access-iam",          label: "Directory Integration",hint: "LDAP, AD, SCIM, SSO" },
                { id: "spire-identity",      label: "SPIRE Identity",      hint: "Workload certs", badge: "2", badgeTitle: "2 certificates expiring" },
                { id: "exec-ops-report",     label: "Exec Ops Report",     hint: "Monthly CIO: SLA, spend, usage" },
                { id: "loan-document-review",label: "Loan Doc Review",     hint: "AI-extracted fields with PDF highlights" },
              ] : []),
            ],
          },
        ];
      }

      case "developer":
        return [
          {
            title: "Developer",
            items: [
              { id: "dashboard",   label: "Self-Service Sandbox", hint: "Playground, dev keys & models" },
              { id: "ai-assistant", label: "AI Assistant",  hint: "ChatGPT-style governed workspace" },
              { id: "agent-studio",label: "Agent Studio",         hint: "Visual workflow builder" },
              { id: "ai-studio",   label: "AI Studio",            hint: "Jupyter notebooks, datasets & model training" },
              { id: "promptops",   label: "PromptOps",            hint: "Prompt registry & A/B evals" },
              { id: "api-keys",    label: "Client API Keys",      hint: "Provision client access keys" },
            ],
          },
        ];

      case "end-user":
        return [
          {
            title: "Workspace",
            items: [
              { id: "dashboard",       label: segmentNavCopy.endUser,    hint: segmentNavCopy.endUserHint },
              { id: "ai-assistant", label: "AI Assistant",       hint: "ChatGPT-style governed workspace" },
              { id: "model-risk-register", label: "Model Factory", hint: "Request governed model deployments" },
              { id: "sovereignty-hub", label: segmentNavCopy.resilience, hint: segmentNavCopy.resilienceHint },
            ],
          },
        ];

      case "compliance":
        return [
          {
            title: "Overview",
            items: [
              { id: "dashboard", label: segmentNavCopy.compliance, hint: segmentNavCopy.complianceHint },
              { id: "ai-assistant", label: "AI Assistant", hint: "ChatGPT-style governed workspace" },
            ],
          },
          {
            title: "Compliance",
            items: [
              { id: "forensics",          label: "Audit Log",          hint: "Immutable cryptographic event trail" },
              { id: "audit-integrity",    label: "Audit Integrity",    hint: "Hash chain & WORM archives" },
              { id: "compliance-controls",label: "Compliance Controls",hint: "SOC2/ISO/FedRAMP mapping" },
              { id: "ciso-readiness",      label: "CISO Readiness",     hint: "Security & compliance evidence" },
              { id: "evidence-quality",   label: "Evidence Quality",   hint: "Document quality scoring" },
              { id: "tenant-isolation",   label: "Tenant Isolation",   hint: "Multi-tenant security & RLS" },
            ],
          },
          {
            title: "Policy",
            items: [
              { id: "policies",              label: segmentNavCopy.policy, hint: "OPSEC & access policies" },
              { id: "guardrails",            label: "Safety Guardrails",   hint: "DLP & content filters" },
              { id: "policy-lifecycle",      label: "Policy Lifecycle",    hint: "Versioned policies & approvals" },
              { id: "sovereignty-enforcement", label: "Sovereignty",       hint: "Data residency & geofencing" },
              { id: "policy-synthesis",      label: "Policy Synthesis",    hint: "AI-assisted policy generation" },
              { id: "policy-simulation",     label: "Policy Simulation",   hint: "Batch simulate up to 1000 request contexts" },
              { id: "policy-reports",     label: "Policy Reports",     hint: "Quarterly policy change summaries" },
            ],
          },
          {
            title: "Operations",
            items: [
              { id: "incidents",         label: "Incident Center",   hint: "Response orchestration & SLAs" },
              { id: "anomaly-detection", label: "Anomaly Detection", hint: "ML-driven anomaly alerts" },
            ],
          },
        ];

      // Second line (independent validation) and the board's risk committee:
      // their work is on MRMF Governance; the factory shows what was requested.
      case "model-validator":
      case "rmcb-admin":
        return [
          {
            title: "Overview",
            items: [
              { id: "dashboard", label: "Home", hint: "Your governed workspace" },
              { id: "ai-assistant", label: "AI Assistant", hint: "ChatGPT-style governed workspace" },
            ],
          },
          {
            title: "Model Risk",
            items: [
              {
                id: "mrmf-governance",
                label: "MRMF Governance",
                hint: activeRole === "rmcb-admin" ? "Business cases, committee decisions & oversight" : "Independent validation & evidence",
              },
              { id: "model-risk-register", label: "Model Factory", hint: "Model requests and their status" },
            ],
          },
          // The model validator also reviews the audit trail.
          ...(activeRole === "model-validator"
            ? [
                {
                  title: "Audit Review",
                  items: [
                    { id: "audit-ledger", label: "Audit Log", hint: "Immutable cryptographic event trail" },
                    { id: "audit-integrity", label: "Audit Integrity", hint: "Hash chain & WORM verification" },
                  ],
                },
              ]
            : []),
        ];

      default:
        return [];
    }
  };

  if (authSession.status !== "authenticated") {
    return (
      <div className="login-page">
        <main className="login-main">
          <header className="login-top">
            <img className="login-top__mark" src="/federis-mark.svg" alt="" width={56} height={56} />
            <span>
              <span className="login-top__name">Federis</span>
              <span className="login-top__tag">Sovereign AI Control Plane</span>
            </span>
          </header>

          <div className="login-card">
            <h2>Welcome back</h2>
            <p className="login-card__sub">Sign in with your organisation account to continue</p>
            {isKeycloakAuthConfigured() ? (
              <div className="login-form">
                {loginError && <div className="login-error" role="alert">{loginError}</div>}
                <button
                  type="button"
                  className="login-button"
                  disabled={isKeycloakRedirecting}
                  onClick={() => {
                    setIsKeycloakRedirecting(true);
                    beginKeycloakLogin().catch((err: unknown) => {
                      setLoginError(err instanceof Error ? err.message : String(err));
                      setIsKeycloakRedirecting(false);
                    });
                  }}
                >
                  {isKeycloakRedirecting ? "Redirecting to SSO..." : "Sign in with SSO"}
                </button>
                <p className="login-note">You will be redirected to the identity provider to authenticate.</p>
              </div>
            ) : (
              <>
                <form onSubmit={handleLoginSubmit} className="login-form">
                  <label className="login-field">
                    Username
                    <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Enter username" required />
                  </label>
                  <label className="login-field">
                    Password
                    <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter password" required />
                  </label>
                  {loginError && <div className="login-error" role="alert">{loginError}</div>}
                  <button type="submit" className="login-button" disabled={isSubmitting}>
                    {isSubmitting ? "Authenticating..." : "Authenticate Session"}
                  </button>
                </form>
                <p className="login-note login-note--rule">
                  Access is restricted to authorized Federis operators. Contact the platform administrator for credentials.
                </p>
              </>
            )}
          </div>
        </main>
      </div>
    );
  }

  if (!authorizationResolved) {
    return (
      <div className="login-page login-page--center">
        <div className="login-card" role="status" aria-live="polite" style={{ textAlign: "center", maxWidth: 440 }}>
          <img className="login-top__mark" src="/federis-mark.svg" alt="" width={56} height={56} style={{ display: "block", margin: "0 auto 16px" }} />
          <h2>Verifying access</h2>
          <p className="login-card__sub">Federis is resolving your approved directory role and permitted workspaces.</p>
          {authorizationError && (
            <>
              <div className="login-error" role="alert" style={{ margin: "20px 0" }}>
                {authorizationError}
              </div>
              <button type="button" className="login-button" onClick={handleLogout}>
                Sign out and try again
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const currentOverallStatus = controlCenter?.posture.overallStatus ?? "UNKNOWN";
  const currentAuditIntegrity = controlCenter?.posture.auditIntegrityVerified ?? false;
  const liveApiIncompleteTab = connectionMode === "live" && LIVE_API_INCOMPLETE_TABS.has(activeTab);
  const canRenderActiveTab = canAccessTab(activeTab) && !liveApiIncompleteTab;
  const navGroups = withEnterpriseNav(getNavGroups(), canAccessTab("agent-studio-federis"));
  const visibleNavGroups = navGroups
    .map((group) => ({
      title: group.title,
      items: group.items.filter(
        (item) =>
          (connectionMode !== "live" || !LIVE_API_INCOMPLETE_TABS.has(item.id))
      )
    }))
    .filter((group) => group.items.length > 0);
  // AI Assistant tab renders full-screen, bypassing the admin chrome entirely.
  if (canRenderActiveTab && activeTab === "ai-assistant") {
    return (
      <div className="ai-assistant-workspace">
        <FederisChatWorkspace
          authSession={authSession}
          realtime={consoleRealtime()}
          onRequestSignOut={requestSignOut}
          onLogoClick={() => navigate("/dashboard")}
        />
      </div>
    );
  }

  return (
    <div className={`app-container${sidebarCollapsed ? " app-container--sidebar-collapsed" : ""}`}>
      {/* Mobile Sidebar Backdrop Overlay */}
      {mobileSidebarOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}

      {/* Sidebar Navigation */}
      <AppSidebar
        groups={visibleNavGroups}
        activeTab={activeTab}
        onNavigate={(id) => {
          if (connectionMode === "live" && LIVE_API_INCOMPLETE_TABS.has(id)) return;
          setActiveTab(id);
          setMobileSidebarOpen(false);
        }}
        roleLabel={activeRole === "platform-admin" ? "Platform Admin" : activeRole === "devops" ? "DevOps Operator" : activeRole === "developer" ? "Developer Sandbox" : activeRole === "end-user" ? "Analyst End-User" : activeRole === "compliance" ? "Compliance Officer" : activeRole === "operator" ? "Operator" : activeRole === "model-validator" ? "Model Validator" : activeRole === "rmcb-admin" ? "RMCB Admin" : activeRole}
        userName={authSession.displayName ?? authSession.userId ?? "Guest Session"}
        onSignOut={requestSignOut}
        onCollapse={toggleSidebar}
        onOpenProfile={() => setProfileOpen(true)}
        mobileOpen={mobileSidebarOpen}
      />

      {/* Main Panel Shell */}
      <div className="main-wrapper" style={{ marginRight: assistantOpen ? "380px" : "0", transition: "margin-right var(--transition-speed)" }}>
        {/* ── Idle session expiry warning banner ── */}
        <IdleSessionBanner isAuthenticated={authSession.status === "authenticated"} onTimeout={handleLogout} />
        <header className="header" style={{ gap: "10px", padding: "0 24px" }}>
          {/* Sidebar toggle: collapses it on wide screens, slides it over on narrow ones */}
          <button
            type="button"
            className="mobile-sidebar-toggle-btn"
            onClick={toggleSidebar}
            aria-label="Expand sidebar"
            title="Expand sidebar"
          >
            <PanelLeftOpen size={18} aria-hidden="true" />
          </button>

          {/* Business Context Selector */}
          <div className="header-selectors" style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            {connectionMode === "simulation" && (
              <div className="relative shrink-0">
                <select
                  value={activeDemoDataset}
                  onChange={(e) => handleDemoDatasetChange(e.target.value)}
                  className="header-select"
                  title="Business context"
                >
                  {adminDemoDatasetOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {contextLabels[option.id] ?? option.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <span className="header-context-chip">Tenant: {activeTenantName ?? activeTenant}</span>
            {userWorkspaceIds.length > 1 ? (
              // Assigned to more than one workspace — a static chip could
              // only ever show the first, silently hiding the rest and
              // giving no way to act in the others. A select lists every
              // membership and lets the admin switch which one scopes
              // their current view/actions.
              <div className="relative shrink-0">
                <select
                  value={activeWorkspace}
                  onChange={(e) => setActiveWorkspace(e.target.value)}
                  className="header-select"
                  title="Workspace"
                >
                  {userWorkspaceIds.map((workspaceId) => (
                    <option key={workspaceId} value={workspaceId}>
                      Workspace: {workspaceNameById[workspaceId] ?? workspaceId}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              activeWorkspace && (
                <span className="header-context-chip">
                  Workspace: {workspaceNameById[activeWorkspace] ?? activeWorkspace}
                </span>
              )
            )}
          </div>

          {/* Page search */}
          <HeaderSearch groups={visibleNavGroups} onNavigate={(id) => { if (connectionMode === "live" && LIVE_API_INCOMPLETE_TABS.has(id)) return; setActiveTab(id); }} />

          {/* Controls */}
          <div className="header__controls" style={{ gap: "12px" }}>
            <button
              type="button"
              className="header-ai-workspace-btn"
              onClick={() => setActiveTab("ai-assistant")}
              title="Open the bank AI assistant workspace"
            >
              <Icon name="message" />
              <span className="header-label">AI Assistant</span>
            </button>

            {/* Notification bell */}
            <div ref={notificationsRef} style={{ position: "relative" }}>
              <button
                type="button"
                className="header-notification-btn"
                onClick={() => setNotificationsOpen(!notificationsOpen)}
              >
                <Icon name="bell" />
                {bellCount > 0 && (
                  <span
                    aria-label={`${bellCount} unread alerts`}
                    style={{ position: "absolute", top: "0", right: "0", minWidth: "15px", height: "15px", padding: "0 3px", background: "var(--accent-orange)", color: "#fff", borderRadius: "8px", fontSize: "0.6rem", fontWeight: 700, lineHeight: "15px", textAlign: "center" }}
                  >
                    {bellCount > 99 ? "99+" : bellCount}
                  </span>
                )}
              </button>

              {notificationsOpen && (
                <div className="header-notification-popover">
                  <NotificationsPopover
                    items={activeNotifications}
                    count={bellCount}
                    onViewAll={canAccessTab("mrmf-governance") ? () => { requestGovernanceTab("Notifications"); setActiveTab("mrmf-governance"); setNotificationsOpen(false); } : undefined}
                    onSelect={(picked) => {
                      const alert = activeNotifications.find((candidate) => candidate.id === picked.id);
                      if (!alert) return;
                      if (alert.targetTab && canAccessTab(alert.targetTab)) {
                        // The governance item's own screen: read when MRMF Governance mounts or, if showing, at once.
                        if (alert.governanceTab) requestGovernanceTab(alert.governanceTab);
                        setActiveTab(alert.targetTab);
                        setNotificationsOpen(false);
                        return;
                      }
                      setDrilldownItem({
                        name: alert.title,
                        type: "alert",
                        desc: `${alert.desc} (Captured ${alert.time})`,
                        details: connectionMode === "live"
                          ? "Reported by the authenticated live control-center endpoint."
                          : `Incident ID: inc-00${alert.id}\nStatus: Enforced\nTrace: trace_${Math.random().toString(36).substr(2, 9)}`
                      });
                      setNotificationsOpen(false);
                    }}
                  />
                </div>
              )}
            </div>

            {/* Warden toggle */}
            <button
              type="button"
              className="header-icon-btn"
              data-on={assistantOpen}
              aria-pressed={assistantOpen}
              onClick={() => setAssistantOpen(!assistantOpen)}
              title="Toggle Federis Warden"
            >
              <Icon name="bot" />
            </button>
          </div>
        </header>

        {/* Content Workbench Area */}
        <main className="content" aria-label="Main work area">
          {connectionMode === "live" && canReadControlCenter(activeRole) && controlCenterError && (
            <div style={{
              padding: "10px 24px",
              background: "rgba(249, 115, 22, 0.1)",
              border: "1px solid rgba(249, 115, 22, 0.25)",
              color: "var(--accent-orange)",
              fontSize: "0.82rem",
              fontWeight: 600,
              marginBottom: "16px",
              borderRadius: "8px"
            }}>
              API connection error: {controlCenterError}
            </div>
          )}
          {liveApiIncompleteTab && <LiveApiRequiredNotice tabId={activeTab} />}
          {activeTab === "dashboard" && (
            connectionMode === "live" ? (
              <PlatformDashboardPage
                snapshot={controlCenter}
                error={controlCenterError}
                canRead={canReadControlCenter(activeRole)}
                onOpenAssistant={() => setAssistantOpen(true)}
              />
            ) : (
              <RoleDashboard
                key={`${activeDemoDataset}-${demoReloadNonce}-dashboard`}
                // The demo dashboard has no committee or validator view; both
                // read the governance posture the compliance view shows.
                role={activeRole === "rmcb-admin" || activeRole === "model-validator" ? "compliance" : activeRole}
                liveMode={false}
                activeTenant={activeTenant}
                activeWorkspace={activeWorkspace}
                onNavigate={(tabId, roleId) => {
                  if (roleId && roleId !== activeRole) {
                    setDrilldownItem({
                      name: "Navigation blocked",
                      type: "authorization",
                      desc: `This ${roleLabels[activeRole]} session cannot open ${roleLabels[roleId]} panels. Sign in with an authorized account to access that console.`
                    });
                    setActiveTab("dashboard");
                    return;
                  }
                  setActiveTab(canAccessTab(tabId) ? tabId : "dashboard");
                }}
              />
            )
          )}

          {activeTab === "settings" && activeRole === "platform-admin" && (
            <SettingsPage onRefreshData={loadControlCenter} />
          )}

          {canRenderActiveTab && isEnterpriseFeature(activeTab) && (
            <EnterpriseFeaturePage tabId={activeTab} onBack={() => setActiveTab("dashboard")} />
          )}
          {canRenderActiveTab && activeTab === "model-catalog" && (
            <ModelCatalogPage
              key={`${activeDemoDataset}-${demoReloadNonce}-model-catalog`}
              activeTenant={activeTenant}
              activeWorkspace={activeWorkspace}
              actorId={authSession.userId ?? undefined}
              onNavigate={(tabId) => setActiveTab(canAccessTab(tabId) ? tabId : "dashboard")}
            />
          )}

          {canRenderActiveTab && (activeTab === "sovereignty-hub" ||
            activeTab === "api-keys" ||
            activeTab === "promptops" ||
            activeTab === "agent-studio" ||
            activeTab === "release-management") && (
            <ConfigPages
              key={`${activeDemoDataset}-${demoReloadNonce}-${activeTab}`}
              view={activeTab as any}
              activeTenant={activeTenant}
              activeWorkspace={activeWorkspace}
              actorId={authSession.userId ?? undefined}
              onNavigate={(tabId) => setActiveTab(canAccessTab(tabId) ? tabId : "dashboard")}
            />
          )}

          {canRenderActiveTab && activeTab === "access-iam" && (
            <AccessIamPage
              key={`${activeDemoDataset}-${demoReloadNonce}-access-iam`}
              activeTenant={activeTenant}
              actorId={authSession.userId ?? undefined}
              onWorkspaceMembershipChanged={() => void refreshWorkspaceContext()}
            />
          )}

          {canRenderActiveTab && activeTab === "system-status" && (
            <SystemStatusPage key={`${activeDemoDataset}-${demoReloadNonce}-system-status`} />
          )}

          {canRenderActiveTab && activeTab === "embedding-providers" && (
            <EmbeddingProvidersPage key={`${activeDemoDataset}-${demoReloadNonce}-embedding-providers`} />
          )}

          {canRenderActiveTab && activeTab === "guardrails-rules" && (
            <GuardrailsRulesPage key={`${activeDemoDataset}-${demoReloadNonce}-guardrails-rules`} />
          )}

          {canRenderActiveTab && activeTab === "tenant-isolation" && (
            <TenantIsolationPage key={`${activeDemoDataset}-${demoReloadNonce}-tenant-isolation`} />
          )}

          {canRenderActiveTab && activeTab === "sovereignty-enforcement" && (
            <SovereigntyEnforcementPage
              key={`${activeDemoDataset}-${demoReloadNonce}-sovereignty-enforcement`}
              onNavigate={(tabId) => setActiveTab(canAccessTab(tabId) ? tabId : "dashboard")}
              canOpen={canAccessTab}
            />
          )}

          {canRenderActiveTab && activeTab === "llm-providers" && (
            <LlmProvidersPage
              key={`${activeDemoDataset}-${demoReloadNonce}-llm-providers`}
              actorId={authSession.userId ?? undefined}
              onNavigate={(tabId) => setActiveTab(canAccessTab(tabId) ? tabId : "dashboard")}
            />
          )}

          {/* "forensics" was a second copy of the Audit Log; it opens the Audit Log. */}
          {canRenderActiveTab && (activeTab === "audit-ledger" || activeTab === "forensics" || activeTab === "cio-console") && (
            <AuditLogPage
              key={`${activeDemoDataset}-${demoReloadNonce}-${activeTab}`}
              view={activeTab === "cio-console" ? "cio-console" : "audit-ledger"}
              activeTenant={activeTenant}
              activeWorkspace={activeWorkspace}
            />
          )}

          {canRenderActiveTab && (activeTab === "policies" || activeTab === "guardrails") && (
            <PoliciesPage
              key={`${activeDemoDataset}-${demoReloadNonce}-${activeTab}`}
              view={activeTab}
              activeTenant={activeTenant}
              actorId={authSession.userId ?? undefined}
              onNavigate={(tabId) => setActiveTab(canAccessTab(tabId) ? tabId : "dashboard")}
            />
          )}

          {canRenderActiveTab && activeTab === "ingestion" && (
            <IngestionPage
              key={`${activeDemoDataset}-${demoReloadNonce}-ingestion`}
              activeTenant={activeTenant}
              activeWorkspace={activeWorkspace}
              actorId={authSession.userId ?? undefined}
            />
          )}

          {canRenderActiveTab && activeTab === "token-usage-analytics" && (
            <TokenUsageAnalyticsPage key={`${activeDemoDataset}-${demoReloadNonce}-token-usage-analytics`} />
          )}

          {canRenderActiveTab && activeTab === "opa-debugger" && (
            <OpaRegoDebuggerPage key={`${activeDemoDataset}-${demoReloadNonce}-opa-debugger`} />
          )}

          {canRenderActiveTab && activeTab === "policy-simulation" && (
            <PolicySimulationPage key={`${activeDemoDataset}-${demoReloadNonce}-policy-simulation`} />
          )}

        </main>
      </div>

      {/* Mobile Assistant Backdrop Overlay */}
      {assistantOpen && (
        <div 
          className="assistant-backdrop" 
          onClick={() => setAssistantOpen(false)}
        />
      )}

      <AssistantPanel
        isOpen={assistantOpen}
        onClose={() => setAssistantOpen(false)}
        userId={authSession.userId ?? undefined}
        bearerToken={authSession.accessToken ?? undefined}
        activeTenant={activeTenant}
        activeRole={activeRole}
        controlCenter={controlCenter}
        pages={visibleNavGroups.flatMap((group) => group.items.map(({ id, label, hint }) => ({ id, label, hint })))}
        onNavigate={(pageId) => { setActiveTab(pageId); setAssistantOpen(false); }}
      />

      {/* -------------------- PROFILE AND NOTICE DIALOGS -------------------- */}
      {profileOpen && (
        <ProfileModal
          profile={{
            userName: authSession.displayName ?? authSession.userId ?? "Guest Session",
            userId: authSession.userId,
            roleLabel: roleLabels[activeRole],
            tenant: activeTenantName ?? activeTenant,
            workspace: activeWorkspace,
            workloadIdentityVerified: Boolean(controlCenter?.integrations.serviceTrustReady)
          }}
          onClose={() => setProfileOpen(false)}
        />
      )}
      {drilldownItem && <InspectorModal item={drilldownItem} onClose={() => setDrilldownItem(null)} />}
    </div>
  );
};
