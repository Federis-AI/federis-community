import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";

import {
  REALTIME_CLIENT_ID_PATTERN,
  REALTIME_CLIENT_SUBPROTOCOL_PREFIX,
  REALTIME_CLOSE,
  REALTIME_SUBPROTOCOL,
  REALTIME_TOKEN_SUBPROTOCOL_PREFIX,
  RealtimeClientMessageSchema,
  type RealtimeServerMessage,
  type RealtimeTopic
} from "@federis/contracts";

import type { ModelBuildNotificationBus } from "../infrastructure/model-build-notification-bus.js";
import type { RealtimeHub } from "../infrastructure/realtime-hub.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";

// Realtime signals over one WebSocket per console tab (GET /api/realtime).
//
// A signal says only "this kind of thing changed for your tenant"; the
// client re-reads what it shows through the ordinary authorized APIs, so
// what anyone sees is still decided there (the same rule as the Model
// Factory stream: the bus never carries content). Signals travel on the
// tenant's channel of the shared bus (Redis, Postgres LISTEN/NOTIFY or
// in-process), so a change handled by one API instance reaches sockets held
// by every other.
//
// Auth: browsers cannot set headers on a WebSocket, so the client offers its
// bearer token as a subprotocol (`federis.bearer.<token>`, beside
// REALTIME_SUBPROTOCOL); it is moved to the Authorization header before the
// app's ordinary authentication runs, and is never echoed back or put in the
// URL. The socket closes when the token expires; the client reconnects with
// a fresh one.

export const REALTIME_ROUTE = "/api/realtime";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Which topics a successful change to a route signals, by route pattern:
 * an exact pattern, or a prefix ending in "/". The first matching rule wins.
 * Model Factory requests publish their own "model-builds" signal.
 */
const MUTATION_TOPICS: ReadonlyArray<{ route: string; topics: readonly RealtimeTopic[] }> = [
  { route: "/api/v2/mrmf/handoffs/", topics: ["handoffs"] },
  { route: "/api/v2/mrmf/notifications/", topics: ["governance-notifications"] },
  { route: "/api/v2/mrmf/", topics: ["lifecycle"] },
  { route: "/api/models/", topics: ["lifecycle", "catalog"] },
  { route: "/api/admin/models", topics: ["catalog"] },
  { route: "/api/admin/models/", topics: ["catalog"] },
  { route: "/api/admin/model-build-requests", topics: ["catalog"] },
  { route: "/api/admin/model-build-requests/", topics: ["catalog"] },
  { route: "/api/admin/users", topics: ["access"] },
  { route: "/api/admin/users/", topics: ["access"] },
  { route: "/api/admin/roles", topics: ["access"] },
  { route: "/api/admin/roles/", topics: ["access"] },
  { route: "/api/chat/conversations/:id/messages/:messageId/escalate", topics: ["handoffs"] }
];

/** The topics a successful request to `route` signals (none for reads or unlisted routes). */
export const topicsForMutation = (method: string, route: string | undefined): readonly RealtimeTopic[] => {
  if (!route || !MUTATING_METHODS.has(method.toUpperCase())) return [];
  const rule = MUTATION_TOPICS.find((entry) => (entry.route.endsWith("/") ? route.startsWith(entry.route) : route === entry.route));
  return rule?.topics ?? [];
};

/** Topics after which the governance outbox has new events to deliver. */
const OUTBOX_TOPICS: ReadonlySet<RealtimeTopic> = new Set(["lifecycle", "handoffs", "catalog"]);

/** The browser's client id offered as a subprotocol, if any (and well formed). */
export const clientIdFromSubprotocols = (header: string | string[] | undefined): string | undefined => {
  const offered = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map((value) => value.trim());
  const id = offered.find((value) => value.startsWith(REALTIME_CLIENT_SUBPROTOCOL_PREFIX))?.slice(REALTIME_CLIENT_SUBPROTOCOL_PREFIX.length);
  return id && REALTIME_CLIENT_ID_PATTERN.test(id) ? id : undefined;
};

/** The bearer token offered as a subprotocol, if any. */
export const tokenFromSubprotocols = (header: string | string[] | undefined): string | undefined => {
  const offered = (Array.isArray(header) ? header.join(",") : header ?? "").split(",").map((value) => value.trim());
  const entry = offered.find((value) => value.startsWith(REALTIME_TOKEN_SUBPROTOCOL_PREFIX));
  const token = entry?.slice(REALTIME_TOKEN_SUBPROTOCOL_PREFIX.length);
  return token ? token : undefined;
};

export type RealtimeOptions = {
  /** The process's sockets (one bus subscription per tenant, shared heartbeat, limits). */
  hub: RealtimeHub;
};

export type RealtimeSignalOptions = {
  bus: ModelBuildNotificationBus;
  /** Wakes the governance outbox worker after a change that queued events. */
  onGovernanceChange?: () => void;
};

const tenantOf = (request: FastifyRequest): string | undefined => {
  const claimed = request.authPrincipal?.tenantId?.trim();
  if (claimed) return claimed;
  try {
    return installationTenant(request.server.config);
  } catch {
    return undefined;
  }
};

const send = (socket: WebSocket, message: RealtimeServerMessage): void => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
};

/**
 * Signals every successful change's topics to its tenant. Added on the root
 * instance (a hook inside a plugin would only see that plugin's routes).
 */
export const addRealtimeSignals = (app: FastifyInstance, options: RealtimeSignalOptions): void => {
  app.addHook("onResponse", async (request, reply) => {
    if (reply.statusCode >= 400) return;
    const topics = topicsForMutation(request.method, request.routeOptions.url);
    if (topics.length === 0) return;
    const tenantId = tenantOf(request);
    if (!tenantId) return;
    for (const topic of topics) options.bus.publish(tenantId, topic);
    if (topics.some((topic) => OUTBOX_TOPICS.has(topic))) options.onGovernanceChange?.();
  });
};

/**
 * WebSocket support, registered on the root instance (only routes marked
 * `websocket: true` are affected). Only the realtime subprotocol is ever
 * selected; the one carrying the token never is, so it is not echoed back.
 */
export const registerWebsocketSupport = (app: FastifyInstance): void => {
  void app.register(websocket, {
    options: {
      maxPayload: 4096,
      handleProtocols: (protocols: Set<string>) => (protocols.has(REALTIME_SUBPROTOCOL) ? REALTIME_SUBPROTOCOL : false)
    }
  });
};

/** The realtime WebSocket route (needs registerWebsocketSupport on the root). */
export const realtimeRoutes = (options: RealtimeOptions) => async (app: FastifyInstance): Promise<void> => {
  await app.register(async (scope) => {
    scope.addHook("onRequest", async (request) => {
      if (request.headers.authorization) return;
      const token = tokenFromSubprotocols(request.headers["sec-websocket-protocol"]);
      if (token) request.headers.authorization = `Bearer ${token}`;
    });

    // Limits are checked before the upgrade, so a refused client gets an
    // HTTP answer (and backs off) instead of a socket that closes at once.
    const admit = async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.authPrincipal?.userId;
      if (!userId || !tenantOf(request)) return reply.status(401).send({ error: "Tenant and actor context required." });
      const refusal = options.hub.refusalFor(userId, clientIdFromSubprotocols(request.headers["sec-websocket-protocol"]));
      if (refusal === "SERVER_FULL") return reply.status(503).header("retry-after", "30").send({ error: "Realtime capacity reached." });
      if (refusal === "USER_LIMIT") return reply.status(429).header("retry-after", "30").send({ error: "Too many open consoles for this user." });
    };

    scope.get(REALTIME_ROUTE, { websocket: true, preValidation: [app.authenticate], preHandler: admit }, (socket, request) => {
      const connection = options.hub.add(
        socket,
        tenantOf(request)!,
        request.authPrincipal!.userId,
        clientIdFromSubprotocols(request.headers["sec-websocket-protocol"])
      );

      const exp = request.authPrincipal?.claims?.["exp"];
      if (typeof exp === "number") {
        const expiry = setTimeout(() => socket.close(REALTIME_CLOSE.TOKEN_EXPIRED, "Token expired"), Math.max(0, exp * 1000 - Date.now()));
        expiry.unref();
        socket.once("close", () => clearTimeout(expiry));
      }

      socket.on("message", (raw) => {
        if (!options.hub.admitMessage(connection)) return;
        let message;
        try {
          message = RealtimeClientMessageSchema.parse(JSON.parse(String(raw)));
        } catch {
          socket.close(REALTIME_CLOSE.BAD_MESSAGE, "Bad message");
          return;
        }
        if (message.type === "ping") {
          send(socket, { type: "pong" });
          return;
        }
        connection.topics = new Set(message.topics);
        send(socket, { type: "ready", topics: [...connection.topics] });
      });
    });
  });
};
