import type { Pool } from "pg";

import { BaseRepository } from "../base-repository.js";

// RBI MRMF §§9-11: reminders that the RMCB-approved framework is due for its
// periodic review (federis_mrmf_framework_review_reminders, 0145). A reminder
// is written once per version, review date and status; writing it records the
// audit event and the outbox event the approvers are notified through.

export type ReminderStatus = "DUE_SOON" | "OVERDUE";

/** The approved version in force when its review date is within the lead days (or past). */
export type FrameworkReviewDue = {
  frameworkVersionId: string;
  versionNumber: number;
  reviewDueAt: Date;
};

export type OpenedFrameworkReminder = {
  id: string;
  frameworkVersionId: string;
  reviewDueAt: string;
  status: ReminderStatus;
};

const DAY_MS = 86_400_000;

export class FrameworkReviewReminderRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  /**
   * The version in force (the same one the reports use: published with the
   * Board's approval evidence, the latest effective date that has arrived)
   * when its review date is within `leadDays` or already past; else null.
   */
  async dueFramework(tenantId: string, leadDays: number, now: Date): Promise<FrameworkReviewDue | null> {
    const row = (
      await this.readQuery<{ id: string; versionNumber: number; reviewDueAt: Date }>(
        tenantId,
        `SELECT id, version_number, review_due_at
           FROM federis_mrmf_framework_versions
          WHERE tenant_id::text = $1
            AND publication_status = 'PUBLISHED'
            AND approved_at IS NOT NULL
            AND approval_evidence_ref IS NOT NULL
            AND btrim(approval_evidence_ref) <> ''
            AND effective_from <= $2
          ORDER BY effective_from DESC, version_number DESC
          LIMIT 1`,
        [tenantId, now]
      )
    ).rows[0];
    if (!row || new Date(row.reviewDueAt).getTime() > now.getTime() + leadDays * DAY_MS) return null;
    return { frameworkVersionId: row.id, versionNumber: Number(row.versionNumber), reviewDueAt: new Date(row.reviewDueAt) };
  }

  /**
   * Writes the reminder unless it exists; null when it does (or when the
   * tenant has no such version: the version is read under the tenant's RLS,
   * so another tenant's version id writes nothing).
   */
  async open(tenantId: string, due: FrameworkReviewDue, now: Date, actorId: string): Promise<OpenedFrameworkReminder | null> {
    const status: ReminderStatus = due.reviewDueAt.getTime() <= now.getTime() ? "OVERDUE" : "DUE_SOON";
    return this.withTransaction(
      tenantId,
      async (client) =>
        (
          await client.query<OpenedFrameworkReminder>(
            `INSERT INTO federis_mrmf_framework_review_reminders (tenant_id, framework_version_id, review_due_at, status, created_by)
             SELECT $1, v.id, v.review_due_at, $3, $4
               FROM federis_mrmf_framework_versions v
              WHERE v.id = $2 AND v.tenant_id::text = $1
             ON CONFLICT (tenant_id, framework_version_id, review_due_at, status) DO NOTHING
             RETURNING id, framework_version_id, review_due_at, status`,
            [tenantId, due.frameworkVersionId, status, actorId]
          )
        ).rows[0] ?? null,
      actorId
    );
  }
}
