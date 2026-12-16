import pg from "pg";
import type { CatalogedColumn, CatalogedRelationship, CatalogedSchema, CatalogedTable } from "@federis/contracts";
import type { SchemaIntrospector } from "./types.js";

const { Pool } = pg;

const SYSTEM_SCHEMAS = new Set(["pg_catalog", "information_schema", "pg_toast"]);

type ColumnMeta = {
  table_schema: string;
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
};

type ConstraintMeta = {
  table_schema: string;
  table_name: string;
  column_name: string;
  constraint_type: "PRIMARY KEY" | "FOREIGN KEY";
  foreign_table_schema: string | null;
  foreign_table_name: string | null;
  foreign_column_name: string | null;
};

// Read-only introspection against a live, externally connected Postgres
// database — a short-lived pool (max 1, closed after use) so this never
// competes for connection slots with the actual query-execution pool, and
// never holds a connection open between syncs.
export class PostgresSchemaIntrospector implements SchemaIntrospector {
  readonly databaseType = "postgres" as const;

  async introspect(input: {
    databaseId: string;
    connectionString: string;
    sampleSize?: number;
  }): Promise<CatalogedSchema[]> {
    const pool = new Pool({
      connectionString: input.connectionString,
      max: 1,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 30_000
    });
    // An idle connection ended by the server must not crash the process.
    pool.on("error", () => undefined);

    try {
      const columns = await pool.query<ColumnMeta>(
        `SELECT table_schema, table_name, column_name, data_type, is_nullable
           FROM information_schema.columns
          WHERE table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          ORDER BY table_schema, table_name, ordinal_position`
      );

      const constraints = await pool.query<ConstraintMeta>(
        `SELECT
           tc.table_schema, tc.table_name, kcu.column_name, tc.constraint_type,
           ccu.table_schema AS foreign_table_schema,
           ccu.table_name AS foreign_table_name,
           ccu.column_name AS foreign_column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
         LEFT JOIN information_schema.constraint_column_usage ccu
           ON tc.constraint_name = ccu.constraint_name AND tc.constraint_type = 'FOREIGN KEY'
         WHERE tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY')
           AND tc.table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')`
      );

      const rowEstimates = await pool.query<{ schemaname: string; relname: string; n_live_tup: string }>(
        `SELECT schemaname, relname, n_live_tup FROM pg_stat_user_tables`
      );

      const schemaMap = new Map<string, Map<string, CatalogedTable>>();

      const getTable = (schemaName: string, tableName: string): CatalogedTable => {
        if (SYSTEM_SCHEMAS.has(schemaName)) {
          throw new Error(`unexpected system schema ${schemaName}`);
        }
        let tables = schemaMap.get(schemaName);
        if (!tables) {
          tables = new Map();
          schemaMap.set(schemaName, tables);
        }
        let table = tables.get(tableName);
        if (!table) {
          table = { tableName, description: "", columns: [], relationships: [] };
          tables.set(tableName, table);
        }
        return table;
      };

      const pkColumns = new Set(
        constraints.rows
          .filter((c) => c.constraint_type === "PRIMARY KEY")
          .map((c) => `${c.table_schema}.${c.table_name}.${c.column_name}`)
      );

      for (const col of columns.rows) {
        const table = getTable(col.table_schema, col.table_name);
        const column: CatalogedColumn = {
          columnName: col.column_name,
          dataType: col.data_type,
          description: "",
          isNullable: col.is_nullable === "YES",
          isPrimaryKey: pkColumns.has(`${col.table_schema}.${col.table_name}.${col.column_name}`),
          inferred: false
        };
        table.columns.push(column);
      }

      for (const estimate of rowEstimates.rows) {
        const table = schemaMap.get(estimate.schemaname)?.get(estimate.relname);
        if (table) {
          table.rowCountEstimate = Math.max(0, Number(estimate.n_live_tup) || 0);
        }
      }

      // What the schema's owners wrote about it (COMMENT ON TABLE/COLUMN),
      // and the values a code-like column actually holds — read from the
      // planner's statistics (pg_stats), never by scanning the table. With
      // them the model filters on the real values (status = 'ACTIVE', not
      // 'active') and knows what a cryptically named column means.
      await this.describeFromCatalog(pool, schemaMap);

      let relationshipCounter = 0;
      for (const fk of constraints.rows) {
        if (fk.constraint_type !== "FOREIGN KEY" || !fk.foreign_table_name) continue;
        const table = getTable(fk.table_schema, fk.table_name);
        const relationship: CatalogedRelationship = {
          id: `fk_${fk.table_schema}_${fk.table_name}_${relationshipCounter++}`,
          fromTable: fk.table_name,
          ...(fk.foreign_table_schema && fk.foreign_table_schema !== fk.table_schema
            ? { targetSchema: fk.foreign_table_schema }
            : {}),
          targetTable: fk.foreign_table_name,
          relationshipType: "many_to_one",
          joinCondition: `${fk.table_name}.${fk.column_name} = ${fk.foreign_table_name}.${fk.foreign_column_name}`
        };
        table.relationships.push(relationship);
      }

      return Array.from(schemaMap.entries()).map(([schemaName, tables]): CatalogedSchema => ({
        schemaName,
        tables: Array.from(tables.values())
      }));
    } finally {
      await pool.end();
    }
  }

  private async describeFromCatalog(pool: pg.Pool, schemaMap: Map<string, Map<string, CatalogedTable>>): Promise<void> {
    const tableOf = (schemaName: string, tableName: string) => schemaMap.get(schemaName)?.get(tableName);
    // Best effort: a role without access to the statistics or comments still
    // gets the plain schema.
    const comments = await pool
      .query<{ schema_name: string; table_name: string; column_name: string | null; comment: string }>(
        `SELECT n.nspname AS schema_name, c.relname AS table_name, NULL::text AS column_name, obj_description(c.oid, 'pg_class') AS comment
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND obj_description(c.oid, 'pg_class') IS NOT NULL
         UNION ALL
         SELECT n.nspname, c.relname, a.attname, col_description(c.oid, a.attnum)
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND col_description(c.oid, a.attnum) IS NOT NULL`
      )
      .catch(() => ({ rows: [] }));
    for (const row of comments.rows) {
      const table = tableOf(row.schema_name, row.table_name);
      if (!table) continue;
      if (row.column_name === null) {
        table.description = row.comment.trim();
      } else {
        const column = table.columns.find((candidate) => candidate.columnName === row.column_name);
        if (column) column.description = row.comment.trim();
      }
    }

    // n_distinct is a count when positive and a fraction of the row count
    // when negative (Postgres's convention for columns that grow with the
    // table); a code column's values sit in most_common_vals and, for the
    // rarer ones or on small tables, histogram_bounds.
    const stats = await pool
      .query<{ schemaname: string; tablename: string; attname: string; values: string[] | null }>(
        `SELECT s.schemaname, s.tablename, s.attname,
                COALESCE(s.most_common_vals::text::text[], '{}') || COALESCE(s.histogram_bounds::text::text[], '{}') AS values
           FROM pg_stats s
           JOIN pg_namespace n ON n.nspname = s.schemaname
           JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = s.tablename
          WHERE s.schemaname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
            AND (CASE WHEN s.n_distinct < 0 THEN -s.n_distinct * GREATEST(c.reltuples, 0) ELSE s.n_distinct END)
                BETWEEN 1 AND ${KNOWN_VALUES_MAX_DISTINCT}
            -- values must repeat (at most one distinct value per two rows):
            -- a status or type column does, names and identifiers don't
            AND (CASE WHEN s.n_distinct < 0 THEN -s.n_distinct ELSE s.n_distinct / GREATEST(c.reltuples, 1) END) <= 0.5
            AND (s.most_common_vals IS NOT NULL OR s.histogram_bounds IS NOT NULL)`
      )
      .catch(() => ({ rows: [] }));
    for (const row of stats.rows) {
      const column = tableOf(row.schemaname, row.tablename)?.columns.find((candidate) => candidate.columnName === row.attname);
      if (!column || !TEXT_LIKE_TYPE.test(column.dataType) || PERSONAL_DATA_COLUMN.test(column.columnName) || !row.values?.length) continue;
      const values = [...new Set(row.values)].filter((value) => value.length <= 40).sort();
      if (values.length === 0) continue;
      const known = `Values: ${values.map((value) => `'${value}'`).join(", ")}`;
      column.description = column.description ? `${column.description} (${known})` : known;
    }
  }
}

// A column with at most this many distinct values is code-like (status,
// type, channel, branch code...): its values are listed for the model.
// Free-text and identifier columns have far more and are never listed.
const KNOWN_VALUES_MAX_DISTINCT = 25;
const TEXT_LIKE_TYPE = /char|text|enum|USER-DEFINED|citext/iu;
// Never listed, however few values they hold: personal data stays out of
// the schema catalog and the model prompt.
const PERSONAL_DATA_COLUMN = /name|email|mail|phone|mobile|address|pan|aadhaar|aadhar|passport|ssn|dob|birth|account_?(no|num)|card|ifsc|iban|password|secret|token/iu;
