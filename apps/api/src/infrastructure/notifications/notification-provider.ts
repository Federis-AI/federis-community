/**
 * Port for delivering governance notifications (RBI MRMF outbox events) to
 * the people who must act on them. Implementations: LogNotificationProvider
 * (default, air-gap safe) and WebhookNotificationProvider.
 */

/** What a recipient is told. Deliberately free of personal data and free text. */
export interface GovernanceNotification {
  /** Outbox event id — receivers use it to deduplicate redeliveries. */
  eventId: string;
  tenantId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  occurredAt: string;
  /** "role:<ROLE>" or "user:<user id>". */
  recipients: string[];
  modelId?: string;
  /** Enumerated status/decision fields of the record, e.g. { admissionDecision: "DENY" }. */
  state: Record<string, string>;
  /** Only on the per-tenant summary of events recorded before delivery existed (migration 0126). */
  summary?: GovernanceBacklogSummary;
}

export interface GovernanceBacklogSummary {
  eventCount: number;
  firstOccurredAt: string;
  lastOccurredAt: string;
  note: string;
}

export interface NotificationSendOptions {
  /** Aborted when the worker shuts down. */
  signal?: AbortSignal;
}

export interface NotificationProvider {
  /** Recorded as the receipt's channel. */
  readonly channel: string;
  send(message: GovernanceNotification, options: NotificationSendOptions): Promise<{ messageId: string }>;
}

/** The subset of the pino/Fastify logger the outbox code uses. */
export interface NotificationLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}
