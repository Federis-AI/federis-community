import { sharedRealtimeClient, stopSharedRealtimeClient, type RealtimeClient } from "@federis/realtime-client";

import { currentAccessToken, getApiBaseUrl, isLiveMode } from "./api.js";
import { ensureFreshAccessToken, restoreAuthSession } from "./auth.js";

// The console's one realtime socket (GET /api/realtime), shared with the
// chat it embeds: screens re-read when what they show changes instead of
// polling. Only against the live API.

/** The page's realtime client, or undefined when not on the live API. */
export const consoleRealtime = (): RealtimeClient | undefined =>
  isLiveMode()
    ? sharedRealtimeClient({
        baseUrl: getApiBaseUrl,
        getToken: currentAccessToken,
        refreshToken: () => ensureFreshAccessToken(),
        // The person's console tabs share one socket (one browser, one socket).
        getIdentity: () => {
          const session = restoreAuthSession();
          return session.status === "authenticated" && session.userId ? `admin:${session.tenantId ?? ""}:${session.userId}` : undefined;
        }
      })
    : undefined;

/** Closes the socket for good (sign-out). */
export const stopConsoleRealtime = (): void => stopSharedRealtimeClient();
