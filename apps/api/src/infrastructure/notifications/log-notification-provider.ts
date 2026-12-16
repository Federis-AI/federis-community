import type {
  GovernanceNotification,
  NotificationLogger,
  NotificationProvider
} from "./notification-provider.js";

/**
 * Records each notification as a structured INFO log line. The default:
 * it needs no external system, so it works air-gapped and locally, and a
 * log pipeline can forward the lines to whatever alerting a bank runs.
 */
export class LogNotificationProvider implements NotificationProvider {
  readonly channel = "log";

  constructor(private readonly logger: NotificationLogger) {}

  async send(message: GovernanceNotification): Promise<{ messageId: string }> {
    this.logger.info(
      {
        event: "mrmf.notification.sent",
        eventId: message.eventId,
        tenantId: message.tenantId,
        eventType: message.eventType,
        aggregateType: message.aggregateType,
        aggregateId: message.aggregateId,
        modelId: message.modelId,
        state: message.state,
        recipients: message.recipients,
        summary: message.summary
      },
      "MRMF governance notification"
    );
    return { messageId: `log:${message.eventId}` };
  }
}
