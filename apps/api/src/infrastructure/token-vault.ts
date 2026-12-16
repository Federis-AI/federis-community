import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs";
import { dirname } from "node:path";
import { z } from "zod/v3";

import type {
  SensitiveValueTokenizeInput,
  SensitiveValueTokenizeResult,
  SensitiveValueUnmaskInput,
  SensitiveValueUnmaskResult,
  TokenVault
} from "../domain/ports.js";

const TokenVaultRecordSchema = z.object({
  token: z.string(),
  label: z.string(),
  ciphertext: z.string(),
  iv: z.string(),
  tag: z.string(),
  valueHash: z.string(),
  createdAt: z.string(),
  tenantId: z.string().optional(),
  workspaceId: z.string().optional(),
  dataDomainId: z.string().optional(),
  requestId: z.string().optional(),
  createdByUserId: z.string().optional()
});

const TokenVaultFileSchema = z.object({
  version: z.literal(1),
  records: z.array(TokenVaultRecordSchema)
});

type TokenVaultRecord = z.infer<typeof TokenVaultRecordSchema>;

const deriveAesKey = (keyMaterial: string): Buffer =>
  createHash("sha256").update(keyMaterial).digest();

const hashSensitiveValue = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

const normalizeToken = (token: string): string => token.trim();

export class FileTokenVault implements TokenVault {
  private readonly key: Buffer;

  constructor(
    private readonly options: {
      path: string;
      encryptionKey: string;
      now?: () => Date;
    }
  ) {
    if (!options.encryptionKey.trim()) {
      throw new Error("File token vault requires non-empty encryption key material.");
    }

    this.key = deriveAesKey(options.encryptionKey);
  }

  describe(): {
    mode: "file";
    reversible: true;
    externalized: false;
  } {
    return {
      mode: "file",
      reversible: true,
      externalized: false
    };
  }

  async tokenize(
    input: SensitiveValueTokenizeInput
  ): Promise<SensitiveValueTokenizeResult> {
    const createdAt = (this.options.now ?? (() => new Date()))().toISOString();
    const token = `federis_tkn_${randomUUID().replaceAll("-", "")}`;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(input.value, "utf8"),
      cipher.final()
    ]);
    const tag = cipher.getAuthTag();
    const existing = this.load();
    const record: TokenVaultRecord = {
      token,
      label: input.label,
      ciphertext: ciphertext.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      valueHash: hashSensitiveValue(input.value),
      createdAt,
      ...(input.requestContext?.resource.tenantId
        ? { tenantId: input.requestContext.resource.tenantId }
        : {}),
      ...(input.requestContext?.resource.workspaceId
        ? { workspaceId: input.requestContext.resource.workspaceId }
        : {}),
      ...(input.requestContext?.resource.dataDomainId
        ? { dataDomainId: input.requestContext.resource.dataDomainId }
        : {}),
      ...(input.requestContext?.requestId
        ? { requestId: input.requestContext.requestId }
        : {}),
      ...(input.requestContext?.user.id
        ? { createdByUserId: input.requestContext.user.id }
        : {})
    };

    this.save({
      version: 1,
      records: [record, ...existing.records]
    });

    return {
      token,
      label: input.label,
      createdAt
    };
  }

  async unmask(
    input: SensitiveValueUnmaskInput
  ): Promise<SensitiveValueUnmaskResult> {
    const token = normalizeToken(input.token);
    const record = this.load().records.find((entry) => entry.token === token);

    if (!record) {
      throw new Error("Sensitive token was not found in the configured vault.");
    }

    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(record.iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(record.tag, "base64"));
    const value = Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, "base64")),
      decipher.final()
    ]).toString("utf8");

    return {
      token: record.token,
      label: record.label,
      value,
      createdAt: record.createdAt,
      revealedAt: (this.options.now ?? (() => new Date()))().toISOString()
    };
  }

  private load(): z.infer<typeof TokenVaultFileSchema> {
    if (!existsSync(this.options.path)) {
      return {
        version: 1,
        records: []
      };
    }

    return TokenVaultFileSchema.parse(
      JSON.parse(readFileSync(this.options.path, "utf8"))
    );
  }

  private save(value: z.infer<typeof TokenVaultFileSchema>): void {
    mkdirSync(dirname(this.options.path), { recursive: true });
    const temporaryPath = `${this.options.path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify(value, null, 2));
    renameSync(temporaryPath, this.options.path);
  }
}

const ExternalTokenizeResponseSchema = z.object({
  token: z.string().min(8),
  label: z.string(),
  createdAt: z.string(),
  expiresAt: z.string().optional()
});

const ExternalUnmaskResponseSchema = z.object({
  token: z.string().min(8),
  label: z.string(),
  value: z.string(),
  createdAt: z.string(),
  revealedAt: z.string()
});

const unwrapResult = (payload: unknown): unknown => {
  if (typeof payload === "object" && payload !== null && "result" in payload) {
    return (payload as { result?: unknown }).result;
  }

  return payload;
};

export class HttpTokenVault implements TokenVault {
  constructor(
    private readonly options: {
      endpoint: string;
      timeoutMs: number;
      fetcher: typeof fetch;
      apiKey?: string;
    }
  ) {}

  describe(): {
    mode: "http";
    reversible: true;
    externalized: true;
  } {
    return {
      mode: "http",
      reversible: true,
      externalized: true
    };
  }

  async tokenize(
    input: SensitiveValueTokenizeInput
  ): Promise<SensitiveValueTokenizeResult> {
    const payload = await this.post({
      operation: "tokenize",
      label: input.label,
      value: input.value,
      context: input.requestContext
        ? {
            requestId: input.requestContext.requestId,
            tenantId: input.requestContext.resource.tenantId,
            workspaceId: input.requestContext.resource.workspaceId,
            dataDomainId: input.requestContext.resource.dataDomainId,
            actorUserId: input.requestContext.user.id
          }
        : undefined
    });
    const parsed = ExternalTokenizeResponseSchema.safeParse(
      unwrapResult(payload)
    );

    if (!parsed.success) {
      throw new Error("External token vault returned an invalid tokenization response.");
    }

    return {
      token: parsed.data.token,
      label: parsed.data.label,
      createdAt: parsed.data.createdAt,
      ...(parsed.data.expiresAt ? { expiresAt: parsed.data.expiresAt } : {})
    };
  }

  async unmask(
    input: SensitiveValueUnmaskInput
  ): Promise<SensitiveValueUnmaskResult> {
    const payload = await this.post({
      operation: "unmask",
      token: input.token,
      requesterUserId: input.requesterUserId,
      approvedBy: input.approvedBy,
      purpose: input.purpose,
      changeRequestId: input.changeRequestId,
      approvalId: input.approvalId
    });
    const parsed = ExternalUnmaskResponseSchema.safeParse(unwrapResult(payload));

    if (!parsed.success) {
      throw new Error("External token vault returned an invalid unmask response.");
    }

    return parsed.data;
  }

  private async post(payload: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );
    const headers: Record<string, string> = {
      "content-type": "application/json"
    };

    if (this.options.apiKey) {
      headers.authorization = `Bearer ${this.options.apiKey}`;
    }

    try {
      const response = await this.options.fetcher(this.options.endpoint, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        throw new Error(
          `External token vault failed with HTTP ${response.status}.`
        );
      }

      return response.json();
    } finally {
      clearTimeout(timeout);
    }
  }
}
