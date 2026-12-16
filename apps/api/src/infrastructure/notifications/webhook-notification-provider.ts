import { createHmac } from "node:crypto";

import type {
  GovernanceNotification,
  NotificationProvider,
  NotificationSendOptions
} from "./notification-provider.js";

export interface WebhookNotificationProviderOptions {
  url: string;
  secret: string;
  timeoutMs: number;
  /** Header carrying `sha256=<hex>` (FEDERIS_GOVERNANCE_WEBHOOK_SIGNATURE_HEADER). */
  signatureHeader: string;
}

/**
 * POSTs each notification as JSON, signed with HMAC-SHA256 over the exact
 * body bytes (`<signatureHeader>: sha256=<hex>`) so the receiver can
 * verify origin and integrity. Every call is bounded by timeoutMs and by
 * the caller's abort signal. Error messages name neither the URL (it may
 * carry a token) nor the secret, because they end up in last_error and logs.
 */
export class WebhookNotificationProvider implements NotificationProvider {
  readonly channel = "webhook";

  constructor(private readonly options: WebhookNotificationProviderOptions) {}

  async send(
    message: GovernanceNotification,
    { signal }: NotificationSendOptions
  ): Promise<{ messageId: string }> {
    const body = JSON.stringify(message);
    const signature = createHmac("sha256", this.options.secret).update(body).digest("hex");
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await fetch(this.options.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [this.options.signatureHeader.toLowerCase()]: `sha256=${signature}`,
          "x-federis-event-id": message.eventId
        },
        body,
        signal: combined,
        redirect: "error"
      });
    } catch (error) {
      if (timeout.aborted) {
        throw new Error(`webhook delivery timed out after ${this.options.timeoutMs} ms`);
      }
      if (signal?.aborted) throw new Error("webhook delivery aborted");
      throw new Error(`webhook delivery failed: ${describeNetworkError(error)}`);
    }

    // The body is never needed; release the connection.
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      throw new Error(`webhook responded with HTTP ${response.status}`);
    }
    return { messageId: response.headers.get("x-message-id") ?? message.eventId };
  }
}

/** A network error code (ECONNREFUSED, ENOTFOUND, …) without the URL. */
const describeNetworkError = (error: unknown): string => {
  const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause;
  return typeof cause?.code === "string" ? cause.code : "network error";
};
