import { describe, expect, it } from "vitest";
import type { CatalogedTable, StructuredQuerySpec } from "@federis/contracts";
import {
  buildAllowedSchema,
  validateStructuredQuery,
  type AllowedSchema
} from "../src/infrastructure/database-query/query-validation.js";

const ORDERS_TABLE: CatalogedTable = {
  tableName: "orders",
  description: "",
  columns: [
    { columnName: "id", dataType: "uuid", description: "", isNullable: false, isPrimaryKey: true, inferred: false },
    { columnName: "customer_id", dataType: "uuid", description: "", isNullable: false, isPrimaryKey: false, inferred: false },
    { columnName: "amount", dataType: "numeric", description: "", isNullable: false, isPrimaryKey: false, inferred: false },
    { columnName: "created_at", dataType: "timestamp", description: "", isNullable: false, isPrimaryKey: false, inferred: false }
  ],
  relationships: []
};

const pgAllowed: AllowedSchema = buildAllowedSchema("public", [ORDERS_TABLE]);
const mongoAllowed: AllowedSchema = buildAllowedSchema("default", [ORDERS_TABLE]);

const sql = (text: string, parameters: unknown[] = []): StructuredQuerySpec => ({
  dialect: "postgres",
  sql: text,
  parameters
});

describe("Postgres query validation", () => {
  it("accepts a valid SELECT against an authorized table", () => {
    const result = validateStructuredQuery(sql("SELECT id, amount FROM orders WHERE customer_id = $1", ["c1"]), pgAllowed, 1000);
    expect(result.valid).toBe(true);
    expect(result.normalizedQuery?.dialect).toBe("postgres");
  });

  it("injects a LIMIT when none is present", () => {
    const result = validateStructuredQuery(sql("SELECT id FROM orders"), pgAllowed, 500);
    expect(result.valid).toBe(true);
    expect((result.normalizedQuery as { sql: string }).sql.toLowerCase()).toContain("limit");
  });

  it("clamps a LIMIT that exceeds max rows", () => {
    const result = validateStructuredQuery(sql("SELECT id FROM orders LIMIT 100000"), pgAllowed, 500);
    expect(result.valid).toBe(true);
    expect((result.normalizedQuery as { sql: string }).sql).toMatch(/limit 500/i);
  });

  it("rejects an unauthorized table", () => {
    const result = validateStructuredQuery(sql("SELECT * FROM admin_secrets"), pgAllowed, 1000);
    expect(result.valid).toBe(false);
  });

  it("rejects an unauthorized column", () => {
    const result = validateStructuredQuery(sql("SELECT ssn FROM orders"), pgAllowed, 1000);
    expect(result.valid).toBe(false);
  });

  it("rejects DML disguised as a single statement", () => {
    for (const stmt of [
      "UPDATE orders SET amount = 0",
      "DELETE FROM orders",
      "INSERT INTO orders (id) VALUES ('x')",
      "TRUNCATE orders"
    ]) {
      const result = validateStructuredQuery(sql(stmt), pgAllowed, 1000);
      expect(result.valid, stmt).toBe(false);
    }
  });

  it("rejects DDL", () => {
    for (const stmt of ["DROP TABLE orders", "ALTER TABLE orders ADD COLUMN x TEXT", "CREATE TABLE evil (id INT)"]) {
      const result = validateStructuredQuery(sql(stmt), pgAllowed, 1000);
      expect(result.valid, stmt).toBe(false);
    }
  });

  it("rejects a stacked/multi-statement injection attempt", () => {
    const result = validateStructuredQuery(sql("SELECT id FROM orders; DROP TABLE orders;"), pgAllowed, 1000);
    expect(result.valid).toBe(false);
  });

  it("rejects a comment-based injection attempt", () => {
    const result = validateStructuredQuery(sql("SELECT id FROM orders WHERE 1=1; -- DROP TABLE orders"), pgAllowed, 1000);
    expect(result.valid).toBe(false);
  });

  it("rejects a dangerous function call", () => {
    const result = validateStructuredQuery(sql("SELECT pg_sleep(10) FROM orders"), pgAllowed, 1000);
    expect(result.valid).toBe(false);
  });

  it("rejects malformed SQL", () => {
    const result = validateStructuredQuery(sql("SELEKT * FORM orders"), pgAllowed, 1000);
    expect(result.valid).toBe(false);
  });

  it("rejects a UNION-based cross-table exfiltration attempt", () => {
    const result = validateStructuredQuery(
      sql("SELECT id FROM orders UNION SELECT password FROM admin_users"),
      pgAllowed,
      1000
    );
    expect(result.valid).toBe(false);
  });
});

describe("MongoDB query validation", () => {
  const find = (filter: Record<string, unknown>): StructuredQuerySpec => ({
    dialect: "mongodb",
    collection: "orders",
    operation: "find",
    filter
  });

  it("accepts a valid find against an authorized collection/fields", () => {
    const result = validateStructuredQuery(find({ customer_id: "c1" }), mongoAllowed, 1000);
    expect(result.valid).toBe(true);
  });

  it("injects a limit when none is present", () => {
    const result = validateStructuredQuery(find({}), mongoAllowed, 250);
    expect(result.valid).toBe(true);
    expect((result.normalizedQuery as { limit?: number }).limit).toBe(250);
  });

  it("rejects an unauthorized collection", () => {
    const result = validateStructuredQuery(
      { dialect: "mongodb", collection: "admin_secrets", operation: "find", filter: {} },
      mongoAllowed,
      1000
    );
    expect(result.valid).toBe(false);
  });

  it("rejects an unauthorized field in the filter", () => {
    const result = validateStructuredQuery(find({ ssn: "123-45-6789" }), mongoAllowed, 1000);
    expect(result.valid).toBe(false);
  });

  it("rejects $where (JavaScript evaluation)", () => {
    const result = validateStructuredQuery(
      find({ $where: "this.amount > 0" } as Record<string, unknown>),
      mongoAllowed,
      1000
    );
    expect(result.valid).toBe(false);
  });

  it("rejects $function", () => {
    const result = validateStructuredQuery(
      {
        dialect: "mongodb",
        collection: "orders",
        operation: "aggregate",
        filter: {},
        pipeline: [{ $match: { $expr: { $function: { body: "function() {return true}", args: [], lang: "js" } } } }]
      },
      mongoAllowed,
      1000
    );
    expect(result.valid).toBe(false);
  });

  it("rejects $out and $merge pipeline stages", () => {
    for (const stage of [{ $out: "evil_collection" }, { $merge: { into: "evil_collection" } }]) {
      const result = validateStructuredQuery(
        { dialect: "mongodb", collection: "orders", operation: "aggregate", filter: {}, pipeline: [stage] },
        mongoAllowed,
        1000
      );
      expect(result.valid, JSON.stringify(stage)).toBe(false);
    }
  });

  it("rejects an invalid collection name", () => {
    const result = validateStructuredQuery(
      { dialect: "mongodb", collection: "orders; db.dropDatabase()", operation: "find", filter: {} },
      mongoAllowed,
      1000
    );
    expect(result.valid).toBe(false);
  });

  it("allows an aggregate pipeline built from allow-listed stages and appends a $limit", () => {
    const result = validateStructuredQuery(
      {
        dialect: "mongodb",
        collection: "orders",
        operation: "aggregate",
        filter: {},
        pipeline: [{ $match: { customer_id: "c1" } }, { $group: { _id: "$customer_id", total: { $sum: "$amount" } } }]
      },
      mongoAllowed,
      100
    );
    expect(result.valid).toBe(true);
    const pipeline = (result.normalizedQuery as { pipeline?: Array<Record<string, unknown>> }).pipeline ?? [];
    expect(pipeline.some((stage) => "$limit" in stage)).toBe(true);
  });
});
