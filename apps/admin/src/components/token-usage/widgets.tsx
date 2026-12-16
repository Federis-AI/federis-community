import { TrendingDown, TrendingUp } from "lucide-react";

import { MODEL_STATUS_TONE, RUNTIME_LABEL, RUNTIME_TONE, pct, usageTone, type ModelRuntime, type ModelStatus, type Trend } from "../../lib/token-usage.js";
import { GovPill } from "../governance-ui.js";

/** How much of a budget is used: a meter and the share, or "No budget" when there is none. */
export function UsageMeter({ used, total }: { used: number; total: number }) {
  if (total <= 0) return <span className="gov-meta" style={{ margin: 0 }}>No budget</span>;
  const share = Math.min(100, pct(used, total));
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 140 }}>
      <div className="gov-meter" style={{ flex: 1 }} role="progressbar" aria-valuenow={share} aria-valuemin={0} aria-valuemax={100}>
        <span data-tone={usageTone(share)} style={{ width: `${share}%` }} />
      </div>
      <span className="gov-meta" style={{ margin: 0, minWidth: 32, textAlign: "right" }}>{share}%</span>
    </div>
  );
}

/** More tokens than the period before is bad news (red); fewer is good. */
export function TrendBadge({ trend, pct: change }: { trend: Trend; pct?: number }) {
  if (trend === "up") return <span className="gov-trend" data-trend="up"><TrendingUp size={12} aria-hidden="true" />+{change ?? 0}%</span>;
  if (trend === "down") return <span className="gov-trend" data-trend="down"><TrendingDown size={12} aria-hidden="true" />-{change ?? 0}%</span>;
  return <span className="gov-meta" style={{ margin: 0 }}>—</span>;
}

export const RuntimePill = ({ runtime }: { runtime: ModelRuntime }) => <GovPill tone={RUNTIME_TONE[runtime]}>{RUNTIME_LABEL[runtime]}</GovPill>;
export const ModelStatusPill = ({ status }: { status: ModelStatus }) => <GovPill tone={MODEL_STATUS_TONE[status]}>{status}</GovPill>;
