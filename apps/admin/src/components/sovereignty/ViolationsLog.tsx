import { useCallback, useEffect, useState } from "react";

import { fetchSovereigntyViolations, type SovereigntyViolation } from "../../lib/api.js";
import { VIOLATIONS_PAGE_SIZE } from "../../lib/sovereignty.js";
import { timeAgo } from "../../lib/time-ago.js";
import { ActorCell } from "../policy-report/ActorCell.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovPager } from "../GovPager.js";
import { TableSkeleton } from "../LoadingSkeleton.js";

// The requests a sovereignty rule denied, newest first, one server page at a time.

export function ViolationsLog({ windowDays }: { windowDays: number }) {
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<SovereigntyViolation[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const result = await fetchSovereigntyViolations({ days: windowDays, limit: VIOLATIONS_PAGE_SIZE, offset: (page - 1) * VIOLATIONS_PAGE_SIZE });
      setRows(result.violations);
      setTotal(result.total);
    } catch (err) {
      setRows([]);
      setTotal(0);
      setError(err instanceof Error ? err.message : "The violations could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [windowDays, page]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => setPage(1), [windowDays]);

  return (
    <GovCard as="section" aria-label="Violations log" style={{ margin: 0 }}>
      <GovSectionHead title="Violations log" description={`${total} request${total === 1 ? "" : "s"} denied by a sovereignty rule in the last ${windowDays} days.`} />
      {error && <GovNotice tone="danger" action={<GovButton onClick={() => void load()}>Retry</GovButton>}>Could not load the violations: {error}</GovNotice>}
      {!loading && !error && total === 0 ? (
        <GovEmpty>No request was denied by a sovereignty rule in this window.</GovEmpty>
      ) : (
        <>
          <GovTable minWidth={760}>
            <thead>
              <tr><th>When</th><th>Region</th><th>Requested by</th><th>Rule</th><th>Why</th></tr>
            </thead>
            <tbody>
              {loading ? (
                <TableSkeleton rows={4} columns={5} label="Loading violations" />
              ) : (
                rows.map((row) => (
                  <tr key={row.requestId}>
                    <td title={new Date(row.occurredAt).toLocaleString()}>{timeAgo(row.occurredAt)}</td>
                    <td><GovPill tone="danger">{row.targetRegion ?? "Unknown"}</GovPill></td>
                    <td><ActorCell actorId={row.actorUserId} actorName={row.actorName} /></td>
                    <td><strong>{row.rule}</strong><div className="gov-meta gov-mono" style={{ margin: 0 }}>{row.ruleId}</div></td>
                    <td>{row.reason || "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </GovTable>
          <GovPager total={total} page={page} pageSize={VIOLATIONS_PAGE_SIZE} onPageChange={setPage} />
        </>
      )}
    </GovCard>
  );
}
