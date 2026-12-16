import { MongoClient } from "mongodb";
import type { CatalogedColumn, CatalogedSchema, CatalogedTable } from "@federis/contracts";
import type { SchemaIntrospector } from "./types.js";

const DEFAULT_SAMPLE_SIZE = 100;

// MongoDB has no information_schema — field names/types are inferred by
// sampling documents from each collection (a standard, widely-used
// technique for schema-on-read stores). Nested objects/arrays are reported
// as "object"/"array" rather than expanded, so query generation treats them
// as opaque unless a user narrows further; that keeps the catalog bounded
// even for deeply nested documents. Mongo has no foreign keys, so
// relationships are always empty here — an admin can add declared
// relationships later via the catalog update API if needed.
export class MongoSchemaIntrospector implements SchemaIntrospector {
  readonly databaseType = "mongodb" as const;

  async introspect(input: {
    databaseId: string;
    connectionString: string;
    sampleSize?: number;
  }): Promise<CatalogedSchema[]> {
    const client = new MongoClient(input.connectionString, {
      connectTimeoutMS: 10_000,
      serverSelectionTimeoutMS: 10_000
    });

    try {
      await client.connect();
      const db = client.db();
      const collections = await db.listCollections({}, { nameOnly: true }).toArray();
      const sampleSize = input.sampleSize ?? DEFAULT_SAMPLE_SIZE;

      const tables: CatalogedTable[] = [];
      for (const collectionInfo of collections) {
        if (collectionInfo.name.startsWith("system.")) continue;

        const collection = db.collection(collectionInfo.name);
        const [countEstimate, samples] = await Promise.all([
          collection.estimatedDocumentCount().catch(() => undefined),
          collection.aggregate([{ $sample: { size: sampleSize } }]).toArray().catch(() => [])
        ]);

        // Fields to two levels of nesting ("profile.kyc.status" is
        // queryable with dot notation), and the string values each holds in
        // the sample — listed for code-like fields so the model filters on
        // real values.
        const fieldTypes = new Map<string, Set<string>>();
        const fieldStrings = new Map<string, string[]>();
        const visit = (record: Record<string, unknown>, prefix: string, depth: number) => {
          for (const [key, value] of Object.entries(record)) {
            const path = prefix ? `${prefix}.${key}` : key;
            const type = mongoFieldType(value);
            const existing = fieldTypes.get(path);
            if (existing) existing.add(type);
            else fieldTypes.set(path, new Set([type]));
            if (typeof value === "string") fieldStrings.set(path, [...(fieldStrings.get(path) ?? []), value]);
            if (type === "object" && depth < 2) visit(value as Record<string, unknown>, path, depth + 1);
          }
        };
        for (const doc of samples) visit(doc as Record<string, unknown>, "", 0);

        const columns: CatalogedColumn[] = Array.from(fieldTypes.entries()).map(
          ([columnName, types]): CatalogedColumn => ({
            columnName,
            dataType: Array.from(types).sort().join(" | "),
            description: PERSONAL_DATA_FIELD.test(columnName) ? "" : knownValues(fieldStrings.get(columnName) ?? []),
            isNullable: columnName !== "_id",
            isPrimaryKey: columnName === "_id",
            inferred: true
          })
        );

        tables.push({
          tableName: collectionInfo.name,
          description: `MongoDB collection (schema inferred from ${samples.length}-document sample)`,
          ...(typeof countEstimate === "number" ? { rowCountEstimate: countEstimate } : {}),
          columns,
          relationships: []
        });
      }

      // "default" — Mongo has no schema namespace; every collection lives
      // directly under the database, so this is the single CatalogedSchema
      // entry the rest of the pipeline (progressive retrieval, generation,
      // validation) addresses as schemaName for every MongoDB database.
      return [{ schemaName: "default", tables }];
    } finally {
      await client.close();
    }
  }
}

// A string field is code-like (status, type, channel...) when the sample
// shows it repeating a handful of short values; names, ids and free text
// don't repeat that way and are never listed.
// Never listed: personal data stays out of the schema catalog and prompt.
const PERSONAL_DATA_FIELD = /name|email|mail|phone|mobile|address|pan|aadhaar|aadhar|passport|ssn|dob|birth|account_?(no|num)|card|ifsc|iban|password|secret|token/iu;

const knownValues = (values: string[]): string => {
  if (values.length < 5) return "";
  const distinct = [...new Set(values)];
  if (distinct.length > 10 || distinct.length > values.length / 2 || distinct.some((value) => value.length > 40)) return "";
  return `Values: ${distinct.map((value) => `'${value}'`).join(", ")}`;
};

const mongoFieldType = (value: unknown): string => {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  if (typeof value === "object") {
    const ctorName = (value as { _bsontype?: string })._bsontype;
    if (ctorName === "ObjectID" || ctorName === "ObjectId") return "objectId";
    return "object";
  }
  return typeof value;
};
