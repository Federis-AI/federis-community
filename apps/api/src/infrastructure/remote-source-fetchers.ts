import { readFile, readdir, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

import {
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client
} from "@aws-sdk/client-s3";
import SftpClient from "ssh2-sftp-client";

import { documentTextExtractor, extractDocumentText } from "./document-text-extraction.js";

/**
 * Real backing for the three "remote" ingestion connectors the admin
 * console's Register Document Source wizard offers alongside direct file
 * upload: a server-side local directory, an S3-compatible bucket, and an
 * SFTP server. Each connector supports two operations:
 *
 *   - test<X>Connection(): a lightweight reachability check the wizard's
 *     "Test Connection" button calls before the admin commits to anything.
 *   - fetchFrom<X>(): pulls every supported file under the given
 *     path/prefix, extracts text from each (via document-text-extraction),
 *     and concatenates them into the single content blob this system
 *     stores per document source (see setDocumentSourceContent) — there is
 *     no live/scheduled re-sync; this is a one-time pull-then-store, same
 *     as the direct-upload path.
 */

// The formats the active document extractor reads (built-in, or with the
// ingestion-connectors Tika service also Office, OpenDocument, HTML, email
// and images by OCR).
const isSupportedFile = (name: string): boolean => documentTextExtractor().extensions.has(extname(name).toLowerCase());

export type ConnectionTestResult = {
  success: boolean;
  message: string;
  matchedFileCount?: number;
};

export type RemoteFetchResult = {
  text: string;
  fileNames: string[];
  // The individual per-file extracted text behind `text`/`fileNames` above
  // — those two stay as the joined/flattened view for existing callers
  // (connector-sync.ts), while `parts` is what lets a document-sources
  // ingest-remote call store each file as its own document instead of one
  // collapsed blob (see POST /api/admin/document-sources/:sourceId/ingest-remote).
  parts: { fileName: string; text: string }[];
};

const joinExtracted = (parts: { fileName: string; text: string }[]): RemoteFetchResult => ({
  text: parts
    .map((part) => `=== ${part.fileName} ===\n\n${part.text}`)
    .join("\n\n---\n\n"),
  fileNames: parts.map((part) => part.fileName),
  parts
});

// ─────────────────────────────────────────────────────────────────────────
// Local Directory
// ─────────────────────────────────────────────────────────────────────────

export class LocalDirectoryNotAllowedError extends Error {
  constructor(path: string) {
    super(
      `Path "${path}" is not under an allow-listed root. Set FEDERIS_LOCAL_INGESTION_ALLOWED_ROOTS to permit reading from this location.`
    );
    this.name = "LocalDirectoryNotAllowedError";
  }
}

const isUnderAllowedRoot = (absolutePath: string, allowedRoots: string[]): boolean =>
  allowedRoots.some((root) => {
    const normalizedRoot = resolve(root);
    return absolutePath === normalizedRoot || absolutePath.startsWith(normalizedRoot + sep);
  });

const assertLocalPathAllowed = (path: string, allowedRoots: string[]): string => {
  const absolutePath = resolve(path);
  if (allowedRoots.length === 0 || !isUnderAllowedRoot(absolutePath, allowedRoots)) {
    throw new LocalDirectoryNotAllowedError(path);
  }
  return absolutePath;
};

const listSupportedFiles = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && isSupportedFile(entry.name))
    .map((entry) => entry.name)
    .sort();
};

export const testLocalDirectoryConnection = async (
  path: string,
  allowedRoots: string[]
): Promise<ConnectionTestResult> => {
  try {
    const absolutePath = assertLocalPathAllowed(path, allowedRoots);
    const stats = await stat(absolutePath);
    if (!stats.isDirectory()) {
      return { success: false, message: `"${path}" is not a directory.` };
    }
    const files = await listSupportedFiles(absolutePath);
    return {
      success: true,
      message: `Reachable. Found ${files.length} supported file(s).`,
      matchedFileCount: files.length
    };
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error ? error.message : "Failed to access directory."
    };
  }
};

export const fetchFromLocalDirectory = async (
  path: string,
  allowedRoots: string[]
): Promise<RemoteFetchResult> => {
  const absolutePath = assertLocalPathAllowed(path, allowedRoots);
  const fileNames = await listSupportedFiles(absolutePath);
  if (fileNames.length === 0) {
    throw new Error(`No supported files (${[...documentTextExtractor().extensions].join(", ")}) found in "${path}".`);
  }
  const parts = await Promise.all(
    fileNames.map(async (fileName) => {
      const filePath = resolve(absolutePath, fileName);
      if (!filePath.startsWith(absolutePath + sep)) {
        throw new LocalDirectoryNotAllowedError(filePath);
      }
      const bytes = await readFile(filePath);
      const extracted = await extractDocumentText(fileName, bytes);
      return { fileName, text: extracted.text };
    })
  );
  return joinExtracted(parts);
};

// ─────────────────────────────────────────────────────────────────────────
// S3 / S3-compatible blob storage
// ─────────────────────────────────────────────────────────────────────────

export type S3ConnectionOptions = {
  bucket: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
};

// The AWS SDK v3's `error.message` is frequently just "UnknownError" for
// S3-compatible endpoints (MinIO, etc.) that don't return a full XML error
// body — `error.name` (e.g. "NotFound") and the HTTP status carry the
// actually useful information.
const describeS3Error = (error: unknown): string => {
  if (error && typeof error === "object") {
    const name = "name" in error ? String((error as { name: unknown }).name) : undefined;
    const status =
      "$metadata" in error &&
      error.$metadata &&
      typeof error.$metadata === "object" &&
      "httpStatusCode" in error.$metadata
        ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode
        : undefined;
    if (name && name !== "Error") {
      return status ? `${name} (HTTP ${status})` : name;
    }
  }
  return error instanceof Error ? error.message : "Failed to reach S3 bucket.";
};

const buildS3Client = (options: S3ConnectionOptions): S3Client =>
  new S3Client({
    region: options.region ?? "us-east-1",
    ...(options.endpoint ? { endpoint: options.endpoint, forcePathStyle: true } : {}),
    // Omitting credentials falls back to the SDK's default provider chain
    // (env vars / IAM role) — the same convention already used for backup
    // automation's S3 client (backup-automation.ts).
    ...(options.accessKeyId && options.secretAccessKey
      ? { credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey } }
      : {})
  });

export const testS3Connection = async (options: S3ConnectionOptions): Promise<ConnectionTestResult> => {
  const client = buildS3Client(options);
  try {
    await client.send(new HeadBucketCommand({ Bucket: options.bucket }));
    const listed = await client.send(
      new ListObjectsV2Command({ Bucket: options.bucket, Prefix: options.prefix, MaxKeys: 1000 })
    );
    const matchedFileCount = (listed.Contents ?? []).filter((object) =>
      object.Key ? isSupportedFile(object.Key) : false
    ).length;
    return {
      success: true,
      message: `Bucket reachable. Found ${matchedFileCount} supported file(s) under "${options.prefix ?? "/"}".`,
      matchedFileCount
    };
  } catch (error) {
    return {
      success: false,
      message: describeS3Error(error)
    };
  } finally {
    client.destroy();
  }
};

export const fetchFromS3 = async (options: S3ConnectionOptions): Promise<RemoteFetchResult> => {
  const client = buildS3Client(options);
  try {
    const listed = await client.send(
      new ListObjectsV2Command({ Bucket: options.bucket, Prefix: options.prefix, MaxKeys: 1000 })
    );
    const keys = (listed.Contents ?? [])
      .map((object) => object.Key)
      .filter((key): key is string => Boolean(key) && isSupportedFile(key!));

    if (keys.length === 0) {
      throw new Error(
        `No supported files found in bucket "${options.bucket}" under "${options.prefix ?? "/"}".`
      );
    }

    const parts = await Promise.all(
      keys.map(async (key) => {
        const result = await client.send(new GetObjectCommand({ Bucket: options.bucket, Key: key }));
        const bytes = Buffer.from(await result.Body!.transformToByteArray());
        const fileName = key.split("/").pop() ?? key;
        const extracted = await extractDocumentText(fileName, bytes);
        return { fileName, text: extracted.text };
      })
    );
    return joinExtracted(parts);
  } finally {
    client.destroy();
  }
};

// ─────────────────────────────────────────────────────────────────────────
// SFTP
// ─────────────────────────────────────────────────────────────────────────

export type SftpConnectionOptions = {
  host: string;
  port?: number;
  username: string;
  password?: string;
  privateKey?: string;
  remotePath: string;
};

const withSftpConnection = async <T>(
  options: SftpConnectionOptions,
  run: (client: SftpClient) => Promise<T>
): Promise<T> => {
  const client = new SftpClient();
  try {
    await client.connect({
      host: options.host,
      port: options.port ?? 22,
      username: options.username,
      ...(options.password ? { password: options.password } : {}),
      ...(options.privateKey ? { privateKey: options.privateKey } : {})
    });
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
};

export const testSftpConnection = async (
  options: SftpConnectionOptions
): Promise<ConnectionTestResult> => {
  try {
    return await withSftpConnection(options, async (client) => {
      const entries = await client.list(options.remotePath);
      const matchedFileCount = entries.filter(
        (entry) => entry.type === "-" && isSupportedFile(entry.name)
      ).length;
      return {
        success: true,
        message: `Reachable. Found ${matchedFileCount} supported file(s) at "${options.remotePath}".`,
        matchedFileCount
      };
    });
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error ? error.message : "Failed to reach SFTP server."
    };
  }
};

export const fetchFromSftp = async (options: SftpConnectionOptions): Promise<RemoteFetchResult> => {
  return withSftpConnection(options, async (client) => {
    const entries = await client.list(options.remotePath);
    const fileNames = entries
      .filter((entry) => entry.type === "-" && isSupportedFile(entry.name))
      .map((entry) => entry.name)
      .sort();

    if (fileNames.length === 0) {
      throw new Error(`No supported files found at "${options.remotePath}" on ${options.host}.`);
    }

    const parts = await Promise.all(
      fileNames.map(async (fileName) => {
        const remoteFilePath = `${options.remotePath.replace(/\/$/, "")}/${fileName}`;
        const bytes = (await client.get(remoteFilePath)) as Buffer;
        const extracted = await extractDocumentText(fileName, bytes);
        return { fileName, text: extracted.text };
      })
    );
    return joinExtracted(parts);
  });
};

// ─────────────────────────────────────────────────────────────────────────
// Connection string parsing + credential resolution
// ─────────────────────────────────────────────────────────────────────────

export class InvalidConnectionUriError extends Error {
  constructor(kind: "s3" | "sftp", uri: string) {
    super(
      kind === "s3"
        ? `"${uri}" is not a valid S3 URI. Expected s3://bucket/prefix.`
        : `"${uri}" is not a valid SFTP URI. Expected sftp://[user@]host[:port]/path.`
    );
    this.name = "InvalidConnectionUriError";
  }
}

/** Parses "s3://bucket/prefix" into { bucket, prefix }. */
export const parseS3Uri = (uri: string): { bucket: string; prefix?: string } => {
  const trimmed = uri.trim();
  if (!trimmed.startsWith("s3://")) {
    throw new InvalidConnectionUriError("s3", uri);
  }
  const rest = trimmed.slice(5);
  const slashIdx = rest.indexOf("/");
  const bucket = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const prefix = slashIdx === -1 ? "" : rest.slice(slashIdx + 1);
  if (!bucket) {
    throw new InvalidConnectionUriError("s3", uri);
  }
  return { bucket, ...(prefix ? { prefix } : {}) };
};

/** Parses "sftp://[user@]host[:port]/path" into { username?, host, port?, remotePath }. */
export const parseSftpUri = (
  uri: string
): { username?: string; host: string; port?: number; remotePath: string } => {
  const match = /^sftp:\/\/(?:([^@/]+)@)?([^:/]+)(?::(\d+))?(\/.*)?$/.exec(uri.trim());
  if (!match || !match[2]) {
    throw new InvalidConnectionUriError("sftp", uri);
  }
  return {
    ...(match[1] ? { username: match[1] } : {}),
    host: match[2],
    ...(match[3] ? { port: Number(match[3]) } : {}),
    remotePath: match[4] || "/"
  };
};

type S3ConnectionInput = {
  sourceType: "s3_blob";
  uri?: string;
  bucket?: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
};
type SftpConnectionInput = {
  sourceType: "sftp";
  uri?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  privateKey?: string;
  remotePath?: string;
};

/**
 * Merges a connection's `uri` (parsed) onto its explicit fields — explicit
 * fields always win, so an admin can override one piece (e.g. just the
 * port) without needing to re-enter everything else. Credentials are
 * supplied fresh on every connection attempt (no stored/named-credential
 * lookup — there is no credential store in this codebase) and are used
 * transiently for that single call only; they are never persisted. Throws
 * if the result is still missing a field required to actually attempt a
 * connection.
 */
export function resolveDocumentSourceConnection(
  connection: S3ConnectionInput
): Promise<S3ConnectionOptions>;
export function resolveDocumentSourceConnection(
  connection: SftpConnectionInput
): Promise<SftpConnectionOptions>;
export async function resolveDocumentSourceConnection(
  connection: S3ConnectionInput | SftpConnectionInput
): Promise<S3ConnectionOptions | SftpConnectionOptions> {
  if (connection.sourceType === "s3_blob") {
    const fromUri: { bucket?: string; prefix?: string } = connection.uri
      ? parseS3Uri(connection.uri)
      : {};
    const bucket = connection.bucket ?? fromUri.bucket;
    if (!bucket) throw new InvalidConnectionUriError("s3", connection.uri ?? "");
    return {
      bucket,
      ...(connection.region ? { region: connection.region } : {}),
      ...(connection.endpoint ? { endpoint: connection.endpoint } : {}),
      ...(connection.prefix ?? fromUri.prefix ? { prefix: connection.prefix ?? fromUri.prefix } : {}),
      ...(connection.accessKeyId ? { accessKeyId: connection.accessKeyId } : {}),
      ...(connection.secretAccessKey ? { secretAccessKey: connection.secretAccessKey } : {})
    };
  }

  const fromUri = connection.uri ? parseSftpUri(connection.uri) : undefined;
  const host = connection.host ?? fromUri?.host;
  const username = connection.username ?? fromUri?.username;
  const remotePath = connection.remotePath ?? fromUri?.remotePath;
  if (!host) throw new InvalidConnectionUriError("sftp", connection.uri ?? "");
  if (!username) {
    throw new Error("SFTP requires a username — provide one directly or in the URI.");
  }
  if (!remotePath) {
    throw new Error("SFTP requires a remote path — provide one directly or in the connection URI.");
  }
  return {
    host,
    ...(connection.port ?? fromUri?.port ? { port: connection.port ?? fromUri?.port } : {}),
    username,
    ...(connection.password ? { password: connection.password } : {}),
    ...(connection.privateKey ? { privateKey: connection.privateKey } : {}),
    remotePath
  };
};
