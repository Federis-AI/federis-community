import {
  ChatConversationDetailSchema,
  ChatConversationSchema,
  ChatMessageSchema,
  type ChatConversation,
  type ChatConversationDetail,
  type ChatConversationStatus,
  type ChatFeedback,
  type ChatMessage
} from "@federis/contracts";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type ChatOwner = {
  tenantId: string;
  userId: string;
};

export type CreateConversationInput = ChatOwner & {
  title: string;
  model: string;
};

export type UpdateConversationInput = {
  title?: string;
  model?: string;
  status?: ChatConversationStatus;
  pinned?: boolean;
  version: number;
};

export class ChatVersionConflictError extends Error {
  constructor() {
    super("Conversation was changed by another session. Refresh and try again.");
    this.name = "ChatVersionConflictError";
  }
}

export interface ChatRepository {
  list(owner: ChatOwner, status?: ChatConversationStatus): Promise<ChatConversation[]>;
  create(input: CreateConversationInput): Promise<ChatConversation>;
  get(owner: ChatOwner, conversationId: string): Promise<ChatConversationDetail | undefined>;
  update(
    owner: ChatOwner,
    conversationId: string,
    input: UpdateConversationInput
  ): Promise<ChatConversation | undefined>;
  delete(owner: ChatOwner, conversationId: string): Promise<boolean>;
  appendMessages(
    owner: ChatOwner,
    conversationId: string,
    expectedVersion: number,
    messages: ChatMessage[]
  ): Promise<ChatConversation | undefined>;
  setFeedback(
    owner: ChatOwner,
    conversationId: string,
    messageId: string,
    feedback: ChatFeedback
  ): Promise<ChatMessage | undefined>;
  purgeExpired(retentionDays: number): Promise<number>;
}

const clone = <T>(value: T): T => structuredClone(value);

export class InMemoryChatRepository implements ChatRepository {
  private readonly conversations = new Map<string, ChatConversation>();
  private readonly messages = new Map<string, ChatMessage[]>();

  async list(
    owner: ChatOwner,
    status: ChatConversationStatus = "ACTIVE"
  ): Promise<ChatConversation[]> {
    return [...this.conversations.values()]
      .filter(
        (conversation) =>
          conversation.tenantId === owner.tenantId &&
          conversation.userId === owner.userId &&
          conversation.status === status
      )
      .sort((left, right) => {
        if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
        return right.updatedAt.localeCompare(left.updatedAt);
      })
      .map(clone);
  }

  async create(input: CreateConversationInput): Promise<ChatConversation> {
    const now = new Date().toISOString();
    const conversation = ChatConversationSchema.parse({
      id: `chat_${randomUUID()}`,
      tenantId: input.tenantId,
      userId: input.userId,
      title: input.title,
      model: input.model,
      status: "ACTIVE",
      pinned: false,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      version: 1
    });
    this.conversations.set(conversation.id, conversation);
    this.messages.set(conversation.id, []);
    return clone(conversation);
  }

  async get(
    owner: ChatOwner,
    conversationId: string
  ): Promise<ChatConversationDetail | undefined> {
    const conversation = this.owned(owner, conversationId);
    if (!conversation) return undefined;
    return ChatConversationDetailSchema.parse({
      ...clone(conversation),
      messages: clone(this.messages.get(conversationId) ?? [])
    });
  }

  async update(
    owner: ChatOwner,
    conversationId: string,
    input: UpdateConversationInput
  ): Promise<ChatConversation | undefined> {
    const current = this.owned(owner, conversationId);
    if (!current) return undefined;
    if (current.version !== input.version) throw new ChatVersionConflictError();
    const updated = ChatConversationSchema.parse({
      ...current,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      updatedAt: new Date().toISOString(),
      version: current.version + 1
    });
    this.conversations.set(conversationId, updated);
    return clone(updated);
  }

  async delete(owner: ChatOwner, conversationId: string): Promise<boolean> {
    if (!this.owned(owner, conversationId)) return false;
    this.messages.delete(conversationId);
    return this.conversations.delete(conversationId);
  }

  async appendMessages(
    owner: ChatOwner,
    conversationId: string,
    expectedVersion: number,
    messages: ChatMessage[]
  ): Promise<ChatConversation | undefined> {
    const current = this.owned(owner, conversationId);
    if (!current) return undefined;
    if (current.version !== expectedVersion) throw new ChatVersionConflictError();
    const parsedMessages = messages.map((message) => ChatMessageSchema.parse(message));
    const existing = this.messages.get(conversationId) ?? [];
    this.messages.set(conversationId, [...existing, ...clone(parsedMessages)]);
    const lastMessageAt = parsedMessages.at(-1)?.createdAt ?? current.updatedAt;
    const updated = ChatConversationSchema.parse({
      ...current,
      updatedAt: lastMessageAt,
      lastMessageAt,
      messageCount: existing.length + parsedMessages.length,
      version: current.version + 1
    });
    this.conversations.set(conversationId, updated);
    return clone(updated);
  }

  async setFeedback(
    owner: ChatOwner,
    conversationId: string,
    messageId: string,
    feedback: ChatFeedback
  ): Promise<ChatMessage | undefined> {
    if (!this.owned(owner, conversationId)) return undefined;
    const messages = this.messages.get(conversationId) ?? [];
    const index = messages.findIndex((message) => message.id === messageId);
    if (index < 0 || messages[index]?.role !== "ASSISTANT") return undefined;
    const updated = ChatMessageSchema.parse({ ...messages[index], feedback });
    messages[index] = updated;
    return clone(updated);
  }

  async purgeExpired(retentionDays: number): Promise<number> {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const expired = [...this.conversations.values()].filter(
      (conversation) => new Date(conversation.updatedAt).getTime() < cutoff
    );
    for (const conversation of expired) {
      this.messages.delete(conversation.id);
      this.conversations.delete(conversation.id);
    }
    return expired.length;
  }

  private owned(owner: ChatOwner, conversationId: string): ChatConversation | undefined {
    const conversation = this.conversations.get(conversationId);
    return conversation?.tenantId === owner.tenantId &&
      conversation.userId === owner.userId
      ? conversation
      : undefined;
  }
}

type ConversationRow = {
  id: string;
  tenant_id: string;
  user_id: string;
  title: string;
  model: string;
  status: ChatConversationStatus;
  pinned: boolean;
  created_at: string | Date;
  updated_at: string | Date;
  last_message_at: string | Date | null;
  message_count: number;
  version: number;
};

type MessageRow = {
  id: string;
  conversation_id: string;
  role: ChatMessage["role"];
  status: ChatMessage["status"];
  content: string;
  classification: ChatMessage["classification"];
  created_at: string | Date;
  parent_message_id: string | null;
  model: string | null;
  attachments: unknown;
  citations: unknown;
  governance: unknown;
  feedback: unknown;
};

const iso = (value: string | Date): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

const conversationFromRow = (row: ConversationRow): ChatConversation =>
  ChatConversationSchema.parse({
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    title: row.title,
    model: row.model,
    status: row.status,
    pinned: row.pinned,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.last_message_at ? { lastMessageAt: iso(row.last_message_at) } : {}),
    messageCount: Number(row.message_count),
    version: Number(row.version)
  });

const messageFromRow = (row: MessageRow): ChatMessage =>
  ChatMessageSchema.parse({
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    status: row.status,
    content: row.content,
    classification: row.classification,
    createdAt: iso(row.created_at),
    ...(row.parent_message_id ? { parentMessageId: row.parent_message_id } : {}),
    ...(row.model ? { model: row.model } : {}),
    attachments: row.attachments ?? [],
    citations: row.citations ?? [],
    ...(row.governance ? { governance: row.governance } : {}),
    ...(row.feedback ? { feedback: row.feedback } : {})
  });

export class PostgresChatRepository implements ChatRepository {
  constructor(private readonly pool: Pool) {}

  async list(
    owner: ChatOwner,
    status: ChatConversationStatus = "ACTIVE"
  ): Promise<ChatConversation[]> {
    return this.withOwner(owner, async (client) => {
      const result = await client.query<ConversationRow>(
        `SELECT * FROM federis_chat_conversations
         WHERE tenant_id = $1 AND user_id = $2 AND status = $3
         ORDER BY pinned DESC, updated_at DESC`,
        [owner.tenantId, owner.userId, status]
      );
      return result.rows.map(conversationFromRow);
    });
  }

  async create(input: CreateConversationInput): Promise<ChatConversation> {
    return this.withOwner(input, async (client) => {
      const result = await client.query<ConversationRow>(
        `INSERT INTO federis_chat_conversations
           (id, tenant_id, user_id, title, model)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [`chat_${randomUUID()}`, input.tenantId, input.userId, input.title, input.model]
      );
      return conversationFromRow(result.rows[0]!);
    });
  }

  async get(
    owner: ChatOwner,
    conversationId: string
  ): Promise<ChatConversationDetail | undefined> {
    return this.withOwner(owner, async (client) => {
      const conversationResult = await client.query<ConversationRow>(
        `SELECT * FROM federis_chat_conversations
         WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
        [conversationId, owner.tenantId, owner.userId]
      );
      const row = conversationResult.rows[0];
      if (!row) return undefined;
      // A user turn and its answer stamped in the same millisecond (image
      // turns did, before the prompt was stamped at receipt) keep turn
      // order; the random ids alone put the answer first half the time.
      const messageResult = await client.query<MessageRow>(
        `SELECT * FROM federis_chat_messages
         WHERE conversation_id = $1 AND tenant_id = $2 AND user_id = $3
         ORDER BY created_at ASC, CASE role WHEN 'USER' THEN 0 ELSE 1 END, id ASC`,
        [conversationId, owner.tenantId, owner.userId]
      );
      return ChatConversationDetailSchema.parse({
        ...conversationFromRow(row),
        messages: messageResult.rows.map(messageFromRow)
      });
    });
  }

  async update(
    owner: ChatOwner,
    conversationId: string,
    input: UpdateConversationInput
  ): Promise<ChatConversation | undefined> {
    return this.withOwner(owner, async (client) => {
      const result = await client.query<ConversationRow>(
        `UPDATE federis_chat_conversations
         SET title = COALESCE($4, title),
             model = COALESCE($5, model),
             status = COALESCE($6, status),
             pinned = COALESCE($7, pinned),
             updated_at = NOW(), version = version + 1
         WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND version = $8
         RETURNING *`,
        [
          conversationId,
          owner.tenantId,
          owner.userId,
          input.title ?? null,
          input.model ?? null,
          input.status ?? null,
          input.pinned ?? null,
          input.version
        ]
      );
      if (result.rows[0]) return conversationFromRow(result.rows[0]);
      const exists = await this.exists(client, owner, conversationId);
      if (exists) throw new ChatVersionConflictError();
      return undefined;
    });
  }

  async delete(owner: ChatOwner, conversationId: string): Promise<boolean> {
    return this.withOwner(owner, async (client) => {
      const result = await client.query(
        `DELETE FROM federis_chat_conversations
         WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
        [conversationId, owner.tenantId, owner.userId]
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  async appendMessages(
    owner: ChatOwner,
    conversationId: string,
    expectedVersion: number,
    messages: ChatMessage[]
  ): Promise<ChatConversation | undefined> {
    return this.withOwner(owner, async (client) => {
      const locked = await client.query<ConversationRow>(
        `SELECT * FROM federis_chat_conversations
         WHERE id = $1 AND tenant_id = $2 AND user_id = $3 FOR UPDATE`,
        [conversationId, owner.tenantId, owner.userId]
      );
      const current = locked.rows[0];
      if (!current) return undefined;
      if (Number(current.version) !== expectedVersion) throw new ChatVersionConflictError();
      for (const rawMessage of messages) {
        const message = ChatMessageSchema.parse(rawMessage);
        await client.query(
          `INSERT INTO federis_chat_messages
             (id, conversation_id, tenant_id, user_id, role, status, content,
              classification, parent_message_id, model, attachments, citations, governance, feedback, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15)`,
          [
            message.id,
            conversationId,
            owner.tenantId,
            owner.userId,
            message.role,
            message.status,
            message.content,
            message.classification,
            message.parentMessageId ?? null,
            message.model ?? null,
            JSON.stringify(message.attachments),
            JSON.stringify(message.citations),
            JSON.stringify(message.governance ?? null),
            JSON.stringify(message.feedback ?? null),
            message.createdAt
          ]
        );
      }
      const lastMessageAt = messages.at(-1)?.createdAt ?? new Date().toISOString();
      const updated = await client.query<ConversationRow>(
        `UPDATE federis_chat_conversations
         SET updated_at = $4, last_message_at = $4,
             message_count = message_count + $5, version = version + 1
         WHERE id = $1 AND tenant_id = $2 AND user_id = $3
         RETURNING *`,
        [conversationId, owner.tenantId, owner.userId, lastMessageAt, messages.length]
      );
      return conversationFromRow(updated.rows[0]!);
    });
  }

  async setFeedback(
    owner: ChatOwner,
    conversationId: string,
    messageId: string,
    feedback: ChatFeedback
  ): Promise<ChatMessage | undefined> {
    return this.withOwner(owner, async (client) => {
      const result = await client.query<MessageRow>(
        `UPDATE federis_chat_messages
         SET feedback = $5::jsonb
         WHERE id = $1 AND conversation_id = $2 AND tenant_id = $3
           AND user_id = $4 AND role = 'ASSISTANT'
         RETURNING *`,
        [messageId, conversationId, owner.tenantId, owner.userId, JSON.stringify(feedback)]
      );
      return result.rows[0] ? messageFromRow(result.rows[0]) : undefined;
    });
  }

  async purgeExpired(retentionDays: number): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.chat_maintenance', 'true', true)");
      const result = await client.query(
        `DELETE FROM federis_chat_conversations
         WHERE updated_at < NOW() - ($1 * INTERVAL '1 day')`,
        [retentionDays]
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

  private async withOwner<T>(
    owner: ChatOwner,
    operation: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [
        owner.tenantId
      ]);
      await client.query("SELECT set_config('app.current_user_id', $1, true)", [
        owner.userId
      ]);
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async exists(
    client: PoolClient,
    owner: ChatOwner,
    conversationId: string
  ): Promise<boolean> {
    const result = await client.query(
      `SELECT 1 FROM federis_chat_conversations
       WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      [conversationId, owner.tenantId, owner.userId]
    );
    return Boolean(result.rows[0]);
  }
}
