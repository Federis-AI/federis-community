import { Pool, type PoolClient, type PoolConfig } from "pg";

// The pool every API connection to the control-plane database comes from. It
// adds two guarantees to pg's own pool:
//
// 1. No caller waits forever. When no connection is free within
//    FEDERIS_POSTGRES_CONNECT_TIMEOUT_MS, connect() and query() reject with
//    PostgresPoolTimeoutError, which the error handlers answer with a 503.
// 2. No connection carries one tenant's context to the next caller. Tenant
//    context is always transaction-local (set_config(..., true)), so it is
//    left over exactly when a connection is released with its transaction
//    still open (a ROLLBACK that failed, or a missing COMMIT). Such a
//    connection is closed instead of going back to the pool.

export const DEFAULT_POSTGRES_CONNECT_TIMEOUT_MS = 10_000;

export class PostgresPoolTimeoutError extends Error {
  readonly statusCode = 503;

  constructor(cause: Error) {
    super("No PostgreSQL connection became available in time.", { cause });
    this.name = "PostgresPoolTimeoutError";
  }
}

/**
 * Route code that turns any error into its own 4xx/500 must rethrow this one
 * first, so the client is told to retry (503) and not that its request or
 * its credentials are wrong.
 */
export const isPostgresPoolTimeout = (error: unknown): error is PostgresPoolTimeoutError =>
  error instanceof PostgresPoolTimeoutError;

// pg-pool reports both timeouts as plain errors, told apart only by message.
const POOL_TIMEOUT_MESSAGES = new Set([
  "timeout exceeded when trying to connect", // every connection is in use
  "Connection terminated due to connection timeout" // the server did not answer
]);

const toPoolError = (error: Error): Error =>
  POOL_TIMEOUT_MESSAGES.has(error.message) ? new PostgresPoolTimeoutError(error) : error;

type ConnectCallback = (
  error: Error | undefined,
  client: PoolClient | undefined,
  done: (release?: Error | boolean) => void
) => void;

// pg-pool gives the client a new release() at every checkout, so this wraps
// it once per checkout.
const destroyOnReleaseInTransaction = (client: PoolClient): void => {
  const release = client.release.bind(client);
  client.release = (error) =>
    release(error || (client.getTransactionStatus() !== "I" ? true : undefined));
};

class TenantSafePool extends Pool {
  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    if (!callback) {
      return super.connect().then(
        (client) => {
          destroyOnReleaseInTransaction(client);
          return client;
        },
        (error: Error) => {
          throw toPoolError(error);
        }
      );
    }
    // Pool.query() takes its connection this way.
    super.connect((error, client, done) => {
      if (error || !client) return callback(error && toPoolError(error), client, done);
      destroyOnReleaseInTransaction(client);
      callback(undefined, client, client.release);
    });
  }
}

export const createPostgresPool = (
  config: PoolConfig & { connectionTimeoutMillis: number }
): Pool => {
  const pool = new TenantSafePool({
    statement_timeout: 30_000,
    idleTimeoutMillis: 30_000,
    ...config
  });
  // An idle connection the server closed is already out of the pool; without
  // a listener its 'error' event would end the process.
  pool.on("error", (error) => {
    console.warn("[postgres] An idle connection was lost:", error.message);
  });
  return pool;
};
