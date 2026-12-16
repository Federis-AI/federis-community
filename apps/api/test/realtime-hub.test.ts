import { EventEmitter } from "node:events";

import { REALTIME_CLOSE, type RealtimeTopic } from "@federis/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";

import { InProcessModelBuildNotificationBus } from "../src/infrastructure/model-build-notification-bus.js";
import { RealtimeHub, type RealtimeHubLimits } from "../src/infrastructure/realtime-hub.js";

// The realtime hub keeps the server's cost per open console small: one bus
// subscription per tenant, one coalesced message per change, one shared
// heartbeat, and limits on sockets and client messages.

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  closedWith: number | undefined;
  terminated = false;
  pings = 0;
  send(data: string) {
    this.sent.push(data);
  }
  ping() {
    this.pings += 1;
  }
  close(code: number) {
    this.closedWith = code;
    this.readyState = 3;
    this.emit("close", code);
  }
  terminate() {
    this.terminated = true;
    this.readyState = 3;
    this.emit("close", 1006);
  }
}

const limits: RealtimeHubLimits = {
  heartbeatMs: 1000,
  coalesceMs: 50,
  maxConnections: 3,
  maxConnectionsPerUser: 2,
  maxMessagesPerInterval: 2,
  maxBufferedBytes: 1024
};

const setup = () => {
  const bus = new InProcessModelBuildNotificationBus();
  const subscribe = vi.spyOn(bus, "subscribe");
  const hub = new RealtimeHub(bus, limits);
  const connect = (tenantId: string, userId: string, topics: RealtimeTopic[]) => {
    const socket = new FakeSocket();
    const connection = hub.add(socket as unknown as WebSocket, tenantId, userId);
    connection.topics = new Set(topics);
    return socket;
  };
  return { bus, subscribe, hub, connect };
};

afterEach(() => vi.useRealTimers());

describe("realtime hub", () => {
  it("subscribes to the bus once per tenant and lets go with the tenant's last socket", () => {
    const { bus, subscribe, hub, connect } = setup();
    const unsubscribe = vi.fn();
    subscribe.mockImplementation(() => unsubscribe);
    const a = connect("tenant-a", "u1", ["catalog"]);
    const b = connect("tenant-a", "u2", ["catalog"]);
    expect(subscribe).toHaveBeenCalledTimes(1);
    a.close(1000);
    expect(unsubscribe).not.toHaveBeenCalled();
    b.close(1000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(hub.size).toBe(0);
    void bus.close();
    hub.close();
  });

  it("sends one coalesced signal to the tenant's sockets that subscribed to the topic", () => {
    vi.useFakeTimers();
    const { bus, hub, connect } = setup();
    const catalog = connect("tenant-a", "u1", ["catalog"]);
    const handoffs = connect("tenant-a", "u2", ["handoffs"]);
    const otherTenant = connect("tenant-b", "u3", ["catalog"]);
    for (let i = 0; i < 5; i += 1) bus.publish("tenant-a", "catalog");
    vi.advanceTimersByTime(limits.coalesceMs);
    expect(catalog.sent).toEqual([JSON.stringify({ type: "signal", topic: "catalog" })]);
    expect(handoffs.sent).toEqual([]);
    expect(otherTenant.sent).toEqual([]);
    hub.close();
  });

  it("sends a person's signal to that person's sockets only", () => {
    vi.useFakeTimers();
    const { bus, hub, connect } = setup();
    const asker = connect("tenant-a", "customer-1", ["my-conversations"]);
    const other = connect("tenant-a", "customer-2", ["my-conversations"]);
    bus.publish("tenant-a", "my-conversations", "customer-1");
    vi.advanceTimersByTime(limits.coalesceMs);
    expect(asker.sent).toEqual([JSON.stringify({ type: "signal", topic: "my-conversations" })]);
    expect(other.sent).toEqual([]);
    hub.close();
  });

  it("skips a socket whose send buffer is backed up", () => {
    vi.useFakeTimers();
    const { bus, hub, connect } = setup();
    const slow = connect("tenant-a", "u1", ["catalog"]);
    slow.bufferedAmount = limits.maxBufferedBytes + 1;
    bus.publish("tenant-a", "catalog");
    vi.advanceTimersByTime(limits.coalesceMs);
    expect(slow.sent).toEqual([]);
    hub.close();
  });

  it("keeps one socket per browser: a newer one with the same client id replaces the older at once", () => {
    vi.useFakeTimers();
    const { bus, hub } = setup();
    const older = new FakeSocket();
    hub.add(older as unknown as WebSocket, "tenant-a", "u1", "browser-1234").topics = new Set(["catalog"]);
    hub.add(new FakeSocket() as unknown as WebSocket, "tenant-a", "u1", "browser-1234");
    // A refresh replacing the user's own socket is never refused for the limit.
    hub.add(new FakeSocket() as unknown as WebSocket, "tenant-a", "u1", "other-browser");
    expect(hub.refusalFor("u1", "browser-1234")).toBeUndefined();
    expect(hub.refusalFor("u1", "third-browser")).toBe("USER_LIMIT");
    expect(older.closedWith).toBe(REALTIME_CLOSE.REPLACED);
    expect(hub.size).toBe(2);
    bus.publish("tenant-a", "catalog");
    vi.advanceTimersByTime(limits.coalesceMs);
    expect(older.sent).toEqual([]);
    hub.close();
  });

  it("refuses sockets beyond the per-person and per-server limits", () => {
    const { hub, connect } = setup();
    connect("tenant-a", "u1", []);
    connect("tenant-a", "u1", []);
    expect(hub.refusalFor("u1")).toBe("USER_LIMIT");
    expect(hub.refusalFor("u2")).toBeUndefined();
    connect("tenant-a", "u2", []);
    expect(hub.refusalFor("u3")).toBe("SERVER_FULL");
    hub.close();
  });

  it("closes a socket that sends too many messages, counting afresh each heartbeat", () => {
    vi.useFakeTimers();
    const { hub } = setup();
    const socket = new FakeSocket();
    const connection = hub.add(socket as unknown as WebSocket, "tenant-a", "u1");
    expect(hub.admitMessage(connection)).toBe(true);
    expect(hub.admitMessage(connection)).toBe(true);
    socket.emit("pong");
    vi.advanceTimersByTime(limits.heartbeatMs);
    expect(hub.admitMessage(connection)).toBe(true);
    expect(hub.admitMessage(connection)).toBe(true);
    expect(hub.admitMessage(connection)).toBe(false);
    expect(socket.closedWith).toBe(REALTIME_CLOSE.RATE_LIMITED);
    hub.close();
  });

  it("drops a peer that stops answering pings, with one sweep for every socket", () => {
    vi.useFakeTimers();
    const { hub, connect } = setup();
    const answering = connect("tenant-a", "u1", []);
    const silent = connect("tenant-a", "u2", []);
    answering.on("ping-received", () => undefined);
    vi.advanceTimersByTime(limits.heartbeatMs);
    expect(answering.pings).toBe(1);
    expect(silent.pings).toBe(1);
    answering.emit("pong");
    vi.advanceTimersByTime(limits.heartbeatMs);
    expect(answering.terminated).toBe(false);
    expect(silent.terminated).toBe(true);
    expect(hub.size).toBe(1);
    hub.close();
    expect(answering.closedWith).toBe(REALTIME_CLOSE.GOING_AWAY);
  });
});
