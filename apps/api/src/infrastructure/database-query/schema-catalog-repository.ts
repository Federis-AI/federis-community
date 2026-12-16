import type { Pool, PoolClient } from "pg";
import type { CatalogedSchema, CatalogedTable, CatalogedColumn, CatalogedRelationship } from "@federis/contracts";
import { BaseRepository } from "../base-repository.js";

type SchemaRow = { schemaName: string };
export type TableRow = { schemaName: string; tableName: string; description: string; rowCountEstimate: number | null };
type ColumnRow = {
  schemaName: string;
  tableName: string;
  columnName: string;
  dataType: string;
  description: string;
  isNullable: boolean;
  isPrimaryKey: boolean;
  inferred: boolean;
};
type RelationshipRow = {
  id: string;
  schemaName: string;
  fromTable: string;
  targetSchema: string | null;
  targetTable: string;
  relationshipType: CatalogedRelationship["relationshipType"];
  joinCondition: string;
};

export class SchemaCatalogRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  // Full re-sync: replaces every schema/table/column/relationship row for
  // this database in one transaction, so a schema sync is never observed
  // half-applied (spec section 5.3's "must not silently use stale
  // metadata" — a failed sync rolls back entirely, leaving the previous
  // synced snapshot intact rather than a partial mix of old and new).
  async replaceSchema(
    tenantId: string,
    databaseId: string,
    schemas: CatalogedSchema[]
  ): Promise<void> {
    await this.withTransaction(tenantId, async (client) => {
      await client.query(`DELETE FROM federis_database_relationships WHERE tenant_id = $1 AND database_id = $2`, [tenantId, databaseId]);
      await client.query(`DELETE FROM federis_database_columns WHERE tenant_id = $1 AND database_id = $2`, [tenantId, databaseId]);
      await client.query(`DELETE FROM federis_database_tables WHERE tenant_id = $1 AND database_id = $2`, [tenantId, databaseId]);
      await client.query(`DELETE FROM federis_database_schemas WHERE tenant_id = $1 AND database_id = $2`, [tenantId, databaseId]);

      for (const schema of schemas) {
        await client.query(
          `INSERT INTO federis_database_schemas (id, database_id, tenant_id, schema_name)
           VALUES ($1,$2,$3,$4)`,
          [this.generateId(), databaseId, tenantId, schema.schemaName]
        );

        for (const table of schema.tables) {
          await this.insertTable(client, tenantId, databaseId, schema.schemaName, table);
        }
      }

      return { id: databaseId };
    });
  }

  private async insertTable(
    client: PoolClient,
    tenantId: string,
    databaseId: string,
    schemaName: string,
    table: CatalogedTable
  ): Promise<void> {
    await client.query(
      `INSERT INTO federis_database_tables (id, database_id, tenant_id, schema_name, table_name, description, row_count_estimate)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        this.generateId(),
        databaseId,
        tenantId,
        schemaName,
        table.tableName,
        table.description,
        table.rowCountEstimate ?? null
      ]
    );

    for (const column of table.columns) {
      await client.query(
        `INSERT INTO federis_database_columns
           (id, database_id, tenant_id, schema_name, table_name, column_name, data_type, description, is_nullable, is_primary_key, inferred)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          this.generateId(),
          databaseId,
          tenantId,
          schemaName,
          table.tableName,
          column.columnName,
          column.dataType,
          column.description,
          column.isNullable,
          column.isPrimaryKey,
          column.inferred
        ]
      );
    }

    for (const relationship of table.relationships) {
      await client.query(
        `INSERT INTO federis_database_relationships
           (id, database_id, tenant_id, schema_name, from_table, target_schema, target_table, relationship_type, join_condition)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          this.generateId(),
          databaseId,
          tenantId,
          schemaName,
          table.tableName,
          relationship.targetSchema ?? null,
          relationship.targetTable,
          relationship.relationshipType,
          relationship.joinCondition
        ]
      );
    }
  }

  // Progressive retrieval, step 1: which schemas exist for this database.
  async listSchemaNames(tenantId: string, databaseId: string): Promise<string[]> {
    const result = await this.readQuery<SchemaRow>(
      tenantId,
      `SELECT schema_name AS "schemaName" FROM federis_database_schemas WHERE tenant_id = $1 AND database_id = $2 ORDER BY schema_name`,
      [tenantId, databaseId]
    );
    return result.rows.map((row) => row.schemaName);
  }

  // Progressive retrieval, step 2: table names + descriptions only — no
  // columns yet, so a first-pass "which tables look relevant" scan over a
  // database with thousands of tables stays cheap.
  async listTables(tenantId: string, databaseId: string, schemaName?: string): Promise<TableRow[]> {
    const conditions = ["tenant_id = $1", "database_id = $2"];
    const values: unknown[] = [tenantId, databaseId];
    if (schemaName) {
      conditions.push("schema_name = $3");
      values.push(schemaName);
    }
    const result = await this.readQuery<TableRow>(
      tenantId,
      `SELECT schema_name AS "schemaName", table_name AS "tableName", description, row_count_estimate AS "rowCountEstimate"
         FROM federis_database_tables WHERE ${conditions.join(" AND ")} ORDER BY table_name`,
      values
    );
    return result.rows;
  }

  // Progressive retrieval, step 3: full column + relationship detail for a
  // specific, already-narrowed set of tables — this is what actually goes
  // into the SQL/Mongo-query generation prompt.
  async getTableDetail(
    tenantId: string,
    databaseId: string,
    schemaName: string,
    tableNames: string[]
  ): Promise<CatalogedTable[]> {
    if (tableNames.length === 0) return [];

    const tableResult = await this.readQuery<TableRow>(
      tenantId,
      `SELECT schema_name AS "schemaName", table_name AS "tableName", description, row_count_estimate AS "rowCountEstimate"
         FROM federis_database_tables
        WHERE tenant_id = $1 AND database_id = $2 AND schema_name = $3 AND table_name = ANY($4)`,
      [tenantId, databaseId, schemaName, tableNames]
    );

    const columnResult = await this.readQuery<ColumnRow>(
      tenantId,
      `SELECT schema_name AS "schemaName", table_name AS "tableName", column_name AS "columnName",
              data_type AS "dataType", description, is_nullable AS "isNullable",
              is_primary_key AS "isPrimaryKey", inferred
         FROM federis_database_columns
        WHERE tenant_id = $1 AND database_id = $2 AND schema_name = $3 AND table_name = ANY($4)
        ORDER BY column_name`,
      [tenantId, databaseId, schemaName, tableNames]
    );

    const relationshipResult = await this.readQuery<RelationshipRow>(
      tenantId,
      `SELECT id, schema_name AS "schemaName", from_table AS "fromTable", target_schema AS "targetSchema",
              target_table AS "targetTable", relationship_type AS "relationshipType", join_condition AS "joinCondition"
         FROM federis_database_relationships
        WHERE tenant_id = $1 AND database_id = $2 AND schema_name = $3 AND from_table = ANY($4)`,
      [tenantId, databaseId, schemaName, tableNames]
    );

    return tableResult.rows.map((table): CatalogedTable => ({
      tableName: table.tableName,
      description: table.description,
      ...(table.rowCountEstimate !== null ? { rowCountEstimate: table.rowCountEstimate } : {}),
      columns: columnResult.rows
        .filter((c) => c.tableName === table.tableName)
        .map((c): CatalogedColumn => ({
          columnName: c.columnName,
          dataType: c.dataType,
          description: c.description,
          isNullable: c.isNullable,
          isPrimaryKey: c.isPrimaryKey,
          inferred: c.inferred
        })),
      relationships: relationshipResult.rows
        .filter((r) => r.fromTable === table.tableName)
        .map((r): CatalogedRelationship => ({
          id: r.id,
          fromTable: r.fromTable,
          ...(r.targetSchema ? { targetSchema: r.targetSchema } : {}),
          targetTable: r.targetTable,
          relationshipType: r.relationshipType,
          joinCondition: r.joinCondition
        }))
    }));
  }

  // Keyword search over table/column names+descriptions for this database —
  // used by DiscoveryService/QueryRouter to shortlist candidate tables
  // before any schema goes into a generation prompt (spec section 6.1).
  async searchTables(tenantId: string, databaseId: string, keywords: string[]): Promise<TableRow[]> {
    if (keywords.length === 0) return this.listTables(tenantId, databaseId);
    const pattern = keywords.map((k) => `%${k.replace(/[%_]/g, "")}%`);
    const result = await this.readQuery<TableRow>(
      tenantId,
      `SELECT DISTINCT t.schema_name AS "schemaName", t.table_name AS "tableName", t.description, t.row_count_estimate AS "rowCountEstimate"
         FROM federis_database_tables t
         LEFT JOIN federis_database_columns c
           ON c.database_id = t.database_id AND c.schema_name = t.schema_name AND c.table_name = t.table_name
        WHERE t.tenant_id = $1 AND t.database_id = $2
          AND (
            t.table_name ILIKE ANY($3) OR t.description ILIKE ANY($3)
            OR c.column_name ILIKE ANY($3) OR c.description ILIKE ANY($3)
          )`,
      [tenantId, databaseId, pattern]
    );
    return result.rows;
  }
}
