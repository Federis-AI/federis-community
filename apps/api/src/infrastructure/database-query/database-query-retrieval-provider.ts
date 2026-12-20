import type { CatalogedSchema, DatabaseCatalogEntry, DatabaseType, DocumentRecord, QueryTrace, StructuredQuerySpec } from "@federis/contracts";
import type { RetrievalProvider, RetrievalSearchInput, RetrievalSearchMatch } from "../../domain/ports.js";
import type { DatabaseCatalogService } from "./database-catalog-service.js";
import type { SchemaCatalogRepository, TableRow } from "./schema-catalog-repository.js";
import type { DiscoveryService } from "./discovery-service.js";
import type { QueryGenerationService } from "./query-generation.js";
import type { QueryRouter, RoutedQueryPlan } from "./query-router.js";
import type { QueryTraceRepository } from "./query-trace-repository.js";
import { buildAllowedSchema, validateStructuredQuery, type AllowedSchema } from "./query-validation.js";
import type { DatabaseCredentialResolver, QueryExecutor } from "./types.js";

/**
 * Who may see a database's results — for a database registered from a Data
 * Connector, that connector's department / workspace / data domain, the
 * same scoping its synced documents carry (connector-sync.ts).
 */
export type DatabaseAccessScope = { department?: string; workspace?: string; dataDomain?: string };
export type DatabaseScopeLookup = (entry: DatabaseCatalogEntry) => Promise<DatabaseAccessScope | undefined>;

const MAX_CANDIDATE_DATABASES = 3;
// Databases the router may ask for at once ("across all our loan books").
const MAX_TARGET_DATABASES = 5;
// A database this small goes to the model whole; a larger one is narrowed
// to the tables the question is about (plus the tables they join to).
const MAX_TABLES_WHOLE_SCHEMA = 12;
const MAX_MATCHED_TABLES = 6;
const MAX_TABLES_IN_PROMPT = 10;
// Table names listed per database when telling the router what each holds.
const MAX_TABLES_IN_SUMMARY = 40;
// One corrected attempt after a rejected or failed query.
const MAX_QUERY_ATTEMPTS = 2;
// Each database's result reaches the answering model as one evidence item;
// all of them together are bounded so they never crowd out document
// evidence on a mixed question — several results share the budget.
const MAX_RESULT_ROWS_SHOWN = 50;
const MAX_RESULT_CHARS = 9_000;
const MIN_RESULT_CHARS_EACH = 1_800;

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "which",
  "when", "where", "who", "how", "are", "was", "were", "show", "list",
  "get", "tell", "about", "our", "all", "current", "latest", "have", "has",
  "give", "find", "many", "much", "there", "their", "any", "each", "per"
]);

// Lowercased words without a plural ending, so "loans" matches "loan".
const stem = (word: string): string => word.toLowerCase().replace(/(ies)$/u, "y").replace(/(ses|xes)$/u, (end) => end.slice(0, -2)).replace(/s$/u, "");

const extractKeywords = (question: string, plan: { entities: string[]; metrics: string[]; dimensions: string[]; domains: string[] }): string[] => {
  const fromPlan = [...plan.entities, ...plan.metrics, ...plan.dimensions, ...plan.domains].flatMap((term) =>
    term.toLowerCase().split(/[^a-z0-9]+/u)
  );
  const fromQuestion = question.toLowerCase().split(/[^a-z0-9]+/u);
  return [...new Set([...fromPlan, ...fromQuestion].filter((token) => token.length > 2 && !STOPWORDS.has(token)))];
};

const mergeAllowedSchema = (schemas: CatalogedSchema[]): AllowedSchema => {
  const merged: AllowedSchema = { tables: new Map() };
  for (const schema of schemas) {
    const partial = buildAllowedSchema(schema.schemaName, schema.tables);
    for (const [key, columns] of partial.tables) merged.tables.set(key, columns);
  }
  return merged;
};

const cellText = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
};

// The query result as one readable block: what was asked, the query that
// answered it, how many rows came back, and the rows as a table.
export const formatQueryResult = (input: {
  databaseName: string;
  question: string;
  query: StructuredQuerySpec;
  rows: Array<Record<string, unknown>>;
  truncated: boolean;
  maxChars?: number;
}): string => {
  const maxChars = input.maxChars ?? MAX_RESULT_CHARS;
  const queryText =
    input.query.dialect === "postgres"
      ? input.query.sql
      : JSON.stringify({ collection: input.query.collection, operation: input.query.operation, filter: input.query.filter, pipeline: input.query.pipeline });
  const lines = [
    `Live query of the ${input.databaseName} database for: "${input.question}"`,
    `Query: ${queryText}`,
    input.rows.length === 0
      ? "Result: the query returned no rows — no matching records exist."
      : `Result: ${input.rows.length}${input.truncated ? "+" : ""} row(s)${
          input.rows.length > MAX_RESULT_ROWS_SHOWN ? `, first ${MAX_RESULT_ROWS_SHOWN} shown` : ""
        }.`
  ];
  if (input.rows.length > 0) {
    const columns = [...new Set(input.rows.flatMap((row) => Object.keys(row)))];
    const escape = (text: string) => text.replace(/\\/gu, "\\\\").replace(/\|/gu, "\\|").replace(/\s+/gu, " ");
    lines.push("", `| ${columns.map(escape).join(" | ")} |`, `| ${columns.map(() => "---").join(" | ")} |`);
    let length = lines.join("\n").length;
    let shown = 0;
    for (const row of input.rows.slice(0, MAX_RESULT_ROWS_SHOWN)) {
      const line = `| ${columns.map((column) => escape(cellText(row[column]))).join(" | ")} |`;
      // The first row always fits — a long query must not hide the answer.
      if (shown > 0 && length + line.length > maxChars) {
        lines.push("(remaining rows omitted for length)");
        break;
      }
      lines.push(line);
      length += line.length + 1;
      shown += 1;
    }
  }
  return lines.join("\n");
};

type UsableDatabase = { entry: DatabaseCatalogEntry; scope?: DatabaseAccessScope; tables: TableRow[] };
type QueryResult = Awaited<ReturnType<QueryExecutor["execute"]>>;
type DatabaseOutcome =
  | { ok: true; database: UsableDatabase; query: StructuredQuerySpec; result: QueryResult }
  | { ok: false; database: UsableDatabase; error: string };

const answered = (outcome: DatabaseOutcome): outcome is Extract<DatabaseOutcome, { ok: true }> =>
  outcome.ok && outcome.result.rows.length > 0;

const normalizeName = (name: string): string => name.toLowerCase().replace(/["'`]/gu, "").replace(/\s+/gu, " ").trim();

/**
 * The usable databases the router named, in its order. An exact name match
 * wins; otherwise a name that contains (or is contained in) the given one,
 * so "Gold Loans" finds "Gold Loans DB". Names that match nothing usable —
 * a database this user can't query, or one the model invented — are dropped.
 */
export const resolveTargetDatabases = <T extends { entry: { displayName: string } }>(names: string[] | undefined, usable: T[]): T[] => {
  const chosen: T[] = [];
  for (const name of names ?? []) {
    const wanted = normalizeName(name);
    if (wanted.length < 3) continue;
    const exact = usable.filter((item) => normalizeName(item.entry.displayName) === wanted);
    const matches =
      exact.length > 0
        ? exact
        : usable.filter((item) => {
            const have = normalizeName(item.entry.displayName);
            return have.includes(wanted) || (have.length >= 3 && wanted.includes(have));
          });
    for (const match of matches) if (!chosen.includes(match)) chosen.push(match);
  }
  return chosen.slice(0, MAX_TARGET_DATABASES);
};

export class DatabaseQueryRetrievalProvider implements RetrievalProvider {
  constructor(
    private readonly router: QueryRouter,
    private readonly catalogService: DatabaseCatalogService,
    private readonly schemaRepository: SchemaCatalogRepository,
    private readonly discoveryService: DiscoveryService,
    private readonly generationService: QueryGenerationService,
    private readonly executors: Map<DatabaseType, QueryExecutor>,
    private readonly credentialResolver: DatabaseCredentialResolver,
    private readonly traceRepository: QueryTraceRepository | undefined,
    private readonly defaultModel: string,
    private readonly queryTimeoutMs = 15_000,
    private readonly scopeLookup?: DatabaseScopeLookup
  ) {}

  async search(input: RetrievalSearchInput): Promise<RetrievalSearchMatch[]> {
    // A live source never takes part in the sovereignty audit lookup.
    if (input.purpose === "audit") return [];
    if (!input.tenantId) return [];
    const tenantId = input.tenantId;

    // Only databases this user may query take part at all — their tables
    // aren't even described to the model otherwise.
    const usable: UsableDatabase[] = [];
    for (const entry of await this.catalogService.list(tenantId, { status: "active" })) {
      const scope = await this.scopeLookup?.(entry);
      if (scope?.department && scope.department !== input.requesterDepartment) continue;
      if (scope?.dataDomain && input.dataDomainId && scope.dataDomain !== input.dataDomainId) continue;
      const tables = await this.schemaRepository.listTables(tenantId, entry.databaseId).catch((): TableRow[] => []);
      usable.push({ entry, ...(scope ? { scope } : {}), tables });
    }

    const plan = await this.router.classify({
      question: input.question,
      knownDatabaseDomains: [...new Set(usable.flatMap(({ entry }) => entry.businessDomains))],
      databaseSummaries: usable.map(({ entry, tables }) => {
        const names = tables.map((table) => table.tableName);
        return `"${entry.displayName}"${entry.description ? ` — ${entry.description}` : ""}. Tables: ${names.slice(0, MAX_TABLES_IN_SUMMARY).join(", ")}${
          names.length > MAX_TABLES_IN_SUMMARY ? `, and ${names.length - MAX_TABLES_IN_SUMMARY} more` : ""
        }`;
      }),
      knownTableNames: usable.flatMap(({ tables }) => tables.map((table) => table.tableName)),
      hasRegisteredDatabases: usable.length > 0,
      ...(input.requesterUserId ? { requesterUserId: input.requesterUserId } : {}),
      targetRegion: input.allowedRegions[0] ?? "IN",
      tenantId,
      ...(input.requestedModel ? { model: input.requestedModel } : {})
    });

    if (plan.route !== "DATABASE" && plan.route !== "HYBRID") {
      await this.recordTrace(input, plan, {});
      return [];
    }
    if (usable.length === 0) {
      await this.recordTrace(input, plan, { error: "No active database this user may query." });
      return [];
    }

    const usableById = new Map(usable.map((item) => [item.entry.databaseId, item]));
    const ranked = (
      await this.discoveryService.discoverDatabases({
        tenantId,
        question: input.question,
        domains: plan.requirements.domains,
        ...(plan.explicitDatabaseMention ? { explicitDatabaseMention: plan.explicitDatabaseMention } : {}),
        limit: MAX_CANDIDATE_DATABASES + usable.length
      })
    )
      .filter((candidate) => usableById.has(candidate.databaseId))
      .slice(0, MAX_CANDIDATE_DATABASES);
    const targeted = resolveTargetDatabases(plan.targetDatabases, usable);
    const rankedDatabases = ranked.map((candidate) => usableById.get(candidate.databaseId)!);

    // Which databases to query first: the ones the router named, all at
    // once (a question can span several databases with similar tables);
    // without a named one, the best-ranked database. The rest of the ranking
    // is the fallback, tried one at a time.
    const primary = targeted.length > 0 ? targeted : rankedDatabases.slice(0, 1);
    const fallback = rankedDatabases.filter((database) => !primary.includes(database));
    if (primary.length === 0) {
      await this.recordTrace(input, plan, { error: "Discovery found no eligible candidate database." });
      return [];
    }

    const keywords = extractKeywords(input.question, plan.requirements);
    const candidates = [...primary, ...fallback].map((database) => {
      const rank = ranked.find((candidate) => candidate.databaseId === database.entry.databaseId);
      return rank ?? { databaseId: database.entry.databaseId, score: 1, reasons: ["Named by the query router"] };
    });
    const query = (database: UsableDatabase) => this.queryDatabase(database, input, plan, keywords, candidates);

    const outcomes = await Promise.all(primary.map(query));
    if (outcomes.some(answered)) return this.toEvidenceList(outcomes.filter(answered), input);

    // No rows (or no working query) from the first choice: the record may
    // live in another database with a similar table — try the next one.
    for (const database of fallback) {
      const outcome = await query(database);
      outcomes.push(outcome);
      if (answered(outcome)) return this.toEvidenceList([outcome], input);
    }

    // Every database that ran says there are no matching records — that is
    // itself the answer.
    const ranEmpty = outcomes.filter((outcome): outcome is Extract<DatabaseOutcome, { ok: true }> => outcome.ok);
    if (ranEmpty.length > 0) return this.toEvidenceList(ranEmpty, input);
    const lastError = [...outcomes].reverse().find((outcome) => !outcome.ok);
    await this.recordTrace(input, plan, { candidateDatabases: candidates, error: lastError && !lastError.ok ? lastError.error : "No query ran." });
    return [];
  }

  /** Writes, checks and runs a query for one database — one corrected retry. */
  private async queryDatabase(
    database: UsableDatabase,
    input: RetrievalSearchInput,
    plan: RoutedQueryPlan,
    keywords: string[],
    candidates: QueryTrace["candidateDatabases"]
  ): Promise<DatabaseOutcome> {
    const { entry } = database;
    const maxRows = plan.constraints.maxRows;
    const executor = this.executors.get(entry.databaseType);
    if (!executor) return { ok: false, database, error: `No query executor registered for dialect "${entry.databaseType}".` };
    const schema = await this.schemaForQuestion(input.tenantId!, entry.databaseId, database.tables, keywords);
    if (schema.length === 0) return { ok: false, database, error: `No relevant tables found in ${entry.displayName} for this question.` };
    const allowedSchema = mergeAllowedSchema(schema);

    let lastError = "Query generation failed.";
    let previousAttempt: { query?: StructuredQuerySpec; error: string } | undefined;
    for (let attempt = 1; attempt <= MAX_QUERY_ATTEMPTS; attempt += 1) {
      const generation = await this.generationService.generate({
        question: input.question,
        dialect: entry.databaseType,
        databaseId: entry.databaseId,
        schema,
        ...(input.requesterUserId ? { requesterUserId: input.requesterUserId } : {}),
        // The conversation's own model writes the query, like it classifies
        // the request; the configured default covers callers without one.
        requestedModel: input.requestedModel ?? this.defaultModel,
        targetRegion: input.allowedRegions[0] ?? "IN",
        maxRows,
        ...(previousAttempt ? { previousAttempt } : {})
      });
      if (!generation.ok || !generation.query) {
        lastError = generation.error ?? "Query generation failed.";
        await this.recordTrace(input, plan, { selectedDatabaseId: entry.databaseId, candidateDatabases: candidates, error: lastError });
        previousAttempt = { error: lastError };
        continue;
      }

      const validation = validateStructuredQuery(generation.query, allowedSchema, maxRows);
      if (!validation.valid || !validation.normalizedQuery) {
        lastError = `Query validation failed: ${validation.reasons.join("; ")}`;
        await this.recordTrace(input, plan, {
          selectedDatabaseId: entry.databaseId,
          candidateDatabases: candidates,
          generatedQuery: generation.query,
          validationResult: validation,
          error: lastError
        });
        previousAttempt = { query: generation.query, error: validation.reasons.join("; ") };
        continue;
      }

      const startedAt = Date.now();
      try {
        const password = await this.credentialResolver.resolve(entry.credentialRef);
        const result = await executor.execute({
          databaseId: entry.databaseId,
          connectionString: this.catalogService.resolveConnectionString(entry, password),
          query: validation.normalizedQuery,
          timeoutMs: this.queryTimeoutMs,
          maxRows
        });
        await this.recordTrace(input, plan, {
          selectedDatabaseId: entry.databaseId,
          candidateDatabases: candidates,
          generatedQuery: validation.normalizedQuery,
          validationResult: validation,
          executionDurationMs: Date.now() - startedAt,
          rowsReturned: result.rowCount
        });
        return { ok: true, database, query: validation.normalizedQuery, result };
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Query execution failed.";
        await this.recordTrace(input, plan, {
          selectedDatabaseId: entry.databaseId,
          candidateDatabases: candidates,
          generatedQuery: validation.normalizedQuery,
          validationResult: validation,
          error: lastError
        });
        // Fail-closed for this query, but let the model correct it once
        // (wrong column, type mismatch...) before moving to the next
        // candidate database.
        previousAttempt = { query: validation.normalizedQuery, error: lastError };
      }
    }
    return { ok: false, database, error: lastError };
  }

  private toEvidenceList(outcomes: Array<Extract<DatabaseOutcome, { ok: true }>>, input: RetrievalSearchInput): RetrievalSearchMatch[] {
    const maxChars = Math.max(MIN_RESULT_CHARS_EACH, Math.floor(MAX_RESULT_CHARS / Math.max(1, outcomes.length)));
    return outcomes.map((outcome) =>
      this.toEvidence(outcome.database.entry, input, outcome.query, outcome.result, outcome.database.scope, maxChars)
    );
  }

  /**
   * The part of a database's schema to show the model for this question: the
   * whole schema when it's small; otherwise the tables whose names, columns
   * or descriptions match the question's words, plus the tables they join
   * to so a join can be written.
   */
  private async schemaForQuestion(
    tenantId: string,
    databaseId: string,
    tables: TableRow[],
    keywords: string[]
  ): Promise<CatalogedSchema[]> {
    let chosen: TableRow[];
    if (tables.length <= MAX_TABLES_WHOLE_SCHEMA) {
      chosen = tables;
    } else {
      const wanted = [...new Set(keywords.map(stem))];
      const columnMatches = new Set(
        (await this.schemaRepository.searchTables(tenantId, databaseId, keywords).catch((): TableRow[] => [])).map(
          (table) => `${table.schemaName}.${table.tableName}`
        )
      );
      const wordsOf = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean).map(stem));
      const profiles = new Map(tables.map((table) => [table, { name: wordsOf(table.tableName), description: wordsOf(table.description) }]));
      // A question word most tables share (say "order" in a database of
      // order tables) says little about which one is meant; a word only a
      // few tables have singles them out — so rarer words weigh more.
      const weight = new Map(
        wanted.map((word) => {
          const holders = [...profiles.values()].filter((profile) => profile.name.has(word) || profile.description.has(word)).length;
          return [word, holders === 0 ? 0 : Math.log(1 + tables.length / holders)];
        })
      );
      const score = (table: TableRow): number => {
        const profile = profiles.get(table)!;
        return (
          wanted.reduce((sum, word) => sum + weight.get(word)! * (profile.name.has(word) ? 3 : profile.description.has(word) ? 1 : 0), 0) +
          (columnMatches.has(`${table.schemaName}.${table.tableName}`) ? 1 : 0)
        );
      };
      chosen = tables
        .map((table) => ({ table, score: score(table) }))
        .filter(({ score: value }) => value > 0)
        .sort((a, b) => b.score - a.score || (b.table.rowCountEstimate ?? 0) - (a.table.rowCountEstimate ?? 0))
        .slice(0, MAX_MATCHED_TABLES)
        .map(({ table }) => table);
    }
    if (chosen.length === 0) return [];

    const detail = async (selection: TableRow[]): Promise<CatalogedSchema[]> => {
      const bySchema = new Map<string, string[]>();
      for (const table of selection) bySchema.set(table.schemaName, [...(bySchema.get(table.schemaName) ?? []), table.tableName]);
      const schemas: CatalogedSchema[] = [];
      for (const [schemaName, tableNames] of bySchema) {
        // Most relevant table first, as chosen.
        const tables = await this.schemaRepository.getTableDetail(tenantId, databaseId, schemaName, tableNames);
        tables.sort((a, b) => tableNames.indexOf(a.tableName) - tableNames.indexOf(b.tableName));
        schemas.push({ schemaName, tables });
      }
      return schemas;
    };

    let schemas = await detail(chosen);
    if (chosen.length < tables.length) {
      const have = new Set(chosen.map((table) => `${table.schemaName}.${table.tableName}`));
      const joined = schemas.flatMap((schema) =>
        schema.tables.flatMap((table) =>
          table.relationships.map((relationship) => `${relationship.targetSchema ?? schema.schemaName}.${relationship.targetTable}`)
        )
      );
      const extra = tables
        .filter((table) => !have.has(`${table.schemaName}.${table.tableName}`) && joined.includes(`${table.schemaName}.${table.tableName}`))
        .slice(0, Math.max(0, MAX_TABLES_IN_PROMPT - chosen.length));
      if (extra.length > 0) schemas = await detail([...chosen, ...extra]);
    }
    return schemas.filter((schema) => schema.tables.length > 0);
  }

  private toEvidence(
    entry: DatabaseCatalogEntry,
    input: RetrievalSearchInput,
    query: StructuredQuerySpec,
    result: QueryResult,
    scope?: DatabaseAccessScope,
    maxChars = MAX_RESULT_CHARS
  ): RetrievalSearchMatch {
    const body = formatQueryResult({ databaseName: entry.displayName, question: input.question, query, rows: result.rows, truncated: result.truncated, maxChars });
    return {
      // "dbq_" prefix is load-bearing: application/query-service.ts's
      // hasUncachableLiveSource() matches on it (alongside CBS's "cbs_")
      // to keep a live structured-query result out of the semantic cache —
      // this is not merely an id-uniqueness convention.
      document: {
        id: `dbq_${entry.databaseId}_${Date.now()}`,
        tenantId: input.tenantId,
        title: `${entry.displayName} — live query result`,
        body,
        region: input.allowedRegions[0] ?? "IN",
        classification: input.maxClassification,
        sourceType: "STRUCTURED_DATABASE",
        createdAt: new Date().toISOString(),
        tags: ["structured-database", entry.databaseType, ...entry.businessDomains],
        reliabilityScore: result.truncated ? 0.85 : 0.95,
        // Scoped like the connector's other content, so the retrieval
        // engine's workspace / data-domain / department filters apply.
        ...(scope?.dataDomain ?? input.dataDomainId ? { dataDomainId: scope?.dataDomain ?? input.dataDomainId } : {}),
        ...(scope?.workspace ? { workspaceId: scope.workspace } : {}),
        ...(scope?.department ? { allowedDepartments: [scope.department] } : {})
      } satisfies DocumentRecord,
      // Exact data straight from the system of record ranks first.
      score: 0.97,
      // The whole formatted result: the inference gateway builds its evidence
      // from citation excerpts, so a summary line here would hide the rows.
      excerpt: body
    };
  }

  private async recordTrace(
    input: RetrievalSearchInput,
    plan: { route: QueryTrace["route"]; confidence: number; sourceRequirements: QueryTrace["sourceRequirements"] },
    extra: Partial<Pick<QueryTrace, "selectedDatabaseId" | "candidateDatabases" | "generatedQuery" | "validationResult" | "executionDurationMs" | "rowsReturned" | "error">>
  ): Promise<void> {
    if (!this.traceRepository || !input.tenantId) return;
    try {
      await this.traceRepository.record({
        requestId: `search_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        tenantId: input.tenantId,
        ...(input.requesterUserId ? { userId: input.requesterUserId } : {}),
        question: input.question,
        route: plan.route,
        routeConfidence: plan.confidence,
        sourceRequirements: plan.sourceRequirements,
        candidateDatabases: extra.candidateDatabases ?? [],
        ...extra
      });
    } catch {
      // Tracing must never break retrieval.
    }
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    return [];
  }

  async upsertDocuments(): Promise<void> {
    // Read-only, always-live structured source — nothing to ingest.
  }

  async describe() {
    return {
      id: "database-query-retrieval-provider",
      mode: "hybrid" as const,
      indexedDocuments: 0,
      capabilities: ["structured-database-live-query", "postgres", "mongodb"]
    };
  }
}
