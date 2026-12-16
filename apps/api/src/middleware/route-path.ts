import type { FastifyRequest } from "fastify";

/**
 * The path a request was routed by. Use it for every decision made on a
 * path: which routes need sign-in, API-key scopes, rate-limit lanes, subject
 * checks, mutation audit and licence gates.
 *
 * The router matches a percent-decoded path, so "/%61pi/audit" reaches the
 * "/api/audit" handler. A check made on the raw `request.url` sees a different
 * path from the one served and can skip sign-in; a query string ("?x=1")
 * defeats exact matches and opens a fresh rate-limit key per value.
 *
 * The matched route's template ("/api/audit", "/v1/files/:fileId") is what was
 * actually served, with no query string and no encoding. A request that
 * matched no route (it ends in 404) falls back to its decoded path without
 * the query string; one whose encoding cannot be decoded keeps its raw path
 * (the router itself refuses such requests with 400 before any hook runs).
 */
export const routePathOf = (
  request: Pick<FastifyRequest, "url" | "routeOptions">
): string => {
  const template = request.routeOptions?.url;
  if (template) {
    return template;
  }

  const queryStart = request.url.indexOf("?");
  const rawPath = queryStart === -1 ? request.url : request.url.slice(0, queryStart);
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
};
