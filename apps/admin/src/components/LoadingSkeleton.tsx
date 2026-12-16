import type { CSSProperties } from "react";

// Loading placeholders (styles in app.css). While a page's data loads, each of
// its cards, panels and table rows shows as one plain pulsing box of its own
// size: give the card `className="skeleton-card"` (or its container
// `skeleton-cards`) and it keeps its layout while its contents are hidden.

/**
 * A value's placeholder. Inside a skeleton card it only holds the value's
 * space (the card is the box), so the card is the same size loading as
 * loaded; anywhere else it shows as its own small box.
 */
export const Skeleton = ({
  width = "6em",
  height = "0.9em",
  radius,
  style
}: {
  width?: string | number;
  height?: string | number;
  radius?: string | number;
  style?: CSSProperties;
}) => <span aria-hidden="true" className="skeleton" style={{ width, height, borderRadius: radius, ...style }} />;

/** A standalone box, e.g. where a chart will be. */
export const SkeletonBox = ({
  width = "100%",
  height,
  radius,
  style
}: {
  width?: string | number;
  height?: string | number;
  radius?: string | number;
  style?: CSSProperties;
}) => <span aria-hidden="true" className="skeleton-box" style={{ width, height, borderRadius: radius, ...style }} />;

/** `count` keys for rendering placeholder rows or cards in a list's own markup. */
export const skeletonKeys = (count: number): number[] => Array.from({ length: count }, (_, index) => index);

/** A varied but stable width, so placeholder rows don't look stamped out. */
export const skeletonWidth = (index: number, min = 45, spread = 40): string => `${min + ((index * 37) % spread)}%`;

/** Rows for a table body — render inside the table's own <tbody>; each row is one box. */
export const TableSkeleton = ({
  rows = 5,
  columns,
  cellStyle,
  label = "Loading"
}: {
  rows?: number;
  columns: number;
  /** The table's own cell style, so row height matches the loaded rows. */
  cellStyle?: CSSProperties;
  label?: string;
}) => (
  <>
    {skeletonKeys(rows).map((row) => (
      <tr key={row} aria-busy={row === 0 ? "true" : undefined} aria-label={row === 0 ? label : undefined}>
        <td colSpan={columns} style={{ ...cellStyle, borderBottom: "none" }}>
          <SkeletonBox height="1.4em" radius="6px" />
        </td>
      </tr>
    ))}
  </>
);
