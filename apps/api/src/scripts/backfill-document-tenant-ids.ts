// Corrects the tenantId of already-indexed documents that were stamped
// under the old sourceTenantId() bug: every document indexed before that
// fix landed under the single hardcoded "tenant_federis_internal" tenant
// (or whatever a manually-authored source note said) regardless of which
// real tenant registered its source — see
// domain/document-source-tenant.ts's resolveSourceTenantId() for the fixed
// resolution logic this script now applies retroactively.
//
// This is a metadata-only correction: tenantId is never part of what gets
// embedded (see the embeddingAdapter calls in retrieval-providers.ts), so
// no re-chunking or re-embedding is needed to fix it. Providers that
// implement RetrievalProvider.updateDocumentTenantIds() get a cheap
// in-place partial update; providers that don't fall back to the slower
// upsertDocuments() path, which DOES re-embed — gated behind
// --allow-reembed since that has real cost/rate-limit implications at
// real corpus size.
//
// Usage:
//   pnpm --filter @federis/api db:backfill-tenant-ids                # dry run — reports only
//   pnpm --filter @federis/api db:backfill-tenant-ids -- --apply      # applies the fix
//   pnpm --filter @federis/api db:backfill-tenant-ids -- --apply --allow-reembed
//
// Safe to re-run: a second run after --apply reports zero mismatches.

import { createApp } from "../app.js";
import { resolveSourceTenantId } from "../domain/document-source-tenant.js";
import type { DocumentRecord, DocumentSourceRegistration } from "@federis/contracts";

type Mismatch = {
  documentId: string;
  sourceId: string;
  currentTenantId: string | undefined;
  correctTenantId: string;
};

const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");
const allowReembed = args.has("--allow-reembed");
const BATCH_SIZE = 500;

const summarize = (mismatches: Mismatch[]): void => {
  const byTransition = new Map<string, number>();
  for (const m of mismatches) {
    const key = `${m.currentTenantId ?? "(none)"} -> ${m.correctTenantId}`;
    byTransition.set(key, (byTransition.get(key) ?? 0) + 1);
  }
  console.log(`\n${mismatches.length} document(s) need a tenantId correction:`);
  for (const [transition, count] of [...byTransition.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${transition}: ${count}`);
  }
};

async function run(): Promise<void> {
  const app = createApp();

  try {
    const sources = await app.platform.adminRegistry.listDocumentSources();
    const tenantBySourceId = new Map<string, string>(
      sources.map((source: DocumentSourceRegistration) => [source.id, resolveSourceTenantId(source)])
    );

    const documents = await app.platform.retrievalProvider.listDocuments();

    const mismatches: Mismatch[] = [];
    const unresolvable: DocumentRecord[] = []; // no sourceId at all — predates that field, can't be safely corrected
    const orphaned: DocumentRecord[] = []; // sourceId set but the source no longer exists

    for (const document of documents) {
      if (!document.sourceId) {
        unresolvable.push(document);
        continue;
      }
      const correctTenantId = tenantBySourceId.get(document.sourceId);
      if (correctTenantId === undefined) {
        orphaned.push(document);
        continue;
      }
      if (document.tenantId !== correctTenantId) {
        mismatches.push({
          documentId: document.id,
          sourceId: document.sourceId,
          currentTenantId: document.tenantId,
          correctTenantId
        });
      }
    }

    console.log(`Retrieval provider: ${(await app.platform.retrievalProvider.describe()).mode}`);
    console.log(`Documents scanned: ${documents.length}`);
    console.log(`Sources known: ${sources.length}`);

    if (unresolvable.length > 0) {
      console.log(
        `\n${unresolvable.length} document(s) have no sourceId at all (pre-date that field) — ` +
          `left untouched, review manually:`
      );
      for (const doc of unresolvable.slice(0, 20)) {
        console.log(`  ${doc.id} (title: "${doc.title}")`);
      }
      if (unresolvable.length > 20) console.log(`  ... and ${unresolvable.length - 20} more`);
    }

    if (orphaned.length > 0) {
      console.log(
        `\n${orphaned.length} document(s) reference a sourceId that no longer exists ` +
          `(source deleted after ingestion) — left untouched, review manually:`
      );
      for (const doc of orphaned.slice(0, 20)) {
        console.log(`  ${doc.id} (sourceId: ${doc.sourceId})`);
      }
      if (orphaned.length > 20) console.log(`  ... and ${orphaned.length - 20} more`);
    }

    if (mismatches.length === 0) {
      console.log("\nNo tenantId corrections needed.");
      return;
    }

    summarize(mismatches);

    if (!apply) {
      console.log("\nDry run only — re-run with --apply to make these changes.");
      return;
    }

    const provider = app.platform.retrievalProvider;
    if (provider.updateDocumentTenantIds) {
      for (let i = 0; i < mismatches.length; i += BATCH_SIZE) {
        const batch = mismatches.slice(i, i + BATCH_SIZE);
        await provider.updateDocumentTenantIds(
          batch.map((m) => ({ id: m.documentId, tenantId: m.correctTenantId }))
        );
        console.log(`  applied ${Math.min(i + BATCH_SIZE, mismatches.length)}/${mismatches.length}`);
      }
      console.log("\nDone — metadata-only update, no re-embedding.");
      return;
    }

    if (!allowReembed) {
      console.error(
        `\nThis retrieval provider does not implement updateDocumentTenantIds() (no cheap partial-update ` +
          `path). Correcting these ${mismatches.length} document(s) requires re-embedding them via ` +
          `upsertDocuments() instead — re-run with --apply --allow-reembed to accept that cost.`
      );
      process.exitCode = 1;
      return;
    }

    const documentById = new Map(documents.map((d) => [d.id, d]));
    for (let i = 0; i < mismatches.length; i += BATCH_SIZE) {
      const batch = mismatches.slice(i, i + BATCH_SIZE);
      const updatedDocuments = batch.flatMap((m) => {
        const doc = documentById.get(m.documentId);
        return doc ? [{ ...doc, tenantId: m.correctTenantId }] : [];
      });
      await provider.upsertDocuments(updatedDocuments);
      console.log(`  re-embedded and applied ${Math.min(i + BATCH_SIZE, mismatches.length)}/${mismatches.length}`);
    }
    console.log("\nDone.");
  } finally {
    await app.close();
  }
}

run().catch((err) => {
  console.error("Backfill failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
