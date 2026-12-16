import { BarChart3 } from "lucide-react";
import { useState } from "react";

import { fmt, fmtINR, pct, usageTone, type DeptTokenRow } from "../../lib/token-usage.js";
import { GovButton, GovCard, GovEmpty, GovSectionHead, GovTable } from "../governance-ui.js";
import { TableSkeleton } from "../LoadingSkeleton.js";
import { TrendBadge, UsageMeter } from "./widgets.js";

// Each department's token consumption over the period against its monthly budget.

type Sort = "totalTokens" | "costINR" | "users";
const SORTS: ReadonlyArray<{ id: Sort; label: string }> = [
  { id: "totalTokens", label: "Tokens" },
  { id: "costINR", label: "Cost" },
  { id: "users", label: "Users" }
];

export function DepartmentsTab({ departments, loading }: { departments: DeptTokenRow[]; loading: boolean }) {
  const [sort, setSort] = useState<Sort>("totalTokens");
  const byTokens = [...departments].sort((a, b) => b.totalTokens - a.totalTokens);
  const maxTokens = byTokens[0]?.totalTokens ?? 0;
  const ordered = [...departments].sort((a, b) => (sort === "costINR" ? (b.costINR ?? 0) - (a.costINR ?? 0) : b[sort] - a[sort]));

  return (
    <>
      <GovCard>
        <GovSectionHead title={<span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><BarChart3 size={18} aria-hidden="true" /> Department Token Distribution</span>} />
        {!loading && departments.length === 0 ? (
          <GovEmpty>No department used tokens in this period.</GovEmpty>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 13.5 }}>
            {byTokens.map((department) => {
              const share = pct(department.totalTokens, department.quotaTokens);
              return (
                <div key={department.department}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 5, flexWrap: "wrap" }}>
                    <strong>{department.department}</strong>
                    <span style={{ display: "inline-flex", gap: 16, alignItems: "center" }}>
                      <span className="gov-mono"><strong>{fmt(department.totalTokens)}</strong></span>
                      <span className="gov-meta" style={{ margin: 0 }}>{department.quotaTokens > 0 ? `${share}% of budget` : "no budget set"}</span>
                      <TrendBadge trend={department.trend} />
                    </span>
                  </div>
                  <div className="gov-meter" style={{ height: 10 }}>
                    <span data-tone={department.quotaTokens > 0 ? usageTone(share) : "info"} style={{ width: `${maxTokens > 0 ? Math.round((department.totalTokens / maxTokens) * 100) : 0}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </GovCard>

      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title="Department Breakdown"
          actions={
            <span style={{ display: "inline-flex", gap: 6 }}>
              {SORTS.map((entry) => (
                <GovButton key={entry.id} tone={sort === entry.id ? "info" : "neutral"} aria-pressed={sort === entry.id} onClick={() => setSort(entry.id)}>
                  {entry.label}
                </GovButton>
              ))}
            </span>
          }
        />
        <GovTable minWidth={760}>
          <thead>
            <tr>
              <th>Department</th>
              <th>Users</th>
              <th>Total tokens</th>
              <th>Input / Output</th>
              <th>Requests</th>
              <th>Quota usage</th>
              <th>Cost (INR)</th>
              <th>Trend</th>
            </tr>
          </thead>
          <tbody>
            {loading && departments.length === 0 ? (
              <TableSkeleton rows={3} columns={8} label="Loading departments" />
            ) : (
              ordered.map((department) => (
                <tr key={department.department} className="gov-request-row">
                  <td><strong>{department.department}</strong></td>
                  <td className="gov-mono">{department.users}</td>
                  <td className="gov-mono"><strong>{fmt(department.totalTokens)}</strong></td>
                  <td style={{ fontSize: 12 }}>
                    <div style={{ color: "var(--gov-info)" }}>{fmt(department.tokensIn)} in</div>
                    <div style={{ color: "var(--gov-warning)" }}>{fmt(department.tokensOut)} out</div>
                  </td>
                  <td className="gov-mono">{department.requests.toLocaleString()}</td>
                  <td style={{ minWidth: 160 }}>
                    <UsageMeter used={department.totalTokens} total={department.quotaTokens} />
                  </td>
                  <td className="gov-mono">{department.costINR !== undefined ? fmtINR(department.costINR) : "—"}</td>
                  <td>
                    <TrendBadge trend={department.trend} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </GovTable>
      </GovCard>
    </>
  );
}
