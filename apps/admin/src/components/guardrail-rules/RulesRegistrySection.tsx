import { Plus } from "lucide-react";
import { useState } from "react";

import { deleteGuardrailRule } from "../../lib/api.js";
import { CATEGORIES, DEFAULT_RULE_DRAFT, actionTone, categoryTone, draftFromRule, ruleConfigSummary, words, type GuardrailRule, type RuleCategory, type RuleDraft } from "../../lib/guardrail-rules.js";
import { timeAgo } from "../../lib/time-ago.js";
import { GovButton, GovCard, GovEmpty, GovPill, GovSectionHead, GovSubTabs, GovTable } from "../governance-ui.js";
import { GovPager } from "../GovPager.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { TableSkeleton } from "../LoadingSkeleton.js";
import { RuleFormModal } from "./RuleFormModal.js";

// Every guardrail rule, filtered by category, with create, edit and delete.

export const RULES_PAGE_SIZE = 15;
export type RuleFilter = RuleCategory | "ALL";

export function RulesRegistrySection({
  rules,
  total,
  categoryCounts,
  allRules,
  filter,
  onFilterChange,
  page,
  onPageChange,
  pending,
  onChanged,
  showToast
}: {
  /** The rules of the current page, as the server returned them. */
  rules: GuardrailRule[];
  /** Rules matching the filter, across every page. */
  total: number;
  /** Rules per category over the whole rule set. */
  categoryCounts: Record<string, number>;
  allRules: number;
  filter: RuleFilter;
  onFilterChange: (filter: RuleFilter) => void;
  page: number;
  onPageChange: (page: number) => void;
  pending: boolean;
  onChanged: () => Promise<void>;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}) {
  const [form, setForm] = useState<{ editingId: string | null; draft: RuleDraft } | null>(null);
  const [deleting, setDeleting] = useState<GuardrailRule | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const count = (category: RuleFilter) => (category === "ALL" ? allRules : categoryCounts[category] ?? 0);
  const tabs = (["ALL", ...CATEGORIES] as const).map((category) => ({ id: category, label: words(category), count: count(category) }));

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await deleteGuardrailRule(deleting.id);
      showToast(`Deleted rule "${deleting.name}".`, "success");
      setDeleting(null);
      await onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Delete failed.", "error");
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <GovCard style={{ marginTop: 14 }}>
      <GovSectionHead
        title="Rules Registry"
        actions={
          <GovButton tone="info" variant="primary" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setForm({ editingId: null, draft: DEFAULT_RULE_DRAFT })}>
            Create Rule
          </GovButton>
        }
      />
      <div style={{ marginBottom: 12 }}>
        <GovSubTabs tabs={tabs} active={filter} onChange={onFilterChange} label="Rule categories" />
      </div>

      {!pending && total === 0 ? (
        <GovEmpty>No rules in this category.</GovEmpty>
      ) : (
        <div className="gov-audit-table">
        <GovTable minWidth={820}>
          <thead>
            <tr>
              <th>Rule Name</th>
              <th>Category</th>
              <th>Type &amp; Configuration</th>
              <th>Status</th>
              <th>Action</th>
              <th>Triggers</th>
              <th>Last Updated</th>
              <th style={{ textAlign: "right" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {pending ? (
              <TableSkeleton rows={6} columns={9} label="Loading guardrail rules" />
            ) : (
              rules.map((rule) => (
                <tr key={rule.id} className="gov-request-row">
                  <td style={{ minWidth: 180, maxWidth: 220 }}>
                    <strong>{rule.name}</strong>
                    {rule.description && (
                      <div className="gov-meta gov-clamp" title={rule.description} style={{ margin: 0 }}>
                        {rule.description}
                      </div>
                    )}
                  </td>
                  <td>
                    <GovPill tone={categoryTone(rule.category)}>{rule.category}</GovPill>
                  </td>
                  <td style={{ maxWidth: 200 }}>
                    <div className="gov-mono" style={{ fontSize: 12 }}>{rule.type}</div>
                    <div className="gov-meta gov-mono gov-ellipsis-line" title={ruleConfigSummary(rule)} style={{ margin: 0 }}>
                      {ruleConfigSummary(rule)}
                    </div>
                  </td>
                  <td>
                    <GovPill tone={rule.status === "ACTIVE" ? "success" : "neutral"}>{rule.status}</GovPill>
                  </td>
                  <td>
                    <GovPill tone={actionTone(rule.action)}>{rule.action}</GovPill>
                  </td>
                  <td className="gov-mono">{rule.triggerCount}</td>
                  <td>{rule.lastTriggered ? timeAgo(rule.lastTriggered) : "—"}</td>
                  <td>
                    <div className="gov-row-actions">
                      <GovButton tone="indigo" onClick={() => setForm({ editingId: rule.id, draft: draftFromRule(rule) })}>
                        Edit
                      </GovButton>
                      <GovButton tone="danger" onClick={() => setDeleting(rule)}>
                        Delete
                      </GovButton>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </GovTable>
        </div>
      )}
      {total > RULES_PAGE_SIZE && <GovPager total={total} page={page} pageSize={RULES_PAGE_SIZE} onPageChange={onPageChange} />}

      {form && <RuleFormModal editingId={form.editingId} initial={form.draft} onClose={() => setForm(null)} onSaved={onChanged} />}
      {deleting && (
        <GovernanceModal flat title="Delete rule" subtitle={`Delete "${deleting.name}"? The guardrails engine stops evaluating it straight away.`} onClose={() => setDeleting(null)}>
          <div className="gov-modal-actions">
            <GovButton onClick={() => setDeleting(null)}>Cancel</GovButton>
            <GovButton tone="danger" variant="primary" disabled={deleteBusy} onClick={() => void confirmDelete()}>
              {deleteBusy ? "Deleting…" : "Delete rule"}
            </GovButton>
          </div>
        </GovernanceModal>
      )}
    </GovCard>
  );
}
