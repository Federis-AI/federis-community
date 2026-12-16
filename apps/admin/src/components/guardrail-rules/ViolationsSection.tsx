import { actionTone, categoryTone, type Violation } from "../../lib/guardrail-rules.js";
import { timeAgo } from "../../lib/time-ago.js";
import { GovCard, GovEmpty, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovPager } from "../GovPager.js";
import { TableSkeleton } from "../LoadingSkeleton.js";

// The most recent requests or responses a rule acted on.

export const VIOLATIONS_PAGE_SIZE = 10;

export function ViolationsSection({
  violations,
  total,
  page,
  onPageChange,
  pending
}: {
  /** The violations of the current page, as the server returned them. */
  violations: Violation[];
  total: number;
  page: number;
  onPageChange: (page: number) => void;
  pending: boolean;
}) {

  return (
    <GovCard style={{ marginTop: 14 }}>
      <GovSectionHead title="Recent Violations" />
      {!pending && total === 0 ? (
        <GovEmpty>No violations recorded.</GovEmpty>
      ) : (
        <GovTable minWidth={760}>
          <thead>
            <tr>
              <th>When</th>
              <th>Category</th>
              <th>Rule</th>
              <th>Input</th>
              <th>Action</th>
              <th>Tenant</th>
            </tr>
          </thead>
          <tbody>
            {pending ? (
              <TableSkeleton rows={5} columns={6} label="Loading violations" />
            ) : (
              violations.map((violation) => (
                <tr key={violation.id} className="gov-request-row">
                  <td style={{ whiteSpace: "nowrap" }}>{timeAgo(violation.timestamp)}</td>
                  <td>
                    <GovPill tone={categoryTone(violation.ruleCategory)}>{violation.ruleCategory}</GovPill>
                  </td>
                  <td>{violation.ruleName ?? violation.ruleMatched}</td>
                  <td className="gov-mono gov-ellipsis" title={violation.inputSnippet} style={{ maxWidth: 260 }}>
                    {violation.inputSnippet}
                  </td>
                  <td>
                    <GovPill tone={actionTone(violation.actionTaken)}>{violation.actionTaken}</GovPill>
                  </td>
                  <td>{violation.tenant}</td>
                </tr>
              ))
            )}
          </tbody>
        </GovTable>
      )}
      {total > VIOLATIONS_PAGE_SIZE && <GovPager total={total} page={page} pageSize={VIOLATIONS_PAGE_SIZE} onPageChange={onPageChange} />}
    </GovCard>
  );
}
