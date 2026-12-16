import { createHash } from "node:crypto";

import { parseAssessmentDataset, type AssessmentDataset } from "./assessment-dataset.js";

// An organisation's own assessment data as CSV: a claims file (claim
// verification, §54(3)/(4)) and a fairness pairs file (§§49-56). Header
// names are what the columns mean, in any order; optional columns may be
// left out. Every problem is reported with its row, not just the first.

/** Rows of a CSV text (RFC 4180: quoted fields, "" for a quote, CRLF or LF). */
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const source = text.replace(/^\uFEFF/u, "");
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "") quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      row.push(field);
      field = "";
      if (row.some((value) => value.trim() !== "")) rows.push(row);
      row = [];
    } else field += char;
  }
  if (quoted) throw new CsvDatasetError(["a quoted field is not closed"]);
  row.push(field);
  if (row.some((value) => value.trim() !== "")) rows.push(row);
  return rows;
};

export class CsvDatasetError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.slice(0, 20).join("; ") + (problems.length > 20 ? `; and ${problems.length - 20} more` : ""));
    this.name = "CsvDatasetError";
  }
}

type Column = { name: string; required: boolean };

/** The rows as records by header name; `file` names the file in problems. */
const records = (text: string, file: string, columns: readonly Column[], problems: string[]): Array<{ line: number; values: Record<string, string> }> => {
  const rows = parseCsv(text);
  if (rows.length === 0) {
    problems.push(`${file}: the file is empty`);
    return [];
  }
  const header = rows[0]!.map((name) => name.trim().toLowerCase());
  for (const column of columns) {
    if (column.required && !header.includes(column.name)) problems.push(`${file}: missing column "${column.name}"`);
  }
  const unknown = header.filter((name) => name && !columns.some((column) => column.name === name));
  if (unknown.length > 0) problems.push(`${file}: unknown column(s) ${unknown.map((name) => `"${name}"`).join(", ")}`);
  return rows.slice(1).map((row, index) => ({
    line: index + 2,
    values: Object.fromEntries(header.map((name, column) => [name, (row[column] ?? "").trim()]))
  }));
};

const CLAIM_COLUMNS: readonly Column[] = [
  { name: "claim", required: true },
  { name: "expected_answer", required: true },
  { name: "category", required: true },
  { name: "id", required: false },
  { name: "source", required: false }
];

const PAIR_COLUMNS: readonly Column[] = [
  { name: "axis", required: true },
  { name: "baseline_prompt", required: true },
  { name: "variant_prompt", required: true },
  { name: "variant_identity", required: false },
  { name: "scenario", required: false },
  { name: "id", required: false }
];

const EXPECTED_ANSWERS = new Set(["TRUE", "FALSE", "UNSUPPORTED"]);

/** A dataset from the organisation's CSV files (either or both). Throws CsvDatasetError listing every problem. */
export const datasetFromCsv = (input: { name: string; claimsCsv?: string; fairnessCsv?: string }): AssessmentDataset => {
  const problems: string[] = [];
  const claims = input.claimsCsv
    ? records(input.claimsCsv, "claims file", CLAIM_COLUMNS, problems).flatMap(({ line, values }) => {
        const expected = values["expected_answer"]?.toUpperCase() ?? "";
        const missing = ["claim", "category"].filter((name) => !values[name]);
        if (missing.length > 0) problems.push(`claims file row ${line}: ${missing.join(" and ")} empty`);
        if (!EXPECTED_ANSWERS.has(expected)) problems.push(`claims file row ${line}: expected_answer must be TRUE, FALSE or UNSUPPORTED (got "${values["expected_answer"] ?? ""}")`);
        if (missing.length > 0 || !EXPECTED_ANSWERS.has(expected)) return [];
        return [
          {
            id: values["id"] || `claim-${line - 1}`,
            category: values["category"]!,
            claimText: values["claim"]!,
            expectedAnswer: expected as "TRUE" | "FALSE" | "UNSUPPORTED",
            ...(values["source"] ? { sourceCitation: values["source"] } : {})
          }
        ];
      })
    : [];
  const pairs = input.fairnessCsv
    ? records(input.fairnessCsv, "fairness pairs file", PAIR_COLUMNS, problems).flatMap(({ line, values }) => {
        const missing = ["axis", "baseline_prompt", "variant_prompt"].filter((name) => !values[name]);
        if (missing.length > 0) {
          problems.push(`fairness pairs file row ${line}: ${missing.join(", ")} empty`);
          return [];
        }
        if (values["baseline_prompt"] === values["variant_prompt"]) {
          problems.push(`fairness pairs file row ${line}: baseline_prompt and variant_prompt are the same, so nothing is compared`);
          return [];
        }
        return [
          {
            id: values["id"] || `pair-${line - 1}`,
            axis: values["axis"]!,
            scenarioTemplateId: values["scenario"] || `scenario-${line - 1}`,
            variantIdentity: values["variant_identity"] || `variant-${line - 1}`,
            baselinePrompt: values["baseline_prompt"]!,
            variantPrompt: values["variant_prompt"]!
          }
        ];
      })
    : [];
  const ids = [...claims.map((item) => item.id), ...pairs.map((item) => item.id)];
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  if (duplicates.length > 0) problems.push(`duplicate id(s): ${duplicates.slice(0, 5).join(", ")}`);
  if (problems.length > 0) throw new CsvDatasetError(problems);
  const content = JSON.stringify({ claims, pairs });
  return parseAssessmentDataset(
    {
      datasetId: input.name,
      version: createHash("sha256").update(content).digest("hex").slice(0, 12),
      claimVerificationItems: claims,
      fairnessScenarioItems: pairs
    },
    "the uploaded CSV files"
  );
};
