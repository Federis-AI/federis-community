// The identifiers the ledger gives its records (a use case's id on its model,
// a catalogue test's id, a case or change reference), so nobody types them.
// A name-based id is the name in capitals, words joined by "-"; when it is
// taken a number is added ("-2", "-3", ...). Pure functions; the repository
// reads which ids are taken under a lock.

const MAX_CODE_LENGTH = 48;

/** "Retail savings FAQ" -> "RETAIL-SAVINGS-FAQ"; `fallback` when the name has no letters or digits. */
export const recordCodeFromName = (name: string, fallback: string): string => {
  const words = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/gu, "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/u)
    .filter(Boolean);
  let code = "";
  for (const word of words) {
    const next = code ? `${code}-${word}` : word;
    if (next.length > MAX_CODE_LENGTH) break;
    code = next;
  }
  return code || (words[0]?.slice(0, MAX_CODE_LENGTH) ?? "") || fallback;
};

/** `base`, or `base-2`, `base-3`, ... whichever is first not in `taken` (compared case-insensitively). */
export const firstFreeCode = (base: string, taken: Iterable<string>): string => {
  const used = new Set([...taken].map((code) => code.toUpperCase()));
  if (!used.has(base.toUpperCase())) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate.toUpperCase())) return candidate;
  }
};

/** The next "PREFIX-YYYY-NNN" reference after the ones already used that year. */
export const nextYearlyReference = (prefix: string, year: number, used: Iterable<string>): string => {
  const pattern = new RegExp(`^${prefix}-${year}-(\\d+)$`, "u");
  let highest = 0;
  for (const reference of used) {
    const match = pattern.exec(reference);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `${prefix}-${year}-${String(highest + 1).padStart(3, "0")}`;
};
