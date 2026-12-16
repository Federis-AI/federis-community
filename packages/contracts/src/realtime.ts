import { z } from "zod/v3";

// Realtime signals (GET /api/realtime, a WebSocket). A signal says only that
// something of a kind changed for the connection's tenant; it never carries
// content. The client reacts by re-reading through the ordinary authorized
// APIs, so what a person sees is always decided by those APIs.

/** What changed. */
export const RealtimeTopicSchema = z.enum([
  /** Model Factory requests (create, approve, deploy …). */
  "model-builds",
  /** Governance notifications addressed to roles or people (MRMF outbox receipts). */
  "governance-notifications",
  /** Customer requests to talk to a person (§59). */
  "handoffs",
  /** Ledger and governance records: business cases, validation, approvals, oversight. */
  "lifecycle",
  /** The model catalog: a model added, approved, suspended or removed. */
  "catalog",
  /** A person's role or access changed. */
  "access",
  /**
   * Something about the person's own chat conversations changed (their
   * handoff was taken or resolved, their held answer was decided). Only
   * ever sent to that person, so chat users are not woken by the tenant's
   * other governance changes.
   */
  "my-conversations"
]);
export type RealtimeTopic = z.infer<typeof RealtimeTopicSchema>;

/** The subprotocol a client offers; its bearer token travels as a second subprotocol. */
export const REALTIME_SUBPROTOCOL = "federis.realtime.v1";
/** Prefix of the subprotocol carrying the bearer token (browsers cannot set headers on a WebSocket). */
export const REALTIME_TOKEN_SUBPROTOCOL_PREFIX = "federis.bearer.";
/**
 * Prefix of the subprotocol carrying the browser's client id: a person's
 * newer socket from the same browser replaces the older one (a refresh, or
 * a page whose old socket has not closed yet), so one browser holds one.
 */
export const REALTIME_CLIENT_SUBPROTOCOL_PREFIX = "federis.client.";
/** What a client id may look like. */
export const REALTIME_CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** Client → server. */
export const RealtimeClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), topics: z.array(RealtimeTopicSchema).min(1).max(RealtimeTopicSchema.options.length) }).strict(),
  z.object({ type: z.literal("ping") }).strict()
]);
export type RealtimeClientMessage = z.infer<typeof RealtimeClientMessageSchema>;

/** Server → client. */
export const RealtimeServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), topics: z.array(RealtimeTopicSchema) }).strict(),
  z.object({ type: z.literal("signal"), topic: RealtimeTopicSchema }).strict(),
  z.object({ type: z.literal("pong") }).strict()
]);
export type RealtimeServerMessage = z.infer<typeof RealtimeServerMessageSchema>;

/** Close codes the client acts on (4000-4999 are application codes). */
export const REALTIME_CLOSE = {
  /** The token expired: refresh it and reconnect. */
  TOKEN_EXPIRED: 4001,
  /** A message the server does not accept. */
  BAD_MESSAGE: 4002,
  /** Too many messages from the client; reconnect after a back-off. */
  RATE_LIMITED: 4008,
  /** A newer socket from the same browser took over; do not reconnect. */
  REPLACED: 4009,
  /** The server is shutting down; reconnect (another instance answers). */
  GOING_AWAY: 1001
} as const;

/** The most a client should wait, spread at random, before re-reading after a signal (avoids every console re-reading at once). */
export const REALTIME_REFETCH_JITTER_MS = 750;
