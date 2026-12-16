import type { AuditEvent, AuditLogResponse } from "@federis/contracts";
import { Check } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { exportAudit, exportAuditProof, fetchAudit, fetchAuditAll, isLiveMode, type AuditProofOfExecution } from "../../lib/api.js";
import { auditCsv, datetimeLocalToIso, formatAuditHash, getAuditEventOutcome } from "../../lib/audit-events.js";
import { GovButton, GovCard, GovEmpty, GovField, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovPager } from "../GovPager.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { Skeleton, TableSkeleton } from "../LoadingSkeleton.js";
import { Tooltip } from "../Tooltip.js";
import { AuditEvidenceModal } from "./AuditEvidenceModal.js";
import { AuditOutcomeBadge } from "./AuditOutcomeBadge.js";

// The cryptographic audit ledger: chain integrity, filters by time, event type
// and actor, and the chain-of-custody records one server page at a time. The
// filters and the paging both run on the server.

const PAGE_SIZES = [10, 30, 50, 100] as const;
const DEFAULT_PAGE_SIZE = 30;
const CSV_CAP = 10_000;

type Filters = { actor: string; eventType: string; from: string; to: string };
const NO_FILTERS: Filters = { actor: "", eventType: "", from: "", to: "" };

type ExportReport = { lines: string[]; verified: boolean };

export function AuditLedgerSection({ activeTenant, showToast }: { activeTenant: string; showToast: (text: string, type?: "success" | "error" | "info") => void }) {
  // What is typed in the filter bar; applying it is what fires a server request.
  const [draft, setDraft] = useState<Filters>(NO_FILTERS);
  const [applied, setApplied] = useState<Filters>(NO_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [eventTypes, setEventTypes] = useState<string[]>([]);
  const [proofExporting, setProofExporting] = useState(false);
  const [proof, setProof] = useState<AuditProofOfExecution | null>(null);
  // Only the current page is held; `total` counts every matching event of every type.
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  // Until the first page returns, the verification and totals are unknown: placeholders, not "unavailable" / 0.
  const [loaded, setLoaded] = useState(false);
  const [verification, setVerification] = useState<AuditLogResponse["verification"] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<AuditEvent | null>(null);
  const [exportReport, setExportReport] = useState<ExportReport | null>(null);

  const serverFilters = useCallback(
    () => ({
      actorContains: applied.actor.trim() || undefined,
      eventType: applied.eventType || undefined,
      from: datetimeLocalToIso(applied.from, "start"),
      to: datetimeLocalToIso(applied.to, "end")
    }),
    [applied]
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setLoadError(null);
      const logs = await fetchAudit({ ...serverFilters(), limit: pageSize, offset: (page - 1) * pageSize });
      setEvents(logs.events);
      setTotal(logs.total ?? logs.events.length);
      setVerification(logs.verification);
      if (logs.eventTypes) setEventTypes(logs.eventTypes);
    } catch (err: unknown) {
      setEvents([]);
      setTotal(0);
      setVerification(null);
      setLoadError(err instanceof Error ? err.message : "Failed to load live audit records.");
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, [serverFilters, page, pageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  const applyFilters = (next: Filters) => {
    setPage(1);
    setApplied(next);
  };

  const exportCsv = async () => {
    try {
      const { events: all, total: matching, truncated } = await fetchAuditAll(serverFilters(), CSV_CAP);
      if (all.length === 0) return showToast("No audit events match the current filters.", "info");
      const url = URL.createObjectURL(new Blob([auditCsv(all, activeTenant)], { type: "text/csv" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `audit-ledger-${activeTenant}-${new Date().toISOString().split("T")[0]}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      showToast(truncated ? `Exported the newest ${all.length} of ${matching} matching events to CSV.` : `Exported ${all.length} audit event(s) to CSV.`, truncated ? "info" : "success");
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to export CSV.", "error");
    }
  };

  const exportProof = async (target: { eventId?: string; traceId?: string } = {}) => {
    setProofExporting(true);
    try {
      const bundle = await exportAuditProof(target);
      setProof(bundle);
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `federis-proof-of-execution-${bundle.trace.traceId || Date.now()}.json`;
      link.click();
      URL.revokeObjectURL(url);
      showToast("Proof of Execution bundle exported from the live audit vault.");
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to export the Proof of Execution bundle.", "error");
    } finally {
      setProofExporting(false);
    }
  };

  const handleExport = async () => {
    try {
      const res = await exportAudit({ ...serverFilters(), format: "ndjson" });
      setExportReport({
        verified: Boolean(res.verification.verified),
        lines: [
          `Export ${res.exportId} returned ${res.verification.eventCount} audit event(s).`,
          `Chain verification reported by the API: ${res.verification.verified ? "VERIFIED" : "NOT VERIFIED"}.`,
          `Chain head: ${res.verification.chainHeadHash || "unavailable"}.`,
          `File: ${res.fileName}`
        ]
      });
      const blob = new Blob([res.payload || JSON.stringify(res, null, 2)], { type: res.contentType || "application/x-ndjson" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = res.fileName || `federis-audit-export-${Date.now()}.ndjson`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      showToast(`Downloaded ${res.verification.eventCount} API-returned audit event(s).`, "success");
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to export logs.", "error");
    }
  };

  const live = isLiveMode();

  return (
    <>
      <GovCard>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Cryptographic Governance Audit Ledger
              <Tooltip text="Immutable, tamper-evident log of all platform decisions. Each event is SHA-256 hashed together with the previous block's hash, so altering any record breaks the chain." />
            </span>
          }
          description="Secure chain of custody event logs verified via SHA-256 parent block integrity hashing."
          actions={
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <GovButton onClick={() => void exportCsv()}>Export CSV</GovButton>
              <GovButton onClick={() => void handleExport()}>Export Ledger (NDJSON)</GovButton>
              <GovButton variant="primary" disabled={proofExporting} onClick={() => void exportProof()}>
                {proofExporting ? "Generating…" : "Export Proof of Execution"}
              </GovButton>
            </div>
          }
        />
        {!loaded ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }} aria-busy="true" aria-label="Verifying audit chain">
            <Skeleton width="9em" />
            <Skeleton width="8em" />
            <Skeleton width="11em" />
          </div>
        ) : (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <GovPill tone={verification?.verified ? "success" : "danger"} icon={verification?.verified ? "check" : undefined}>
              {verification?.verified ? "Integrity Verified" : "Integrity Unavailable"}
            </GovPill>
            <GovPill tone={live ? "success" : "warning"}>{live ? "Live Audit API" : "Validation Profile"}</GovPill>
            <span className="gov-meta gov-mono" style={{ margin: 0 }}>
              Head: {formatAuditHash(verification?.chainHeadHash)}
            </span>
          </div>
        )}
      </GovCard>

      <GovCard style={{ marginTop: 14 }}>
        {loadError && <GovNotice tone="danger">Could not load live audit records: {loadError}</GovNotice>}
        <form
          style={{ display: "flex", gap: 12, alignItems: "flex-end", flexWrap: "wrap" }}
          onSubmit={(event) => {
            event.preventDefault();
            applyFilters(draft);
          }}
        >
          <label className="gov-field" style={{ margin: 0 }}>
            From
            <input type="datetime-local" className="form-input" aria-label="Audit events from date and time" value={draft.from} onChange={(event) => setDraft({ ...draft, from: event.target.value })} />
          </label>
          <label className="gov-field" style={{ margin: 0 }}>
            To
            <input type="datetime-local" className="form-input" aria-label="Audit events to date and time" value={draft.to} onChange={(event) => setDraft({ ...draft, to: event.target.value })} />
          </label>
          <label className="gov-field" style={{ margin: 0 }}>
            Event type
            <select className="form-select" aria-label="Event type" value={draft.eventType} onChange={(event) => setDraft({ ...draft, eventType: event.target.value })}>
              <option value="">All event types</option>
              {eventTypes.map((type) => (
                <option key={type} value={type}>{type}</option>
              ))}
            </select>
          </label>
          <label className="gov-field" style={{ flex: 1, minWidth: 160, margin: 0 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Actor ID
              <Tooltip text="Events performed by an actor whose id contains this text, ignoring case. Leave blank for every actor." />
            </span>
            <input type="text" className="form-input" placeholder="e.g. analyst_l2_india" value={draft.actor} onChange={(event) => setDraft({ ...draft, actor: event.target.value })} />
          </label>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <GovButton type="submit" tone="info" variant="primary">
            Apply Filters
          </GovButton>
          {(draft.from || draft.to || draft.eventType || draft.actor || applied !== NO_FILTERS) && (
            <GovButton
              onClick={() => {
                setDraft(NO_FILTERS);
                applyFilters(NO_FILTERS);
              }}
            >
              Clear
            </GovButton>
          )}
          </div>
        </form>
      </GovCard>

      {proof && (
        <GovCard style={{ marginTop: 14 }}>
          <GovSectionHead title="Latest proof of execution" description="Exported from the live audit vault and downloaded as JSON." />
          <div className="gov-form-grid">
            <GovField label="Proof" value={<code className="gov-mono">{proof.proofId}</code>} />
            <GovField label="Trace" value={<code className="gov-mono">{proof.trace.traceId || "No trace"}</code>} />
            <GovField label="Vault" value={`${proof.vault.mode} / ${proof.vault.signed ? "signed" : "unsigned"}`} />
            <GovField label="Proof hash" value={<code className="gov-mono">{formatAuditHash(proof.proofHash)}</code>} />
            <GovField
              label="Actor"
              value={proof.identity.actorName ?? proof.identity.actorUserId}
              sub={proof.identity.actorName ? <code className="gov-mono">{proof.identity.actorUserId}</code> : undefined}
            />
          </div>
        </GovCard>
      )}

      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Chain-Of-Custody Ledger Records
              <Tooltip text="Sequentially chained audit events. The hash of each block includes the previous block's hash, so the chain is only intact if no record was changed or removed." />
            </span>
          }
          description={loaded ? `Newest events first (${total} matching, every event type included).` : "Newest events first, every event type included."}
        />
        {loaded && !loading && events.length === 0 ? (
          <GovEmpty>No audit ledger records found.</GovEmpty>
        ) : (
          <div className="gov-audit-table">
          <GovTable minWidth={900}>
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>User ID</th>
                <th>Event Type</th>
                <th>Outcome</th>
                <th>Summary / Reason</th>
                <th>Cryptographic Integrity Evidence</th>
                <th style={{ textAlign: "right" }}>Detail</th>
              </tr>
            </thead>
            <tbody>
              {loading || !loaded ? (
                <TableSkeleton rows={8} columns={7} label="Loading audit ledger" />
              ) : (
                events.map((event) => {
                  const outcome = getAuditEventOutcome(event);
                  return (
                    <tr key={event.id} className="gov-request-row">
                      <td>{new Date(event.occurredAt).toLocaleString()}</td>
                      <td>
                        <code className="gov-mono" style={{ overflowWrap: "break-word" }}>{event.actorUserId}</code>
                      </td>
                      <td>
                        <GovPill>{event.type}</GovPill>
                      </td>
                      <td>
                        <AuditOutcomeBadge outcome={outcome} />
                      </td>
                      <td>
                        <strong>{event.summary}</strong>
                        {outcome?.reason && <div className="gov-request__line">{outcome.reason}</div>}
                        <div className="gov-request__line gov-request__quiet" style={{ fontStyle: "normal" }}>
                          Trace ID: {event.traceId}
                        </div>
                      </td>
                      <td>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }} className="gov-mono">
                          <Check size={14} color="var(--gov-success)" aria-hidden="true" />
                          <span className="gov-meta" style={{ margin: 0 }}>
                            Block: {event.integrity.eventHash.substring(0, 10)}...
                          </span>
                        </span>
                      </td>
                      <td>
                        <div className="gov-row-actions">
                          <GovButton onClick={() => setSelected(event)}>Inspect Evidence</GovButton>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </GovTable>
          </div>
        )}
        <GovPager
          total={total}
          page={page}
          pageSize={pageSize}
          onPageChange={setPage}
          pageSizeOptions={PAGE_SIZES}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setPage(1);
          }}
        />
      </GovCard>

      {selected && <AuditEvidenceModal event={selected} showToast={showToast} onClose={() => setSelected(null)} onExportTrace={() => void exportProof({ traceId: selected.traceId })} exporting={proofExporting} />}
      {exportReport && (
        <GovernanceModal flat title="Audit Export Verification" subtitle="Verification details reported by the audit export API. No HSM or workload-identity claim is inferred by the UI." onClose={() => setExportReport(null)}>
          <GovNotice tone={exportReport.verified ? "success" : "danger"}>{exportReport.verified ? "The exported chain was verified by the API." : "The API did not verify the exported chain."}</GovNotice>
          <ul className="gov-list gov-mono" style={{ overflowWrap: "anywhere" }}>
            {exportReport.lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="gov-modal-actions">
            <GovButton tone="info" variant="primary" onClick={() => setExportReport(null)}>
              Done
            </GovButton>
          </div>
        </GovernanceModal>
      )}
    </>
  );
}
