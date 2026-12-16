import { useEffect, useMemo, useState } from "react";

import { fetchGuardrailRulePage, testGuardrailRule } from "../../lib/api.js";
import { actionTone, categoryTone, toRule, words, type GuardrailRule, type TestResult } from "../../lib/guardrail-rules.js";
import { GovButton, GovCard, GovNotice, GovPill, GovSectionHead, GovSubTabs } from "../governance-ui.js";

// Runs a piece of text through one rule, several, or every active rule, with
// the same evaluation the live enforcement engine uses: a rule that triggers
// here would act on a real request.

// The server pages rules at 500 at most; a test over more rules than that says so.
const RULES_LIMIT = 500;

type Scope = "ALL" | "SELECTED";
const SCOPES = [
  { id: "ALL", label: "All active rules" },
  { id: "SELECTED", label: "Selected rules" }
] as const;

export function TestRulesSection() {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [scope, setScope] = useState<Scope>("ALL");
  // The rules to choose from: loaded when the panel is first opened.
  const [rules, setRules] = useState<GuardrailRule[] | null>(null);
  const [totalRules, setTotalRules] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [search, setSearch] = useState("");
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<TestResult[] | null>(null);
  const [tested, setTested] = useState(0);
  const [failed, setFailed] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || rules) return;
    let live = true;
    fetchGuardrailRulePage({ limit: RULES_LIMIT })
      .then((page) => {
        if (!live) return;
        setRules(page.rules.map(toRule));
        setTotalRules(page.total);
      })
      .catch((err: unknown) => live && setError(err instanceof Error ? err.message : "Could not load the rules to test against."));
    return () => {
      live = false;
    };
  }, [open, rules]);

  const shown = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (rules ?? []).filter((rule) => !query || `${rule.name} ${rule.category} ${rule.type}`.toLowerCase().includes(query));
  }, [rules, search]);

  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const setShown = (on: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      for (const rule of shown) {
        if (on) next.add(rule.id);
        else next.delete(rule.id);
      }
      return next;
    });

  const targets = (rules ?? []).filter((rule) => (scope === "ALL" ? rule.status === "ACTIVE" : selected.has(rule.id)));
  const canRun = Boolean(input.trim()) && rules !== null && targets.length > 0 && !testing;

  const run = async () => {
    setTesting(true);
    setError(null);
    try {
      const outcomes = await Promise.all(targets.map((rule) => testGuardrailRule(rule.id, input).catch(() => null)));
      setTested(targets.length);
      setFailed(outcomes.filter((outcome) => outcome === null).length);
      setResults(
        outcomes.flatMap((outcome, index) => {
          const rule = targets[index]!;
          return outcome?.result === "TRIGGERED" ? [{ ruleId: rule.id, ruleName: rule.name, category: rule.category, action: rule.action, status: rule.status }] : [];
        })
      );
    } finally {
      setTesting(false);
    }
  };

  const untested = Math.max(0, totalRules - (rules?.length ?? 0));

  return (
    <GovCard style={{ marginTop: 14 }}>
      <GovSectionHead title="Test Rules" actions={<GovButton onClick={() => setOpen((previous) => !previous)}>{open ? "Hide" : "Show Test Panel"}</GovButton>} />
      {open && (
        <>
          <div className="gov-field">
            Test against
            <div>
              <GovSubTabs tabs={SCOPES} active={scope} onChange={setScope} label="Rules to test against" />
            </div>
          </div>

          {scope === "SELECTED" && (
            <div className="gov-field">
              <span>
                Rules {rules ? `(${selected.size} of ${rules.length} selected)` : ""}
              </span>
              {rules === null ? (
                <span className="gov-meta" style={{ margin: 0 }}>{error ? "" : "Loading rules…"}</span>
              ) : (
                <>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <input className="form-input" style={{ flex: 1, minWidth: 220 }} placeholder="Search rules by name, category or type" value={search} onChange={(event) => setSearch(event.target.value)} />
                    <GovButton onClick={() => setShown(true)}>Select all shown</GovButton>
                    <GovButton onClick={() => setShown(false)}>Clear shown</GovButton>
                  </div>
                  <div className="gov-rulepick" role="group" aria-label="Rules to test">
                    {shown.length === 0 ? (
                      <div className="gov-meta" style={{ padding: 12, margin: 0 }}>No rules match.</div>
                    ) : (
                      shown.map((rule) => (
                        <label key={rule.id} className="gov-rulepick__row">
                          <input type="checkbox" checked={selected.has(rule.id)} onChange={() => toggle(rule.id)} />
                          <span className="gov-rulepick__name">{rule.name}</span>
                          <GovPill tone={categoryTone(rule.category)}>{words(rule.category)}</GovPill>
                          <GovPill tone={actionTone(rule.action)}>{rule.action}</GovPill>
                          {rule.status === "DISABLED" && <GovPill>DISABLED</GovPill>}
                        </label>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          <label className="gov-field">
            Input Text
            <textarea
              className="form-textarea"
              rows={3}
              placeholder={scope === "ALL" ? "Enter text to test against all active rules..." : "Enter text to test against the selected rules..."}
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          </label>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <GovButton tone="info" variant="primary" disabled={!canRun} onClick={() => void run()}>
              {testing ? "Testing…" : rules === null ? "Test" : `Test against ${targets.length} rule${targets.length === 1 ? "" : "s"}`}
            </GovButton>
            {scope === "SELECTED" && rules !== null && selected.size === 0 && <span className="gov-meta" style={{ margin: 0 }}>Select at least one rule.</span>}
          </div>

          {error && <GovNotice tone="danger">{error}</GovNotice>}
          {untested > 0 && <GovNotice tone="warning">There are {untested} more rules than the {RULES_LIMIT} listed here. They cannot be tested from this panel.</GovNotice>}
          {failed > 0 && <GovNotice tone="warning">{failed} rule(s) could not be evaluated. Their result is not included below.</GovNotice>}
          {results && results.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <div className="gov-evidence-block__label">
                Results: {results.length} of {tested} rule(s) would fire
              </div>
              {results.map((result) => (
                <div key={result.ruleId} className="gov-evidence-row" style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <GovPill tone={actionTone(result.action)}>{result.action}</GovPill>
                  <strong>{result.ruleName}</strong>
                  <GovPill tone={categoryTone(result.category)}>{result.category}</GovPill>
                  {result.status === "DISABLED" && <GovPill title="This rule is disabled, so it would not act on a real request">DISABLED</GovPill>}
                </div>
              ))}
            </div>
          )}
          {results && results.length === 0 && failed === 0 && !testing && (
            <GovNotice tone="success">{tested === 1 ? "The rule did not trigger." : `None of the ${tested} rules triggered.`} Input passes {scope === "ALL" ? "all active guardrails" : "the selected rules"}.</GovNotice>
          )}
        </>
      )}
    </GovCard>
  );
}
