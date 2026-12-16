import type { AuditEvent } from "@federis/contracts";

import { getAuditEventOutcome, getAuditGuardrailInterventions, getAuditRuleResults, getNestedRecord } from "../../lib/audit-events.js";
import { GovButton, GovDetailSection, GovField, GovPill, GovTable, type GovTone } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { AuditOutcomeBadge } from "./AuditOutcomeBadge.js";
import { AuditTraceEvidence } from "./AuditTraceEvidence.js";

// One audit event as evidence: where it sits in the hash chain, why it was
// allowed, denied or constrained, and its full payload.

const DENY_SUB_DECISIONS = ["policyDecision", "sovereigntyDecision", "approvalDecision", "tokenBudgetDecision"] as const;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
const firstString = (value: unknown): string | undefined => (Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined);
const effectTone = (effect: unknown): GovTone => (effect === "DENY" ? "danger" : effect === "CONSTRAIN" ? "warning" : "success");

export function AuditEvidenceModal({ event, onClose, showToast, onExportTrace, exporting = false }: { event: AuditEvent; onClose: () => void; showToast: (text: string, type?: "success" | "error" | "info") => void; onExportTrace?: (() => void) | undefined; exporting?: boolean | undefined }) {
  const detail = getNestedRecord(event.detail);
  const outcome = getAuditEventOutcome(event);
  const reasons = strings(detail.reasons);
  const appliedPolicyIds = strings(detail.appliedPolicyIds);
  const ruleResults = getAuditRuleResults(detail);
  const interventions = getAuditGuardrailInterventions(detail);
  // request_denied composite events carry their reasons and rules one level
  // down, split across whichever sub-decision actually denied.
  const denialSubDecisions = DENY_SUB_DECISIONS.map((key) => ({ key, value: getNestedRecord(detail[key]) })).filter(({ value }) => Object.keys(value).length > 0);
  const hasWhy = Boolean(outcome) || reasons.length > 0 || appliedPolicyIds.length > 0 || ruleResults.length > 0 || interventions.length > 0 || denialSubDecisions.length > 0;
  const verdict = outcome?.tone === "deny" ? "denied" : outcome?.tone === "warn" ? "constrained" : "allowed";

  return (
    <GovernanceModal flat wide title="Cryptographic Audit Evidence" subtitle="Ledger block signature and parent link validation parameters." onClose={onClose}>
      <div className="gov-evidence-modal">
      <div className="gov-form-grid" style={{ marginBottom: 14 }}>
        <GovField label="Sequence order" value={`#${event.sequence}`} />
        <GovField label="Timestamp" value={new Date(event.occurredAt).toLocaleString()} />
        <GovField label="User principal" value={<code className="gov-mono">{event.actorUserId}</code>} />
        <GovField label="Audit event type" value={<GovPill>{event.type}</GovPill>} />
      </div>

      {hasWhy && (
        <GovDetailSection title={`Why was this ${verdict}?`} tone={outcome?.tone === "deny" ? "danger" : outcome?.tone === "warn" ? "warning" : "success"}>
          <div style={{ marginBottom: 8 }}>
            <AuditOutcomeBadge outcome={outcome} />
          </div>
          {reasons.length > 0 && (
            <ul className="gov-list">
              {reasons.map((reason, index) => (
                <li key={index}>{reason}</li>
              ))}
            </ul>
          )}
          {appliedPolicyIds.length > 0 && (
            <div className="gov-evidence-block">
              <div className="gov-evidence-block__label">Applied policy IDs</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {appliedPolicyIds.map((id, index) => (
                  <code key={index} className="gov-code">
                    {id}
                  </code>
                ))}
              </div>
            </div>
          )}
          {ruleResults.length > 0 && (
            <div className="gov-evidence-block">
              <div className="gov-evidence-block__label">Policy rule results</div>
              <GovTable minWidth={620}>
                <thead>
                  <tr>
                    <th>Policy ID</th>
                    <th>Title</th>
                    <th>Category</th>
                    <th>Effect</th>
                    <th>Status</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {ruleResults.map((rule, index) => (
                    <tr key={index}>
                      <td className="gov-mono">{String(rule.policyId ?? "—")}</td>
                      <td>{String(rule.title ?? "—")}</td>
                      <td>{String(rule.category ?? "—")}</td>
                      <td>
                        <GovPill tone={effectTone(rule.effect)}>{String(rule.effect ?? "—")}</GovPill>
                      </td>
                      <td>{String(rule.status ?? "—")}</td>
                      <td>{String(rule.reason ?? "—")}</td>
                    </tr>
                  ))}
                </tbody>
              </GovTable>
            </div>
          )}
          {interventions.length > 0 && (
            <div className="gov-evidence-block">
              <div className="gov-evidence-block__label">Guardrail interventions</div>
              <GovTable minWidth={420}>
                <thead>
                  <tr>
                    <th>Phase</th>
                    <th>Type</th>
                    <th>Summary</th>
                  </tr>
                </thead>
                <tbody>
                  {interventions.map((intervention, index) => (
                    <tr key={index}>
                      <td>{String(intervention.phase ?? "—")}</td>
                      <td className="gov-mono">{String(intervention.type ?? "—")}</td>
                      <td>{String(intervention.summary ?? "—")}</td>
                    </tr>
                  ))}
                </tbody>
              </GovTable>
            </div>
          )}
          {denialSubDecisions.length > 0 && (
            <div className="gov-evidence-block">
              <div className="gov-evidence-block__label">Denial contributed by</div>
              {denialSubDecisions.map(({ key, value }) => (
                <div key={key} className="gov-evidence-row">
                  <strong style={{ textTransform: "capitalize" }}>{key.replace(/Decision$/, "")}</strong>{": "}
                  <GovPill tone={value.outcome === "DENY" || value.outcome === "DENIED" ? "danger" : "success"}>{String(value.outcome ?? "—")}</GovPill>
                  {(firstString(value.reasons) || typeof value.reason === "string") && <span className="gov-meta" style={{ margin: 0 }}> — {firstString(value.reasons) ?? value.reason}</span>}
                </div>
              ))}
            </div>
          )}
        </GovDetailSection>
      )}

      <AuditTraceEvidence event={event} showToast={showToast} />

      <GovDetailSection title="Hash chain verification evidence" tone="success">
        <GovField label="Integrity signature algorithm" value={<code className="gov-mono">{event.integrity.algorithm.toUpperCase()}</code>} />
        <GovField label="Previous chain head (parent hash)" value={<code className="gov-mono gov-hash">{event.integrity.previousHash}</code>} />
        <GovField label="Current event signature (block hash)" value={<code className="gov-mono gov-hash">{event.integrity.eventHash}</code>} />
      </GovDetailSection>

      <GovDetailSection title="Raw event payload (full detail, for transparency)">
        <pre className="gov-pre">{JSON.stringify(event.detail, null, 2)}</pre>
      </GovDetailSection>

      <div className="gov-modal-actions">
        {onExportTrace && (
          <GovButton disabled={exporting} onClick={onExportTrace} title="Every step of this request (identity, policy, retrieval, model, guardrail, hash-chain evidence) as one JSON file">
            {exporting ? "Exporting…" : "Export this audit (JSON)"}
          </GovButton>
        )}
        <GovButton onClick={onClose}>Close Inspector</GovButton>
      </div>
      </div>
    </GovernanceModal>
  );
}
