import { getRuntimeConfig } from "./runtime-config.js";

const CUSTOM_API_URL_KEY = "federis.admin.custom_api_url";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

const isLoopbackHost = (hostname: string): boolean =>
  LOOPBACK_HOSTS.has(hostname.toLowerCase());

const normalizeCustomApiUrl = (value: string): string =>
  value.trim().replace(/\/+$/, "");

const isPermittedForCurrentPage = (value: string): boolean => {
  if (typeof window === "undefined") return false;

  try {
    const pageUrl = new URL(window.location.href);
    const targetUrl = new URL(value, pageUrl.origin);

    // Local development may intentionally target an API on another port.
    if (isLoopbackHost(pageUrl.hostname)) return true;

    // A production browser must never be redirected to a service on the
    // operator's own machine.
    if (isLoopbackHost(targetUrl.hostname)) return false;

    const permittedOrigins = new Set([pageUrl.origin]);
    const runtimeBaseUrl = getRuntimeConfig().apiBaseUrl;
    if (runtimeBaseUrl) {
      permittedOrigins.add(new URL(runtimeBaseUrl, pageUrl.origin).origin);
    }

    // The static server's CSP only permits the deployed same-origin/runtime
    // API. Reject overrides that the browser would necessarily block.
    return permittedOrigins.has(targetUrl.origin);
  } catch {
    return false;
  }
};

export const getSafeCustomApiUrl = (): string => {
  if (typeof window === "undefined") return "";

  const stored = normalizeCustomApiUrl(
    window.localStorage.getItem(CUSTOM_API_URL_KEY) ?? ""
  );
  if (!stored) return "";
  if (isPermittedForCurrentPage(stored)) return stored;

  window.localStorage.removeItem(CUSTOM_API_URL_KEY);
  return "";
};

export const persistSafeCustomApiUrl = (value: string): string => {
  if (typeof window === "undefined") return "";

  const normalized = normalizeCustomApiUrl(value);
  if (!normalized) {
    window.localStorage.removeItem(CUSTOM_API_URL_KEY);
    return "";
  }

  if (!isPermittedForCurrentPage(normalized)) {
    window.localStorage.removeItem(CUSTOM_API_URL_KEY);
    return "";
  }

  window.localStorage.setItem(CUSTOM_API_URL_KEY, normalized);
  return normalized;
};
