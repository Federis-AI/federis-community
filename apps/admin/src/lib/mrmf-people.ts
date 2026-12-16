import { useEffect, useSyncExternalStore } from "react";

import { getApiBaseUrl, getJson } from "./api.js";

// Governance records name people by user id; the console shows their
// directory name instead (GET /api/v2/mrmf/people). Ids asked for in the same
// render are fetched together, each id once per page load. An id the
// directory doesn't know (or a failed lookup) is shown as it is.

const REQUEST_TIMEOUT_MS = 15_000;
/** Same cap as the API (routes/mrmf/people.ts MAX_PEOPLE_PER_REQUEST). */
const BATCH_SIZE = 200;

const names = new Map<string, string | null>();
const queued = new Set<string>();
const listeners = new Set<() => void>();
let flushScheduled = false;
let version = 0;

const notify = () => {
  version += 1;
  listeners.forEach((listener) => listener());
};

/** Looks up `ids` (at most one batch) and stores their names; unknown ids keep showing as ids. */
export const loadPersonNames = async (ids: string[]): Promise<void> => {
  try {
    const { people } = await getJson<{ people: Array<{ id: string; displayName: string }> }>(
      `${getApiBaseUrl()}/api/v2/mrmf/people?ids=${ids.map(encodeURIComponent).join(",")}`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
    );
    const found = new Map(people.map((person) => [person.id, person.displayName]));
    ids.forEach((id) => names.set(id, found.get(id) ?? null));
  } catch {
    ids.forEach((id) => names.set(id, null));
  }
  notify();
};

const flush = () => {
  flushScheduled = false;
  const ids = [...queued];
  queued.clear();
  for (let start = 0; start < ids.length; start += BATCH_SIZE) void loadPersonNames(ids.slice(start, start + BATCH_SIZE));
};

const request = (ids: Iterable<string>) => {
  for (const id of ids) {
    if (!id || isVendorId(id) || names.has(id) || queued.has(id)) continue;
    queued.add(id);
  }
  if (queued.size > 0 && !flushScheduled) {
    flushScheduled = true;
    setTimeout(flush, 0);
  }
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * A developer outside the organisation (a vendor or open-source project) is
 * recorded as "vendor:<name>" — the API's convention for a third-party
 * developer of record — never as a user id.
 */
export const VENDOR_PREFIX = "vendor:";
export const isVendorId = (id: string): boolean => id.startsWith(VENDOR_PREFIX);
export const vendorId = (name: string): string => `${VENDOR_PREFIX}${name.trim().replace(/\s+/g, " ")}`;
export const vendorName = (id: string): string => id.slice(VENDOR_PREFIX.length);

/** The display name for `id` once known; the id itself until then or when unknown. */
export const personLabel = (id: string): string => (isVendorId(id) ? `${vendorName(id)} (vendor)` : names.get(id) ?? id);

export type PersonMatch = { id: string; displayName: string; email: string | null };

/** Where a person is chosen: governance screens (the MRMF directory search) or a Model Factory request form (open to those who may request). */
export type PeopleScope = "governance" | "model-requests";

const SEARCH_PATH: Record<PeopleScope, string> = {
  governance: "/api/v2/mrmf/people/search",
  "model-requests": "/api/admin/model-build-requests/people/search"
};

/** People in the tenant's directory matching `query` (name, email or id); at least 2 characters. */
export const searchPeople = async (query: string, signal?: AbortSignal, scope: PeopleScope = "governance"): Promise<PersonMatch[]> => {
  const { people } = await getJson<{ people: PersonMatch[] }>(
    `${getApiBaseUrl()}${SEARCH_PATH[scope]}?q=${encodeURIComponent(query.trim())}`,
    { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
  );
  // Picked people show by name everywhere else at once.
  people.forEach((person) => names.set(person.id, person.displayName));
  return people;
};

/** Resolves `ids` and re-renders when their names arrive; returns personLabel. */
export const usePersonNames = (ids: ReadonlyArray<string | null | undefined>): ((id: string) => string) => {
  useSyncExternalStore(subscribe, () => version, () => version);
  const key = ids.filter(Boolean).join(",");
  useEffect(() => {
    if (key) request(key.split(","));
  }, [key]);
  return personLabel;
};
