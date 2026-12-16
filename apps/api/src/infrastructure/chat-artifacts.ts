import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";
import {
  ChatAttachmentSchema,
  type ChatAttachment,
  type Classification
} from "@federis/contracts";
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import type { ChatOwner } from "./chat-repository.js";
import type { ChatCapabilityConfig, ProcessedArtifact } from "./chat-capabilities.js";

export type StoredChatArtifact = {
  attachment: ChatAttachment;
  owner: ChatOwner;
  conversationId: string;
  objectKey: string;
  derivedText: string;
};

export interface ChatArtifactRepository {
  create(input: {
    owner: ChatOwner;
    conversationId: string;
    name: string;
    mediaType: string;
    kind: ChatAttachment["kind"];
    bytes: Buffer;
    classification: Classification;
    processing: ProcessedArtifact;
  }): Promise<StoredChatArtifact>;
  get(owner: ChatOwner, artifactId: string): Promise<StoredChatArtifact | undefined>;
  listConversation(owner: ChatOwner, conversationId: string): Promise<StoredChatArtifact[]>;
  read(owner: ChatOwner, artifactId: string): Promise<{ artifact: StoredChatArtifact; bytes: Buffer } | undefined>;
  deleteConversation(owner: ChatOwner, conversationId: string): Promise<number>;
  purgeExpired(retentionDays: number): Promise<number>;
  describeStore(): string;
}

export const mediaKind = (mediaType: string): ChatAttachment["kind"] =>
  mediaType.startsWith("image/")
    ? "IMAGE"
    : mediaType.startsWith("audio/")
      ? "AUDIO"
      : "DOCUMENT";

export const validateArtifactBytes = (mediaType: string, bytes: Buffer): void => {
  if (bytes.byteLength === 0) throw new Error("Empty files are not accepted.");
  const hex = bytes.subarray(0, 16).toString("hex");
  const ascii = bytes.subarray(0, 16).toString("ascii");
  const zip = hex.startsWith("504b0304") || hex.startsWith("504b0506") || hex.startsWith("504b0708");
  const valid =
    ((mediaType.startsWith("text/") || mediaType === "application/json") && !bytes.includes(0)) ||
    (mediaType === "application/pdf" && ascii.startsWith("%PDF-")) ||
    (mediaType.startsWith("application/vnd.openxmlformats-officedocument") && zip) ||
    // Formats the ingestion-connectors extraction service adds (document-text-extraction.ts).
    (mediaType.startsWith("application/vnd.oasis.opendocument") && zip) ||
    (["application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint"].includes(mediaType) &&
      hex.startsWith("d0cf11e0a1b11ae1")) ||
    (mediaType === "application/rtf" && ascii.startsWith("{\\rtf")) ||
    (mediaType === "message/rfc822" && !bytes.includes(0)) ||
    (mediaType === "image/tiff" && (hex.startsWith("49492a00") || hex.startsWith("4d4d002a"))) ||
    (mediaType === "image/png" && hex.startsWith("89504e470d0a1a0a")) ||
    (mediaType === "image/jpeg" && hex.startsWith("ffd8ff")) ||
    (mediaType === "image/webp" && ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") ||
    (mediaType === "audio/wav" && ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WAVE") ||
    (mediaType === "audio/mpeg" && (ascii.startsWith("ID3") || hex.startsWith("fff"))) ||
    (mediaType === "audio/mp4" && ascii.slice(4, 8) === "ftyp") ||
    (mediaType === "audio/webm" && hex.startsWith("1a45dfa3"));
  if (!valid) throw new Error(`File signature does not match declared media type ${mediaType}.`);
};

export interface ArtifactObjectStore {
  put(key: string, bytes: Buffer, mediaType: string): Promise<void>;
  get(key: string): Promise<Buffer | undefined>;
  delete(key: string): Promise<void>;
  describe(): string;
}

class InMemoryArtifactObjectStore implements ArtifactObjectStore {
  private readonly objects = new Map<string, Buffer>();
  async put(key: string, bytes: Buffer): Promise<void> {
    this.objects.set(key, Buffer.from(bytes));
  }
  async get(key: string): Promise<Buffer | undefined> {
    const value = this.objects.get(key);
    return value ? Buffer.from(value) : undefined;
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  describe(): string {
    return "memory-local-demo";
  }
}

class S3ArtifactObjectStore implements ArtifactObjectStore {
  private readonly client: S3Client;
  constructor(private readonly options: { bucket: string; endpoint: string; region: string; accessKeyId: string; secretAccessKey: string; forcePathStyle: boolean }) {
    this.client = new S3Client({
      endpoint: options.endpoint,
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey
      }
    });
  }
  async put(key: string, bytes: Buffer, mediaType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.options.bucket,
        Key: key,
        Body: bytes,
        ContentType: mediaType,
        ServerSideEncryption: "AES256"
      })
    );
  }
  async get(key: string): Promise<Buffer | undefined> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.options.bucket, Key: key })
      );
      if (!response.Body) return undefined;
      return Buffer.from(await response.Body.transformToByteArray());
    } catch (error) {
      if ((error as { name?: string }).name === "NoSuchKey") return undefined;
      throw error;
    }
  }
  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.options.bucket, Key: key })
    );
  }
  describe(): string {
    return "s3-compatible-external";
  }
}

export const buildArtifactObjectStore = (config: ChatCapabilityConfig): ArtifactObjectStore =>
  config.FEDERIS_CHAT_ARTIFACT_STORE_MODE === "s3"
    ? new S3ArtifactObjectStore({
        bucket: config.FEDERIS_CHAT_ARTIFACT_S3_BUCKET!,
        endpoint: config.FEDERIS_CHAT_ARTIFACT_S3_ENDPOINT!,
        region: config.FEDERIS_CHAT_ARTIFACT_S3_REGION,
        accessKeyId: config.FEDERIS_CHAT_ARTIFACT_S3_ACCESS_KEY_ID!,
        secretAccessKey: config.FEDERIS_CHAT_ARTIFACT_S3_SECRET_ACCESS_KEY!,
        forcePathStyle: config.FEDERIS_CHAT_ARTIFACT_S3_FORCE_PATH_STYLE
      })
    : new InMemoryArtifactObjectStore();

const buildStored = (input: {
  owner: ChatOwner;
  conversationId: string;
  name: string;
  mediaType: string;
  kind: ChatAttachment["kind"];
  bytes: Buffer;
  classification: Classification;
  processing: ProcessedArtifact;
}): StoredChatArtifact => {
  const id = `artifact_${randomUUID()}`;
  const attachment = ChatAttachmentSchema.parse({
    id,
    name: input.name,
    mediaType: input.mediaType,
    kind: input.kind,
    sizeBytes: input.bytes.byteLength,
    sha256: createHash("sha256").update(input.bytes).digest("hex"),
    status: input.processing.verdict === "CLEAN" ? "READY" : "REJECTED",
    classification: input.classification,
    downloadPath: `/api/chat/artifacts/${id}`,
    processingSummary: input.processing.summary,
    createdAt: new Date().toISOString()
  });
  return {
    attachment,
    owner: input.owner,
    conversationId: input.conversationId,
    objectKey: `${input.owner.tenantId}/${input.owner.userId}/${input.conversationId}/${id}`,
    derivedText: input.processing.derivedText.slice(0, 100_000)
  };
};

const clone = <T>(value: T): T => structuredClone(value);

export class InMemoryChatArtifactRepository implements ChatArtifactRepository {
  private readonly artifacts = new Map<string, StoredChatArtifact>();
  constructor(private readonly store: ArtifactObjectStore = new InMemoryArtifactObjectStore()) {}
  async create(input: Parameters<ChatArtifactRepository["create"]>[0]): Promise<StoredChatArtifact> {
    const artifact = buildStored(input);
    if (artifact.attachment.status !== "READY") return clone(artifact);
    await this.store.put(artifact.objectKey, input.bytes, input.mediaType);
    this.artifacts.set(artifact.attachment.id, artifact);
    return clone(artifact);
  }
  async get(owner: ChatOwner, artifactId: string): Promise<StoredChatArtifact | undefined> {
    const artifact = this.artifacts.get(artifactId);
    return artifact && artifact.owner.tenantId === owner.tenantId && artifact.owner.userId === owner.userId
      ? clone(artifact)
      : undefined;
  }
  async listConversation(owner: ChatOwner, conversationId: string): Promise<StoredChatArtifact[]> {
    return [...this.artifacts.values()]
      .filter(
        (artifact) =>
          artifact.owner.tenantId === owner.tenantId &&
          artifact.owner.userId === owner.userId &&
          artifact.conversationId === conversationId
      )
      .map(clone);
  }
  async read(owner: ChatOwner, artifactId: string): Promise<{ artifact: StoredChatArtifact; bytes: Buffer } | undefined> {
    const artifact = await this.get(owner, artifactId);
    if (!artifact) return undefined;
    const bytes = await this.store.get(artifact.objectKey);
    return bytes ? { artifact, bytes } : undefined;
  }
  async deleteConversation(owner: ChatOwner, conversationId: string): Promise<number> {
    const matches = [...this.artifacts.values()].filter(
      (artifact) => artifact.owner.tenantId === owner.tenantId && artifact.owner.userId === owner.userId && artifact.conversationId === conversationId
    );
    for (const artifact of matches) {
      await this.store.delete(artifact.objectKey);
      this.artifacts.delete(artifact.attachment.id);
    }
    return matches.length;
  }
  async purgeExpired(retentionDays: number): Promise<number> {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    const expired = [...this.artifacts.values()].filter(
      (artifact) => new Date(artifact.attachment.createdAt).getTime() < cutoff
    );
    for (const artifact of expired) {
      await this.store.delete(artifact.objectKey);
      this.artifacts.delete(artifact.attachment.id);
    }
    return expired.length;
  }
  describeStore(): string {
    return this.store.describe();
  }
}

type ArtifactRow = {
  id: string;
  conversation_id: string;
  tenant_id: string;
  user_id: string;
  name: string;
  media_type: string;
  kind: ChatAttachment["kind"];
  size_bytes: number | string;
  sha256: string;
  status: ChatAttachment["status"];
  classification: Classification;
  object_key: string;
  derived_text: string;
  processing_summary: string | null;
  created_at: Date | string;
};

const artifactFromRow = (row: ArtifactRow): StoredChatArtifact => ({
  owner: { tenantId: row.tenant_id, userId: row.user_id },
  conversationId: row.conversation_id,
  objectKey: row.object_key,
  derivedText: row.derived_text,
  attachment: ChatAttachmentSchema.parse({
    id: row.id,
    name: row.name,
    mediaType: row.media_type,
    kind: row.kind,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    status: row.status,
    classification: row.classification,
    downloadPath: `/api/chat/artifacts/${row.id}`,
    ...(row.processing_summary ? { processingSummary: row.processing_summary } : {}),
    createdAt: new Date(row.created_at).toISOString()
  })
});

export class PostgresChatArtifactRepository implements ChatArtifactRepository {
  constructor(private readonly pool: Pool, private readonly store: ArtifactObjectStore) {}
  async create(input: Parameters<ChatArtifactRepository["create"]>[0]): Promise<StoredChatArtifact> {
    const artifact = buildStored(input);
    if (artifact.attachment.status !== "READY") return artifact;
    await this.store.put(artifact.objectKey, input.bytes, input.mediaType);
    try {
      return await this.withOwner(input.owner, async (client) => {
        const result = await client.query<ArtifactRow>(
          `INSERT INTO federis_chat_artifacts
            (id, conversation_id, tenant_id, user_id, name, media_type, kind, size_bytes,
             sha256, status, classification, object_key, derived_text, processing_summary)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING *`,
          [
            artifact.attachment.id,
            artifact.conversationId,
            input.owner.tenantId,
            input.owner.userId,
            artifact.attachment.name,
            artifact.attachment.mediaType,
            artifact.attachment.kind,
            artifact.attachment.sizeBytes,
            artifact.attachment.sha256,
            artifact.attachment.status,
            artifact.attachment.classification,
            artifact.objectKey,
            artifact.derivedText,
            artifact.attachment.processingSummary ?? null
          ]
        );
        return artifactFromRow(result.rows[0]!);
      });
    } catch (error) {
      await this.store.delete(artifact.objectKey);
      throw error;
    }
  }
  async get(owner: ChatOwner, artifactId: string): Promise<StoredChatArtifact | undefined> {
    return this.withOwner(owner, async (client) => {
      const result = await client.query<ArtifactRow>(
        `SELECT * FROM federis_chat_artifacts WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
        [artifactId, owner.tenantId, owner.userId]
      );
      return result.rows[0] ? artifactFromRow(result.rows[0]) : undefined;
    });
  }
  async listConversation(owner: ChatOwner, conversationId: string): Promise<StoredChatArtifact[]> {
    return this.withOwner(owner, async (client) => {
      const result = await client.query<ArtifactRow>(
        `SELECT * FROM federis_chat_artifacts
         WHERE conversation_id=$1 AND tenant_id=$2 AND user_id=$3
         ORDER BY created_at ASC, id ASC`,
        [conversationId, owner.tenantId, owner.userId]
      );
      return result.rows.map(artifactFromRow);
    });
  }
  async read(owner: ChatOwner, artifactId: string): Promise<{ artifact: StoredChatArtifact; bytes: Buffer } | undefined> {
    const artifact = await this.get(owner, artifactId);
    if (!artifact) return undefined;
    const bytes = await this.store.get(artifact.objectKey);
    return bytes ? { artifact, bytes } : undefined;
  }
  async deleteConversation(owner: ChatOwner, conversationId: string): Promise<number> {
    const artifacts = await this.withOwner(owner, async (client) => {
      const result = await client.query<ArtifactRow>(
        `SELECT * FROM federis_chat_artifacts
         WHERE conversation_id=$1 AND tenant_id=$2 AND user_id=$3`,
        [conversationId, owner.tenantId, owner.userId]
      );
      return result.rows.map(artifactFromRow);
    });
    await Promise.all(artifacts.map((artifact) => this.store.delete(artifact.objectKey)));
    await this.withOwner(owner, async (client) => {
      await client.query(
        `DELETE FROM federis_chat_artifacts
         WHERE conversation_id=$1 AND tenant_id=$2 AND user_id=$3`,
        [conversationId, owner.tenantId, owner.userId]
      );
    });
    return artifacts.length;
  }
  async purgeExpired(retentionDays: number): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.chat_maintenance', 'true', true)");
      const result = await client.query<ArtifactRow>(
        `SELECT * FROM federis_chat_artifacts
         WHERE created_at < NOW() - ($1 * INTERVAL '1 day')`,
        [retentionDays]
      );
      await client.query("COMMIT");
      await Promise.all(result.rows.map((row) => this.store.delete(row.object_key)));
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.chat_maintenance', 'true', true)");
      await client.query(
        `DELETE FROM federis_chat_artifacts
         WHERE id = ANY($1::text[])`,
        [result.rows.map((row) => row.id)]
      );
      await client.query("COMMIT");
      return result.rowCount ?? 0;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  describeStore(): string {
    return this.store.describe();
  }
  private async withOwner<T>(owner: ChatOwner, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [owner.tenantId]);
      await client.query("SELECT set_config('app.current_user_id', $1, true)", [owner.userId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
