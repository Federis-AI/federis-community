import React, { useState } from "react";
import {
  Play,
  Code2,
  FileCode,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  ChevronDown,
  Info,
  RotateCcw,
} from "lucide-react";

// ── Shared style tokens (mirrors OpaBundleSyncPage) ──────────────────────────

const glassCard: React.CSSProperties = {
  background: "rgba(22, 28, 45, 0.6)",
  backdropFilter: "blur(12px)",
  border: "1px solid var(--glass-border)",
  borderRadius: "12px",
  padding: "24px",
};

const buttonPrimary: React.CSSProperties = {
  padding: "8px 18px",
  borderRadius: "8px",
  border: "none",
  background: "var(--accent-cyan)",
  color: "#fff",
  fontSize: "13px",
  fontWeight: 600,
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  gap: "6px",
  transition: "all 0.2s ease",
};

const buttonSecondary: React.CSSProperties = {
  padding: "7px 14px",
  borderRadius: "8px",
  border: "1px solid var(--glass-border)",
  background: "transparent",
  color: "var(--text-secondary)",
  fontSize: "12px",
  fontWeight: 500,
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  gap: "5px",
  transition: "all 0.2s ease",
};

const monoEditor: React.CSSProperties = {
  width: "100%",
  background: "var(--surface-nested)",
  border: "1px solid var(--glass-border)",
  borderRadius: "8px",
  padding: "14px",
  color: "var(--text-primary)",
  fontFamily: "var(--font-family-mono, 'JetBrains Mono', 'Fira Code', 'Consolas', monospace)",
  fontSize: "12.5px",
  lineHeight: "1.6",
  resize: "vertical",
  outline: "none",
  boxSizing: "border-box",
};

// ── Template definitions ─────────────────────────────────────────────────────

interface RegoTemplate {
  id: string;
  label: string;
  description: string;
  rego: string;
  input: string;
}

const TEMPLATES: RegoTemplate[] = [
  {
    id: "clearance-check",
    label: "Clearance Check",
    description: "Verifies that the requesting user's clearance level meets the document's classification requirement.",
    rego: `package federis.clearance

import future.keywords.if

default allow := false

allow if {
  input.user.clearance_level >= input.document.classification_level
}

deny[msg] if {
  not allow
  msg := sprintf(
    "Access denied: user clearance %d is insufficient for classification level %d",
    [input.user.clearance_level, input.document.classification_level]
  )
}
`,
    input: JSON.stringify({
      user: {
        id: "user-analyst-01",
        role: "ANALYST_L2",
        clearance_level: 3
      },
      document: {
        id: "doc-secret-42",
        title: "Border Incident Report Q2",
        classification_level: 3
      }
    }, null, 2),
  },
  {
    id: "tenant-isolation",
    label: "Tenant Isolation",
    description: "Ensures a request only accesses data belonging to the caller's own tenant.",
    rego: `package federis.tenant_isolation

import future.keywords.if

default allow := false

allow if {
  input.caller.tenant_id == input.resource.tenant_id
}

deny[msg] if {
  not allow
  msg := sprintf(
    "Tenant isolation violation: caller tenant '%s' cannot access resource owned by tenant '%s'",
    [input.caller.tenant_id, input.resource.tenant_id]
  )
}
`,
    input: JSON.stringify({
      caller: {
        user_id: "usr-bankops-7",
        tenant_id: "tenant-bank-hq"
      },
      resource: {
        resource_id: "dataset-aml-001",
        resource_type: "DATA_DOMAIN",
        tenant_id: "tenant-bank-hq"
      }
    }, null, 2),
  },
  {
    id: "model-access",
    label: "Model Access",
    description: "Checks whether the user's role permits inference against the requested model.",
    rego: `package federis.model_access

import future.keywords.if
import future.keywords.in

default allow := false

# Role → allowed model tier map (extend as required)
allowed_tiers := {
  "ANALYST_L1": {"tier-1"},
  "ANALYST_L2": {"tier-1", "tier-2"},
  "PLATFORM_ADMIN": {"tier-1", "tier-2", "tier-3"},
}

allow if {
  tiers := allowed_tiers[input.user.role]
  input.model.tier in tiers
}

deny[msg] if {
  not allow
  msg := sprintf(
    "Model access denied: role '%s' is not permitted to use model tier '%s'",
    [input.user.role, input.model.tier]
  )
}
`,
    input: JSON.stringify({
      user: {
        id: "usr-dev-03",
        role: "ANALYST_L2"
      },
      model: {
        id: "federis-secure-ops-v4",
        tier: "tier-2"
      }
    }, null, 2),
  },
];

// ── Result types ─────────────────────────────────────────────────────────────

type DecisionOutcome = "ALLOW" | "DENY" | "ALLOW_WITH_CONSTRAINTS" | "ERROR";

interface EvalResult {
  outcome: DecisionOutcome;
  reasons: string[];
  appliedRuleIds: string[];
  rawResult: Record<string, unknown> | null;
  durationMs: number;
  evaluatedAt: string;
}

// ── OPA evaluation helpers ────────────────────────────────────────────────────

/**
 * Attempt a live evaluation via POST /api/admin/policy/simulate.
 * Falls back to client-side mock evaluation when the backend is unavailable
 * (demo / simulation mode).
 */
async function evaluateRego(rego: string, inputJson: string): Promise<EvalResult> {
  const t0 = Date.now();

  // Parse input first so we can fail fast on bad JSON before hitting the network.
  let parsedInput: unknown;
  try {
    parsedInput = JSON.parse(inputJson);
  } catch (e) {
    throw new Error(`Invalid input JSON: ${(e as Error).message}`);
  }

  try {
    const res = await fetch("/api/admin/policy/simulate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rego, input: parsedInput }),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        outcome?: DecisionOutcome;
        reasons?: string[];
        appliedRuleIds?: string[];
        result?: Record<string, unknown>;
        durationMs?: number;
      };
      return {
        outcome: data.outcome ?? "ALLOW",
        reasons: data.reasons ?? [],
        appliedRuleIds: data.appliedRuleIds ?? [],
        rawResult: data.result ?? null,
        durationMs: data.durationMs ?? Date.now() - t0,
        evaluatedAt: new Date().toISOString(),
      };
    }
  } catch {
    // Network error — fall through to mock evaluation.
  }

  // ── Mock / demo evaluation ─────────────────────────────────────────────────
  // Perform a best-effort client-side interpretation for common patterns so the
  // debugger is useful even without a connected OPA backend.
  return mockEvaluate(rego, parsedInput, t0);
}

function mockEvaluate(rego: string, input: unknown, t0: number): EvalResult {
  const regoLower = rego.toLowerCase();

  // Collect "deny" messages from the Rego source (patterns like: msg := sprintf(...))
  const appliedRuleIds: string[] = [];
  const packageMatch = rego.match(/^package\s+([\w.]+)/m);
  if (packageMatch) appliedRuleIds.push(packageMatch[1]!);

  // Heuristic: look for `default allow := false` / `default allow = false`
  const hasDefaultDeny = /default\s+allow\s*[:=]+\s*false/i.test(rego);

  // Try to evaluate simple allow conditions
  let outcome: DecisionOutcome = hasDefaultDeny ? "DENY" : "ALLOW";
  const reasons: string[] = [];

  const inp = input as Record<string, unknown> | null;

  // --- Clearance check heuristic ---
  if (regoLower.includes("clearance_level") && inp) {
    const user = (inp as any)?.user;
    const doc = (inp as any)?.document;
    if (user && doc) {
      const userClearance = Number(user.clearance_level ?? 0);
      const docClass = Number(doc.classification_level ?? 0);
      if (userClearance >= docClass) {
        outcome = "ALLOW";
        reasons.push(`User clearance level ${userClearance} meets document classification ${docClass}.`);
      } else {
        outcome = "DENY";
        reasons.push(
          `Access denied: user clearance ${userClearance} is insufficient for classification level ${docClass}.`
        );
      }
    }
  }

  // --- Tenant isolation heuristic ---
  else if (regoLower.includes("tenant_id") && inp) {
    const caller = (inp as any)?.caller;
    const resource = (inp as any)?.resource;
    if (caller && resource) {
      if (caller.tenant_id === resource.tenant_id) {
        outcome = "ALLOW";
        reasons.push(`Tenant isolation verified: caller and resource share tenant '${caller.tenant_id}'.`);
      } else {
        outcome = "DENY";
        reasons.push(
          `Tenant isolation violation: caller '${caller.tenant_id}' cannot access resource owned by '${resource.tenant_id}'.`
        );
      }
    }
  }

  // --- Model access heuristic ---
  else if (regoLower.includes("model") && regoLower.includes("tier") && inp) {
    const user = (inp as any)?.user;
    const model = (inp as any)?.model;
    const tierMap: Record<string, string[]> = {
      ANALYST_L1: ["tier-1"],
      ANALYST_L2: ["tier-1", "tier-2"],
      PLATFORM_ADMIN: ["tier-1", "tier-2", "tier-3"],
    };
    if (user && model) {
      const allowed = tierMap[user.role as string] ?? [];
      if (allowed.includes(model.tier as string)) {
        outcome = "ALLOW";
        reasons.push(`Role '${user.role}' is permitted to access model tier '${model.tier}'.`);
      } else {
        outcome = "DENY";
        reasons.push(
          `Model access denied: role '${user.role}' is not permitted to use model tier '${model.tier}'.`
        );
      }
    }
  }

  // --- Generic allow / deny fallback based on `allow` rule presence ---
  else if (!regoLower.includes("allow")) {
    outcome = "ALLOW_WITH_CONSTRAINTS";
    reasons.push("No explicit allow/deny rule found — result may be partial.");
  } else if (!hasDefaultDeny) {
    outcome = "ALLOW";
    reasons.push("Default policy posture is permissive; no deny conditions matched.");
  } else {
    reasons.push("Policy evaluated in demo mode — connect a live OPA instance for precise results.");
  }

  return {
    outcome,
    reasons,
    appliedRuleIds,
    rawResult: {
      note: "Client-side mock evaluation (no live OPA backend detected)",
      allow: outcome === "ALLOW" || outcome === "ALLOW_WITH_CONSTRAINTS",
    },
    durationMs: Date.now() - t0,
    evaluatedAt: new Date().toISOString(),
  };
}

// ── Sub-components ────────────────────────────────────────────────────────────

const outcomeConfig: Record<
  DecisionOutcome,
  { color: string; bg: string; border: string; label: string; Icon: React.ElementType }
> = {
  ALLOW: {
    color: "var(--accent-emerald)",
    bg: "rgba(16, 185, 129, 0.08)",
    border: "rgba(16, 185, 129, 0.3)",
    label: "ALLOW",
    Icon: CheckCircle2,
  },
  DENY: {
    color: "var(--accent-rose)",
    bg: "rgba(244, 63, 94, 0.08)",
    border: "rgba(244, 63, 94, 0.3)",
    label: "DENY",
    Icon: XCircle,
  },
  ALLOW_WITH_CONSTRAINTS: {
    color: "var(--accent-orange)",
    bg: "rgba(249, 115, 22, 0.08)",
    border: "rgba(249, 115, 22, 0.3)",
    label: "ALLOW WITH CONSTRAINTS",
    Icon: AlertTriangle,
  },
  ERROR: {
    color: "var(--accent-rose)",
    bg: "rgba(244, 63, 94, 0.08)",
    border: "rgba(244, 63, 94, 0.3)",
    label: "ERROR",
    Icon: XCircle,
  },
};

function ResultPanel({ result, error }: { result: EvalResult | null; error: string | null }) {
  const [rawOpen, setRawOpen] = useState(false);

  if (error) {
    return (
      <div
        style={{
          padding: "16px",
          borderRadius: "10px",
          background: "rgba(244, 63, 94, 0.08)",
          border: "1px solid rgba(244, 63, 94, 0.3)",
          color: "var(--accent-rose)",
          fontSize: "13px",
          display: "flex",
          gap: "10px",
          alignItems: "flex-start",
        }}
      >
        <XCircle style={{ width: "16px", height: "16px", flexShrink: 0, marginTop: "1px" }} />
        <div>
          <strong style={{ display: "block", marginBottom: "4px" }}>Evaluation Error</strong>
          <span style={{ fontFamily: "monospace", fontSize: "12px" }}>{error}</span>
        </div>
      </div>
    );
  }

  if (!result) {
    return (
      <div
        style={{
          padding: "32px",
          textAlign: "center",
          color: "var(--text-muted)",
          fontSize: "13px",
          border: "1px dashed var(--glass-border)",
          borderRadius: "10px",
        }}
      >
        <Info style={{ width: "28px", height: "28px", marginBottom: "10px", opacity: 0.4 }} />
        <p>Write a Rego policy and input JSON, then click <strong>Evaluate</strong> to see results here.</p>
      </div>
    );
  }

  const conf = outcomeConfig[result.outcome];
  const OutcomeIcon = conf.Icon;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {/* Outcome badge */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "12px",
          padding: "16px 20px",
          borderRadius: "10px",
          background: conf.bg,
          border: `1px solid ${conf.border}`,
        }}
      >
        <OutcomeIcon style={{ width: "28px", height: "28px", color: conf.color, flexShrink: 0 }} />
        <div>
          <p style={{ fontSize: "20px", fontWeight: 700, color: conf.color, lineHeight: 1.1, letterSpacing: "0.5px" }}>
            {conf.label}
          </p>
          <p style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "3px" }}>
            Evaluated at {new Date(result.evaluatedAt).toLocaleTimeString()} &middot; {result.durationMs}ms
          </p>
        </div>
      </div>

      {/* Reasons */}
      {result.reasons.length > 0 && (
        <div style={{ background: "var(--surface-nested)", border: "1px solid var(--glass-border)", borderRadius: "10px", padding: "14px" }}>
          <p style={{ fontSize: "10px", textTransform: "uppercase", letterSpacing: "0.8px", color: "var(--text-muted)", marginBottom: "8px", fontWeight: 600 }}>
            Reasons
          </p>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
            {result.reasons.map((r, i) => (
              <li key={i} style={{ fontSize: "13px", color: "var(--text-secondary)", display: "flex", gap: "8px" }}>
                <span style={{ color: conf.color, flexShrink: 0 }}>›</span>
                {r}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Applied rule IDs */}
      {result.appliedRuleIds.length > 0 && (
        <div style={{ background: "var(--surface-nested)", border: "1px solid var(--glass-border)", borderRadius: "10px", padding: "14px" }}>
          <p style={{ fontSize: "10px", textTransform: "uppercase", letterSpacing: "0.8px", color: "var(--text-muted)", marginBottom: "8px", fontWeight: 600 }}>
            Applied Rule IDs
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
            {result.appliedRuleIds.map((id) => (
              <span
                key={id}
                style={{
                  padding: "2px 8px",
                  borderRadius: "5px",
                  background: "rgba(99, 102, 241, 0.12)",
                  border: "1px solid rgba(99, 102, 241, 0.25)",
                  color: "var(--accent-indigo)",
                  fontSize: "11px",
                  fontFamily: "monospace",
                }}
              >
                {id}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Raw result (collapsible) */}
      {result.rawResult && (
        <div style={{ border: "1px solid var(--glass-border)", borderRadius: "10px", overflow: "hidden" }}>
          <button
            type="button"
            onClick={() => setRawOpen((v) => !v)}
            style={{
              width: "100%",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "10px 14px",
              background: "var(--surface-nested)",
              border: "none",
              color: "var(--text-secondary)",
              fontSize: "12px",
              cursor: "pointer",
              fontWeight: 500,
            }}
          >
            Raw OPA Response
            <ChevronDown
              style={{
                width: "14px",
                height: "14px",
                transition: "transform 0.2s",
                transform: rawOpen ? "rotate(180deg)" : "rotate(0deg)",
              }}
            />
          </button>
          {rawOpen && (
            <pre
              style={{
                margin: 0,
                padding: "12px 14px",
                fontSize: "11.5px",
                fontFamily: "monospace",
                color: "var(--text-secondary)",
                background: "var(--surface-nested)",
                overflowX: "auto",
                maxHeight: "200px",
                whiteSpace: "pre-wrap",
                wordBreak: "break-all",
              }}
            >
              {JSON.stringify(result.rawResult, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

export function OpaRegoDebuggerPage() {
  const defaultTemplate = TEMPLATES[0]!;
  const [regoCode, setRegoCode] = useState<string>(defaultTemplate.rego);
  const [inputJson, setInputJson] = useState<string>(defaultTemplate.input);
  const [result, setResult] = useState<EvalResult | null>(null);
  const [evalError, setEvalError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeTemplateId, setActiveTemplateId] = useState<string>(defaultTemplate.id);
  const [jsonError, setJsonError] = useState<string | null>(null);

  const validateJson = (value: string) => {
    if (!value.trim()) {
      setJsonError("Input JSON cannot be empty.");
      return;
    }
    try {
      JSON.parse(value);
      setJsonError(null);
    } catch (e) {
      setJsonError(`JSON syntax error: ${(e as Error).message}`);
    }
  };

  const handleInputChange = (value: string) => {
    setInputJson(value);
    validateJson(value);
  };

  const handleEvaluate = async () => {
    if (jsonError) return;
    setLoading(true);
    setEvalError(null);
    setResult(null);
    try {
      const res = await evaluateRego(regoCode, inputJson);
      setResult(res);
    } catch (err) {
      setEvalError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const handleLoadTemplate = (template: RegoTemplate) => {
    setRegoCode(template.rego);
    setInputJson(template.input);
    setActiveTemplateId(template.id);
    setResult(null);
    setEvalError(null);
    setJsonError(null);
  };

  const handleReset = () => {
    const tpl = TEMPLATES.find((t) => t.id === activeTemplateId) ?? defaultTemplate;
    setRegoCode(tpl.rego);
    setInputJson(tpl.input);
    setResult(null);
    setEvalError(null);
    setJsonError(null);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
      {/* Page header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "16px" }}>
        <div>
          <h2 style={{ fontSize: "24px", fontWeight: 700, color: "var(--text-primary)" }}>
            OPA Rego Debugger
          </h2>
          <p style={{ fontSize: "14px", color: "var(--text-secondary)", marginTop: "4px" }}>
            Write Rego policies, supply test input JSON, and evaluate them against the live OPA instance.
          </p>
        </div>
        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={handleReset}
            style={buttonSecondary}
            title="Reset editor to the selected template"
          >
            <RotateCcw style={{ width: "13px", height: "13px" }} />
            Reset
          </button>
          <button
            type="button"
            onClick={() => void handleEvaluate()}
            disabled={loading || !!jsonError}
            style={{
              ...buttonPrimary,
              opacity: loading || !!jsonError ? 0.65 : 1,
              cursor: loading || !!jsonError ? "not-allowed" : "pointer",
            }}
          >
            <Play
              style={{
                width: "14px",
                height: "14px",
                animation: loading ? "spin 1s linear infinite" : "none",
              }}
            />
            {loading ? "Evaluating..." : "Evaluate"}
          </button>
        </div>
      </div>

      {/* Template selector */}
      <div style={glassCard}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "16px" }}>
          <FileCode style={{ width: "18px", height: "18px", color: "var(--accent-cyan)" }} />
          <h3 style={{ fontSize: "16px", fontWeight: 600, color: "var(--text-primary)" }}>
            Example Templates
          </h3>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "12px" }}>
          {TEMPLATES.map((tpl) => {
            const isActive = activeTemplateId === tpl.id;
            return (
              <button
                key={tpl.id}
                type="button"
                onClick={() => handleLoadTemplate(tpl)}
                style={{
                  textAlign: "left",
                  padding: "14px 16px",
                  borderRadius: "10px",
                  border: isActive
                    ? "1px solid var(--accent-cyan)"
                    : "1px solid var(--glass-border)",
                  background: isActive
                    ? "rgba(6, 182, 212, 0.08)"
                    : "rgba(15, 23, 42, 0.4)",
                  cursor: "pointer",
                  transition: "all 0.18s ease",
                  color: "inherit",
                }}
              >
                <p
                  style={{
                    fontSize: "14px",
                    fontWeight: 600,
                    color: isActive ? "var(--accent-cyan)" : "var(--text-primary)",
                    marginBottom: "4px",
                  }}
                >
                  {tpl.label}
                </p>
                <p style={{ fontSize: "12px", color: "var(--text-secondary)", lineHeight: 1.4 }}>
                  {tpl.description}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {/* Two-panel editor */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: "20px",
          alignItems: "start",
        }}
      >
        {/* Left: Rego editor */}
        <div style={glassCard}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "14px" }}>
            <Code2 style={{ width: "18px", height: "18px", color: "var(--accent-indigo)" }} />
            <h3 style={{ fontSize: "15px", fontWeight: 600, color: "var(--text-primary)" }}>
              Rego Policy
            </h3>
          </div>
          <textarea
            value={regoCode}
            onChange={(e) => setRegoCode(e.target.value)}
            style={{ ...monoEditor, minHeight: "420px" }}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder={`package example\n\ndefault allow := false\n\nallow {\n  input.user.role == "admin"\n}`}
          />
          <p style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "8px" }}>
            Standard OPA/Rego syntax. Use <code style={{ background: "rgba(255,255,255,0.06)", padding: "1px 4px", borderRadius: "3px" }}>import future.keywords</code> for modern idioms.
          </p>
        </div>

        {/* Right: Input JSON + Result */}
        <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
          {/* Input JSON editor */}
          <div style={glassCard}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "14px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <FileCode style={{ width: "18px", height: "18px", color: "var(--accent-orange)" }} />
                <h3 style={{ fontSize: "15px", fontWeight: 600, color: "var(--text-primary)" }}>
                  Input JSON
                </h3>
              </div>
              {jsonError && (
                <span
                  style={{
                    fontSize: "11px",
                    color: "var(--accent-rose)",
                    display: "flex",
                    alignItems: "center",
                    gap: "4px",
                  }}
                >
                  <AlertTriangle style={{ width: "12px", height: "12px" }} />
                  Invalid JSON
                </span>
              )}
            </div>
            <textarea
              value={inputJson}
              onChange={(e) => handleInputChange(e.target.value)}
              style={{
                ...monoEditor,
                minHeight: "180px",
                border: jsonError
                  ? "1px solid rgba(244, 63, 94, 0.5)"
                  : "1px solid var(--glass-border)",
              }}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder={'{\n  "user": {\n    "id": "user-001",\n    "role": "ANALYST_L2"\n  }\n}'}
            />
            {jsonError && (
              <p style={{ fontSize: "11px", color: "var(--accent-rose)", marginTop: "6px", fontFamily: "monospace" }}>
                {jsonError}
              </p>
            )}
          </div>

          {/* Result panel */}
          <div style={glassCard}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "14px" }}>
              <CheckCircle2 style={{ width: "18px", height: "18px", color: "var(--accent-emerald)" }} />
              <h3 style={{ fontSize: "15px", fontWeight: 600, color: "var(--text-primary)" }}>
                Evaluation Result
              </h3>
            </div>
            <ResultPanel result={result} error={evalError} />
          </div>
        </div>
      </div>

      {/* Info note */}
      <div
        style={{
          padding: "12px 16px",
          borderRadius: "10px",
          background: "rgba(6, 182, 212, 0.05)",
          border: "1px solid rgba(6, 182, 212, 0.2)",
          display: "flex",
          gap: "10px",
          alignItems: "flex-start",
          fontSize: "12.5px",
          color: "var(--text-secondary)",
          lineHeight: 1.5,
        }}
      >
        <Info style={{ width: "15px", height: "15px", color: "var(--accent-cyan)", flexShrink: 0, marginTop: "2px" }} />
        <span>
          Evaluations are sent to <code style={{ background: "rgba(255,255,255,0.06)", padding: "1px 4px", borderRadius: "3px" }}>POST /api/admin/policy/simulate</code>.
          When the backend is unavailable (demo mode) a client-side heuristic is used instead — results may differ from a live OPA evaluation.
          Connect a live OPA instance via the <strong>OPA Bundle Sync</strong> page for production-accurate results.
        </span>
      </div>
    </div>
  );
}
