// Paging for the admin lists: a page and a limit read from a query string, and
// the slice of an in-memory list they select. Anything that is not a positive
// whole number falls back to the default, so a bad query serves page 1.

const positiveInteger = (value: unknown): number | undefined => {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return parsed >= 1 ? parsed : undefined;
};

export const parsePage = (value: unknown): number => positiveInteger(value) ?? 1;

export const parseLimit = (value: unknown, fallback: number, max: number): number => Math.min(positiveInteger(value) ?? fallback, max);

export type Paged<T> = { items: T[]; total: number; page: number; limit: number };

export const paginate = <T>(items: readonly T[], page: number, limit: number): Paged<T> => ({
  items: items.slice((page - 1) * limit, page * limit),
  total: items.length,
  page,
  limit
});
