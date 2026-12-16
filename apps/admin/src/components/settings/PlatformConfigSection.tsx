import { useState } from "react";

import { testConfigTarget, type ConfigCheck, type PlatformConfig } from "../../lib/api.js";
import { checkTone, configValue, mergeResults, NOT_CONFIGURED, type ConfigSection } from "../../lib/settings.js";
import { DefinitionList } from "../DefinitionList.js";
import { GovButton, GovCard, GovNotice, GovPill } from "../governance-ui.js";

// One part of the deployment's configuration, read-only as the API reports
// it, with a test that checks from the API that what is configured answers.

type Tested = { ok: boolean; checks: ConfigCheck[]; testedAt: string };

export function PlatformConfigSection({ section, config, canTest }: { section: ConfigSection; config: PlatformConfig | null; canTest: boolean }) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<Tested | null>(null);
  const [error, setError] = useState<string>();

  const test = async () => {
    setTesting(true);
    setError(undefined);
    try {
      const results = await Promise.all(section.targets.map((target) => testConfigTarget(target)));
      setResult({ ...mergeResults(results), testedAt: results[0]!.testedAt });
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : "The test could not run.");
    } finally {
      setTesting(false);
    }
  };

  return (
    <GovCard as="section" aria-label={section.title} style={{ margin: 0, display: "flex", flexDirection: "column", gap: 14, height: "100%" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <div style={{ minWidth: 0 }}>
          <h2 className="gov-section-head__title" style={{ margin: 0 }}>{section.title}</h2>
          <p className="gov-section-head__description" style={{ margin: "2px 0 0" }}>{section.description}</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          {result && <GovPill tone={result.ok ? "success" : "danger"} dot>{result.ok ? "All answered" : "Failing"}</GovPill>}
          {canTest && (
            <GovButton disabled={testing || !config} onClick={() => void test()}>
              {testing ? "Testing…" : section.testLabel}
            </GovButton>
          )}
        </div>
      </div>

      <DefinitionList
        label={`${section.title} settings`}
        rows={section.fields.map((field) => {
          const value = config ? configValue(config, field.key) : "…";
          return { label: field.label, value, help: field.help, mono: true, muted: value === NOT_CONFIGURED };
        })}
      />

      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {result && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: "auto" }} aria-label={`${section.title} test results`}>
          <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Tested {new Date(result.testedAt).toLocaleTimeString()}</div>
          {result.checks.map((check) => (
            <div key={check.name} style={{ display: "grid", gridTemplateColumns: "76px minmax(0, 1fr) auto", gap: 10, alignItems: "baseline", fontSize: 13 }}>
              <GovPill tone={checkTone(check.status)}>{check.status}</GovPill>
              <span style={{ minWidth: 0 }}>
                <strong>{check.name}</strong>
                <span style={{ color: "var(--text-secondary)" }}> {check.message}</span>
              </span>
              <span style={{ color: "var(--text-muted)", fontSize: 12 }}>{check.status === "SKIPPED" ? "" : `${check.durationMs} ms`}</span>
            </div>
          ))}
        </div>
      )}
    </GovCard>
  );
}
