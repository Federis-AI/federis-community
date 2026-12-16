import React, { createContext, useContext, useEffect, useState } from "react";

import { getApiBaseUrl, getJson } from "./api.js";
import { restoreAuthSession } from "./auth.js";

// The state-changing actions the signed-in person may take, as the API's
// own role gates decide them (GET /api/admin/capabilities: "METHOD
// /route/:pattern"). Governance screens show an action only when its route
// is here, so they never offer what the API would refuse. Until the list
// has loaded, or if it cannot be read, nothing is offered (fail closed).

export type HttpWrite = "POST" | "PUT" | "PATCH" | "DELETE";

export type Capabilities = {
  /** Whether the person may call `method path` (the route pattern, e.g. "/api/models/:modelId/governance/evidence"). */
  can: (method: HttpWrite, path: string) => boolean;
  loaded: boolean;
};

const REQUEST_TIMEOUT_MS = 15_000;
let cache: { userId: string | undefined; operations: Promise<ReadonlySet<string>> } | null = null;

const load = (): Promise<ReadonlySet<string>> => {
  const userId = restoreAuthSession().userId;
  if (!cache || cache.userId !== userId) {
    const operations = getJson<{ operations: string[] }>(`${getApiBaseUrl()}/api/admin/capabilities`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).then(
      (body) => new Set(body.operations),
      (error: unknown) => {
        // Not cached: the next screen asks again.
        cache = null;
        throw error;
      }
    );
    cache = { userId, operations };
  }
  return cache.operations;
};

const NONE: ReadonlySet<string> = new Set();

/** A fixed operation list instead of the API's (tests, static rendering). */
const FixedCapabilities = createContext<ReadonlySet<string> | null>(null);

export function CapabilitiesProvider({ operations, children }: { operations: readonly string[]; children: React.ReactNode }) {
  return <FixedCapabilities.Provider value={new Set(operations)}>{children}</FixedCapabilities.Provider>;
}

export const useCapabilities = (): Capabilities => {
  const fixed = useContext(FixedCapabilities);
  const [operations, setOperations] = useState<ReadonlySet<string>>(NONE);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (fixed) return;
    let live = true;
    load()
      .then((loadedOperations) => live && setOperations(loadedOperations))
      .catch((error: unknown) => console.warn("capabilities unavailable; no actions offered", error))
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [fixed]);
  const effective = fixed ?? operations;
  return { can: (method, path) => effective.has(`${method} ${path}`), loaded: fixed !== null || loaded };
};
