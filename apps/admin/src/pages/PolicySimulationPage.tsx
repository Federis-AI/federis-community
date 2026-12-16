/* eslint-disable */
import React, { useState, useRef } from "react";
import { isLiveMode, getConfiguredApiBaseUrl } from "../lib/api.js";

const glassCard: React.CSSProperties = {
  background: "rgba(22, 28, 45, 0.6)",
  backdropFilter: "blur(12px)",
  border: "1px solid var(--glass-border)",
  borderRadius: "12px",
  padding: "20px",
};

type SimOutcome = "ALLOW" | "DENY" | "ALLOW_WITH_CONSTRAINTS";

interface RequestContext {
  userId?: string;
  role?: string;
  clearance?: string;
  targetRegion?: string;
  requestedClassification?: string;
  requestedModel?: string;
  tenantId?: string;
  department?: string;
  [key: string]: unknown;
}

interface SimResultItem {
  index: number;
  outcome: SimOutcome;
  reasons: string[];
  appliedPolicies: string[];
  constraints?: string[];
  context: RequestContext;
}

interface SimSummary {
  total: number;
  allowed: number;
  denied: number;
  constrained: number;
}

const SAMPLE_CONTEXTS: RequestContext[] = [
  {
    userId: "user-001",
    role: "ANALYST_L2",
    clearance: "SECRET",
    targetRegion: "IN",
    requestedClassification: "SECRET",
    requestedModel: "mission-intelligence-rag-v2",
    tenantId: "tenant-army",
    department: "Air Sovereignty",
    _label: "Clearance test — SECRET analyst accessing SECRET resource",
  },
  {
    userId: "user-002",
    role: "ANALYST_L1",
    clearance: "CONFIDENTIAL",
    targetRegion: "US",
    requestedClassification: "SECRET",
    requestedModel: "mission-intelligence-rag-v2",
    tenantId: "tenant-army",
    department: "Western Command",
    _label: "Cross-region test — IN-tenant request targeting US region",
  },
  {
    userId: "user-003",
    role: "DATA_ENGINEER",
    clearance: "UNCLASSIFIED",
    targetRegion: "IN",
    requestedClassification: "UNCLASSIFIED",
    requestedModel: "federis-secure-ops-v4",
    tenantId: "tenant-banking",
    department: "Risk Analytics",
    _label: "Tenant isolation test — banking tenant with army model",
  },
  {
    userId: "user-004",
    role: "ANALYST_L3",
    clearance: "TOP_SECRET",
    targetRegion: "IN",
    requestedClassification: "SECRET",
    requestedModel: "restricted-model-x1",
    tenantId: "tenant-army",
    department: "Intelligence",
    _label: "Model access test — model not in allowedModels list",
  },
  {
    userId: "user-005",
    role: "POLICY_ADMIN",
    clearance: "TOP_SECRET",
    targetRegion: "IN",
    requestedClassification: "TOP_SECRET",
    requestedModel: "mission-intelligence-rag-v2",
    tenantId: "tenant-army",
    department: "Defense Ops HQ",
    _label: "POLICY_ADMIN override test — elevated role bypass check",
  },
];

// Deterministic mock simulation — used in simulation mode
function simulateMockResult(ctx: RequestContext, index: number): SimResultItem {
  const reasons: string[] = [];
  const appliedPolicies: string[] = ["pol-sovereign-admission", "pol-clearance-check"];
  const constraints: string[] = [];

  let outcome: SimOutcome = "ALLOW";

  // Cross-region check
  if (ctx.targetRegion && ctx.targetRegion !== "IN" && ctx.tenantId?.includes("army")) {
    outcome = "DENY";
    reasons.push("Cross-region access denied: army tenant restricted to IN region.");
    appliedPolicies.push("pol-data-residency");
  }

  // Clearance ceiling check
  const clearanceLevels: Record<string, number> = {
    UNCLASSIFIED: 0,
    CONFIDENTIAL: 1,
    SECRET: 2,
    TOP_SECRET: 3,
  };
  const userLevel = clearanceLevels[ctx.clearance ?? "UNCLASSIFIED"] ?? 0;
  const reqLevel = clearanceLevels[ctx.requestedClassification ?? "UNCLASSIFIED"] ?? 0;

  if (reqLevel > userLevel && ctx.role !== "POLICY_ADMIN") {
    outcome = "DENY";
    reasons.push(
      `Clearance ceiling exceeded: user clearance ${ctx.clearance} cannot access ${ctx.requestedClassification} resource.`
    );
    appliedPolicies.push("pol-clearance-ceiling");
  }

  // Tenant isolation check
  if (ctx.tenantId === "tenant-banking" && ctx.requestedModel?.includes("mission-intelligence")) {
    outcome = "DENY";
    reasons.push("Tenant isolation violation: banking tenant cannot access army models.");
    appliedPolicies.push("pol-tenant-isolation");
  }

  // Model access check
  const allowedModels = ["mission-intelligence-rag-v2", "federis-secure-ops-v4", "civic-response-triage-v1"];
  if (ctx.requestedModel && !allowedModels.includes(ctx.requestedModel) && ctx.role !== "POLICY_ADMIN") {
    outcome = "DENY";
    reasons.push(`Model ${ctx.requestedModel} is not in the approved model catalog.`);
    appliedPolicies.push("pol-model-access");
  }

  // POLICY_ADMIN override
  if (ctx.role === "POLICY_ADMIN" && outcome === "DENY") {
    outcome = "ALLOW_WITH_CONSTRAINTS";
    reasons.push("POLICY_ADMIN override applied — access granted with elevated monitoring.");
    constraints.push("Audit logging mandatory.", "Session duration limited to 60 minutes.", "Requires post-session review.");
    appliedPolicies.push("pol-admin-override");
  }

  if (outcome === "ALLOW") {
    reasons.push("All policy checks passed. Access permitted.");
  }

  // Add data residency constraint for allowed IN-region requests
  if (outcome === "ALLOW" && ctx.targetRegion === "IN") {
    outcome = "ALLOW_WITH_CONSTRAINTS";
    reasons.push("Access allowed with data residency constraints enforced.");
    constraints.push("Data must not leave IN region.", "mTLS required on all hops.", "Audit trail must be retained 365 days.");
    appliedPolicies.push("pol-data-residency-constraint");
  }

  return {
    index,
    outcome,
    reasons,
    appliedPolicies: Array.from(new Set(appliedPolicies)),
    ...(constraints.length > 0 ? { constraints } : {}),
    context: ctx,
  };
}

const OUTCOME_COLORS: Record<SimOutcome, string> = {
  ALLOW: "#22c55e",
  DENY: "var(--accent-rose)",
  ALLOW_WITH_CONSTRAINTS: "var(--accent-orange)",
};

const OUTCOME_BG: Record<SimOutcome, string> = {
  ALLOW: "rgba(34,197,94,0.12)",
  DENY: "rgba(239,68,68,0.12)",
  ALLOW_WITH_CONSTRAINTS: "rgba(249,115,22,0.12)",
};

export function PolicySimulationPage() {
  const [jsonInput, setJsonInput] = useState("");
  const [parseError, setParseError] = useState<string | null>(null);
  const [contexts, setContexts] = useState<RequestContext[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [results, setResults] = useState<SimResultItem[] | null>(null);
  const [summary, setSummary] = useState<SimSummary | null>(null);
  const [filter, setFilter] = useState<"ALL" | SimOutcome>("ALL");
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const parseInput = (raw: string): RequestContext[] | null => {
    try {
      const parsed = JSON.parse(raw.trim());
      if (!Array.isArray(parsed)) {
        setParseError("Input must be a JSON array of RequestContext objects.");
        return null;
      }
      if (parsed.length > 1000) {
        setParseError("Maximum 1000 contexts allowed per simulation run.");
        return null;
      }
      setParseError(null);
      return parsed as RequestContext[];
    } catch (err: unknown) {
      setParseError(`JSON parse error: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const handleTextareaChange = (value: string) => {
    setJsonInput(value);
    setResults(null);
    setSummary(null);
    if (!value.trim()) {
      setContexts([]);
      setParseError(null);
      return;
    }
    const parsed = parseInput(value);
    if (parsed) {
      setContexts(parsed);
    } else {
      setContexts([]);
    }
  };

  const handleLoadSample = () => {
    const json = JSON.stringify(SAMPLE_CONTEXTS, null, 2);
    setJsonInput(json);
    setContexts(SAMPLE_CONTEXTS);
    setParseError(null);
    setResults(null);
    setSummary(null);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = ev.target?.result as string;
      setJsonInput(text);
      const parsed = parseInput(text);
      if (parsed) {
        setContexts(parsed);
      } else {
        setContexts([]);
      }
      setResults(null);
      setSummary(null);
    };
    reader.readAsText(file);
    // Reset so same file can be re-uploaded
    e.target.value = "";
  };

  const handleRunSimulation = async () => {
    if (contexts.length === 0) return;
    setIsRunning(true);
    setRunError(null);
    setResults(null);
    setSummary(null);

    try {
      let items: SimResultItem[];

      if (isLiveMode()) {
        const baseUrl = getConfiguredApiBaseUrl();
        const token =
          (typeof window !== "undefined" &&
            (localStorage.getItem("federis.admin.custom_bearer_token") ||
              (() => {
                try {
                  const raw = sessionStorage.getItem("federis.admin.auth.session");
                  if (raw) {
                    const s = JSON.parse(raw) as { accessToken?: string; expiresAt?: number };
                    if (s.accessToken && (!s.expiresAt || s.expiresAt > Date.now())) return s.accessToken;
                  }
                } catch {
                  // ignore
                }
                return null;
              })())) ||
          undefined;

        const resp = await fetch(`${baseUrl}/api/admin/policy/simulate`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ contexts }),
        });

        if (!resp.ok) {
          const body = (await resp.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Simulation request failed with status ${resp.status}`);
        }

        const data = (await resp.json()) as { results: SimResultItem[] };
        items = data.results;
      } else {
        // Simulate in-browser using deterministic mock logic
        await new Promise((resolve) => setTimeout(resolve, 600));
        items = contexts.map((ctx, i) => simulateMockResult(ctx, i));
      }

      const newSummary: SimSummary = {
        total: items.length,
        allowed: items.filter((r) => r.outcome === "ALLOW").length,
        denied: items.filter((r) => r.outcome === "DENY").length,
        constrained: items.filter((r) => r.outcome === "ALLOW_WITH_CONSTRAINTS").length,
      };
      setResults(items);
      setSummary(newSummary);
      setFilter("ALL");
    } catch (err: unknown) {
      setRunError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsRunning(false);
    }
  };

  const handleExportCsv = () => {
    if (!results) return;
    const header = ["Index", "Outcome", "Reasons", "Applied Policies", "Constraints", "Context (JSON)"];
    const rows = results.map((r) => [
      String(r.index + 1),
      r.outcome,
      r.reasons.join("; "),
      r.appliedPolicies.join("; "),
      (r.constraints ?? []).join("; "),
      JSON.stringify(r.context),
    ]);
    const csv = [header, ...rows]
      .map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `policy-simulation-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const filteredResults = results
    ? results.filter((r) => filter === "ALL" || r.outcome === filter)
    : [];

  return (
    <div style={{ padding: "32px", maxWidth: "1400px", margin: "0 auto" }}>
      {/* Header */}
      <div style={{ marginBottom: "28px" }}>
        <h1 style={{ color: "var(--text-primary)", fontSize: "28px", fontWeight: 700, margin: 0 }}>
          Policy Simulation
        </h1>
        <p style={{ color: "var(--text-secondary)", marginTop: "8px", fontSize: "14px", maxWidth: "740px" }}>
          Paste or upload up to 1000 historical request contexts and simulate them against the current active
          policy set. Results show per-context outcomes, applied policies, and constraint details.
        </p>
      </div>

      {/* Input Section */}
      <div style={{ ...glassCard, marginBottom: "24px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px", flexWrap: "wrap", gap: "8px" }}>
          <h2 style={{ color: "var(--text-primary)", fontSize: "16px", fontWeight: 600, margin: 0 }}>
            Request Contexts
          </h2>
          <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
            {contexts.length > 0 && (
              <span style={{ fontSize: "12px", color: "var(--accent-cyan)", fontWeight: 600, padding: "4px 10px", background: "rgba(6,182,212,0.1)", borderRadius: "6px", border: "1px solid rgba(6,182,212,0.25)" }}>
                {contexts.length} context{contexts.length !== 1 ? "s" : ""} loaded
              </span>
            )}
            <button
              type="button"
              onClick={handleLoadSample}
              style={{
                background: "rgba(255,255,255,0.07)",
                border: "1px solid var(--glass-border)",
                borderRadius: "6px",
                padding: "6px 14px",
                color: "var(--text-secondary)",
                fontSize: "12px",
                cursor: "pointer",
              }}
            >
              Load sample (5 contexts)
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              style={{
                background: "rgba(255,255,255,0.07)",
                border: "1px solid var(--glass-border)",
                borderRadius: "6px",
                padding: "6px 14px",
                color: "var(--text-secondary)",
                fontSize: "12px",
                cursor: "pointer",
              }}
            >
              Upload .json file
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: "none" }}
              onChange={handleFileUpload}
            />
          </div>
        </div>

        <textarea
          value={jsonInput}
          onChange={(e) => handleTextareaChange(e.target.value)}
          placeholder={'Paste a JSON array of RequestContext objects here, e.g.:\n[\n  {\n    "userId": "user-001",\n    "role": "ANALYST_L2",\n    "clearance": "SECRET",\n    "targetRegion": "IN",\n    "requestedClassification": "SECRET",\n    "requestedModel": "mission-intelligence-rag-v2"\n  }\n]'}
          style={{
            width: "100%",
            minHeight: "180px",
            padding: "14px",
            background: "var(--surface-nested)",
            border: `1px solid ${parseError ? "var(--accent-rose)" : "var(--glass-border)"}`,
            borderRadius: "8px",
            color: "var(--text-primary)",
            fontSize: "13px",
            lineHeight: 1.6,
            resize: "vertical",
            fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
            boxSizing: "border-box",
          }}
        />

        {parseError && (
          <div style={{ marginTop: "8px", padding: "8px 12px", borderRadius: "6px", background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.3)", color: "var(--accent-rose)", fontSize: "12px" }}>
            {parseError}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "14px" }}>
          <button
            type="button"
            onClick={handleRunSimulation}
            disabled={contexts.length === 0 || isRunning || !!parseError}
            style={{
              background: contexts.length > 0 && !isRunning && !parseError ? "var(--accent-indigo)" : "rgba(99,102,241,0.3)",
              color: "#fff",
              border: "none",
              borderRadius: "8px",
              padding: "10px 28px",
              fontWeight: 600,
              fontSize: "14px",
              cursor: contexts.length > 0 && !isRunning && !parseError ? "pointer" : "not-allowed",
              opacity: contexts.length > 0 && !isRunning && !parseError ? 1 : 0.6,
              transition: "opacity 0.15s",
            }}
          >
            {isRunning ? "Running simulation..." : `Run Simulation${contexts.length > 0 ? ` (${contexts.length})` : ""}`}
          </button>
        </div>

        {runError && (
          <div style={{ marginTop: "12px", padding: "10px 14px", borderRadius: "6px", background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.3)", color: "var(--accent-rose)", fontSize: "13px" }}>
            Simulation failed: {runError}
          </div>
        )}
      </div>

      {/* Results Section */}
      {summary && results && (
        <>
          {/* Summary Bar */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "16px", marginBottom: "20px" }}>
            {[
              { label: "Total Contexts", value: summary.total, color: "var(--accent-cyan)", sub: "simulated" },
              { label: "Allowed", value: summary.allowed, color: "#22c55e", sub: "ALLOW" },
              { label: "Denied", value: summary.denied, color: "var(--accent-rose)", sub: "DENY" },
              { label: "Constrained", value: summary.constrained, color: "var(--accent-orange)", sub: "ALLOW_WITH_CONSTRAINTS" },
            ].map((card) => (
              <div key={card.label} style={glassCard}>
                <div style={{ color: "var(--text-muted)", fontSize: "11px", textTransform: "uppercase", marginBottom: "6px" }}>{card.label}</div>
                <div style={{ color: card.color, fontSize: "28px", fontWeight: 700 }}>{card.value}</div>
                <div style={{ color: "var(--text-muted)", fontSize: "10px", marginTop: "2px" }}>{card.sub}</div>
              </div>
            ))}
          </div>

          {/* Results Table */}
          <div style={glassCard}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px", flexWrap: "wrap", gap: "10px" }}>
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {(["ALL", "ALLOW", "DENY", "ALLOW_WITH_CONSTRAINTS"] as const).map((f) => {
                  const count =
                    f === "ALL"
                      ? results.length
                      : f === "ALLOW"
                      ? summary.allowed
                      : f === "DENY"
                      ? summary.denied
                      : summary.constrained;
                  return (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setFilter(f)}
                      style={{
                        padding: "5px 12px",
                        borderRadius: "6px",
                        border: "1px solid var(--glass-border)",
                        background: filter === f ? (f === "ALL" ? "var(--accent-indigo)" : OUTCOME_BG[f as SimOutcome] ?? "var(--accent-indigo)") : "rgba(0,0,0,0.2)",
                        color: filter === f ? (f === "ALL" ? "#fff" : OUTCOME_COLORS[f as SimOutcome] ?? "#fff") : "var(--text-secondary)",
                        fontSize: "12px",
                        cursor: "pointer",
                        fontWeight: filter === f ? 700 : 400,
                      }}
                    >
                      {f === "ALL" ? "All" : f === "ALLOW_WITH_CONSTRAINTS" ? "Constrained" : f.charAt(0) + f.slice(1).toLowerCase()} ({count})
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={handleExportCsv}
                style={{
                  background: "rgba(255,255,255,0.07)",
                  border: "1px solid var(--glass-border)",
                  borderRadius: "6px",
                  padding: "6px 14px",
                  color: "var(--text-secondary)",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                Export CSV
              </button>
            </div>

            {filteredResults.length === 0 ? (
              <div style={{ textAlign: "center", padding: "32px", color: "var(--text-muted)", fontSize: "13px" }}>
                No results match the selected filter.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                {/* Table header */}
                <div style={{ display: "grid", gridTemplateColumns: "60px 200px 1fr 1fr", gap: "12px", padding: "8px 12px", borderBottom: "1px solid var(--glass-border)", fontSize: "11px", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: 600 }}>
                  <span>#</span>
                  <span>Outcome</span>
                  <span>Reasons</span>
                  <span>Applied Policies</span>
                </div>

                {filteredResults.map((r) => {
                  const isExpanded = expandedIndex === r.index;
                  return (
                    <div
                      key={r.index}
                      style={{
                        background: "var(--surface-nested)",
                        borderRadius: "8px",
                        border: `1px solid ${isExpanded ? OUTCOME_COLORS[r.outcome] + "40" : "var(--glass-border)"}`,
                        overflow: "hidden",
                        transition: "border-color 0.15s",
                      }}
                    >
                      {/* Row */}
                      <button
                        type="button"
                        onClick={() => setExpandedIndex(isExpanded ? null : r.index)}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "60px 200px 1fr 1fr",
                          gap: "12px",
                          padding: "10px 12px",
                          width: "100%",
                          background: "none",
                          border: "none",
                          cursor: "pointer",
                          textAlign: "left",
                          alignItems: "start",
                        }}
                      >
                        <span style={{ color: "var(--text-muted)", fontSize: "12px" }}>{r.index + 1}</span>
                        <span
                          style={{
                            display: "inline-block",
                            padding: "3px 8px",
                            borderRadius: "4px",
                            fontSize: "11px",
                            fontWeight: 700,
                            background: OUTCOME_BG[r.outcome],
                            color: OUTCOME_COLORS[r.outcome],
                          }}
                        >
                          {r.outcome === "ALLOW_WITH_CONSTRAINTS" ? "CONSTRAINED" : r.outcome}
                        </span>
                        <span style={{ color: "var(--text-secondary)", fontSize: "12px", lineHeight: 1.5 }}>
                          {r.reasons[0]}
                          {r.reasons.length > 1 && (
                            <span style={{ color: "var(--text-muted)", marginLeft: "4px" }}>+{r.reasons.length - 1} more</span>
                          )}
                        </span>
                        <span style={{ color: "var(--text-muted)", fontSize: "11px", lineHeight: 1.5 }}>
                          {r.appliedPolicies.slice(0, 2).join(", ")}
                          {r.appliedPolicies.length > 2 && ` +${r.appliedPolicies.length - 2}`}
                        </span>
                      </button>

                      {/* Expanded detail */}
                      {isExpanded && (
                        <div style={{ padding: "12px 16px", borderTop: "1px solid var(--glass-border)", background: "var(--surface-nested)", display: "flex", flexDirection: "column", gap: "14px" }}>
                          {/* All reasons */}
                          <div>
                            <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--accent-cyan)", textTransform: "uppercase", marginBottom: "6px" }}>Reasons</div>
                            <ul style={{ margin: 0, paddingLeft: "18px", display: "flex", flexDirection: "column", gap: "4px" }}>
                              {r.reasons.map((reason, i) => (
                                <li key={i} style={{ fontSize: "12px", color: "var(--text-secondary)", lineHeight: 1.5 }}>{reason}</li>
                              ))}
                            </ul>
                          </div>

                          {/* Applied policies */}
                          <div>
                            <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--accent-cyan)", textTransform: "uppercase", marginBottom: "6px" }}>Applied Policies</div>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                              {r.appliedPolicies.map((p) => (
                                <span key={p} style={{ padding: "2px 8px", borderRadius: "4px", background: "rgba(99,102,241,0.15)", color: "var(--accent-indigo)", fontSize: "11px", fontWeight: 600 }}>{p}</span>
                              ))}
                            </div>
                          </div>

                          {/* Constraints */}
                          {r.constraints && r.constraints.length > 0 && (
                            <div>
                              <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--accent-orange)", textTransform: "uppercase", marginBottom: "6px" }}>Constraints</div>
                              <ul style={{ margin: 0, paddingLeft: "18px", display: "flex", flexDirection: "column", gap: "4px" }}>
                                {r.constraints.map((c, i) => (
                                  <li key={i} style={{ fontSize: "12px", color: "var(--accent-orange)", lineHeight: 1.5 }}>{c}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {/* Context preview */}
                          <div>
                            <div style={{ fontSize: "11px", fontWeight: 600, color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "6px" }}>Request Context</div>
                            <pre style={{
                              background: "var(--surface-nested)",
                              borderRadius: "6px",
                              padding: "10px 14px",
                              fontSize: "11px",
                              color: "var(--text-secondary)",
                              overflowX: "auto",
                              margin: 0,
                              maxHeight: "140px",
                              lineHeight: 1.6,
                              fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
                              whiteSpace: "pre-wrap",
                            }}>
                              {JSON.stringify(r.context, null, 2)}
                            </pre>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
