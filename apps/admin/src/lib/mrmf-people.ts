import { useEffect, useSyncExternalStore } from "react";

import { getApiBaseUrl, getJson } from "./api.js";

// Records name people by user id. A person picked through the directory
// search shows by name from then on; the lookup of names by id is an
// Enterprise Edition route, so in the Community Edition any other id is
// shown as it is, without a request.

const REQUEST_TIMEOUT_MS = 15_000;

const names = new Map<string, string | null>();
const queued = new Set<string>();
const listeners = new Set<() => void>();
let flushScheduled = false;
let version = 0;

const notify = () => {
  version += 1;
  listeners.forEach((listener) => listener());
};

/** Marks `ids` as looked up. No directory lookup by id exists in the Community Edition, so they keep showing as ids. */
export const loadPersonNames = async (ids: string[]): Promise<void> => {
  ids.forEach((id) => names.set(id, names.get(id) ?? null));
  notify();
};

const flush = () => {
  flushScheduled = false;
  const ids = [...queued];
  queued.clear();
  void loadPersonNames(ids);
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

/** The tenant's directory search: the Model Factory request route, the Community Edition's directory search. */
const SEARCH_PATH = "/api/admin/model-build-requests/people/search";

/** People in the tenant's directory matching `query` (name, email or id); at least 2 characters. */
export const searchPeople = async (query: string, signal?: AbortSignal): Promise<PersonMatch[]> => {
  const { people } = await getJson<{ people: PersonMatch[] }>(
    `${getApiBaseUrl()}${SEARCH_PATH}?q=${encodeURIComponent(query.trim())}`,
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
