import { StructuredQuerySpecSchema, type CatalogedSchema, type RetrievalResult } from "@federis/contracts";
import type { InferenceProvider, UserDirectory } from "../../domain/ports.js";
import type { QueryGenerationInput, QueryGenerationResult } from "./types.js";
import { extractJsonObject } from "./llm-json.js";

// The schema as the model reads it: one line per column with its type, key
// and join, plus what its owners wrote about it and the values a code-like
// column holds (schema-introspection-*.ts). Compact text rather than JSON —
// fewer tokens, and easier for a small model to follow.
export const describeSchemaForPrompt = (schemas: CatalogedSchema[], dialect: QueryGenerationInput["dialect"]): string =>
  schemas
    .flatMap((schema) =>
      schema.tables.map((table) => {
        const name = dialect === "postgres" ? `${schema.schemaName}.${table.tableName}` : table.tableName;
        const joins = new Map(
          table.relationships.map((relationship) => {
            const [left] = relationship.joinCondition.split("=");
            return [left?.trim().split(".").pop() ?? "", relationship.joinCondition.trim()];
          })
        );
        const header = [
          `${dialect === "postgres" ? "Table" : "Collection"} ${name}`,
          table.description ? ` — ${table.description}` : "",
          typeof table.rowCountEstimate === "number" ? ` (~${table.rowCountEstimate} rows)` : ""
        ].join("");
        const columns = table.columns.map((column) =>
          [
            `  ${column.columnName} ${column.dataType}`,
            column.isPrimaryKey ? " PRIMARY KEY" : "",
            joins.has(column.columnName) ? ` (join: ${joins.get(column.columnName)})` : "",
            column.description ? ` — ${column.description}` : ""
          ].join("")
        );
        return [header, ...columns].join("\n");
      })
    )
    .join("\n\n");

const POSTGRES_RULES = (maxRows: number): string[] => [
  "Write ONE PostgreSQL SELECT statement (a WITH ... SELECT is fine) that answers the question directly:",
  "- Compute what is asked inside the query — COUNT/SUM/AVG/MIN/MAX with GROUP BY for totals, counts, averages and breakdowns — instead of returning raw rows for someone else to add up.",
  "- Select only the columns the answer needs, plus a name or identifier column so each row can be told apart.",
  "- Qualify tables with their schema exactly as listed (schema.table). Use only listed tables and columns; join only along the listed joins.",
  "- When a column lists its Values, filter with those exact values (same spelling and case). For names and other free text, match with ILIKE '%...%'.",
  "- For relative dates (today, this month, last 30 days) use CURRENT_DATE / NOW() with date arithmetic.",
  "- For 'top', 'largest', 'latest' and similar, ORDER BY the relevant column.",
  `- End with LIMIT ${maxRows} or less.`,
  "- Read-only: never INSERT, UPDATE, DELETE, DDL or any function with side effects."
];

const MONGO_RULES = (maxRows: number): string[] => [
  'Write ONE read-only MongoDB query: operation "find" (filter/projection/sort/limit), "count" (filter), or "aggregate" (pipeline).',
  "- Use aggregate with $match/$group/$sort for totals, counts, averages and breakdowns instead of returning raw documents.",
  "- Use only listed collections and fields; nested fields with dot notation as listed (e.g. profile.kyc.status).",
  "- When a field lists its Values, filter with those exact values. For names and other free text use {\"$regex\": \"...\", \"$options\": \"i\"}.",
  `- Return at most ${maxRows} documents (limit, or a $limit stage).`,
  "- Never use $where, $function, $accumulator, $out, $merge or any JavaScript-evaluating operator."
];

const POSTGRES_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    dialect: { type: "string", enum: ["postgres"] },
    sql: { type: "string" },
    parameters: { type: "array", items: {} }
  },
  required: ["dialect", "sql"]
};

const MONGO_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    dialect: { type: "string", enum: ["mongodb"] },
    collection: { type: "string" },
    operation: { type: "string", enum: ["find", "aggregate", "count"] },
    filter: { type: "object" },
    projection: { type: "object" },
    sort: { type: "object" },
    limit: { type: "integer" },
    pipeline: { type: "array", items: { type: "object" } }
  },
  required: ["dialect", "collection", "operation"]
};

const buildPrompt = (input: QueryGenerationInput): string => {
  const today = (input.today ?? new Date()).toISOString().slice(0, 10);
  return [
    `You turn a question into a database query. Today is ${today}.`,
    ...(input.dialect === "postgres" ? POSTGRES_RULES(input.maxRows) : MONGO_RULES(input.maxRows)),
    "",
    `${input.dialect === "postgres" ? "Schema" : "Collections"}:`,
    describeSchemaForPrompt(input.schema, input.dialect),
    "",
    ...(input.previousAttempt
      ? [
          "Your previous attempt for this question failed — write a corrected query:",
          ...(input.previousAttempt.query ? [JSON.stringify(input.previousAttempt.query)] : []),
          `Problem: ${input.previousAttempt.error}`,
          ""
        ]
      : []),
    `Question: ${input.question}`,
    "",
    input.dialect === "postgres"
      ? 'Answer with only this JSON: {"dialect":"postgres","sql":"SELECT ...","parameters":[]}'
      : 'Answer with only this JSON: {"dialect":"mongodb","collection":"<name>","operation":"find"|"aggregate"|"count","filter":{},"projection":{},"sort":{},"limit":10,"pipeline":[]}'
  ].join("\n");
};

// Internal, non-user-facing LLM call: generates a candidate query, never an
// answer. Sent as a raw instruction with a JSON response schema (like the
// chat intent router) rather than through the answer prompt — its output is
// validated by query-validation.ts before it can touch a connection, and a
// failure just means this database yields no evidence for the question.
export class QueryGenerationService {
  constructor(
    private readonly inferenceProvider: InferenceProvider,
    private readonly users: UserDirectory
  ) {}

  async generate(input: QueryGenerationInput): Promise<QueryGenerationResult> {
    const user = input.requesterUserId ? this.users.getUserById(input.requesterUserId) : undefined;
    if (!user) {
      return { ok: false, error: "Cannot generate a structured query without a resolvable requester user." };
    }

    const noEvidence: RetrievalResult = {
      query: input.question,
      documents: [],
      citations: [],
      reasoning: ["Internal query generation — schema only, no evidence."],
      searchedRegions: [],
      excludedDocumentIds: [],
      evidenceScore: 1
    };

    let answer: string;
    try {
      const result = await this.inferenceProvider.generate({
        question: buildPrompt(input),
        requestedModel: input.requestedModel,
        retrieval: noEvidence,
        user,
        task: "instruction",
        responseSchema: input.dialect === "postgres" ? POSTGRES_RESPONSE_SCHEMA : MONGO_RESPONSE_SCHEMA,
        targetRegion: input.targetRegion
      });
      answer = result.answer;
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "query generation call failed" };
    }

    let parsed: unknown;
    try {
      parsed = extractJsonObject(answer);
    } catch (error) {
      return { ok: false, error: `Model did not return a parseable query: ${error instanceof Error ? error.message : "parse error"}` };
    }

    // A model that answered the shape but left out the dialect still meant
    // this database's dialect.
    const withDialect =
      parsed && typeof parsed === "object" && !("dialect" in parsed) ? { ...(parsed as object), dialect: input.dialect } : parsed;
    const validation = StructuredQuerySpecSchema.safeParse(withDialect);
    if (!validation.success) {
      return { ok: false, error: `Generated query did not match the required shape: ${validation.error.message}` };
    }
    if (validation.data.dialect !== input.dialect) {
      return { ok: false, error: `Generated query dialect "${validation.data.dialect}" does not match target "${input.dialect}".` };
    }

    return { ok: true, query: validation.data, reasoning: [`Generated against ${input.schema.length} candidate schema(s) for ${input.databaseId}.`] };
  }
}
