import { resolve, sep } from "node:path";

// Guards for values that end up in a URL path or a filesystem path. Callers
// get a validated value back (or undefined / a throw) instead of
// interpolating raw input — closing server-side request forgery (a crafted
// model id re-targeting the request) and path traversal.

const HF_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u;

/** A Hugging Face repo id ("owner/name" or "name"), or undefined when malformed. */
export const hfRepoId = (id: string): string | undefined => {
  const parts = id.split("/");
  if (parts.length < 1 || parts.length > 2) return undefined;
  if (!parts.every((part) => HF_SEGMENT.test(part) && !part.includes(".."))) return undefined;
  return parts.map(encodeURIComponent).join("/");
};

/** A git revision (branch, tag or commit) usable as one URL path segment, or undefined. */
export const hfRevision = (revision: string): string | undefined =>
  HF_SEGMENT.test(revision) && !revision.includes("..") ? encodeURIComponent(revision) : undefined;

/** A file name inside a repo (config.json, tokenizer_config.json), or undefined. */
export const hfFileName = (filename: string): string | undefined =>
  HF_SEGMENT.test(filename) && !filename.includes("..") ? encodeURIComponent(filename) : undefined;

/** Joins `parts` under `base`, throwing when the result would leave `base`. */
export const safeJoin = (base: string, ...parts: string[]): string => {
  const root = resolve(base);
  const target = resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error("Path escapes its base directory.");
  }
  return target;
};

/** The URL when it is a well-formed http(s) URL, else undefined. */
export const httpUrl = (value: string): URL | undefined => {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
};
