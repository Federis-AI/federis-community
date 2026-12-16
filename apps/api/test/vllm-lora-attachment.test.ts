import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  deriveLoraRegistrationName,
  extractVersionFromArtifactUri,
  loraPathFor,
  VllmLoraArtifactStager
} from "../src/infrastructure/vllm-lora-attachment.js";

/** A minimal fake S3 endpoint — just enough of CopyObject's real wire
 * response shape for the AWS SDK to parse it without erroring. Real
 * S3Client, real HTTP, pointed at localhost — never at real AWS. */
async function startFakeS3(): Promise<{ server: Server; endpoint: string; requests: Array<{ method: string; path: string; headers: Record<string, string | string[] | undefined> }> }> {
  const requests: Array<{ method: string; path: string; headers: Record<string, string | string[] | undefined> }> = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers });
    res.setHeader("Content-Type", "application/xml");
    res.writeHead(200).end(
      `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>"fake-etag"</ETag><LastModified>${new Date().toISOString()}</LastModified></CopyObjectResult>`
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, endpoint: `http://127.0.0.1:${port}`, requests };
}

describe("VllmLoraArtifactStager", () => {
  let fakeS3: Awaited<ReturnType<typeof startFakeS3>>;

  beforeEach(async () => {
    fakeS3 = await startFakeS3();
  });

  afterEach(async () => {
    if (fakeS3.server.listening) {
      fakeS3.server.closeAllConnections();
      await new Promise<void>((resolve) => fakeS3.server.close(() => resolve()));
    }
  });

  const makeStager = () =>
    new VllmLoraArtifactStager(
      new S3Client({
        region: "us-east-1",
        endpoint: fakeS3.endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: "test", secretAccessKey: "test" }
      })
    );

  it("copies the artifact to the well-known lora-adapters prefix and returns the derived local path", async () => {
    const stager = makeStager();

    const result = await stager.stage({
      loraName: "compliance-assistant-v1-0-0",
      artifactUri: "s3://private-ai-studio/models/compliance-assistant/1.0.0/artifact.tar.gz"
    });

    expect(result).toEqual({ loraPath: loraPathFor("compliance-assistant-v1-0-0"), bucket: "private-ai-studio" });
    expect(loraPathFor("compliance-assistant-v1-0-0")).toBe("/loras/compliance-assistant-v1-0-0");

    // The copy actually went out over real HTTP to our fake S3.
    const copyRequest = fakeS3.requests.find((r) => r.method === "PUT");
    expect(copyRequest?.path).toContain("lora-adapters/compliance-assistant-v1-0-0/artifact.tar.gz");
    expect(copyRequest?.headers["x-amz-copy-source"]).toContain(
      "private-ai-studio/models/compliance-assistant/1.0.0/artifact.tar.gz"
    );
  });

  it("rejects a non-s3 artifact URI rather than silently skipping the staging step", async () => {
    const stager = makeStager();
    await expect(
      stager.stage({ loraName: "x", artifactUri: "https://example.com/artifact.tar.gz" })
    ).rejects.toThrow(/Only s3:\/\/ artifact URIs/u);
  });
});

describe("extractVersionFromArtifactUri", () => {
  it("extracts the version segment the trainer always uploads to (.../<modelId>/<version>/artifact.tar.gz)", () => {
    expect(
      extractVersionFromArtifactUri("s3://private-ai-studio/models/federis-llama3-2-3b-instruct-finetuned/1.0.2/artifact.tar.gz")
    ).toBe("1.0.2");
  });

  it("returns undefined for a URI with too few path segments to contain a version", () => {
    expect(extractVersionFromArtifactUri("s3://bucket/artifact.tar.gz")).toBeUndefined();
  });
});

describe("deriveLoraRegistrationName", () => {
  it("scopes the registration name by version, so two versions of the same model never collide", () => {
    const v1 = deriveLoraRegistrationName(
      "federis-llama3-2-3b-instruct-finetuned",
      "s3://private-ai-studio/models/federis-llama3-2-3b-instruct-finetuned/1.0.1/artifact.tar.gz"
    );
    const v2 = deriveLoraRegistrationName(
      "federis-llama3-2-3b-instruct-finetuned",
      "s3://private-ai-studio/models/federis-llama3-2-3b-instruct-finetuned/1.0.2/artifact.tar.gz"
    );
    expect(v1).toBe("federis-llama3-2-3b-instruct-finetuned-v1-0-1");
    expect(v2).toBe("federis-llama3-2-3b-instruct-finetuned-v1-0-2");
    expect(v1).not.toBe(v2);
  });

  it("falls back to the bare (slugged) model id when no version can be parsed from the artifact URI", () => {
    expect(deriveLoraRegistrationName("My Model", "s3://bucket/artifact.tar.gz")).toBe("my-model");
  });
});
