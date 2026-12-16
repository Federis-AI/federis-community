import { Clock, UserRound, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import type { HumanEscalation } from "@federis/contracts";

// RBI MRMF §59(iii): a person can ask for a human on any answer, and an
// answer held for human review (§§60-61) is shown as held, not as an answer.

/** Same limit as RequestHumanEscalationSchema.reason on the server. */
export const ESCALATION_REASON_MAX_LENGTH = 1000;

const formatDue = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

/** Plain-language status of a human escalation request. */
export const escalationStatusText = (escalation: HumanEscalation): string => {
  switch (escalation.status) {
    case "QUEUED":
      return escalation.slaDueAt
        ? `A person will follow up — request queued, response due by ${formatDue(escalation.slaDueAt)}`
        : "A person will follow up — request queued";
    case "REQUESTED":
      return "Your request for a person has been recorded";
    case "ACKNOWLEDGED":
      return "A person has picked up your request";
    case "IN_PROGRESS":
      return "A person is working on your request";
    case "RESOLVED":
      return "Your request was resolved by a person";
    case "CLOSED":
      return "Your request for a person is closed";
  }
};

export const HumanEscalationStatusChip = ({ escalation }: { escalation: HumanEscalation }) => (
  <div className="handoff-chip" role="status" data-status={escalation.status.toLowerCase()}>
    <UserRound size={13} aria-hidden="true" />
    <span>{escalationStatusText(escalation)}</span>
    {escalation.resolutionNote && <small>{escalation.resolutionNote}</small>}
  </div>
);

export const HeldForReviewNotice = ({ message, dueAt }: { message: string; dueAt?: string | undefined }) => (
  <section className="held-notice" role="note" aria-label="Held for human review">
    <Clock size={16} aria-hidden="true" />
    <div>
      <strong>Held for human review</strong>
      <p>{message}</p>
      {dueAt && <small>Review due by {formatDue(dueAt)}</small>}
    </div>
  </section>
);

export const HumanHandoffDialog = ({
  submitting,
  error,
  onConfirm,
  onCancel
}: {
  submitting: boolean;
  error: string | null;
  onConfirm: (reason: string | undefined) => void;
  onCancel: () => void;
}) => {
  const [reason, setReason] = useState("");
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();
  const hintId = useId();

  useEffect(() => {
    fieldRef.current?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    const trimmed = reason.trim();
    onConfirm(trimmed ? trimmed : undefined);
  };

  return (
    <div
      className="handoff-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <form className="handoff-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onSubmit={submit}>
        <div className="handoff-dialog-head">
          <h2 id={titleId}>Talk to a person</h2>
          <button type="button" onClick={onCancel} aria-label="Close">
            <X size={15} />
          </button>
        </div>
        <p id={hintId}>
          A member of staff will review this answer and follow up with you. You can say what you need help with.
        </p>
        <label>
          <span>Reason (optional)</span>
          <textarea
            ref={fieldRef}
            value={reason}
            maxLength={ESCALATION_REASON_MAX_LENGTH}
            rows={3}
            aria-describedby={hintId}
            onChange={(event) => setReason(event.target.value)}
          />
          <small>{reason.length}/{ESCALATION_REASON_MAX_LENGTH}</small>
        </label>
        {error && <div className="handoff-error" role="alert">{error}</div>}
        <div className="handoff-dialog-actions">
          <button type="button" className="handoff-secondary" onClick={onCancel}>Cancel</button>
          <button type="submit" className="handoff-primary" disabled={submitting}>
            {submitting ? "Sending…" : "Request a person"}
          </button>
        </div>
      </form>
    </div>
  );
};
