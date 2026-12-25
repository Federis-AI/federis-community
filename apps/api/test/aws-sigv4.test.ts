import { describe, expect, it } from "vitest";

import { signRequest } from "@federis/aws-sigv4";

// Expected signatures were produced by the AWS SDK's own signer
// (@smithy/signature-v4 5.7.6) for the same inputs, with the request path
// percent-encoded the way SDK clients send it. They pin the canonical-request
// rules: non-S3 paths are URI-encoded twice (Bedrock model IDs contain ":"),
// S3 paths once, and query pairs are RFC 3986 encoded and sorted.
const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  region: "us-east-1"
};
const now = new Date("2026-01-02T03:04:05Z");

const cases = [
  { name: "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2:0/invoke", service: "bedrock", method: "POST", url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2:0/invoke", body: "{\"a\":1}", signature: "0c695273f88c668e5e4f22d957d63577567f3f09c943470cdbf4d8e52d1d7382" },
  { name: "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude:0/converse?b=2&a=1&a=%20x&c=\u00e9!*()", service: "bedrock", method: "POST", url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude:0/converse?b=2&a=1&a=%20x&c=\u00e9!*()", body: "{}", signature: "0259267e2bdf16077c59488af2c6ae47efb7be5814619307a574049c3ae02284" },
  { name: "https://bucket.s3.us-east-1.amazonaws.com/some key/\u00fc file+plus.txt?prefix=a b&list-type=2", service: "s3", method: "GET", url: "https://bucket.s3.us-east-1.amazonaws.com/some key/\u00fc file+plus.txt?prefix=a b&list-type=2", body: "", signature: "1da85c686b987503715d9f0dcce9564b084c765a0743631f8b9948d6cc590d5f" },
  { name: "https://x.execute-api.us-east-1.amazonaws.com/p/a%2Fb/c d?z=1&y=2", service: "execute-api", method: "GET", url: "https://x.execute-api.us-east-1.amazonaws.com/p/a%2Fb/c d?z=1&y=2", body: "", signature: "56ec18606601356706e69db71a064d25e07ff586302b89ca228658e1207ee5f4" }
];

describe("signRequest SigV4 canonicalization", () => {
  it.each(cases)("matches the AWS SDK signature for $service $url", ({ service, method, url, body, signature }) => {
    const signed = signRequest({
      method,
      url,
      body,
      headers: { "content-type": "application/json" },
      credentials: { ...credentials, service },
      now
    });
    const authorization = signed.headers["authorization"] ?? signed.headers["Authorization"];
    expect(authorization).toContain(`Signature=${signature}`);
  });
});
