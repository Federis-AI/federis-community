// Shared date/time display formatting — every page was either inventing
// its own near-duplicate formatter or, in several places, rendering a raw
// ISO 8601 string (e.g. "2026-09-09T11:54:48.164Z") straight into the UI.
// Use these instead of `{someIsoString}` directly anywhere a timestamp is
// shown to a user.

const isValidDate = (date: Date): boolean => !Number.isNaN(date.getTime());

/** Date + time, e.g. "9 Sep 2026, 6:30 PM". Falls back to the raw input
 * (never silently blanks a real value) if it doesn't parse as a date. */
export const formatDateTime = (value: string | number | Date | null | undefined): string => {
  if (value === null || value === undefined || value === "") return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (!isValidDate(date)) return typeof value === "string" ? value : "—";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

/** Date only, e.g. "9 Sep 2026" — for fields that are genuinely date-only
 * (due dates, target dates), not full timestamps. */
export const formatDateOnly = (value: string | number | Date | null | undefined): string => {
  if (value === null || value === undefined || value === "") return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (!isValidDate(date)) return typeof value === "string" ? value : "—";
  return date.toLocaleDateString(undefined, { dateStyle: "medium" });
};

/** Relative ("5m ago", "3h ago", "2d ago"), falling back to formatDateTime
 * once it's more than a week old — for activity feeds/logs where recency
 * matters more than the exact instant. */
export const formatRelativeTime = (value: string | number | Date | null | undefined): string => {
  if (value === null || value === undefined || value === "") return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (!isValidDate(date)) return typeof value === "string" ? value : "—";
  const diffMs = Date.now() - date.getTime();
  const diffMin = Math.round(diffMs / 60_000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return formatDateTime(date);
};
