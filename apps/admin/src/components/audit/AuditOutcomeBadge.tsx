import type { AuditOutcomeSummary, AuditOutcomeTone } from "../../lib/audit-events.js";
import { GovPill, type GovTone } from "../governance-ui.js";

const TONE: Record<AuditOutcomeTone, GovTone> = { allow: "success", deny: "danger", warn: "warning", neutral: "neutral" };

/** An audit event's allow / deny / constrained verdict, with its reason on hover; a dash when it has none. */
export function AuditOutcomeBadge({ outcome }: { outcome: AuditOutcomeSummary | null }) {
  if (!outcome) return <span className="gov-meta" style={{ margin: 0 }}>—</span>;
  return (
    <GovPill tone={TONE[outcome.tone]} title={outcome.reason}>
      {outcome.label}
    </GovPill>
  );
}
