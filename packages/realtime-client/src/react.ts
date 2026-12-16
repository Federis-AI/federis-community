import type { RealtimeTopic } from "@federis/contracts";
import { useEffect, useRef } from "react";

import type { RealtimeClient } from "./client.js";

/**
 * Re-reads a screen when one of its topics changes. `fallbackPollMs` polls
 * only while the socket is down (a proxy without WebSocket support, a
 * restart), so a screen is never left stale and never polls needlessly.
 */
export const useRealtime = (
  client: RealtimeClient | undefined,
  topics: readonly RealtimeTopic[],
  onChange: () => void,
  options: { fallbackPollMs?: number; enabled?: boolean } = {}
): void => {
  const handler = useRef(onChange);
  handler.current = onChange;
  const key = topics.join(",");
  const enabled = options.enabled ?? true;
  const fallbackPollMs = options.fallbackPollMs;

  useEffect(() => {
    if (!client || !enabled || !key) return;
    const unsubscribe = client.subscribe(key.split(",") as RealtimeTopic[], () => handler.current());
    let poll: ReturnType<typeof setInterval> | undefined;
    const syncPolling = (connected: boolean) => {
      if (connected || !fallbackPollMs) {
        if (poll) clearInterval(poll);
        poll = undefined;
      } else if (!poll) {
        poll = setInterval(() => handler.current(), fallbackPollMs);
      }
    };
    syncPolling(client.isConnected());
    const stopWatching = client.onConnectionChange(syncPolling);
    return () => {
      stopWatching();
      if (poll) clearInterval(poll);
      unsubscribe();
    };
  }, [client, key, enabled, fallbackPollMs]);
};
