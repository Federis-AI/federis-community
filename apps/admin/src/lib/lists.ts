/** A list typed into one field: split on commas and new lines, trimmed, without the empty entries. */
export const parseList = (value: string): string[] =>
  value
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
