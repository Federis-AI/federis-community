import { createHash, createHmac } from "node:crypto";
// AWS Signature Version 4 request signing (Bedrock and other AWS APIs),
// shared by the API and the inference gateway. Node-only (node:crypto).

export type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
};

export type SignedRequest = {
  url: string;
  headers: Record<string, string>;
  body: string;
  method: string;
};

const hashPayload = (payload: string): string =>
  createHash("sha256").update(payload).digest("hex");

const hmac = (key: Buffer | string, value: string): Buffer =>
  createHmac("sha256", key).update(value).digest();

const toHex = (value: Buffer): string => value.toString("hex");

const deriveSigningKey = (
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string
): Buffer => {
  const dateKey = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, service);
  return hmac(serviceKey, "aws4_request");
};

/**
 * Sign a request using AWS Signature Version 4.
 * Returns the full set of headers including Authorization.
 */
export const signRequest = (input: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  credentials: AwsCredentials;
  now?: Date;
}): SignedRequest => {
  const { method, body, credentials } = input;
  const now = input.now ?? new Date();

  // Format timestamp as YYYYMMDDTHHmmssZ
  const timestamp = now
    .toISOString()
    .replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = timestamp.slice(0, 8);

  const parsedUrl = new URL(input.url);
  const host = parsedUrl.host;

  const payloadHash = hashPayload(body);

  // Build headers — start with caller-supplied ones, then add required SigV4 headers
  const headers: Record<string, string> = {
    ...input.headers,
    host,
    "x-amz-date": timestamp,
    "x-amz-content-sha256": payloadHash
  };

  if (credentials.sessionToken) {
    headers["x-amz-security-token"] = credentials.sessionToken;
  }

  // Canonical headers: all header names lowercased, sorted, values trimmed
  const signedHeaderNames = Object.keys(headers)
    .map((name) => name.toLowerCase())
    .sort();

  // Rebuild with lowercased keys for canonical form
  const normalizedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalizedHeaders[key.toLowerCase()] = value.trim();
  }

  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${normalizedHeaders[name] ?? ""}`)
    .join("\n");

  const canonicalQueryString = parsedUrl.searchParams
    .toString()
    .split("&")
    .filter(Boolean)
    .sort()
    .join("&");

  const canonicalRequest = [
    method.toUpperCase(),
    parsedUrl.pathname || "/",
    canonicalQueryString,
    `${canonicalHeaders}\n`,
    signedHeaderNames.join(";"),
    payloadHash
  ].join("\n");

  const credentialScope = `${dateStamp}/${credentials.region}/${credentials.service}/aws4_request`;

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    timestamp,
    credentialScope,
    hashPayload(canonicalRequest)
  ].join("\n");

  const signingKey = deriveSigningKey(
    credentials.secretAccessKey,
    dateStamp,
    credentials.region,
    credentials.service
  );

  const signature = toHex(hmac(signingKey, stringToSign));

  const authorization = [
    `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${credentialScope}`,
    `SignedHeaders=${signedHeaderNames.join(";")}`,
    `Signature=${signature}`
  ].join(", ");

  const finalHeaders: Record<string, string> = {
    ...normalizedHeaders,
    authorization
  };

  return {
    url: input.url,
    headers: finalHeaders,
    body,
    method: method.toUpperCase()
  };
};
