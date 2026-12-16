// node-sql-parser is CommonJS — under strict Node ESM (tsx/node --env-file,
// as opposed to vitest's own transform, which tolerated the named import)
// only the default export resolves; named-import { Parser } fails at
// runtime with "does not provide an export named 'Parser'". Same pattern
// already used for `pg` in query-execution.ts.
import pkg from "node-sql-parser";
const { Parser } = pkg;
import type { CatalogedTable, QueryValidationResult, StructuredQuerySpec } from "@federis/contracts";

// spec section 10.1: "Do not rely solely on an LLM prompt saying 'generate
// only SELECT queries.'" Every query the generation service produces is
// re-parsed and validated here against the actual retrieved schema before
// it is ever allowed near a real connection. Two independent dialect
// validators — no shared "just check for bad keywords" shortcut between
// them, because a keyword denylist alone is not sound for either dialect.

export type AllowedSchema = {
  // "<schemaName>.<tableName>" -> allowed column names (empty set = no
  // column-level restriction beyond table-level authorization, used for
  // dialects/paths where per-column checking isn't attempted — see the
  // MongoDB aggregate-pipeline scope note below).
  tables: Map<string, Set<string>>;
};

export const buildAllowedSchema = (schemaName: string, tables: CatalogedTable[]): AllowedSchema => {
  const map = new Map<string, Set<string>>();
  for (const table of tables) {
    map.set(`${schemaName}.${table.tableName}`, new Set(table.columns.map((c) => c.columnName)));
  }
  return { tables: map };
};

// --- Postgres ----------------------------------------------------------------

const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|call|do\b|copy|vacuum|reindex|cluster|listen|notify|unlisten|prepare|deallocate|execute|merge|explain|analyze|into|lock|refresh|comment|security)\b/iu;

const DANGEROUS_FUNCTIONS = new Set([
  "pg_sleep",
  "pg_read_file",
  "pg_read_binary_file",
  "pg_ls_dir",
  "pg_stat_file",
  "dblink",
  "dblink_connect",
  "dblink_exec",
  "lo_import",
  "lo_export",
  "lo_read",
  "lo_write",
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "set_config",
  "pg_read_server_files",
  "pg_execute_server_program"
]);

const collectFunctionNames = (node: unknown, out: Set<string>): void => {
  if (Array.isArray(node)) {
    for (const item of node) collectFunctionNames(item, out);
    return;
  }
  if (node && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (record.type === "function") {
      // node-sql-parser represents a function name as
      // { name: [{ type: "default", value: "pg_sleep" }] } (an array, to
      // support schema-qualified calls like pg_catalog.pg_sleep) — collect
      // every segment's value rather than assuming a single string/object,
      // so a qualified call is still caught by its final segment.
      const name = record.name;
      if (typeof name === "string") {
        out.add(name.toLowerCase());
      } else if (name && typeof name === "object") {
        const inner = (name as { name?: unknown }).name;
        if (typeof inner === "string") {
          out.add(inner.toLowerCase());
        } else if (Array.isArray(inner)) {
          for (const part of inner) {
            const value = part && typeof part === "object" ? (part as { value?: unknown }).value : undefined;
            if (typeof value === "string") out.add(value.toLowerCase());
          }
        }
      }
    }
    for (const value of Object.values(record)) collectFunctionNames(value, out);
  }
};

export const validatePostgresQuery = (
  sql: string,
  allowed: AllowedSchema,
  maxRows: number,
  parameters: unknown[] = []
): QueryValidationResult => {
  const reasons: string[] = [];

  if (FORBIDDEN_KEYWORDS.test(sql)) {
    return { valid: false, reasons: ["Query contains a forbidden keyword (only read-only SELECT is permitted)."] };
  }

  const parser = new Parser();
  let ast;
  try {
    ast = parser.astify(sql, { database: "postgresql" });
  } catch (error) {
    return { valid: false, reasons: [`SQL failed to parse: ${error instanceof Error ? error.message : "parse error"}`] };
  }

  const statements = Array.isArray(ast) ? ast : [ast];
  if (statements.length !== 1) {
    return { valid: false, reasons: ["Only a single SQL statement is permitted."] };
  }
  const [statement] = statements;
  if (!statement || statement.type !== "select") {
    return { valid: false, reasons: [`Statement type "${statement?.type ?? "unknown"}" is not permitted — SELECT only.`] };
  }

  let tableRefs: string[];
  let columnRefs: string[];
  try {
    tableRefs = parser.tableList(sql, { database: "postgresql" });
    columnRefs = parser.columnList(sql, { database: "postgresql" });
  } catch (error) {
    return { valid: false, reasons: [`Failed to resolve table/column references: ${error instanceof Error ? error.message : "error"}`] };
  }

  for (const ref of tableRefs) {
    const [operation, schema, table] = ref.split("::");
    if (operation !== "select") {
      return { valid: false, reasons: [`Table reference "${ref}" is not a read (SELECT) reference.`] };
    }
    const key = schema && schema !== "null" ? `${schema}.${table}` : `public.${table}`;
    if (!allowed.tables.has(key)) {
      return { valid: false, reasons: [`Table "${key}" is not in the authorized, retrieved schema for this query.`] };
    }
  }

  // node-sql-parser reports an unqualified column's table as the literal
  // string "null" (e.g. "select::null::ssn" for `SELECT ssn FROM orders`,
  // the common case — most generated SQL doesn't schema-qualify every
  // column). Resolve those against the query's own table list rather than
  // skipping the check: a single-table query resolves unambiguously; a
  // multi-table (joined) query is checked against the union of every
  // referenced table's allowed columns, since there's no cheaper way here
  // to know which side of the join a bare column name came from, and
  // "matches none of the authorized tables' columns" is still a sound
  // rejection either way.
  const queriedTableNames = tableRefs
    .map((ref) => ref.split("::")[2])
    .filter((name): name is string => Boolean(name));
  const unqualifiedCandidates = new Set<string>();
  for (const [key, columns] of allowed.tables) {
    if (queriedTableNames.some((name) => key.endsWith(`.${name}`))) {
      for (const column of columns) unqualifiedCandidates.add(column);
    }
  }

  for (const ref of columnRefs) {
    const [, table, column] = ref.split("::");
    if (!column || column === "*" || column === "(.*)") continue;

    if (!table || table === "null") {
      if (unqualifiedCandidates.size > 0 && !unqualifiedCandidates.has(column)) {
        return { valid: false, reasons: [`Column "${column}" is not in the authorized, retrieved schema for this query.`] };
      }
      continue;
    }

    const allowedColumns = [...allowed.tables.entries()].find(([key]) => key.endsWith(`.${table}`))?.[1];
    if (allowedColumns && allowedColumns.size > 0 && !allowedColumns.has(column)) {
      return { valid: false, reasons: [`Column "${table}.${column}" is not in the authorized, retrieved schema for this query.`] };
    }
  }

  const functionNames = new Set<string>();
  collectFunctionNames(statement, functionNames);
  for (const name of functionNames) {
    if (DANGEROUS_FUNCTIONS.has(name)) {
      return { valid: false, reasons: [`Function "${name}" is not permitted.`] };
    }
  }

  // Force (or clamp) LIMIT — never trust the model to have bounded rows.
  const currentLimit = statement.limit?.value?.[0]?.value;
  if (currentLimit === undefined || currentLimit > maxRows) {
    statement.limit = { seperator: "", value: [{ type: "number", value: maxRows }] };
    reasons.push(currentLimit === undefined ? `No LIMIT present — injected LIMIT ${maxRows}.` : `LIMIT ${currentLimit} exceeded max rows — clamped to ${maxRows}.`);
  }

  const normalizedSql = parser.sqlify(statement, { database: "postgresql" });

  return {
    valid: true,
    reasons,
    normalizedQuery: { dialect: "postgres", sql: normalizedSql, parameters }
  };
};

// --- MongoDB -------------------------------------------------------------------

const MONGO_ALLOWED_OPERATORS = new Set([
  "$match", "$project", "$group", "$sort", "$limit", "$count", "$unwind",
  "$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin",
  "$and", "$or", "$not", "$nor", "$exists", "$regex", "$options",
  "$sum", "$avg", "$min", "$max", "$first", "$last", "$push", "$addToSet",
  "$size", "$type", "$cond", "$ifNull", "$year", "$month", "$dayOfMonth",
  "$sortByCount", "$toLower", "$toUpper", "$concat", "$substr", "$literal"
]);

const collectDisallowedOperators = (value: unknown, out: Set<string>): void => {
  if (Array.isArray(value)) {
    for (const item of value) collectDisallowedOperators(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (key.startsWith("$") && !MONGO_ALLOWED_OPERATORS.has(key)) {
        out.add(key);
      }
      collectDisallowedOperators(inner, out);
    }
  }
};

// Field-name allow-listing is only applied to the top-level keys of
// filter/projection/sort — accurate for a `find`, but NOT attempted inside
// an aggregate `pipeline`: pipeline stages like $group/$project routinely
// introduce arbitrary output-field aliases that are not real column names
// (e.g. `{total: {$sum: "$amount"}}` — "total" is an alias, not a schema
// column), so a naive key-based walk there would reject valid queries as
// often as it catches bad ones. Collection-level authorization + the
// operator allow-list above are the enforced safety net for `aggregate`;
// this is a deliberate, documented scope boundary, not an oversight.
const collectFieldViolations = (
  value: Record<string, unknown> | undefined,
  allowedColumns: Set<string>,
  out: Set<string>
): void => {
  if (!value || allowedColumns.size === 0) return;
  for (const key of Object.keys(value)) {
    if (key.startsWith("$")) continue;
    const topField = key.split(".")[0]!;
    if (topField !== "_id" && !allowedColumns.has(topField)) out.add(topField);
  }
};

export const validateMongoQuery = (
  spec: Extract<StructuredQuerySpec, { dialect: "mongodb" }>,
  allowed: AllowedSchema,
  maxRows: number
): QueryValidationResult => {
  if (!/^[A-Za-z0-9_.-]+$/u.test(spec.collection)) {
    return { valid: false, reasons: [`Collection name "${spec.collection}" is not a valid identifier.`] };
  }

  const key = `default.${spec.collection}`;
  const allowedColumns = allowed.tables.get(key);
  if (!allowedColumns) {
    return { valid: false, reasons: [`Collection "${spec.collection}" is not in the authorized, retrieved schema for this query.`] };
  }

  const disallowedOps = new Set<string>();
  collectDisallowedOperators(spec.filter, disallowedOps);
  collectDisallowedOperators(spec.projection, disallowedOps);
  collectDisallowedOperators(spec.sort, disallowedOps);
  collectDisallowedOperators(spec.pipeline, disallowedOps);
  if (disallowedOps.size > 0) {
    return { valid: false, reasons: [`Disallowed operator(s): ${[...disallowedOps].join(", ")}.`] };
  }

  if (spec.operation === "aggregate") {
    const stageNames = (spec.pipeline ?? []).flatMap((stage) => Object.keys(stage));
    const disallowedStages = stageNames.filter(
      (name) => !["$match", "$project", "$group", "$sort", "$limit", "$count", "$unwind"].includes(name)
    );
    if (disallowedStages.length > 0) {
      return { valid: false, reasons: [`Disallowed pipeline stage(s): ${disallowedStages.join(", ")}.`] };
    }
  }

  const fieldViolations = new Set<string>();
  collectFieldViolations(spec.filter, allowedColumns, fieldViolations);
  collectFieldViolations(spec.projection, allowedColumns, fieldViolations);
  collectFieldViolations(spec.sort, allowedColumns, fieldViolations);
  if (fieldViolations.size > 0) {
    return { valid: false, reasons: [`Field(s) not in the authorized, retrieved schema: ${[...fieldViolations].join(", ")}.`] };
  }

  const reasons: string[] = [];
  const normalized: Extract<StructuredQuerySpec, { dialect: "mongodb" }> = { ...spec };

  if (spec.operation !== "count") {
    if (!normalized.limit || normalized.limit > maxRows) {
      reasons.push(normalized.limit ? `limit ${normalized.limit} exceeded max rows — clamped to ${maxRows}.` : `No limit present — injected limit ${maxRows}.`);
      normalized.limit = maxRows;
    }
    if (spec.operation === "aggregate") {
      const hasLimitStage = (normalized.pipeline ?? []).some((stage) => "$limit" in stage);
      if (!hasLimitStage) {
        normalized.pipeline = [...(normalized.pipeline ?? []), { $limit: normalized.limit }];
        reasons.push(`No $limit stage present — appended $limit: ${normalized.limit}.`);
      }
    }
  }

  return { valid: true, reasons, normalizedQuery: normalized };
};

export const validateStructuredQuery = (
  spec: StructuredQuerySpec,
  allowed: AllowedSchema,
  maxRows: number
): QueryValidationResult =>
  spec.dialect === "postgres"
    ? validatePostgresQuery(spec.sql, allowed, maxRows, spec.parameters)
    : validateMongoQuery(spec, allowed, maxRows);
