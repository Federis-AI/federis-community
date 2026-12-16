import { ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { EnforcementModeSection } from "../components/guardrail-rules/EnforcementModeSection.js";
import { RULES_PAGE_SIZE, RulesRegistrySection, type RuleFilter } from "../components/guardrail-rules/RulesRegistrySection.js";
import { TestRulesSection } from "../components/guardrail-rules/TestRulesSection.js";
import { ThreatIntelSection } from "../components/guardrail-rules/ThreatIntelSection.js";
import { VIOLATIONS_PAGE_SIZE, ViolationsSection } from "../components/guardrail-rules/ViolationsSection.js";
import { GovNotice, GovPageHeader, GovScope, GovStatGrid } from "../components/governance-ui.js";
import { Skeleton } from "../components/LoadingSkeleton.js";
import { useToasts } from "../components/useToasts.js";
import { fetchGuardrailEnforcementConfig, fetchGuardrailRulePage, fetchGuardrailViolationPage, type GuardrailRulePage, type GuardrailViolationPage } from "../lib/api.js";
import { CATEGORIES, toRule, toViolation, type EnforcementMode } from "../lib/guardrail-rules.js";

// Content-safety rules, the enforcement mode, rule testing, threat intel and
// recent violations. The rules and the violations are paged by the server; the
// figures above them come from the server too, over the whole set.

const lastPage = (total: number, pageSize: number) => Math.max(1, Math.ceil(total / pageSize));

export function GuardrailsRulesPage() {
  const { showToast, toastHost } = useToasts();
  const [mode, setMode] = useState<EnforcementMode>("MODERATE");
  const [filter, setFilter] = useState<RuleFilter>("ALL");
  const [rulesPage, setRulesPage] = useState(1);
  const [rules, setRules] = useState<GuardrailRulePage | null>(null);
  const [violationsPage, setViolationsPage] = useState(1);
  const [violations, setViolations] = useState<GuardrailViolationPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Only the latest request may fill the table: a slower earlier page must not replace a later one.
  const latestRules = useRef(0);
  const loadRules = useCallback(async () => {
    const ticket = ++latestRules.current;
    try {
      const page = await fetchGuardrailRulePage({ ...(filter === "ALL" ? {} : { category: filter }), page: rulesPage, limit: RULES_PAGE_SIZE });
      if (ticket !== latestRules.current) return;
      // Deleting the last rule of a page leaves it empty: go back to the last page that has rules.
      if (page.rules.length === 0 && page.total > 0 && rulesPage > lastPage(page.total, RULES_PAGE_SIZE)) {
        setRulesPage(lastPage(page.total, RULES_PAGE_SIZE));
        return;
      }
      setRules(page);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load the guardrail rules.");
    }
  }, [filter, rulesPage]);

  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  useEffect(() => {
    let live = true;
    fetchGuardrailViolationPage({ page: violationsPage, limit: VIOLATIONS_PAGE_SIZE })
      .then((page) => live && setViolations(page))
      .catch((err: unknown) => live && setError(err instanceof Error ? err.message : "Failed to load the guardrail violations."));
    return () => {
      live = false;
    };
  }, [violationsPage]);

  // The persisted mode is what the engine enforces, so the selector must show the server's value.
  useEffect(() => {
    fetchGuardrailEnforcementConfig()
      .then((config) => setMode(config.mode))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Failed to load the enforcement mode."));
  }, []);

  const pending = !rules || !violations;
  const wait = <Skeleton width="2.5em" />;
  const violationTotal = violations?.summary.total ?? 0;
  const blockRate = ((violations?.summary.blocked ?? 0) / Math.max(violationTotal, 1)) * 100;

  return (
    <GovScope className="gov-flat">
      <GovPageHeader icon={<ShieldAlert size={22} />} title="Guardrails Rules" subtitle="Content safety rules, violation tracking, and enforcement mode management" />
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      <GovStatGrid
        minWidth={200}
        items={[
          { label: "Active rules", value: rules ? rules.summary.active : wait, valueColor: "var(--accent-cyan)", sub: `of ${rules?.summary.total ?? 0} total` },
          { label: "Violations today", value: violations ? violations.summary.last24h : wait, valueColor: "var(--accent-rose)", sub: "triggers in last 24h" },
          { label: "Block rate", value: pending ? wait : `${blockRate.toFixed(1)}%`, valueColor: "var(--accent-orange)", sub: "of total violations" },
          { label: "Categories covered", value: rules ? rules.summary.categoriesCovered : wait, valueColor: "var(--accent-indigo)", sub: `of ${CATEGORIES.length} categories` }
        ]}
      />
      <EnforcementModeSection mode={mode} onChange={setMode} showToast={showToast} />
      <RulesRegistrySection
        rules={(rules?.rules ?? []).map(toRule)}
        total={rules?.total ?? 0}
        categoryCounts={rules?.categoryCounts ?? {}}
        allRules={rules?.summary.total ?? 0}
        filter={filter}
        onFilterChange={(next) => {
          setFilter(next);
          setRulesPage(1);
        }}
        page={rulesPage}
        onPageChange={setRulesPage}
        pending={!rules}
        onChanged={loadRules}
        showToast={showToast}
      />
      <TestRulesSection />
      <ThreatIntelSection />
      <ViolationsSection violations={(violations?.violations ?? []).map(toViolation)} total={violations?.total ?? 0} page={violationsPage} onPageChange={setViolationsPage} pending={!violations} />
      {toastHost}
    </GovScope>
  );
}

export default GuardrailsRulesPage;
