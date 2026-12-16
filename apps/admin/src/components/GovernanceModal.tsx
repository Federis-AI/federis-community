import React, { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

import { typeScale } from "../ui/typeScale.js";

// The one dialog the MRMF governance screens use, on the console's modal
// styles (.modal-overlay / .modal-content / .modal-header in app.css):
// Escape and a click on the backdrop close it, the first field takes focus
// on open, and focus returns to what opened it on close.

export type GovernanceModalProps = {
  title: string;
  subtitle?: React.ReactNode | undefined;
  onClose: () => void;
  /** Wider dialog for reading-heavy content and multi-column forms (880px instead of the default 640px). */
  wide?: boolean | undefined;
  /** Fields keep their border when focused (no focus ring). */
  flat?: boolean | undefined;
  children: React.ReactNode;
};

export function GovernanceModal({ title, subtitle, onClose, wide = false, flat = false, children }: GovernanceModalProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    contentRef.current?.querySelector<HTMLElement>("input:not([type=hidden]), select, textarea")?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus();
    };
  }, [onClose]);

  return createPortal(
    // Only a click that starts and ends on the backdrop closes: selecting
    // text in a field and releasing outside the dialog does not.
    <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div
        ref={contentRef}
        className="modal-content"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={wide ? { maxWidth: "880px" } : undefined}
      >
        <div className="modal-header">
          <div style={{ minWidth: 0 }}>
            <h2 id={titleId} className="panel__title" style={{ margin: 0 }}>
              {title}
            </h2>
            {subtitle && <div style={{ ...typeScale.meta, marginTop: "2px", wordBreak: "break-word" }}>{subtitle}</div>}
          </div>
          <button type="button" className="btn btn--secondary btn--sm" onClick={onClose} aria-label="Close" title="Close">
            ✕
          </button>
        </div>
        {/* The dialog is portalled outside any screen: bring the kit's tokens with it. */}
        <div className={flat ? "gov gov-flat" : "gov"}>{children}</div>
      </div>
    </div>,
    document.body
  );
}
