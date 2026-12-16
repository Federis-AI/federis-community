import { useEffect } from "react";

import { GovButton } from "./governance-ui.js";

// Previous / Next under a table: the rows shown, the page, and (when given) a
// rows-per-page choice. Pages count from 1.

export function GovPager({
  total,
  page,
  pageSize,
  onPageChange,
  pageSizeOptions,
  onPageSizeChange
}: {
  total: number;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  pageSizeOptions?: readonly number[] | undefined;
  onPageSizeChange?: ((pageSize: number) => void) | undefined;
}) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  // When the rows shrink under the page being viewed (records removed, a filter), go to the last page instead of showing an empty one.
  useEffect(() => {
    if (total > 0 && page > pageCount) onPageChange(pageCount);
  }, [total, page, pageCount, onPageChange]);
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, total);
  return (
    <div className="gov-pager">
      <div className="gov-pager__buttons">
        {pageSizeOptions && onPageSizeChange && (
          <label className="gov-meta" style={{ margin: 0, display: "inline-flex", alignItems: "center", gap: 8 }}>
            Rows per page
            <select className="form-select" style={{ width: "auto", padding: "4px 8px" }} value={pageSize} onChange={(event) => onPageSizeChange(Number(event.target.value))}>
              {pageSizeOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
        )}
        <span className="gov-meta" style={{ margin: 0 }}>
          {start}–{end} of {total}
        </span>
      </div>
      <div className="gov-pager__buttons">
        <GovButton disabled={page <= 1} onClick={() => onPageChange(page - 1)}>
          Previous
        </GovButton>
        <span className="gov-meta" style={{ margin: 0 }}>
          Page {page} of {pageCount}
        </span>
        <GovButton disabled={page >= pageCount} onClick={() => onPageChange(page + 1)}>
          Next
        </GovButton>
      </div>
    </div>
  );
}
