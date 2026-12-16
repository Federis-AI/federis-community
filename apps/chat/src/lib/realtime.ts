import { sharedRealtimeClient, type RealtimeClient } from "@federis/realtime-client";

import { ensureFreshAccessToken, restoreAuthSession } from "./auth.js";
import { getRuntimeConfig } from "./runtime-config.js";

// The chat's realtime socket (GET /api/realtime), the same one the admin
// console uses when it embeds the chat. Chat listens only for its own
// conversations and for model changes, never for the tenant's governance
// traffic.

export const chatRealtime = (): RealtimeClient =>
  sharedRealtimeClient({
    baseUrl: () => getRuntimeConfig().apiBaseUrl ?? "",
    getToken: () => {
      const session = restoreAuthSession();
      return session.status === "authenticated" ? session.accessToken : undefined;
    },
    refreshToken: () => ensureFreshAccessToken(),
    // The person's chat tabs share one socket (one browser, one socket).
    getIdentity: () => {
      const session = restoreAuthSession();
      return session.status === "authenticated" && session.userId ? `chat:${session.userId}` : undefined;
    }
  });
