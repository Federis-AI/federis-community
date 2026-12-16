import { GovButton, GovPill, type GovTone } from "./governance-ui.js";
import { GovernanceModal } from "./GovernanceModal.js";

// A notice the console shows in a dialog: a blocked action, or an alert with
// no screen of its own. The type says what kind it is; the evidence, when
// there is some, is shown as the system reported it.

export type InspectorItem = { name: string; type?: string | undefined; desc?: string | undefined; details?: string | undefined };

const TONE: Record<string, GovTone> = { authorization: "warning", alert: "danger" };

const typeLabel = (type: string): string => type.replace(/[-_]/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());

export function InspectorModal({ item, onClose }: { item: InspectorItem; onClose: () => void }) {
  return (
    <GovernanceModal flat title={item.name} onClose={onClose}>
      {item.type && (
        <div style={{ marginBottom: 12 }}>
          <GovPill tone={TONE[item.type] ?? "neutral"}>{typeLabel(item.type)}</GovPill>
        </div>
      )}
      <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: "var(--text-primary)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.desc || "No further details are documented."}</p>
      {item.details && (
        <>
          <h3 className="opa-subhead" style={{ margin: "16px 0 8px" }}>Evidence</h3>
          <pre className="gov-pre" style={{ maxHeight: 160 }}>{item.details}</pre>
        </>
      )}
      <div className="gov-modal-actions" style={{ marginTop: 16 }}>
        <GovButton onClick={onClose}>Close</GovButton>
      </div>
    </GovernanceModal>
  );
}
