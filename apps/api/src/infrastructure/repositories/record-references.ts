import type { PoolClient } from "pg";

import { nextYearlyReference } from "../../domain/mrmf/record-codes.js";

// Ledger references nobody types: "VAL-2026-004", "CHG-2026-012",
// "REL-2026-003". Allocated inside the writing transaction, serialised per
// tenant and record kind, after the highest of the year.

const REFERENCE_COLUMNS = {
  validationCase: { table: "federis_validation_cases", column: "case_ref", prefix: "VAL" },
  changeRequest: { table: "federis_change_requests", column: "change_ref", prefix: "CHG" },
  releaseManifest: { table: "federis_release_manifests", column: "manifest_ref", prefix: "REL" }
} as const;

export type ReferenceKind = keyof typeof REFERENCE_COLUMNS;

export const allocateReference = async (client: PoolClient, tenantId: string, kind: ReferenceKind, now: Date): Promise<string> => {
  const { table, column, prefix } = REFERENCE_COLUMNS[kind];
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`reference:${kind}:${tenantId}`]);
  const year = now.getUTCFullYear();
  const used = await client.query<{ reference: string }>(
    `SELECT ${column} AS reference FROM ${table} WHERE tenant_id = $1 AND ${column} LIKE $2`,
    [tenantId, `${prefix}-${year}-%`]
  );
  return nextYearlyReference(prefix, year, used.rows.map((row) => row.reference));
};
