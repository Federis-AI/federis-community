import { REALTIME_CLOSE, type RealtimeServerMessage, type RealtimeTopic } from "@federis/contracts";
import type { WebSocket } from "ws";

import type { ModelBuildNotificationBus } from "./model-build-notification-bus.js";

// The realtime sockets this process holds (routes/realtime.ts), kept cheap
// as their number grows:
//  - one bus subscription per tenant, not per socket; dropped with the
//    tenant's last socket;
//  - signals coalesced per tenant and topic, then one serialized message
//    fanned out to the tenant's sockets subscribed to that topic;
//  - one heartbeat sweep for every socket (dead peers terminated, message
//    counters reset), not a timer per socket;
//  - caps on sockets per process and per person, checked before the upgrade;
//  - one socket per browser: a newer socket with the same person and client
//    id replaces the older one at once (a refresh, a remount), instead of
//    the older lingering until the heartbeat finds it dead;
//  - a socket whose send buffer is backed up is skipped: a signal is only
//    "re-read now", so the next one (or its reconnect) catches it up.

export type RealtimeHubLimits = {
  heartbeatMs: number;
  coalesceMs: number;
  maxConnections: number;
  maxConnectionsPerUser: number;
  /** Messages a client may send per heartbeat interval. */
  maxMessagesPerInterval: number;
  /** Bytes queued on a socket above which signals to it are skipped. */
  maxBufferedBytes: number;
};

export type RealtimeConnection = {
  readonly socket: WebSocket;
  readonly tenantId: string;
  readonly userId: string;
  topics: ReadonlySet<RealtimeTopic>;
};

type Peer = RealtimeConnection & { alive: boolean; messages: number; clientKey: string | undefined };

type TenantChannel = {
  peers: Set<Peer>;
  unsubscribe: () => void;
  /** Coalescing timers, by topic and (for a person's signal) user id. */
  pending: Map<string, ReturnType<typeof setTimeout>>;
};

export type AdmissionRefusal = "SERVER_FULL" | "USER_LIMIT";

const clientKeyOf = (userId: string, clientId: string): string => `${userId}\u0000${clientId}`;

export class RealtimeHub {
  private readonly tenants = new Map<string, TenantChannel>();
  private readonly perUser = new Map<string, number>();
  private readonly peers = new Set<Peer>();
  /** The socket held for each person's browser (user id + client id). */
  private readonly byClient = new Map<string, Peer>();
  private readonly sweep: ReturnType<typeof setInterval>;

  constructor(
    private readonly bus: ModelBuildNotificationBus,
    private readonly limits: RealtimeHubLimits,
    /** Told the number of open sockets whenever it changes (a gauge for load monitoring). */
    private readonly onSizeChange: (size: number) => void = () => undefined
  ) {
    this.sweep = setInterval(() => this.heartbeat(), limits.heartbeatMs);
    this.sweep.unref();
  }

  get size(): number {
    return this.peers.size;
  }

  /** Why a new socket for `userId` would be refused, if it would (replacing the browser's own socket never is). */
  refusalFor(userId: string, clientId?: string): AdmissionRefusal | undefined {
    if (clientId && this.byClient.has(clientKeyOf(userId, clientId))) return undefined;
    if (this.peers.size >= this.limits.maxConnections) return "SERVER_FULL";
    if ((this.perUser.get(userId) ?? 0) >= this.limits.maxConnectionsPerUser) return "USER_LIMIT";
    return undefined;
  }

  /** Holds a socket until it closes, replacing the browser's older one. Returns the connection, whose topics the caller sets. */
  add(socket: WebSocket, tenantId: string, userId: string, clientId?: string): RealtimeConnection {
    const clientKey = clientId ? clientKeyOf(userId, clientId) : undefined;
    const previous = clientKey ? this.byClient.get(clientKey) : undefined;
    if (previous) {
      this.remove(previous);
      previous.socket.close(REALTIME_CLOSE.REPLACED, "Replaced by a newer connection");
    }
    const peer: Peer = { socket, tenantId, userId, topics: new Set(), alive: true, messages: 0, clientKey };
    if (clientKey) this.byClient.set(clientKey, peer);
    this.peers.add(peer);
    this.onSizeChange(this.peers.size);
    this.perUser.set(userId, (this.perUser.get(userId) ?? 0) + 1);
    this.channelFor(tenantId).peers.add(peer);
    socket.on("pong", () => {
      peer.alive = true;
    });
    socket.once("close", () => this.remove(peer));
    return peer;
  }

  /** Counts a client message; false (and the socket is closed) when it sends too many. */
  admitMessage(connection: RealtimeConnection): boolean {
    const peer = connection as Peer;
    peer.messages += 1;
    if (peer.messages <= this.limits.maxMessagesPerInterval) return true;
    peer.socket.close(REALTIME_CLOSE.RATE_LIMITED, "Too many messages");
    return false;
  }

  /** Closes every socket (clients reconnect elsewhere) and stops the sweep. */
  close(): void {
    clearInterval(this.sweep);
    for (const peer of this.peers) peer.socket.close(REALTIME_CLOSE.GOING_AWAY, "Server shutting down");
  }

  private channelFor(tenantId: string): TenantChannel {
    const existing = this.tenants.get(tenantId);
    if (existing) return existing;
    const channel: TenantChannel = { peers: new Set(), pending: new Map(), unsubscribe: () => undefined };
    channel.unsubscribe = this.bus.subscribe(tenantId, (topic, userId) => this.schedule(channel, topic, userId));
    this.tenants.set(tenantId, channel);
    return channel;
  }

  private schedule(channel: TenantChannel, topic: RealtimeTopic, userId: string | undefined): void {
    const key = userId ? `${topic}\u0000${userId}` : topic;
    if (channel.pending.has(key)) return;
    channel.pending.set(
      key,
      setTimeout(() => {
        channel.pending.delete(key);
        this.fanOut(channel, topic, userId);
      }, this.limits.coalesceMs)
    );
  }

  /** To the tenant's sockets subscribed to `topic` — only `userId`'s when the signal is for one person. */
  private fanOut(channel: TenantChannel, topic: RealtimeTopic, userId: string | undefined): void {
    const message: RealtimeServerMessage = { type: "signal", topic };
    const data = JSON.stringify(message);
    for (const peer of channel.peers) {
      if (userId !== undefined && peer.userId !== userId) continue;
      if (!peer.topics.has(topic) || peer.socket.readyState !== peer.socket.OPEN) continue;
      if (peer.socket.bufferedAmount > this.limits.maxBufferedBytes) continue;
      peer.socket.send(data);
    }
  }

  private heartbeat(): void {
    for (const peer of this.peers) {
      peer.messages = 0;
      if (!peer.alive) {
        peer.socket.terminate();
        continue;
      }
      peer.alive = false;
      if (peer.socket.readyState === peer.socket.OPEN) peer.socket.ping();
    }
  }

  private remove(peer: Peer): void {
    if (!this.peers.delete(peer)) return;
    this.onSizeChange(this.peers.size);
    if (peer.clientKey && this.byClient.get(peer.clientKey) === peer) this.byClient.delete(peer.clientKey);
    const count = (this.perUser.get(peer.userId) ?? 1) - 1;
    if (count > 0) this.perUser.set(peer.userId, count);
    else this.perUser.delete(peer.userId);
    const channel = this.tenants.get(peer.tenantId);
    if (!channel) return;
    channel.peers.delete(peer);
    if (channel.peers.size > 0) return;
    channel.unsubscribe();
    channel.pending.forEach((timer) => clearTimeout(timer));
    this.tenants.delete(peer.tenantId);
  }
}
