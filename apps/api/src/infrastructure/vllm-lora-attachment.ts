/**
 * Staging half of the "attach as LoRA" serving path: copies an approved fine-tune's artifact
 * to the well-known prefix `ModelDeploymentProvider.attachStaticLoraModule`'s
 * `lora-sync` init container downloads from, since vLLM's `lora_path` must
 * be a real filesystem path the server process can read, not an
 * `s3://...` artifact URI directly.
 *
 * Registration used to happen here too, via vLLM's *dynamic*
 * `/v1/load_lora_adapter` HTTP endpoint — removed. vLLM's own startup log
 * says outright that dynamic runtime LoRA loading "should ONLY be used for
 * local development", and confirmed live: using it left a real base-model
 * deployment crash-looping (stuck "Address already in use" on every
 * restart) after one real attach/detach cycle. Registration now goes
 * through `ModelDeploymentProvider.attachStaticLoraModule` instead, which
 * registers the adapter as a static `--lora-modules` deployment arg and
 * performs a real (but stable) redeploy — see that method's doc comment.
 */
import { CopyObjectCommand, S3Client } from "@aws-sdk/client-s3";

import { slug } from "./model-deployment-provider.js";

export type VllmLoraStageInput = {
  /**
   * The vLLM-facing registration name this adapter stages/serves under —
   * see deriveLoraRegistrationName below. NOT the bare catalog model id:
   * that stays stable across versions (governance/approval/access history
   * accumulate under one catalog id), but this name is version-scoped, so
   * two different fine-tune versions of the same model stage to two
   * different S3 keys/local paths instead of silently overwriting each
   * other — confirmed live this was previously a real bug (re-attaching a
   * newer version was a no-op over the older version's already-loaded
   * weights, since both staged/registered under the bare model id).
   */
  loraName: string;
  /** The approved model's recorded artifactUri (Phase 4's catalog field) — must be s3://. */
  artifactUri: string;
};

const parseS3Uri = (uri: string): { bucket: string; key: string } | undefined => {
  const match = /^s3:\/\/([^/]+)\/(.+)$/u.exec(uri);
  const bucket = match?.[1];
  const key = match?.[2];
  if (!bucket || !key) return undefined;
  return { bucket, key };
};

/** Matches the path ModelDeploymentProvider's lora-sync init container extracts into. */
export const loraPathFor = (loraName: string): string => `/loras/${loraName}`;

/**
 * The trainer always uploads to `.../<outputModelId>/<outputVersion>/artifact.tar.gz`
 * (the trainer's upload_artifact) — the second-to-last
 * path segment is always the version, regardless of the bucket/prefix
 * structure above it. Returns undefined (rather than throwing) for a URI
 * that doesn't follow this shape, so a caller can fall back to the
 * unversioned name defensively instead of hard-failing on an unexpected
 * artifact layout.
 */
export const extractVersionFromArtifactUri = (artifactUri: string): string | undefined => {
  // Strip the scheme first (e.g. "s3://") — otherwise it counts as its own
  // path segment ("s3:"), which would make the length check below never
  // actually reject a too-short URI like "s3://bucket/artifact.tar.gz".
  const withoutScheme = artifactUri.replace(/^[a-z0-9+.-]+:\/\//iu, "");
  const segments = withoutScheme.split("/").filter(Boolean);
  // Need at least bucket + version + filename for a real version segment
  // to exist between the bucket and the file.
  return segments.length >= 3 ? segments[segments.length - 2] : undefined;
};

/**
 * The single source of truth for "what name does this specific fine-tune
 * version register/stage/serve under" — used identically by the staging
 * step (stage() below), attachStaticLoraModule's --lora-modules entry, and
 * the catalog record's providerModelId once attached (ai-studio-serving.ts),
 * so all three always agree on the same name for the same version.
 */
export const deriveLoraRegistrationName = (modelId: string, artifactUri: string): string => {
  const version = extractVersionFromArtifactUri(artifactUri);
  const base = slug(modelId);
  return version ? `${base}-v${slug(version)}` : base;
};

export class VllmLoraArtifactStager {
  public constructor(private readonly s3Client: S3Client = new S3Client({ region: process.env.AWS_REGION || "us-east-1" })) {}

  /**
   * Copies the artifact to the sync-watched prefix and returns the path
   * vLLM's process will find it at, plus the bucket it was staged to (the
   * lora-sync init container needs this to know where to download from —
   * see attachStaticLoraModule). Does not wait for anything to actually
   * finish syncing — that happens synchronously as part of the base
   * model's next pod start (attachStaticLoraModule's redeploy), which
   * fails loudly if the copy above didn't land, rather than silently
   * attaching against a path that isn't populated yet.
   */
  public async stage(input: VllmLoraStageInput): Promise<{ loraPath: string; bucket: string }> {
    const source = parseS3Uri(input.artifactUri);
    if (!source) {
      throw new Error(`Only s3:// artifact URIs can be staged for LoRA sync, got: ${input.artifactUri}`);
    }
    // Copies within the artifact's own bucket — attachStaticLoraModule's
    // lora-sync init container downloads from this same bucket, so an
    // artifact staged from a different bucket than a previously-attached
    // adapter would break that adapter's own re-sync on the next redeploy.
    // Both point at "private-ai-studio" today by convention (the trainer's
    // own upload bucket) — not enforced
    // here, just the working assumption every real artifact today satisfies.
    const destinationKey = `lora-adapters/${input.loraName}/artifact.tar.gz`;
    await this.s3Client.send(
      new CopyObjectCommand({
        Bucket: source.bucket,
        Key: destinationKey,
        CopySource: `${source.bucket}/${source.key}`
      })
    );
    return { loraPath: loraPathFor(input.loraName), bucket: source.bucket };
  }
}
