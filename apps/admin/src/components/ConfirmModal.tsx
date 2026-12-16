import { useState } from "react";

import { GovButton } from "./governance-ui.js";
import { GovernanceModal } from "./GovernanceModal.js";

/** Asks before something that cannot be undone, and says what it is about to do. */
export function ConfirmModal({
  title,
  message,
  confirmLabel,
  busyLabel,
  onConfirm,
  onClose
}: {
  title: string;
  message: string;
  confirmLabel: string;
  busyLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <GovernanceModal flat title={title} subtitle={message} onClose={onClose}>
      <div className="gov-modal-actions">
        <GovButton onClick={onClose}>Cancel</GovButton>
        <GovButton
          tone="danger"
          variant="primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? busyLabel : confirmLabel}
        </GovButton>
      </div>
    </GovernanceModal>
  );
}
