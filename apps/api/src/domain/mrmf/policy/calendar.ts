// Calendar-month deadlines (MRMF §33: "within three months"), not fixed day
// counts: 1 Feb + 3 months is 1 May, where 90 days would give 2 May (P11).

const daysInUtcMonth = (year: number, monthIndex: number): number =>
  new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

/** Adds calendar months in UTC, clamping to the target month's last day. */
export const addCalendarMonths = (date: Date, months: number): Date => {
  if (!Number.isInteger(months)) throw new Error(`addCalendarMonths requires whole months, got ${months}`);
  const totalMonths = date.getUTCFullYear() * 12 + date.getUTCMonth() + months;
  const year = Math.floor(totalMonths / 12);
  const monthIndex = totalMonths - year * 12;
  const day = Math.min(date.getUTCDate(), daysInUtcMonth(year, monthIndex));
  return new Date(Date.UTC(
    year,
    monthIndex,
    day,
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds()
  ));
};

/** Overdue only strictly after the due instant. */
export const isOverdue = (due: Date, now: Date): boolean => now.getTime() > due.getTime();
