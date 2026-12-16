import type { Pool } from "pg";

import {
  GovernanceNotificationRepository,
  type GovernanceBacklogSummary,
  type GovernanceNotification,
  type NotificationLogger,
  type NotificationProvider
} from "./notifications/index.js";
import { routeGovernanceEvent, type GovernanceRouting } from "./notifications/routing.js";

/** A federis_governance_outbox row as returned by the 0126 functions. */
interface OutboxRow {
  id: string;
  tenant_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: unknown;
  occurred_at: Date;
  delivery_attempts: number;
  dead_lettered_at: Date | null;
  /** This worker's claim; only it may record the outcome. */
  lease_token: string;
}

interface OutboxPayload {
  modelId?: string;
  state: Record<string, string>;
  summary?: GovernanceBacklogSummary;
}

export interface MrmfOutboxWorkerOptions {
  /** The app's pool (federis_app); cross-tenant access only via the 0126 functions. */
  pool: Pool;
  provider: NotificationProvider;
  logger: NotificationLogger;
  /** The provider's per-call timeout; sizes the claim lease. */
  deliveryTimeoutMs: number;
  batchSize: number;
  /** Retry policy applied by the 0126 complete function (FEDERIS_GOVERNANCE_OUTBOX_*). */
  retry: { backoffBaseSeconds: number; backoffMaxSeconds: number; maxAttempts: number };
  /** Who hears about which event (bundled or deployment routing data). */
  routing: GovernanceRouting;
  /** Called with the tenant once its notifications are recorded (realtime signal). */
  onDelivered?: (tenantId: string) => void;
}

/**
 * Delivers governance outbox events (migration 0079) to their recipients.
 * Claiming and completing go through the SECURITY DEFINER functions of
 * migration 0126: the outbox is FORCE RLS and this worker runs as the
 * RLS-bound app role, so a direct query would only ever see one tenant.
 * Retry, backoff and dead-lettering live in those functions; receipts are
 * written tenant-scoped. Delivery is at-least-once: messages carry the
 * event id for deduplication.
 */
/** How long a kick waits for other changes to join its batch. */
const KICK_DEBOUNCE_MS = 100;

export class MrmfOutboxWorker {
  private readonly pool: Pool;
  private readonly provider: NotificationProvider;
  private readonly logger: NotificationLogger;
  private readonly receipts: GovernanceNotificationRepository;
  private readonly batchSize: number;
  private readonly deliveryTimeoutMs: number;
  private readonly retry: MrmfOutboxWorkerOptions["retry"];
  private readonly routing: GovernanceRouting;
  private readonly onDelivered: ((tenantId: string) => void) | undefined;
  private readonly shutdown = new AbortController();
  private interval: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<number> | undefined;

  constructor(options: MrmfOutboxWorkerOptions) {
    this.pool = options.pool;
    this.provider = options.provider;
    this.logger = options.logger;
    this.receipts = new GovernanceNotificationRepository(options.pool);
    this.batchSize = options.batchSize;
    this.deliveryTimeoutMs = options.deliveryTimeoutMs;
    this.retry = options.retry;
    this.routing = options.routing;
    this.onDelivered = options.onDelivered;
  }

  /**
   * Claims one batch of due events and delivers them in order. Returns the
   * number actually delivered. A failed claim throws; a failed delivery is
   * recorded on the event (retry/dead-letter) and logged, never swallowed.
   */
  async processPendingEvents(batchSize = this.batchSize): Promise<number> {
    if (this.shutdown.signal.aborted) return 0;
    const claimed = await this.pool.query<OutboxRow>(
      "SELECT * FROM federis_claim_governance_outbox($1, $2)",
      [batchSize, this.leaseSeconds(batchSize)]
    );

    let delivered = 0;
    for (const event of claimed.rows) {
      // Events left unprocessed by a shutdown keep their lease and become
      // claimable again when it expires, so they are not lost.
      if (this.shutdown.signal.aborted) break;
      if (await this.deliver(event)) delivered += 1;
    }
    return delivered;
  }

  /** Runs a batch every intervalMs, never two at once. */
  schedulePeriodicProcessing(intervalMs: number): ReturnType<typeof setInterval> {
    this.interval = setInterval(() => this.runBatch(), intervalMs);
    this.interval.unref();
    return this.interval;
  }

  /**
   * Delivers now rather than at the next interval, after a change that
   * queued events. A batch already running is followed by one more, so an
   * event committed while it ran is not left for the interval.
   */
  kick(): void {
    if (this.shutdown.signal.aborted) return;
    if (this.inFlight) {
      this.kickPending = true;
      return;
    }
    // Changes arriving together (one request's several records, a burst of
    // users) share one batch rather than one claim query each.
    if (this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = undefined;
      this.runBatch();
    }, KICK_DEBOUNCE_MS);
    this.kickTimer.unref();
  }

  private kickPending = false;
  private kickTimer: ReturnType<typeof setTimeout> | undefined;

  private runBatch(): void {
    if (this.inFlight || this.shutdown.signal.aborted) return;
    this.inFlight = this.processPendingEvents()
      .catch((error: unknown) => {
        this.logger.error(
          { event: "mrmf.outbox.batch_failed", err: errorMessage(error) },
          "MRMF governance outbox batch failed"
        );
        return 0;
      })
      .finally(() => {
        this.inFlight = undefined;
        if (this.kickPending) {
          this.kickPending = false;
          this.runBatch();
        }
      });
  }

  /** Stops scheduling, aborts in-flight provider calls and waits for the batch to unwind. */
  async stop(): Promise<void> {
    if (this.kickTimer) clearTimeout(this.kickTimer);
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
    this.shutdown.abort();
    await this.inFlight;
  }

  private async deliver(event: OutboxRow): Promise<boolean> {
    const payload = parseOutboxPayload(event.payload);
    // Used for dead-letter receipts if owner resolution is what failed.
    let recipients = routeGovernanceEvent({ eventType: event.event_type, state: payload.state })
      .filter((role) => role !== "MODEL_OWNER")
      .map((role) => `role:${role}`);
    try {
      recipients = await this.resolveRecipients(event, payload);
      const message: GovernanceNotification = {
        eventId: event.id,
        tenantId: event.tenant_id,
        eventType: event.event_type,
        aggregateType: event.aggregate_type,
        aggregateId: event.aggregate_id,
        occurredAt: new Date(event.occurred_at).toISOString(),
        recipients,
        ...(payload.modelId ? { modelId: payload.modelId } : {}),
        state: payload.state,
        ...(payload.summary ? { summary: payload.summary } : {})
      };
      const { messageId } = await this.provider.send(message, { signal: this.shutdown.signal });
      await this.receipts.recordReceipts(event.tenant_id, {
        eventId: event.id,
        eventType: event.event_type,
        channel: this.provider.channel,
        recipients,
        status: "DELIVERED",
        providerMessageId: messageId,
        ...this.receiptSubject(event, payload)
      });
      await this.settle(event);
      await this.complete(event, null);
      this.onDelivered?.(event.tenant_id);
      return true;
    } catch (error) {
      // Shutdown is not a delivery failure: count no attempt; the lease
      // releases the event for the next run.
      if (this.shutdown.signal.aborted) {
        // err shows whether the abort or a real failure ended the attempt.
        this.logger.info(
          { event: "mrmf.outbox.delivery_interrupted", eventId: event.id, err: errorMessage(error) },
          "MRMF governance outbox delivery interrupted by shutdown; released for retry"
        );
        return false;
      }
      await this.recordFailure(event, errorMessage(error), recipients);
      return false;
    }
  }

  private async recordFailure(event: OutboxRow, message: string, recipients: string[]): Promise<void> {
    let updated: OutboxRow | undefined;
    try {
      updated = await this.complete(event, message);
    } catch (completeError) {
      // The lease still expires, so the event is retried; nothing is lost.
      this.logger.error(
        { event: "mrmf.outbox.complete_failed", eventId: event.id, err: message, completeErr: errorMessage(completeError) },
        "MRMF governance outbox could not record a delivery failure"
      );
      return;
    }
    if (!updated) return;

    const context = {
      eventId: event.id,
      tenantId: event.tenant_id,
      eventType: event.event_type,
      attempts: updated.delivery_attempts,
      err: message
    };
    if (!updated.dead_lettered_at) {
      this.logger.warn(
        { event: "mrmf.outbox.delivery_failed", ...context },
        "MRMF governance event delivery failed; will retry"
      );
      return;
    }

    this.logger.error(
      { event: "mrmf.outbox.dead_lettered", ...context },
      "MRMF governance event dead-lettered after repeated delivery failures"
    );
    // Dead letters stay visible to the tenant in the notifications list.
    await this.receipts
      .recordReceipts(event.tenant_id, {
        eventId: event.id,
        eventType: event.event_type,
        channel: this.provider.channel,
        recipients,
        status: "DEAD_LETTERED",
        ...this.receiptSubject(event, parseOutboxPayload(event.payload))
      })
      .catch((receiptError: unknown) =>
        this.logger.error(
          { event: "mrmf.outbox.receipt_failed", eventId: event.id, err: errorMessage(receiptError) },
          "MRMF governance outbox could not record dead-letter receipts"
        )
      );
  }

  /** The item the event is about, recorded on its receipts. */
  private receiptSubject(event: OutboxRow, payload: OutboxPayload) {
    const modelId = payload.modelId ?? (event.aggregate_type === "Inventory" ? event.aggregate_id : undefined);
    return {
      aggregateType: event.aggregate_type,
      aggregateId: event.aggregate_id,
      ...(modelId ? { modelId } : {}),
      occurredAt: event.occurred_at
    };
  }

  /**
   * Closes the notifications the event makes moot (its item is done, or
   * they are about an earlier change to it). The delivery stands if this
   * fails; the next event about the item settles them.
   */
  private async settle(event: OutboxRow): Promise<void> {
    try {
      const closed = await this.receipts.settle(event.tenant_id, event.id);
      if (closed > 0) {
        this.logger.info(
          { event: "mrmf.outbox.notifications_resolved", eventId: event.id, tenantId: event.tenant_id, closed },
          "MRMF governance notifications closed by the system"
        );
      }
    } catch (error) {
      this.logger.error(
        { event: "mrmf.outbox.settle_failed", eventId: event.id, err: errorMessage(error) },
        "MRMF governance outbox could not close notifications made moot by an event"
      );
    }
  }

  /** Records the outcome under this worker's lease; nothing when the lease has passed to another claim. */
  private async complete(event: OutboxRow, error: string | null): Promise<OutboxRow | undefined> {
    const result = await this.pool.query<OutboxRow>(
      "SELECT * FROM federis_complete_governance_outbox($1, $2, $3, $4, $5, $6)",
      [event.id, event.lease_token, error, this.retry.backoffBaseSeconds, this.retry.backoffMaxSeconds, this.retry.maxAttempts]
    );
    return result.rows[0];
  }

  /** Route roles, with MODEL_OWNER replaced by the model's owner user. */
  private async resolveRecipients(event: OutboxRow, payload: OutboxPayload): Promise<string[]> {
    const recipients: string[] = [];
    for (const role of routeGovernanceEvent({ eventType: event.event_type, state: payload.state }, this.routing)) {
      if (role !== "MODEL_OWNER") {
        recipients.push(`role:${role}`);
        continue;
      }
      // A model record is its own aggregate (InventoryRepository); other
      // records name their model in the payload.
      const modelId = payload.modelId ?? (event.aggregate_type === "Inventory" ? event.aggregate_id : undefined);
      const owner = modelId ? await this.receipts.findModelOwner(event.tenant_id, modelId) : undefined;
      if (owner) {
        recipients.push(`user:${owner}`);
      } else {
        this.logger.warn(
          { event: "mrmf.outbox.owner_unresolved", eventId: event.id, tenantId: event.tenant_id },
          "MRMF governance event routes to the model owner, but no owner could be resolved"
        );
      }
    }
    return recipients;
  }

  /**
   * Long enough for every event of the batch to use its full provider
   * timeout, plus one more timeout of slack for the claim and receipts.
   */
  private leaseSeconds(batchSize: number): number {
    return Math.ceil(((batchSize + 1) * this.deliveryTimeoutMs) / 1000);
  }
}

const parseOutboxPayload = (raw: unknown): OutboxPayload => {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const state: Record<string, string> = {};
  if (value.state && typeof value.state === "object") {
    for (const [key, entry] of Object.entries(value.state as Record<string, unknown>)) {
      if (typeof entry === "string") state[key] = entry;
    }
  }
  return {
    ...(typeof value.modelId === "string" ? { modelId: value.modelId } : {}),
    state,
    ...(isBacklogSummary(value.summary) ? { summary: value.summary } : {})
  };
};

const isBacklogSummary = (value: unknown): value is GovernanceBacklogSummary => {
  const summary = value as Partial<GovernanceBacklogSummary> | null | undefined;
  return typeof summary?.eventCount === "number"
    && typeof summary.firstOccurredAt === "string"
    && typeof summary.lastOccurredAt === "string"
    && typeof summary.note === "string";
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
