import { createServer, type AddressInfo, type Server, type Socket } from "node:net";

import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import { LayeredGuardrailsEngine } from "../src/infrastructure/guardrails-engine.js";
import { PostgresPoolTimeoutError } from "../src/infrastructure/postgres-pool.js";

// The app starts against a database that answers, then every connection of
// its pool is taken. Each request must be told 503 in time: never hang, and
// never be told its credentials (401) or its input (400) are wrong.

const message = (type: string, body = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const READY = message("Z", Buffer.from("I"));
const DONE = message("C", Buffer.from("SELECT 0\0"));

/** Speaks just enough of the PostgreSQL protocol to answer every query with no rows. */
const answerEmpty = (socket: Socket): void => {
  let buffered = Buffer.alloc(0);
  let started = false;
  socket.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk as Buffer]);
    for (;;) {
      const offset = started ? 1 : 0; // the startup message has no type byte
      if (buffered.length < offset + 4) return;
      const end = offset + buffered.readInt32BE(offset);
      if (buffered.length < end) return;
      const type = started ? String.fromCharCode(buffered[0]!) : "startup";
      buffered = buffered.subarray(end);
      if (type === "startup") {
        started = true;
        socket.write(Buffer.concat([message("R", Buffer.alloc(4)), READY]));
      } else if (type === "Q") {
        socket.write(Buffer.concat([DONE, READY]));
      } else if (type === "S") {
        socket.write(Buffer.concat([message("1"), message("2"), message("n"), DONE, READY]));
      }
    }
  });
};

describe("requests while every PostgreSQL connection is in use", () => {
  let database: Server;
  let app: FastifyInstance;
  const sockets = new Set<Socket>();
  const held: PoolClient[] = [];

  beforeAll(async () => {
    database = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      answerEmpty(socket);
    });
    await new Promise<void>((resolve) => database.listen(0, "127.0.0.1", resolve));
    const { port } = database.address() as AddressInfo;
    app = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
        FEDERIS_POSTGRES_URL: `postgres://federis:federis@127.0.0.1:${port}/federis`,
        FEDERIS_POSTGRES_POOL_SIZE: 3,
        FEDERIS_POSTGRES_CONNECT_TIMEOUT_MS: 200
      }
    }) as unknown as FastifyInstance;
    await app.ready();
    const { pool } = (app as unknown as { pg: { pool: Pool } }).pg;
    for (;;) {
      const client = await pool.connect().catch(() => undefined);
      if (!client) break;
      held.push(client);
    }
  }, 60_000);

  afterAll(async () => {
    for (const client of held) client.release();
    await app?.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => database.close(resolve));
  });

  const headers = { "x-federis-user-id": "user_platform_admin", "x-federis-roles": "platform-admin" };

  it("answers 503 within the timeout", async () => {
    const startedAt = performance.now();
    const replies = await Promise.all(
      [1, 2].map(() => app.inject({ method: "GET", url: "/api/admin/quotas/departments", headers }))
    );
    expect(performance.now() - startedAt).toBeLessThan(3_000);
    for (const reply of replies) {
      expect(reply.statusCode).toBe(503);
      expect(reply.json()).toMatchObject({ errorCode: "FEDERIS-5020" });
    }
  });

  it.each(["/api/auth/session", "/api/admin/quotas/departments"])(
    "answers 503, not 401, when %s cannot read the caller's directory record",
    async (url) => {
      const config = (app as unknown as { config: { FEDERIS_BOOTSTRAP_DATA_MODE: string } }).config;
      const mode = config.FEDERIS_BOOTSTRAP_DATA_MODE;
      config.FEDERIS_BOOTSTRAP_DATA_MODE = "external";
      try {
        const reply = await app.inject({ method: "GET", url, headers });
        expect(reply.statusCode).toBe(503);
      } finally {
        config.FEDERIS_BOOTSTRAP_DATA_MODE = mode;
      }
    }
  );

  it("does not answer a signed-in request whose suspension check could not run", async () => {
    const { adminRegistry } = (app as unknown as { platform: { adminRegistry: { getOperations(): Promise<unknown> } } }).platform;
    const lookup = vi.spyOn(adminRegistry, "getOperations").mockRejectedValue(new PostgresPoolTimeoutError(new Error("busy")));
    try {
      const reply = await app.inject({ method: "GET", url: "/v1/models", headers: { ...headers, authorization: "Bearer local" } });
      expect(lookup).toHaveBeenCalled();
      expect(reply.statusCode).toBe(503);
    } finally {
      lookup.mockRestore();
    }
  });

  it("does not check text without the tenant's guardrail rules", async () => {
    const busy = () => Promise.reject(new PostgresPoolTimeoutError(new Error("busy")));
    const engine = Object.assign(Object.create(LayeredGuardrailsEngine.prototype) as object, {
      guardrailRulesRepository: { listEnabledForStage: busy }
    }) as unknown as { evaluatePersistedRules(stage: "INPUT", text: string): Promise<unknown> };
    await expect(
      engine.evaluatePersistedRules("INPUT", "text")
    ).rejects.toBeInstanceOf(PostgresPoolTimeoutError);
  });
});
