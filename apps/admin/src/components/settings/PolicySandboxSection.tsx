import { useState } from "react";

import { sandboxRegoPolicy, type PolicySandboxResult } from "../../lib/api.js";
import { DEFAULT_REGO, DEFAULT_SANDBOX_INPUT, parseSandboxInput, RBI_DPDP_EXAMPLE } from "../../lib/settings.js";
import { GovButton, GovCard, GovNotice, GovPill, GovSectionHead } from "../governance-ui.js";
import { LabelWithHelp } from "../Tooltip.js";

// Tries a Rego policy in the deployment's own OPA, under a package of its
// own, so it never touches a live policy.

const mono = { fontFamily: "var(--font-family-mono)", fontSize: 13, resize: "vertical" as const, height: 200 };

export function PolicySandboxSection() {
  const [rego, setRego] = useState(DEFAULT_REGO);
  const [inputText, setInputText] = useState(DEFAULT_SANDBOX_INPUT);
  const [busy, setBusy] = useState<"validate" | "evaluate" | null>(null);
  const [outcome, setOutcome] = useState<(PolicySandboxResult & { mode: "validate" | "evaluate" }) | null>(null);
  const [error, setError] = useState<string>();

  const run = async (mode: "validate" | "evaluate") => {
    setError(undefined);
    setOutcome(null);
    let input: Record<string, unknown> | undefined;
    if (mode === "evaluate") {
      const parsed = parseSandboxInput(inputText);
      if ("error" in parsed) return setError(parsed.error);
      input = parsed.input;
    }
    setBusy(mode);
    try {
      setOutcome({ ...(await sandboxRegoPolicy(mode, { rego, ...(input ? { input } : {}) })), mode });
    } catch (err) {
      setError(err instanceof Error ? err.message : "The sandbox could not run.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <GovCard as="section" id="opa-debugger" aria-label="OPA sandbox" style={{ margin: 0 }}>
      <GovSectionHead title="OPA Sandbox & Rego Debugger" description="Compile a Rego policy in the deployment's OPA and evaluate it against a request payload. The policy runs under a package of its own and is removed afterwards." />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 320px), 1fr))", gap: 16, marginBottom: 14 }}>
        <div className="form-group" style={{ marginBottom: 0 }}>
          <LabelWithHelp label="Rego policy" tooltip="It must declare its package. Nothing here changes a live policy." />
          <textarea className="form-input" aria-label="Rego policy" style={mono} value={rego} onChange={(event) => setRego(event.target.value)} spellCheck={false} />
        </div>
        <div className="form-group" style={{ marginBottom: 0 }}>
          <LabelWithHelp label="Input payload (JSON)" tooltip="The object passed to the policy as `input`." />
          <textarea className="form-input" aria-label="Input payload" style={mono} value={inputText} onChange={(event) => setInputText(event.target.value)} spellCheck={false} />
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <GovButton disabled={busy !== null} onClick={() => void run("validate")}>{busy === "validate" ? "Validating…" : "Validate syntax"}</GovButton>
        <GovButton variant="primary" disabled={busy !== null} onClick={() => void run("evaluate")}>{busy === "evaluate" ? "Evaluating…" : "Evaluate policy"}</GovButton>
        <GovButton
          disabled={busy !== null}
          onClick={() => {
            setRego(RBI_DPDP_EXAMPLE.rego);
            setInputText(RBI_DPDP_EXAMPLE.input);
            setOutcome(null);
            setError(undefined);
          }}
        >
          Load RBI / DPDP example
        </GovButton>
      </div>
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {outcome && !outcome.valid && (
        <GovNotice tone="danger">
          <strong>OPA rejected the policy.</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {outcome.errors.map((item, index) => (
              <li key={index}>{item.row !== undefined ? `Line ${item.row}${item.col !== undefined ? `, column ${item.col}` : ""}: ` : ""}{item.message}</li>
            ))}
          </ul>
        </GovNotice>
      )}
      {outcome?.valid && outcome.mode === "validate" && <GovNotice tone="success">OPA compiled the policy: it is valid.</GovNotice>}
      {outcome?.valid && outcome.mode === "evaluate" && (
        <div>
          <div style={{ marginBottom: 8, display: "flex", gap: 8, alignItems: "center" }}>
            <strong>Decision</strong>
            <GovPill tone={outcome.decision === "ALLOW" ? "success" : "danger"}>{outcome.decision}</GovPill>
          </div>
          <pre className="gov-mono" style={{ background: "var(--surface-nested)", border: "1px solid var(--gov-border)", borderRadius: 8, padding: 14, margin: 0, whiteSpace: "pre-wrap", maxHeight: 220, overflow: "auto" }} aria-label="Evaluation output">
            {outcome.result === undefined ? "undefined: no rule produced a value for this input." : JSON.stringify(outcome.result, null, 2)}
          </pre>
        </div>
      )}
    </GovCard>
  );
}
