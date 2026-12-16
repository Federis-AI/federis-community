// Database invariants (triggers) raise SQLSTATE P0001 with a message
// prefixed MRMF_INVARIANT:. This maps them to one typed error so every v2
// write path answers 409 with the precise message instead of a 500.

export const MRMF_INVARIANT_PREFIX = "MRMF_INVARIANT:";

export class MrmfInvariantViolation extends Error {
  readonly invariant = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MrmfInvariantViolation";
  }
}

/** Returns the typed violation for an invariant error, otherwise null. */
export const asInvariantViolation = (error: unknown): MrmfInvariantViolation | null => {
  if (error instanceof MrmfInvariantViolation) return error;
  if (!error || typeof error !== "object") return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code !== "P0001" || typeof message !== "string" || !message.startsWith(MRMF_INVARIANT_PREFIX)) {
    return null;
  }
  return new MrmfInvariantViolation(message.slice(MRMF_INVARIANT_PREFIX.length).trim(), { cause: error });
};

/** For repository catch blocks: throws the typed violation, or rethrows the original error. */
export const mapInvariantError = (error: unknown): never => {
  throw asInvariantViolation(error) ?? error;
};
