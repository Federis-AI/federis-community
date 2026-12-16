import type { AuditEvent, AuditLogResponse } from "@federis/contracts";
import { useEffect, useState } from "react";

import { exportAuditProof, fetchAudit } from "../../lib/api.js";
import { formatAuditHash } from "../../lib/audit-events.js";
import { sortTrace, traceGuardrails, traceIdentity, traceModel, tracePii, tracePolicies, traceRag } from "../../lib/audit-trace.js";
import { GovButton, GovDetailSection, GovField, GovNotice, GovPill, GovTable, type GovTone } from "../governance-ui.js";
import { Skeleton } from "../LoadingSkeleton.js";

// The whole request an audit event belongs to, from every event of its trace:
// identity, redacted PII, policy and guardrail decisions, model, retrieval and
// the chain of custody. The trace is fetched from the server by its trace id.

const MAX_TRACE_EVENTS = 500;

const policyTone = (outcome: string): GovTone => (outcome === "ALLOW" ? "success" : outcome === "DENY" ? "danger" : "warning");
const guardrailTone = (action: string): GovTone =>
  action === "BLOCK" || action === "REFUSE" || action === "REJECT" ? "danger" : action === "REDACT" || action === "FLAG" ? "warning" : "success";
const effectTone = (effect: unknown): GovTone => (effect === "DENY" ? "danger" : effect === "CONSTRAIN" ? "warning" : "success");

export function AuditTraceEvidence({ event, showToast }: { event: AuditEvent; showToast: (text: string, type?: "success" | "error" | "info") => void }) {
  const [trace, setTrace] = useState<AuditEvent[] | null>(null);
  const [verification, setVerification] = useState<AuditLogResponse["verification"] | null>(null);
  const [actorName, setActorName] = useState<string | null>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let live = true;
    setTrace(null);
    setError(undefined);
    // The actor's directory name is a nicety: its failure never hides the trace.
    void exportAuditProof({ eventId: event.id })
      .then((proof) => live && setActorName(proof.identity.actorName))
      .catch(() => undefined);
    fetchAudit({ traceId: event.traceId, limit: MAX_TRACE_EVENTS })
      .then((response) => {
        if (!live) return;
        setTrace(sortTrace(response.events));
        setVerification(response.verification);
      })
      .catch((err: unknown) => live && setError(err instanceof Error ? err.message : "The request's trace could not be loaded."));
    return () => {
      live = false;
    };
  }, [event.id, event.traceId]);

  const copyHash = async () => {
    try {
      await navigator.clipboard.writeText(event.integrity.eventHash);
      showToast("Hash copied.");
    } catch {
      showToast("The hash could not be copied.", "error");
    }
  };

  if (error) return <GovNotice tone="danger">Could not load this request's trace: {error}</GovNotice>;
  if (!trace) return <div aria-busy="true" aria-label="Loading the request's trace" style={{ display: "flex", flexDirection: "column", gap: 8 }}><Skeleton width="60%" /><Skeleton width="80%" /><Skeleton width="50%" /></div>;

  const identity = traceIdentity(trace);
  const policies = tracePolicies(trace);
  const guardrails = traceGuardrails(trace);
  const pii = tracePii(trace);
  const model = traceModel(trace);
  const rag = traceRag(trace);
  // A system or background event has no prompt, policy, guardrail, model or retrieval to show.
  const bare = policies.length === 0 && guardrails.length === 0 && !pii.sanitizedPrompt && model.selectedModel === "unknown" && !rag.query && rag.chunks.length === 0;
  const known = (value: string): string | undefined => (value === "unknown" ? undefined : value);

  return (
    <>
      <GovDetailSection title="Unified trace view">
        <div className="gov-form-grid">
          <GovField label="Trace" value={<code className="gov-mono">{event.traceId}</code>} />
          <GovField label="Request" value={<code className="gov-mono">{event.requestId}</code>} />
          <GovField label="Events in this trace" value={trace.length} />
          <GovField label="Chain" value={<GovPill tone={verification?.verified ? "success" : "danger"}>{verification?.verified ? "Verified" : "Failed"}</GovPill>} />
        </div>
      </GovDetailSection>

      <GovDetailSection title="Identity account">
        <div className="gov-form-grid">
          <GovField label="User" value={<code className="gov-mono">{identity.userId}</code>} />
          <GovField label="Actor" value={actorName ?? identity.actorUserId} sub={actorName ? <code className="gov-mono">{identity.actorUserId}</code> : undefined} />
          <GovField label="Role" value={known(identity.roleId)} empty="—" />
          <GovField label="Department" value={known(identity.department)} empty="—" />
          <GovField label="Tenant" value={known(identity.tenantId)} empty="—" />
          <GovField label="Workspace" value={known(identity.workspaceId)} empty="—" />
          <GovField label="Clearance" value={known(identity.clearance)} empty="—" />
        </div>
      </GovDetailSection>

      {bare ? (
        <GovNotice tone="info">This trace has no prompt, policy, guardrail, model or retrieval events: it was raised by the platform itself, not by a request.</GovNotice>
      ) : (
        <>
      <GovDetailSection title="Redacted PII tokens">
        <GovField label="Sanitized prompt" value={pii.sanitizedPrompt ? <code className="gov-mono" style={{ whiteSpace: "pre-wrap" }}>{pii.sanitizedPrompt}</code> : undefined} empty="No prompt payload recorded on this trace." />
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {pii.tokens.length === 0 ? <GovPill>No PII token in this trace</GovPill> : pii.tokens.map((token) => <GovPill key={token} tone="warning">{token}</GovPill>)}
        </div>
      </GovDetailSection>

      <GovDetailSection title="OPA policy evaluation">
        {policies.length === 0 ? (
          <span className="gov-meta">No policy event is present in this trace.</span>
        ) : (
          policies.map((policy) => (
            <div key={policy.id} className="gov-evidence-block">
              <div className="gov-evidence-row">
                {policy.type}: <GovPill tone={policyTone(policy.outcome)}>{policy.outcome}</GovPill>
              </div>
              {policy.reasons.length > 0 ? (
                <ul className="gov-list">{policy.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
              ) : (
                <span className="gov-meta">{policy.reason}</span>
              )}
              {policy.appliedPolicyIds.length > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>{policy.appliedPolicyIds.map((id) => <code key={id} className="gov-code">{id}</code>)}</div>
              )}
              {policy.ruleResults.length > 0 && (
                <GovTable minWidth={620}>
                  <thead>
                    <tr><th>Policy ID</th><th>Category</th><th>Effect</th><th>Status</th><th>Reason</th></tr>
                  </thead>
                  <tbody>
                    {policy.ruleResults.map((rule, index) => (
                      <tr key={index}>
                        <td className="gov-mono">{String(rule.policyId ?? "—")}</td>
                        <td>{String(rule.category ?? "—")}</td>
                        <td><GovPill tone={effectTone(rule.effect)}>{String(rule.effect ?? "—")}</GovPill></td>
                        <td>{String(rule.status ?? "—")}</td>
                        <td>{String(rule.reason ?? "—")}</td>
                      </tr>
                    ))}
                  </tbody>
                </GovTable>
              )}
            </div>
          ))
        )}
      </GovDetailSection>

      <GovDetailSection title="Guardrail evaluation">
        {guardrails.length === 0 ? (
          <span className="gov-meta">No guardrail event is present in this trace.</span>
        ) : (
          guardrails.map((guardrail) => (
            <div key={guardrail.id} className="gov-evidence-block">
              <div className="gov-evidence-row">
                Guardrail action: <GovPill tone={guardrailTone(guardrail.action)}>{guardrail.action}</GovPill>
              </div>
              {guardrail.reasons.length > 0 && <ul className="gov-list">{guardrail.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>}
              {guardrail.interventions.length > 0 && (
                <GovTable minWidth={420}>
                  <thead>
                    <tr><th>Phase</th><th>Type</th><th>Summary</th></tr>
                  </thead>
                  <tbody>
                    {guardrail.interventions.map((intervention, index) => (
                      <tr key={index}>
                        <td>{String(intervention.phase ?? "—")}</td>
                        <td className="gov-mono">{String(intervention.type ?? "—")}</td>
                        <td>{String(intervention.summary ?? "—")}</td>
                      </tr>
                    ))}
                  </tbody>
                </GovTable>
              )}
            </div>
          ))
        )}
      </GovDetailSection>

      <GovDetailSection title="Model version & RAG chunks">
        <div className="gov-form-grid">
          <GovField label="Model" value={<strong>{model.selectedModel}</strong>} />
          <GovField label="Requested model" value={model.requestedModel} />
          <GovField label="Provider" value={model.provider} />
          <GovField label="Latency" value={`${model.latencyMs} ms`} />
          <GovField label="Confidence" value={`${Math.round(model.confidence * 100)}%`} />
        </div>
        <GovField label="Retrieval query" value={rag.query ? <code className="gov-mono">{rag.query}</code> : undefined} empty="No retrieval event on this trace." />
        {rag.chunks.length === 0 ? (
          <GovPill>No RAG chunks retrieved</GovPill>
        ) : (
          rag.chunks.map((chunk, index) => (
            <div key={`${chunk.documentId ?? chunk.id ?? index}`} className="gov-evidence-block">
              <strong>{index + 1}. {String(chunk.title ?? chunk.documentId ?? chunk.id ?? "Governed document chunk")}</strong>
              <div className="gov-meta" style={{ margin: 0 }}>{String(chunk.excerpt ?? chunk.content ?? "Chunk excerpt unavailable in this audit event.")}</div>
            </div>
          ))
        )}
      </GovDetailSection>

        </>
      )}

      <GovDetailSection title="Chain of custody verification" tone={verification?.verified ? "success" : "danger"}>
        <GovField label="Global vault chain verification" value={<GovPill tone={verification?.verified ? "success" : "danger"}>{verification?.verified ? "Passed" : "Failed"}</GovPill>} />
        <GovField label="Previous hash" value={<code className="gov-mono">{formatAuditHash(event.integrity.previousHash)}</code>} />
        <GovField
          label="Current hash (SHA-256)"
          value={<code className="gov-mono">{formatAuditHash(event.integrity.eventHash)}</code>}
          sub={<GovButton onClick={() => void copyHash()}>Copy hash</GovButton>}
        />
      </GovDetailSection>
    </>
  );
}
