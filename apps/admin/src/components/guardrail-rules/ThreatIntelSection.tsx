import { useEffect, useState } from "react";

import { fetchJailbreakStats, type JailbreakStats } from "../../lib/guardrail-rules.js";
import { GovCard, GovEmpty, GovSectionHead, GovStatGrid, GovSubTabs } from "../governance-ui.js";
import { SkeletonBox } from "../LoadingSkeleton.js";
import { CategoryBarChart, TrendLineChart } from "./JailbreakCharts.js";

// Categorised injection attacks the prompt-injection guardrail detected, over
// a window of days.

const WINDOWS = [7, 14, 30, 60] as const;
const TABS = WINDOWS.map((days) => ({ id: String(days), label: `${days}d` }));

export function ThreatIntelSection() {
  const [days, setDays] = useState<number>(30);
  const [stats, setStats] = useState<JailbreakStats | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    setLoading(true);
    fetchJailbreakStats(days)
      .then((next) => live && setStats(next))
      .catch(() => live && setStats(null))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [days]);

  return (
    <GovCard style={{ marginTop: 14 }}>
      <GovSectionHead
        title="Threat Intel — Jailbreak Attempts"
        description="Categorised injection attacks detected by the prompt-injection guardrail"
        actions={<GovSubTabs tabs={TABS} active={String(days)} onChange={(id) => setDays(Number(id))} label="Window in days" />}
      />
      {loading ? (
        <div aria-busy="true" aria-label="Loading threat intelligence">
          <SkeletonBox height="80px" radius="8px" />
        </div>
      ) : stats ? (
        <>
          <GovStatGrid
            minWidth={200}
            items={[
              { label: `Total attempts (${days}d)`, value: stats.totalAttempts, tone: stats.totalAttempts > 0 ? "danger" : "neutral" },
              { label: "Categories observed", value: stats.byCategory.length }
            ]}
          />
          <div className="gov-two-col" style={{ marginTop: 16 }}>
            <div>
              <div className="gov-evidence-block__label">By attack category</div>
              <CategoryBarChart data={stats.byCategory} />
            </div>
            <div>
              <div className="gov-evidence-block__label">Daily trend</div>
              <TrendLineChart data={stats.trend} />
            </div>
          </div>
        </>
      ) : (
        <GovEmpty>Threat intelligence data is not available.</GovEmpty>
      )}
    </GovCard>
  );
}
