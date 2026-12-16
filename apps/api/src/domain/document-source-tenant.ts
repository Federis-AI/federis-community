import type { DocumentSourceRegistration } from "@federis/contracts";

/**
 * Single source of truth for "what tenant does this source's indexed
 * content belong to" — shared by both ingestion paths (ingestion-worker.ts,
 * ingestion-scheduler.ts) and the tenant-id backfill script, so they can
 * never drift back out of sync with each other the way they did before.
 *
 * The real field (DocumentSourceRegistrationSchema.tenantId, stamped
 * server-side at registration — never client-supplied) always takes
 * priority. The notes-prefix parse is kept only for sources registered
 * before that field existed. Falling through to the literal
 * "tenant_federis_internal" only happens for a source with neither —
 * genuinely pre-existing legacy data, not the common case.
 */
export const noteValue = (
  notes: string[],
  prefixes: string[]
): string | undefined => {
  for (const note of notes) {
    const trimmed = note.trim();
    const lower = trimmed.toLowerCase();
    const prefix = prefixes.find((candidate) =>
      lower.startsWith(candidate.toLowerCase())
    );
    if (!prefix) continue;
    const value = trimmed.slice(prefix.length).trim();
    if (value) return value;
  }
  return undefined;
};

export const TENANT_NOTE_PREFIXES = ["tenant-id:", "tenantId:", "tenant="];

export const resolveSourceTenantId = (
  source: Pick<DocumentSourceRegistration, "tenantId" | "notes">
): string =>
  source.tenantId ??
  noteValue(source.notes, TENANT_NOTE_PREFIXES) ??
  "tenant_federis_internal";
