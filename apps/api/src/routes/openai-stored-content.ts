import type { Classification } from "@federis/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";

import { mediaKind } from "../infrastructure/chat-artifacts.js";
import type { ChatOwner } from "../infrastructure/chat-repository.js";
import { LOCAL_DEMO_WORKSPACE_TENANT_ID, organizationTenantOr } from "../domain/defaults.js";

// Files uploaded through /v1/files and responses stored by /v1/responses,
// kept in the chat artifact store (object storage + the artifact table:
// owner-scoped, classified, purged on the chat retention schedule). Each
// file and each stored response is its own artifact "conversation"
// (openai-file:<uuid>, openai-response:<id>), so a lookup or delete
// touches exactly one item and only its owner's.

export const apiOwner = (request: FastifyRequest, user: { id: string; tenantId?: string | undefined }): ChatOwner => ({
  tenantId: request.authPrincipal?.tenantId ?? user.tenantId ?? organizationTenantOr(LOCAL_DEMO_WORKSPACE_TENANT_ID),
  userId: user.id
});

const FILE_ID = /^file-([0-9a-f-]{36})$/u;
const fileNamespace = (uuid: string) => `openai-file:${uuid}`;

export type ApiFile = {
  id: string;
  name: string;
  mediaType: string;
  bytes: number;
  createdAt: number;
  classification: Classification;
  /** Text read from a document at upload ("" for images). */
  text: string;
};

export const storeApiFile = async (
  app: FastifyInstance,
  owner: ChatOwner,
  input: { name: string; mediaType: string; bytes: Buffer; classification: Classification; text: string }
): Promise<ApiFile> => {
  const uuid = randomUUID();
  const stored = await app.chatArtifactRepository.create({
    owner,
    conversationId: fileNamespace(uuid),
    name: input.name,
    mediaType: input.mediaType,
    kind: mediaKind(input.mediaType),
    bytes: input.bytes,
    classification: input.classification,
    processing: { verdict: "CLEAN", derivedText: input.text, summary: `${input.name} uploaded through /v1/files` }
  });
  return {
    id: `file-${uuid}`,
    name: input.name,
    mediaType: input.mediaType,
    bytes: input.bytes.byteLength,
    createdAt: Math.floor(new Date(stored.attachment.createdAt).getTime() / 1000),
    classification: input.classification,
    text: input.text
  };
};

export const loadApiFile = async (
  app: FastifyInstance,
  owner: ChatOwner,
  fileId: string
): Promise<{ file: ApiFile; content: Buffer } | undefined> => {
  const uuid = FILE_ID.exec(fileId)?.[1];
  if (!uuid) return undefined;
  const [artifact] = await app.chatArtifactRepository.listConversation(owner, fileNamespace(uuid));
  if (!artifact) return undefined;
  const read = await app.chatArtifactRepository.read(owner, artifact.attachment.id);
  if (!read) return undefined;
  return {
    file: {
      id: fileId,
      name: artifact.attachment.name,
      mediaType: artifact.attachment.mediaType,
      bytes: read.bytes.byteLength,
      createdAt: Math.floor(new Date(artifact.attachment.createdAt).getTime() / 1000),
      classification: artifact.attachment.classification,
      text: artifact.derivedText
    },
    content: read.bytes
  };
};

export const deleteApiFile = async (app: FastifyInstance, owner: ChatOwner, fileId: string): Promise<boolean> => {
  const uuid = FILE_ID.exec(fileId)?.[1];
  return uuid ? (await app.chatArtifactRepository.deleteConversation(owner, fileNamespace(uuid))) > 0 : false;
};

// ── Stored responses (/v1/responses store / previous_response_id) ───────

const RESPONSE_ID = /^resp_[\w-]{1,120}$/u;
const responseNamespace = (responseId: string) => `openai-response:${responseId}`;

/** A stored response: what GET /v1/responses/:id returns, and the conversation a follow-up continues. */
export type StoredResponse = { response: Record<string, unknown>; messages: Array<Record<string, unknown>> };

export const saveStoredResponse = async (
  app: FastifyInstance,
  owner: ChatOwner,
  responseId: string,
  record: StoredResponse,
  classification: Classification
): Promise<void> => {
  await app.chatArtifactRepository.create({
    owner,
    conversationId: responseNamespace(responseId),
    name: `${responseId}.json`,
    mediaType: "application/json",
    kind: "DOCUMENT",
    bytes: Buffer.from(JSON.stringify(record)),
    classification,
    processing: { verdict: "CLEAN", derivedText: "", summary: `Stored response ${responseId}` }
  });
};

export const loadStoredResponse = async (
  app: FastifyInstance,
  owner: ChatOwner,
  responseId: string
): Promise<StoredResponse | undefined> => {
  if (!RESPONSE_ID.test(responseId)) return undefined;
  const [artifact] = await app.chatArtifactRepository.listConversation(owner, responseNamespace(responseId));
  if (!artifact) return undefined;
  const read = await app.chatArtifactRepository.read(owner, artifact.attachment.id);
  return read ? (JSON.parse(read.bytes.toString("utf8")) as StoredResponse) : undefined;
};

export const deleteStoredResponse = async (app: FastifyInstance, owner: ChatOwner, responseId: string): Promise<boolean> =>
  RESPONSE_ID.test(responseId) ? (await app.chatArtifactRepository.deleteConversation(owner, responseNamespace(responseId))) > 0 : false;
