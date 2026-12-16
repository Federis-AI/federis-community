import { useState } from "react";

import type { ApprovedModelRecord } from "@federis/contracts";

import { GovButton, GovNotice } from "./governance-ui.js";
import { PersonName } from "./PersonName.js";
import { PersonPicker } from "./PersonPicker.js";

// The forms behind the model inventory's lifecycle actions (ModelLedgerPanel):
// suspend or reactivate a route, request and decide decommissioning, purge.
// Each holds its own fields and hands the finished values to `onSubmit`, which
// returns the success message or throws the API's refusal. Who acts is the
// signed-in principal on the server, so no form asks for it.

type Mrmf = NonNullable<ApprovedModelRecord["mrmf"]>;

const MIN_TEXT = 10;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs one form's write: busy flag, then the success text or the API's refusal. */
export const useAction = (onDone?: () => void) => {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (action: () => Promise<string>): Promise<boolean> => {
    setBusy(true);
    setResult(null);
    try {
      setResult({ ok: true, text: await action() });
      onDone?.();
      return true;
    } catch (error) {
      setResult({ ok: false, text: errorText(error) });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, result, run };
};

export function Feedback({ result }: { result: { ok: boolean; text: string } | null }) {
  if (!result) return null;
  return <GovNotice tone={result.ok ? "success" : "danger"}>{result.text}</GovNotice>;
}

const longEnough = (text: string) => text.trim().length >= MIN_TEXT;

/** A reason (audited, at least 10 characters) with its confirm button; used for suspension and purge. */
export function ReasonForm({
  label,
  placeholder,
  submitLabel,
  tone,
  onSubmit,
  onCancel
}: {
  label: string;
  placeholder?: string;
  submitLabel: string;
  tone?: "danger" | "warning" | "success";
  onSubmit: (reason: string) => Promise<string>;
  onCancel?: () => void;
}) {
  const [reason, setReason] = useState("");
  const action = useAction();
  return (
    <div className="gov-stack">
      <label className="form-group form-label">
        {label}
        <textarea className="form-textarea" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} placeholder={placeholder ?? "At least 10 characters. Kept in the audit trail."} />
      </label>
      <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: "8px" }}>
        {onCancel && (
          <GovButton tone="neutral" onClick={onCancel}>
            Cancel
          </GovButton>
        )}
        <GovButton tone={tone ?? "neutral"} disabled={action.busy || !longEnough(reason)} onClick={() => void action.run(() => onSubmit(reason.trim()))}>
          {action.busy ? "Working…" : submitLabel}
        </GovButton>
      </div>
      <Feedback result={action.result} />
    </div>
  );
}

export type DecommissionRequestValues = { approverId: string; reason: string; archiveRef?: string };

/** Asks for a decommissioning: the requester is the signed-in person, the approver is chosen by name. */
export function DecommissionRequestForm({
  currentUserId,
  onSubmit,
  onCancel
}: {
  currentUserId: string | undefined;
  onSubmit: (values: DecommissionRequestValues) => Promise<string>;
  onCancel: () => void;
}) {
  const [approverId, setApproverId] = useState("");
  const [reason, setReason] = useState("");
  const [archiveRef, setArchiveRef] = useState("");
  const action = useAction();
  const sameAsRequester = approverId !== "" && approverId === currentUserId;
  return (
    <div className="gov-stack">
      <GovNotice tone="warning">
        Decommissioning needs two people. You ask for it here, and the person you choose approves it in their own session before anything changes. Once approved, it starts the archive retention window and cannot be undone through this control (RBI MRMF §21-24).
      </GovNotice>
      <div className="form-group" style={{ marginBottom: 0 }}>
        <label className="form-label" htmlFor="decommission-approver">
          Approver (a different person from you)
        </label>
        <PersonPicker id="decommission-approver" value={approverId} onChange={setApproverId} placeholder="Search by name or email" scope="model-requests" />
      </div>
      {sameAsRequester && <GovNotice tone="danger">The approver must be a different person from you.</GovNotice>}
      <div className="form-group" style={{ marginBottom: 0 }}>
        <label className="form-label" htmlFor="decommission-reason">
          Reason for decommissioning
        </label>
        <textarea id="decommission-reason" className="form-textarea" rows={3} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="At least 10 characters." />
      </div>
      <div className="form-group" style={{ marginBottom: 0 }}>
        <label className="form-label" htmlFor="decommission-archive">
          Archive reference (optional)
        </label>
        <input id="decommission-archive" className="form-input" value={archiveRef} onChange={(event) => setArchiveRef(event.target.value)} placeholder="worm://model-archive/..." />
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: "8px" }}>
        <GovButton tone="neutral" onClick={onCancel}>
          Cancel
        </GovButton>
        <GovButton
          tone="warning"
          disabled={action.busy || approverId === "" || sameAsRequester || !longEnough(reason)}
          onClick={() => void action.run(() => onSubmit({ approverId, reason: reason.trim(), ...(archiveRef.trim() ? { archiveRef: archiveRef.trim() } : {}) }))}
        >
          {action.busy ? "Requesting…" : "Request decommissioning"}
        </GovButton>
      </div>
      <Feedback result={action.result} />
    </div>
  );
}

type PendingDecommission = NonNullable<Mrmf["pendingDecommission"]>;

/**
 * A decommissioning waiting for its approval. Everyone sees who asked and who
 * must decide; only the chosen approver (who holds the authority) gets the
 * decision, with neither outcome pre-selected and a note required.
 */
export function DecommissionPending({
  pending,
  currentUserId,
  canDecide,
  onDecide
}: {
  pending: PendingDecommission;
  currentUserId: string | undefined;
  canDecide: boolean;
  onDecide: (decision: { outcome: "APPROVED" | "REJECTED"; note: string }) => Promise<string>;
}) {
  const [note, setNote] = useState("");
  const action = useAction();
  const mayDecide = canDecide && currentUserId !== undefined && currentUserId === pending.approverId && currentUserId !== pending.requestedBy;
  return (
    <div className="gov-stack">
      <GovNotice tone="warning">
        Decommissioning is waiting for approval. Requested by <PersonName id={pending.requestedBy} fallback="unknown" /> on {new Date(pending.requestedAt).toLocaleDateString()}; to be decided by{" "}
        <PersonName id={pending.approverId} fallback="the chosen approver" />. Reason: {pending.reason}
      </GovNotice>
      {mayDecide && (
        <>
          <label className="form-group form-label">
            Your decision note
            <textarea className="form-textarea" rows={2} value={note} onChange={(event) => setNote(event.target.value)} placeholder="At least 10 characters." />
          </label>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <GovButton tone="warning" disabled={action.busy || !longEnough(note)} onClick={() => void action.run(() => onDecide({ outcome: "APPROVED", note: note.trim() }))}>
              Approve decommissioning
            </GovButton>
            <GovButton tone="neutral" disabled={action.busy || !longEnough(note)} onClick={() => void action.run(() => onDecide({ outcome: "REJECTED", note: note.trim() }))}>
              Reject
            </GovButton>
          </div>
          <Feedback result={action.result} />
        </>
      )}
    </div>
  );
}
