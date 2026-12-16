import { useState, type CSSProperties } from "react";
import type { ControlPlaneAnalyticsQuery } from "@federis/contracts";
import { CalendarDays, ChevronDown } from "lucide-react";

// A reporting period for the analytics pages: calendar periods (today,
// yesterday, this/last week, this/last month), rolling windows, or a custom
// date range — resolved in the viewer's own time zone to the explicit
// from/to the analytics API takes.

export type AnalyticsPeriod =
  | "today"
  | "yesterday"
  | "24h"
  | "this-week"
  | "last-week"
  | "7d"
  | "this-month"
  | "last-month"
  | "30d"
  | "90d"
  | "custom";

export const PERIOD_OPTIONS: Array<{ value: AnalyticsPeriod; label: string }> = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "24h", label: "Last 24 hours" },
  { value: "this-week", label: "This week" },
  { value: "last-week", label: "Last week" },
  { value: "7d", label: "Last 7 days" },
  { value: "this-month", label: "This month" },
  { value: "last-month", label: "Last month" },
  { value: "30d", label: "Last 30 days" },
  { value: "90d", label: "Last 90 days" },
  { value: "custom", label: "Custom range" }
];

const DAY = 86_400_000;
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
// Weeks start on Monday.
const startOfWeek = (date: Date) => {
  const day = startOfDay(date);
  return new Date(day.getTime() - ((day.getDay() + 6) % 7) * DAY);
};
const startOfMonth = (date: Date) => new Date(date.getFullYear(), date.getMonth(), 1);

export type ResolvedPeriod = Pick<ControlPlaneAnalyticsQuery, "range" | "bucket" | "from" | "to"> & { label: string };

/** The period as an analytics query window, or undefined for an incomplete custom range. */
export const resolvePeriod = (
  period: AnalyticsPeriod,
  custom: { from: string; to: string },
  now = new Date()
): ResolvedPeriod | undefined => {
  const window = (from: Date, to: Date, label: string): ResolvedPeriod => ({
    range: "30d",
    // Hourly up to two days, daily up to ~3 months, weekly beyond.
    bucket: to.getTime() - from.getTime() <= 2 * DAY ? "hour" : to.getTime() - from.getTime() <= 92 * DAY ? "day" : "week",
    from: from.toISOString(),
    to: to.toISOString(),
    label
  });
  const today = startOfDay(now);
  switch (period) {
    case "today":
      return window(today, now, "today");
    case "yesterday":
      return window(new Date(today.getTime() - DAY), today, "yesterday");
    case "24h":
      return window(new Date(now.getTime() - DAY), now, "last 24 hours");
    case "this-week":
      return window(startOfWeek(now), now, "this week");
    case "last-week":
      return window(new Date(startOfWeek(now).getTime() - 7 * DAY), startOfWeek(now), "last week");
    case "7d":
      return window(new Date(now.getTime() - 7 * DAY), now, "last 7 days");
    case "this-month":
      return window(startOfMonth(now), now, "this month");
    case "last-month":
      return window(new Date(now.getFullYear(), now.getMonth() - 1, 1), startOfMonth(now), "last month");
    case "30d":
      return window(new Date(now.getTime() - 30 * DAY), now, "last 30 days");
    case "90d":
      return window(new Date(now.getTime() - 90 * DAY), now, "last 90 days");
    case "custom": {
      if (!custom.from || !custom.to) return undefined;
      const from = new Date(`${custom.from}T00:00:00`);
      const to = new Date(new Date(`${custom.to}T00:00:00`).getTime() + DAY); // the end date is included
      if (!(from < to)) return undefined;
      return window(from, to > now ? now : to, `${custom.from} to ${custom.to}`);
    }
  }
};

/** A series bucket's axis label: the time for hourly buckets, the date otherwise. */
export const bucketLabel = (iso: string, bucket: ControlPlaneAnalyticsQuery["bucket"]): string => {
  const date = new Date(iso);
  if (bucket === "hour") return date.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
  return date.toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
};

// Sized like the toolbar buttons beside it (8px 14px, 13px, glass border).
const control: CSSProperties = {
  height: "34px",
  boxSizing: "border-box",
  borderRadius: "8px",
  border: "1px solid var(--glass-border)",
  background: "transparent",
  color: "var(--text-secondary)",
  fontSize: "13px",
  fontWeight: 500,
  fontFamily: "inherit",
  outline: "none"
};

export const AnalyticsPeriodFilter = ({
  period,
  custom,
  onChange
}: {
  period: AnalyticsPeriod;
  custom: { from: string; to: string };
  onChange: (period: AnalyticsPeriod, custom: { from: string; to: string }) => void;
}) => {
  const today = new Date().toISOString().slice(0, 10);
  const dateInput: CSSProperties = { ...control, padding: "0 10px", colorScheme: "light dark" };
  return (
    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
      <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
        <CalendarDays aria-hidden style={{ position: "absolute", left: "12px", width: "14px", height: "14px", color: "var(--text-secondary)", pointerEvents: "none" }} />
        <select
          aria-label="Period"
          title="Period"
          style={{ ...control, appearance: "none", WebkitAppearance: "none", padding: "0 32px 0 32px", cursor: "pointer" }}
          value={period}
          onChange={(event) => onChange(event.target.value as AnalyticsPeriod, custom)}
        >
          {PERIOD_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <ChevronDown aria-hidden style={{ position: "absolute", right: "10px", width: "14px", height: "14px", color: "var(--text-muted)", pointerEvents: "none" }} />
      </div>
      {period === "custom" && (
        <>
          <input
            type="date"
            style={dateInput}
            aria-label="From date"
            max={custom.to || today}
            value={custom.from}
            onChange={(event) => onChange(period, { ...custom, from: event.target.value })}
          />
          <span style={{ color: "var(--text-muted)", fontSize: "13px" }}>to</span>
          <input
            type="date"
            style={dateInput}
            aria-label="To date"
            min={custom.from || undefined}
            max={today}
            value={custom.to}
            onChange={(event) => onChange(period, { ...custom, to: event.target.value })}
          />
        </>
      )}
    </div>
  );
};

/** The filter's state and the analytics window it resolves to, for a page. */
export const useAnalyticsPeriod = (initial: AnalyticsPeriod = "30d") => {
  const [period, setPeriod] = useState<AnalyticsPeriod>(initial);
  const [custom, setCustom] = useState({ from: "", to: "" });
  const resolved = resolvePeriod(period, custom);
  const filter = (
    <AnalyticsPeriodFilter
      period={period}
      custom={custom}
      onChange={(next, nextCustom) => {
        setPeriod(next);
        setCustom(nextCustom);
      }}
    />
  );
  return { period, custom, resolved, label: resolved?.label ?? "the selected period", filter };
};

/** The resolved period as fetchControlPlaneAnalytics query fields. */
export const periodQuery = (resolved: ResolvedPeriod) => ({
  range: resolved.range,
  bucket: resolved.bucket,
  ...(resolved.from ? { from: resolved.from } : {}),
  ...(resolved.to ? { to: resolved.to } : {})
});
