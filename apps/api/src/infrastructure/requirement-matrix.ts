import { z } from "zod/v3";

import bundledMatrix from "../../../../docs/compliance/rbi-mrmf-requirement-matrix-2026-10-16.json" with { type: "json" };

// The RBI MRMF requirement matrix the institution evidence register is
// built from: the bundled assessment (docs/compliance), or the deployment's
// own (FEDERIS_MRMF_REQUIREMENT_MATRIX_PATH), validated at startup.

const RequirementRowSchema = z
  .object({
    id: z.string().min(1),
    paragraph: z.union([z.number(), z.string()]),
    expectation: z.string().min(1),
    product_status: z.string().min(1),
    bank_evidence_required: z.string().default(""),
    accountable_owner: z.string().default(""),
    priority: z.string().default(""),
    applicability: z.string().default("")
  })
  .passthrough();

const RequirementMatrixSchema = z
  .object({ as_of: z.string().min(1), source: z.unknown().optional(), rows: z.array(RequirementRowSchema).min(1) })
  .passthrough()
  .refine((matrix) => new Set(matrix.rows.map((row) => row.id)).size === matrix.rows.length, { message: "requirement ids must be unique" });

export type RequirementRow = {
  id: string;
  paragraph: string;
  expectation: string;
  productStatus: string;
  bankEvidenceRequired: string;
  accountableOwner: string;
  priority: string;
  applicability: string;
};

export type RequirementMatrix = { asOf: string; rows: RequirementRow[] };

export const parseRequirementMatrix = (data: unknown, source: string): RequirementMatrix => {
  const parsed = RequirementMatrixSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(`${source} is not a valid requirement matrix (${parsed.error.issues.slice(0, 3).map((issue) => issue.message).join("; ")})`);
  }
  return {
    asOf: parsed.data.as_of,
    rows: parsed.data.rows.map((row) => ({
      id: row.id,
      paragraph: String(row.paragraph),
      expectation: row.expectation,
      productStatus: row.product_status,
      bankEvidenceRequired: row.bank_evidence_required,
      accountableOwner: row.accountable_owner,
      priority: row.priority,
      applicability: row.applicability
    }))
  };
};

export const BUNDLED_REQUIREMENT_MATRIX: RequirementMatrix = parseRequirementMatrix(bundledMatrix as unknown, "the bundled requirement matrix");
