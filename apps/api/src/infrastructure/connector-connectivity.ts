import { connect as netConnect } from "node:net";

import { Client as PgClient } from "pg";
// Deliberately pinned to the mongodb driver's 5.x line, not the current 6.x/
// 7.x major: driver 6.0 raised its minimum supported server to MongoDB 4.4
// (wire protocol version 9) and hard-fails with MongoCompatibilityError
// below that. Several real-world "MongoDB" targets this connector needs to
// reach — notably Azure Cosmos DB for MongoDB API accounts provisioned
// against an older API version (wire protocol 8 / MongoDB 4.2), which are
// still commonly deployed and not something a customer registering a
// connector controls — speak an older wire protocol. Driver 5.x supports
// MongoDB 3.6 through 7.0, covering Atlas (any version), self-hosted
// MongoDB (old and new), and Cosmos DB for MongoDB across its API versions,
// while still being an actively maintained major line. Verified directly
// against a real MongoDB 4.2 server (matching Cosmos DB's wire version 8)
// with this driver version — connectivity check and a full sync both
// succeed where driver 7.x would refuse to connect at all.
import { MongoClient } from "mongodb";
import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";

import type { DataConnector } from "@federis/contracts";

import { blockedInternalTarget } from "./internal-target-guard.js";

/**
 * Real connectivity checks for the Data Connectors catalog — this used to
 * be entirely fake (checkConnectorHealth in admin.ts only verified that
 * config keys were non-empty strings; a nonexistent hostname reported
 * "CONNECTED"). Each connector type maps to one of four real protocol
 * families based on what its registration form actually collects
 * (apps/admin/src/components/ConfigPages.tsx's per-type field groups):
 *
 *   - Relational DB   (core_banking, data_warehouse): real Postgres-wire
 *     connection + `SELECT 1` by default. Setting config.dbEngine =
 *     "mongodb" switches the same two connector types to a real MongoDB
 *     connection + `ping` instead — Mongo is a document database, not
 *     relational, but it lives in this same "connect straight to a
 *     database" family from the admin form's point of view, so it's
 *     offered as an alternate engine on these two types rather than a
 *     whole new connector-type axis.
 *   - API / Feed      (aml, helpline_case, ticketing_case,
 *     incident_management): a real HTTP request to the configured
 *     endpoint.
 *   - Object storage  (document_store, policy_repo): real S3
 *     HeadBucketCommand — works for AWS S3 and S3-compatible endpoints
 *     (MinIO); Azure Blob/GCS report a clear "not implemented" rather than
 *     a fake pass.
 *   - Generic / other (geospatial, isr_radar, partner_intel,
 *     emergency_resource, public_source_monitor): these have no
 *     real-world protocol specified anywhere in this codebase — the form
 *     only collects a bare connection string. Dispatches on URI scheme
 *     (http(s) -> real fetch, postgres(ql) -> real DB check, anything else
 *     -> a raw TCP reachability probe of host:port, honestly labeled as
 *     "reachable" rather than "the specific protocol is healthy").
 */

export type ConnectivityCheckResult = {
  success: boolean;
  message: string;
};

const RELATIONAL_DB_TYPES = new Set<DataConnector["type"]>(["core_banking", "data_warehouse"]);
const API_FEED_TYPES = new Set<DataConnector["type"]>([
  "aml",
  "helpline_case",
  "ticketing_case",
  "incident_management"
]);
const OBJECT_STORAGE_TYPES = new Set<DataConnector["type"]>(["document_store", "policy_repo"]);

export const getString = (config: Record<string, unknown>, key: string): string | undefined => {
  const value = config[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

/** Shared with connector-sync.ts so a real sync request authenticates the
 * same way the pre-registration connectivity test does. */
/**
 * Auth headers for an API feed connector:
 * - "Bearer Token" / "OAuth2" (an access token): Authorization: Bearer
 * - "API Key": the key in its own header (config.apiKeyHeader, default
 *   X-API-Key) — most API-key services don't read a Bearer header
 * - "Basic Auth": Authorization: Basic
 * - "None": nothing
 * A token saved under an unrecognised auth type (connectors registered
 * before these types existed) is still sent as a Bearer token.
 */
export const buildApiFeedAuthHeaders = (config: Record<string, unknown>): Record<string, string> => {
  const authType = (getString(config, "authType") ?? "").toLowerCase();
  const authToken = getString(config, "authToken");
  const username = getString(config, "username");
  const password = getString(config, "password");

  if (authType === "none") return {};
  if (authType.includes("api key") || authType === "apikey" || authType === "api_key") {
    return authToken ? { [getString(config, "apiKeyHeader") ?? "X-API-Key"]: authToken } : {};
  }
  if (authType.includes("basic")) {
    return username ? { authorization: `Basic ${Buffer.from(`${username}:${password ?? ""}`).toString("base64")}` } : {};
  }
  return authToken ? { authorization: `Bearer ${authToken}` } : {};
};

/** Read-only methods a feed can be pulled with — never one that writes to the source system. */
const API_FEED_METHODS = new Set(["GET", "POST"]);

export type ApiFeedRequest = { method: "GET" | "POST"; headers: Record<string, string>; body?: string };

/**
 * The request an API feed connector is read with: GET, or POST with an
 * optional JSON body (config.requestBody) for search-style APIs.
 */
export const buildApiFeedRequest = (config: Record<string, unknown>): ApiFeedRequest | { error: string } => {
  const method = (getString(config, "method") ?? "GET").toUpperCase();
  if (!API_FEED_METHODS.has(method)) {
    return { error: `HTTP method ${method} isn't used to read a feed — choose GET, or POST for a search-style API.` };
  }
  const headers = { accept: "application/json", ...buildApiFeedAuthHeaders(config) };
  const requestBody = getString(config, "requestBody");
  if (method === "POST" && requestBody) {
    try {
      JSON.parse(requestBody);
    } catch {
      return { error: "The request body must be valid JSON." };
    }
    return { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: requestBody };
  }
  return { method: method as "GET" | "POST", headers };
};

/** Egress policy hook: whether the platform may call this URL. */
export type UrlPolicyCheck = (url: string) => { allowed: boolean; reason: string };

export type ConnectorNetworkOptions = { checkUrl?: UrlPolicyCheck };

const getNumber = (config: Record<string, unknown>, key: string): number | undefined => {
  const value = config[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

/** Managed Postgres (Azure Database for PostgreSQL, RDS, Supabase, etc.)
 * enforces SSL server-side — without this, connectPgWithRetry's plain `pg`
 * client attempts a non-SSL handshake and the connector can never connect
 * at all, "Test Connection" and Sync Now both failing identically. Exposed
 * as an explicit config.ssl flag (default off) rather than always-on, to
 * keep existing on-prem/no-TLS connector registrations working unchanged.
 * rejectUnauthorized: false accepts the provider's own CA chain without
 * requiring the admin to also supply a CA bundle field — acceptable here
 * since this is a test/ingestion connector, not a service-to-service
 * mTLS boundary. */
export const getSsl = (config: Record<string, unknown>): true | { rejectUnauthorized: boolean } | undefined => {
  const value = config.ssl;
  if (value === true || (typeof value === "string" && value.trim().toLowerCase() === "true")) {
    const rejectUnauthorized = config.sslRejectUnauthorized !== false && config.sslRejectUnauthorized !== "false";
    return { rejectUnauthorized };
  }
  return undefined;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connects with a real query and one automatic retry after a short delay.
 * This exists because of a real, observed failure mode: serverless/
 * auto-pausing Postgres (e.g. Supabase's free tier) can take longer than a
 * single short timeout to wake from idle on the very first connection
 * attempt — that first attempt can time out even at 8-10s, while a retry a
 * few seconds later succeeds in under a second once the instance is warm.
 * Without a retry, every first "Test Connection" click against a paused
 * database reports a false negative.
 */
export async function connectPgWithRetry(
  clientOptions: ConstructorParameters<typeof PgClient>[0]
): Promise<{ client: PgClient } | { error: unknown }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const client = new PgClient(clientOptions);
    try {
      await client.connect();
      return { client };
    } catch (error) {
      await client.end().catch(() => undefined);
      if (attempt === 0) {
        await sleep(3_000);
        continue;
      }
      return { error };
    }
  }
  // Unreachable — satisfies TypeScript's control-flow analysis.
  return { error: new Error("Unreachable") };
}

/** Shared with connector-sync.ts. Builds a MongoDB connection URI either
 * from an admin-supplied config.connectionString (mongodb:// or
 * mongodb+srv://, may already carry a database and query params), or from
 * discrete host/port/username/password/database/authSource fields — the
 * same "either a full string or the individual pieces" pattern the
 * relational-DB fields already use. Returns undefined only when neither
 * form is present, so callers can report a precise "missing field" error. */
export const buildMongoConnectionString = (config: Record<string, unknown>): string | undefined => {
  const connectionString = getString(config, "connectionString");
  if (connectionString) return connectionString;

  const host = getString(config, "host");
  if (!host) return undefined;
  const port = getNumber(config, "port");
  const username = getString(config, "username");
  const password = getString(config, "password");
  const database = getString(config, "database");
  const authSource = getString(config, "authSource");

  const auth = username ? `${encodeURIComponent(username)}${password ? `:${encodeURIComponent(password)}` : ""}@` : "";
  const hostPort = port ? `${host}:${port}` : host;
  const dbPath = database ? `/${database}` : "/";
  const params = new URLSearchParams();
  if (authSource) params.set("authSource", authSource);
  if (getSsl(config)) params.set("tls", "true");
  const query = params.toString();
  return `mongodb://${auth}${hostPort}${dbPath}${query ? `?${query}` : ""}`;
};

/** Extracts the default database name a MongoClient should target — either
 * the explicit config.database, or whatever database (if any) is embedded
 * in a full connectionString's path. Mongo's driver does allow a client
 * with no default database at all (e.g. an admin-only connection string),
 * in which case callers fall back to the "admin" database purely to run a
 * `ping`, which works regardless of what the connection carries. */
const resolveMongoDatabaseName = (config: Record<string, unknown>, uri: string): string | undefined => {
  const explicit = getString(config, "database");
  if (explicit) return explicit;
  try {
    const parsed = new URL(uri.replace(/^mongodb\+srv:/, "https:").replace(/^mongodb:/, "https:"));
    const name = parsed.pathname.replace(/^\//, "");
    return name || undefined;
  } catch {
    return undefined;
  }
};

async function checkMongoDb(config: Record<string, unknown>): Promise<ConnectivityCheckResult> {
  const uri = buildMongoConnectionString(config);
  if (!uri) {
    return { success: false, message: "Missing required field(s): connectionString, or host." };
  }
  const client = new MongoClient(uri, {
    connectTimeoutMS: 10_000,
    serverSelectionTimeoutMS: 10_000
  });
  const label = getString(config, "host") ?? "the configured MongoDB endpoint";
  try {
    await client.connect();
    const dbName = resolveMongoDatabaseName(config, uri) ?? "admin";
    await client.db(dbName).command({ ping: 1 });
    return {
      success: true,
      message: `Connected to MongoDB at ${label}${dbName !== "admin" ? `/${dbName}` : ""} and ran a real ping successfully.`
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { success: false, message: `Could not connect to MongoDB at ${label} — ${detail}` };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function checkRelationalDb(config: Record<string, unknown>): Promise<ConnectivityCheckResult> {
  if (getString(config, "dbEngine") === "mongodb") {
    return checkMongoDb(config);
  }
  const host = getString(config, "host");
  const database = getString(config, "database");
  if (!host || !database) {
    return { success: false, message: "Missing required field(s): host, database." };
  }
  const port = getNumber(config, "port") ?? 5432;
  const username = getString(config, "username");
  const password = getString(config, "password");

  const connected = await connectPgWithRetry({
    host,
    port,
    database,
    ...(username ? { user: username } : {}),
    ...(password ? { password } : {}),
    ...(getSsl(config) ? { ssl: getSsl(config) } : {}),
    // Generous per-attempt timeout — paired with one retry above — to
    // tolerate a cold-started serverless Postgres waking up.
    connectionTimeoutMillis: 10_000
  });

  if ("error" in connected) {
    const detail = connected.error instanceof Error ? connected.error.message : String(connected.error);
    return {
      success: false,
      message: `Could not connect to ${host}:${port}/${database} — ${detail}`
    };
  }

  try {
    await connected.client.query("SELECT 1");
    return {
      success: true,
      message: `Connected to ${host}:${port}/${database} and ran a real query successfully.`
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      message: `Could not connect to ${host}:${port}/${database} — ${detail}`
    };
  } finally {
    await connected.client.end().catch(() => undefined);
  }
}

/** Why an API answered with a non-2xx status, in words an admin can act on. */
export const describeApiFeedStatus = (host: string, status: number, method: string): string => {
  if (status === 401 || status === 403) return `${host} rejected the credentials (HTTP ${status}) — check the auth type and token.`;
  if (status === 404) return `${host} has no such endpoint (HTTP 404) — check the URL path.`;
  if (status === 405) return `${host} doesn't accept ${method} on this endpoint (HTTP 405).`;
  if (status === 429) return `${host} is rate-limiting requests (HTTP 429) — try again shortly.`;
  if (status >= 500) return `${host} responded with HTTP ${status} (server error).`;
  return `${host} responded with HTTP ${status}.`;
};

async function checkApiFeed(config: Record<string, unknown>, options: ConnectorNetworkOptions = {}): Promise<ConnectivityCheckResult> {
  const endpoint = getString(config, "endpoint");
  if (!endpoint) {
    return { success: false, message: "Missing required field: endpoint." };
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { success: false, message: `"${endpoint}" is not a valid URL.` };
  }
  const policy = options.checkUrl?.(url.toString());
  if (policy && !policy.allowed) {
    return { success: false, message: `Blocked by the egress policy: ${policy.reason}` };
  }
  const request = buildApiFeedRequest(config);
  if ("error" in request) {
    return { success: false, message: request.error };
  }

  const internalTarget = await blockedInternalTarget(url.toString());
  if (internalTarget) return { success: false, message: internalTarget };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(url, { ...request, signal: controller.signal });
    // Only a successful response proves the connector can actually read the
    // feed — a 401 (wrong credentials) or 404 (wrong path) means Sync would
    // fail, so it isn't reported as connected.
    if (!response.ok) {
      return { success: false, message: describeApiFeedStatus(url.host, response.status, request.method) };
    }
    return {
      success: true,
      message: `Reached ${url.host} — HTTP ${response.status}.`
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { success: false, message: `Could not reach ${url.host} — ${detail}` };
  } finally {
    clearTimeout(timeout);
  }
}

async function checkObjectStorage(config: Record<string, unknown>): Promise<ConnectivityCheckResult> {
  const provider = getString(config, "provider") ?? "AWS S3";
  const bucket = getString(config, "bucket");
  if (!bucket) {
    return { success: false, message: "Missing required field: bucket." };
  }
  if (!/s3|minio/i.test(provider)) {
    return {
      success: false,
      message: `Real connectivity for "${provider}" isn't implemented yet — only AWS S3 and S3-compatible (e.g. MinIO) endpoints are supported.`
    };
  }

  const region = getString(config, "region") ?? "us-east-1";
  const endpoint = getString(config, "endpoint");
  const accessKeyId = getString(config, "accessKeyId");
  const secretAccessKey = getString(config, "secretAccessKey");

  const client = new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {})
  });

  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return { success: true, message: `Bucket "${bucket}" is reachable.` };
  } catch (error) {
    const err = error as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    const status = err.$metadata?.httpStatusCode;
    return {
      success: false,
      message: `Could not reach bucket "${bucket}"${status ? ` (HTTP ${status})` : ""} — ${err.name ?? "UnknownError"}: ${err.message ?? "no further detail"}`
    };
  }
}

async function checkRawTcp(host: string, port: number): Promise<ConnectivityCheckResult> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port, timeout: 5_000 });
    const finish = (result: ConnectivityCheckResult) => {
      socket.destroy();
      resolve(result);
    };
    socket.once("connect", () =>
      finish({
        success: true,
        message: `TCP-reachable at ${host}:${port} — this connector type has no specific protocol defined, so only raw reachability was checked, not the actual service behavior.`
      })
    );
    socket.once("timeout", () => finish({ success: false, message: `Connection to ${host}:${port} timed out.` }));
    socket.once("error", (error) =>
      finish({ success: false, message: `Could not reach ${host}:${port} — ${error.message}` })
    );
  });
}

async function checkGeneric(config: Record<string, unknown>, options: ConnectorNetworkOptions = {}): Promise<ConnectivityCheckResult> {
  const connectionString = getString(config, "connectionString");
  if (!connectionString) {
    return { success: false, message: "Missing required field: connectionString." };
  }
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return {
      success: false,
      message: `"${connectionString}" isn't a parseable URI (expected protocol://host:port/...).`
    };
  }

  if (url.protocol === "http:" || url.protocol === "https:") {
    return checkApiFeed({ endpoint: connectionString, method: "GET" }, options);
  }
  if (url.protocol === "postgres:" || url.protocol === "postgresql:") {
    return checkRelationalDb({
      host: url.hostname,
      port: url.port,
      database: url.pathname.replace(/^\//, ""),
      username: url.username || undefined,
      password: url.password || undefined
    });
  }
  if (url.protocol === "mongodb:" || url.protocol === "mongodb+srv:") {
    return checkMongoDb({ connectionString, host: url.hostname });
  }
  const port = url.port ? Number(url.port) : undefined;
  if (!url.hostname || !port) {
    return {
      success: false,
      message: `Can't determine a host:port to probe from "${connectionString}" — this connector type has no defined protocol.`
    };
  }
  return checkRawTcp(url.hostname, port);
}

/** Dispatches to the right real check for this connector's type. */
export async function checkConnectorConnectivity(
  type: DataConnector["type"],
  config: Record<string, unknown>,
  options: ConnectorNetworkOptions = {}
): Promise<ConnectivityCheckResult> {
  if (RELATIONAL_DB_TYPES.has(type)) return checkRelationalDb(config);
  if (API_FEED_TYPES.has(type)) return checkApiFeed(config, options);
  if (OBJECT_STORAGE_TYPES.has(type)) return checkObjectStorage(config);
  return checkGeneric(config, options);
}
