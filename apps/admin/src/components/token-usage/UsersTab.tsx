import { Users } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { fetchUserQuotaOverride } from "../../lib/api.js";
import { fmt, sortUsers, type UserSort, type UserTokenRow } from "../../lib/token-usage.js";
import { GovButton, GovCard, GovEmpty, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovPager } from "../GovPager.js";
import { TableSkeleton } from "../LoadingSkeleton.js";
import { QuotaOverrideModal, type QuotaOverride } from "./QuotaOverrideModal.js";
import { TrendBadge, UsageMeter } from "./widgets.js";

// Each user's token consumption over the period, with their quota override.

const PAGE_SIZE = 15;
const SORTS: ReadonlyArray<{ id: UserSort; label: string }> = [
  { id: "totalTokens", label: "Tokens" },
  { id: "requests", label: "Requests" }
];

export function UsersTab({ users, loading, periodLabel, onQuotaChanged }: { users: UserTokenRow[]; loading: boolean; periodLabel: string; onQuotaChanged: () => Promise<void> }) {
  const [sort, setSort] = useState<UserSort>("totalTokens");
  const [direction, setDirection] = useState<"desc" | "asc">("desc");
  const [page, setPage] = useState(1);
  const [overrides, setOverrides] = useState<Record<string, QuotaOverride>>({});
  const [editing, setEditing] = useState<UserTokenRow | null>(null);

  const ordered = useMemo(() => sortUsers(users, sort, direction), [users, sort, direction]);
  const visible = ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const visibleKey = visible.map((user) => user.userId).join("|");

  // The overrides of the users on screen only, not of everyone in the period.
  const loadOverrides = useCallback(async () => {
    const entries = await Promise.all(visible.map(async (user) => [user.userId, await fetchUserQuotaOverride(user.userId).catch(() => null)] as const));
    setOverrides(Object.fromEntries(entries));
  }, [visibleKey]);

  useEffect(() => {
    void loadOverrides();
  }, [loadOverrides]);

  const choose = (next: UserSort) => {
    if (next === sort) setDirection((current) => (current === "desc" ? "asc" : "desc"));
    else {
      setSort(next);
      setDirection("desc");
    }
    setPage(1);
  };

  return (
    <GovCard>
      <GovSectionHead
        title={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Users size={18} aria-hidden="true" /> User Token Consumption <span className="gov-meta" style={{ margin: 0 }}>({users.length} users · {periodLabel})</span>
          </span>
        }
        actions={
          <span style={{ display: "inline-flex", gap: 6 }}>
            {SORTS.map((entry) => (
              <GovButton key={entry.id} tone={sort === entry.id ? "info" : "neutral"} aria-pressed={sort === entry.id} onClick={() => choose(entry.id)}>
                {entry.label}
                {sort === entry.id ? (direction === "desc" ? " ↓" : " ↑") : ""}
              </GovButton>
            ))}
          </span>
        }
      />
      {!loading && users.length === 0 ? (
        <GovEmpty>No governed AI requests by any user in this period.</GovEmpty>
      ) : (
        <div className="gov-audit-table">
          <GovTable minWidth={900}>
            <thead>
              <tr>
                <th>User</th>
                <th>Department</th>
                <th>Total tokens</th>
                <th>Input / Output</th>
                <th>Requests</th>
                <th>Quota</th>
                <th>vs last period</th>
                <th>Top model</th>
                <th>Last active</th>
                <th style={{ textAlign: "right" }}>Quota override</th>
              </tr>
            </thead>
            <tbody>
              {loading && users.length === 0 ? (
                <TableSkeleton rows={5} columns={10} label="Loading users" />
              ) : (
                visible.map((user) => {
                  const budget = overrides[user.userId]?.token_budget_monthly ?? 0;
                  return (
                    <tr key={user.userId} className="gov-request-row">
                      <td>
                        <strong>{user.displayName}</strong>
                        <div className="gov-meta gov-mono" style={{ margin: 0, fontSize: 11 }} title={user.userId}>{user.userId.length > 20 ? `${user.userId.slice(0, 10)}…` : user.userId}</div>
                      </td>
                      <td>
                        <GovPill>{user.department}</GovPill>
                      </td>
                      <td className="gov-mono"><strong>{fmt(user.totalTokens)}</strong></td>
                      <td style={{ fontSize: 12 }}>
                        <div style={{ color: "var(--gov-info)" }}>{fmt(user.tokensIn)} in</div>
                        <div style={{ color: "var(--gov-warning)" }}>{fmt(user.tokensOut)} out</div>
                      </td>
                      <td className="gov-mono">{user.requests.toLocaleString()}</td>
                      <td style={{ minWidth: 160 }}>
                        {budget > 0 ? (
                          <>
                            <UsageMeter used={user.totalTokens} total={budget} />
                            <div className="gov-meta" style={{ margin: "3px 0 0", fontSize: 11 }}>{fmt(user.totalTokens)} / {fmt(budget)}</div>
                          </>
                        ) : (
                          <span className="gov-meta" style={{ margin: 0 }}>No quota override</span>
                        )}
                      </td>
                      <td>
                        <TrendBadge trend={user.trend} pct={user.trendPct} />
                      </td>
                      <td className="gov-mono" style={{ fontSize: 12, overflowWrap: "anywhere" }}>{user.topModel}</td>
                      <td style={{ fontSize: 12 }}>{user.lastActive}</td>
                      <td>
                        <div className="gov-row-actions">
                          <GovButton tone="info" onClick={() => setEditing(user)}>
                            Edit Quota
                          </GovButton>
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
      {users.length > PAGE_SIZE && <GovPager total={users.length} page={page} pageSize={PAGE_SIZE} onPageChange={setPage} />}
      {editing && (
        <QuotaOverrideModal
          user={editing}
          override={overrides[editing.userId] ?? null}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            await Promise.all([loadOverrides(), onQuotaChanged()]);
          }}
        />
      )}
    </GovCard>
  );
}
