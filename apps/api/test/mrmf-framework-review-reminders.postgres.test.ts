import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it } from "vitest";

import { BASELINE_CONTROL_PROFILE } from "../src/domain/mrmf/policy/index.js";
import { MrmfReviewScheduler } from "../src/infrastructure/mrmf-review-scheduler.js";
import { routeGovernanceEvent } from "../src/infrastructure/notifications/routing.js";
import { FrameworkReviewReminderRepository } from "../src/infrastructure/repositories/framework-review-reminder-repository.js";
import { TierReviewRepository } from "../src/infrastructure/repositories/tier-review-repository.js";
import { withTenantTransaction } from "../src/infrastructure/tenant-unit-of-work.js";
import { createMrmfPgContext, describeIfPg, type MrmfPgContext } from "./helpers/mrmf-pg.js";

// RBI MRMF §§9-11: the RMCB-approved framework is reviewed periodically. The
// review scheduler reminds the approvers before the approved version's review
// date (and again once it is overdue), once per version and date, through the
// governance outbox. BDD: bdd-specs/mrmf/enterprise-risk.feature.

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const DAY_MS = 86_400_000;
const LEAD_DAYS = BASELINE_CONTROL_PROFILE.tierReview.leadDays;

describeIfPg("MRMF framework review reminders (PostgreSQL)", () => {
  let tenants: MrmfPgContext[];
  let scheduler: MrmfReviewScheduler;
  const now = new Date();
  let a: MrmfPgContext;
  let b: MrmfPgContext;

  const seedFramework = async (
    ctx: MrmfPgContext,
    values: { version: number; reviewInDays: number; effectiveDaysAgo?: number; approved?: boolean }
  ) => {
    const id = randomUUID();
    const published = values.approved !== false;
    const effective = new Date(now.getTime() - (values.effectiveDaysAgo ?? 30) * DAY_MS);
    await ctx.adminPool.query(
      `INSERT INTO federis_mrmf_framework_versions
         (id, tenant_id, version_number, name, effective_from, review_due_at, created_by,
          publication_status, approved_at, approved_by_id, approval_evidence_ref,
          settings_snapshot, settings_sha256, bank_policy_reference, resolution_ref, meeting_date,
          proof_document_uri, proof_sha256, submitted_by_id, submitted_at, verified_by_id, verified_at)
       VALUES ($1, $2, $3, 'MRMF', $4, $5, 'maker', $6, $7, $8, $9,
               CASE WHEN $10 THEN '{}'::jsonb END, CASE WHEN $10 THEN 'sha256:' || repeat('0', 64) END,
               CASE WHEN $10 THEN 'MRM-POL-1' END, CASE WHEN $10 THEN 'RMCB-17' END, CASE WHEN $10 THEN CURRENT_DATE - 6 END,
               CASE WHEN $10 THEN 'local://evidence/fixture/proof' END, CASE WHEN $10 THEN 'sha256:' || repeat('1', 64) END,
               CASE WHEN $10 THEN 'uploader-1' END, CASE WHEN $10 THEN NOW() END,
               CASE WHEN $10 THEN 'rmcb-1' END, CASE WHEN $10 THEN NOW() END)`,
      [
        id, ctx.tenantId, values.version, effective, new Date(now.getTime() + values.reviewInDays * DAY_MS),
        published ? "PUBLISHED" : "DRAFT", published ? effective : null, published ? "board-secretary" : null,
        published ? "board-minutes" : null, published
      ]
    );
    return id;
  };

  const reminders = (ctx: MrmfPgContext) =>
    withTenantTransaction(ctx.appPool, ctx.tenantId, async (client) =>
      (
        await client.query<{ framework_version_id: string; status: string }>(
          `SELECT framework_version_id, status FROM federis_mrmf_framework_review_reminders ORDER BY created_at, status`
        )
      ).rows
    );
  const outbox = (ctx: MrmfPgContext) =>
    withTenantTransaction(ctx.appPool, ctx.tenantId, async (client) =>
      (
        await client.query<{ event_type: string; payload: { state: Record<string, string> } }>(
          `SELECT event_type, payload FROM federis_governance_outbox WHERE aggregate_type = 'FrameworkReviewReminder' ORDER BY occurred_at`
        )
      ).rows
    );

  beforeAll(() => {
    a = createMrmfPgContext("fw-reminder-a");
    b = createMrmfPgContext("fw-reminder-b");
    tenants = [a, b];
    scheduler = new MrmfReviewScheduler({
      adminRegistry: {
        getModelCatalog: async () => ({ catalogVersion: "t", updatedAt: now.toISOString(), models: [] }),
        upsertModel: async () => ({ catalogVersion: "t", updatedAt: now.toISOString(), models: [] })
      },
      repository: new TierReviewRepository(a.appPool, "private-cloud"),
      frameworkReminders: new FrameworkReviewReminderRepository(a.appPool, "private-cloud"),
      listTenants: async () => [a.tenantId, b.tenantId],
      profileFor: () => BASELINE_CONTROL_PROFILE,
      governanceTenantOf: () => a.tenantId,
      actorId: "system:mrmf-evaluation",
      logger: silent
    });
  });
  afterAll(async () => {
    await Promise.all(tenants.map((tenant) => tenant.close()));
  });

  it("reminds once within the lead days of the approved version's review date, through the outbox, to the approvers", async () => {
    const version = await seedFramework(a, { version: 1, reviewInDays: LEAD_DAYS - 2 });

    const first = await scheduler.runOnce(now);
    const second = await scheduler.runOnce(now);

    expect(first.frameworkReminders.map((reminder) => [reminder.frameworkVersionId, reminder.status])).toEqual([[version, "DUE_SOON"]]);
    expect(second.frameworkReminders).toEqual([]);
    expect(await reminders(a)).toEqual([{ framework_version_id: version, status: "DUE_SOON" }]);

    const events = await outbox(a);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event_type: "FRAMEWORKREVIEWREMINDER_MUTATED", payload: { state: { status: "DUE_SOON" } } });
    expect(routeGovernanceEvent({ eventType: events[0]!.event_type, state: events[0]!.payload.state })).toEqual([
      "RMCB_ADMIN",
      "COMPLIANCE",
      "PLATFORM_ADMIN"
    ]);
  });

  it("reminds again, once, when the review date has passed", async () => {
    const version = await seedFramework(b, { version: 1, reviewInDays: -3 });
    // Tenant b's scheduler run: the same scheduler lists both tenants.
    await scheduler.runOnce(now);
    await scheduler.runOnce(now);
    expect(await reminders(b)).toEqual([{ framework_version_id: version, status: "OVERDUE" }]);
    expect((await outbox(b)).map((event) => event.payload.state.status)).toEqual(["OVERDUE"]);

    // The later sweep after a due-soon reminder was already sent adds the overdue one.
    const later = new Date(now.getTime() + (LEAD_DAYS + 5) * DAY_MS);
    await scheduler.runOnce(later);
    await scheduler.runOnce(later);
    expect((await reminders(a)).map((reminder) => reminder.status).sort()).toEqual(["DUE_SOON", "OVERDUE"]);
  });

  it("does not remind for a version not due within the lead days, a draft, or a version without approval evidence", async () => {
    const c = createMrmfPgContext("fw-reminder-c");
    tenants.push(c);
    await seedFramework(c, { version: 1, reviewInDays: LEAD_DAYS + 40 });
    await seedFramework(c, { version: 2, reviewInDays: 1, approved: false });
    const sweeper = new MrmfReviewScheduler({
      adminRegistry: {
        getModelCatalog: async () => ({ catalogVersion: "t", updatedAt: now.toISOString(), models: [] }),
        upsertModel: async () => ({ catalogVersion: "t", updatedAt: now.toISOString(), models: [] })
      },
      repository: new TierReviewRepository(c.appPool, "private-cloud"),
      frameworkReminders: new FrameworkReviewReminderRepository(c.appPool, "private-cloud"),
      listTenants: async () => [c.tenantId],
      profileFor: () => BASELINE_CONTROL_PROFILE,
      governanceTenantOf: () => c.tenantId,
      actorId: "system:mrmf-evaluation",
      logger: silent
    });
    const outcome = await sweeper.runOnce(now);
    expect(outcome.frameworkReminders).toEqual([]);
    expect(await reminders(c)).toEqual([]);
    expect(await outbox(c)).toEqual([]);

    // The reminder follows the version in force: a later approved version with a far review date replaces the due one.
    const d = createMrmfPgContext("fw-reminder-d");
    tenants.push(d);
    await seedFramework(d, { version: 1, reviewInDays: 2, effectiveDaysAgo: 100 });
    await seedFramework(d, { version: 2, reviewInDays: 300, effectiveDaysAgo: 5 });
    const repository = new FrameworkReviewReminderRepository(d.appPool, "private-cloud");
    expect(await repository.dueFramework(d.tenantId, LEAD_DAYS, now)).toBeNull();
  });

  it("records one reminder when sweeps race", async () => {
    const racing = createMrmfPgContext("fw-reminder-race");
    tenants.push(racing);
    const version = await seedFramework(racing, { version: 1, reviewInDays: 3 });
    const repository = new FrameworkReviewReminderRepository(racing.appPool, "private-cloud");
    const due = (await repository.dueFramework(racing.tenantId, LEAD_DAYS, now))!;
    const opened = await Promise.all(Array.from({ length: 6 }, () => repository.open(racing.tenantId, due, now, "system:mrmf-evaluation")));
    expect(opened.filter((reminder) => reminder !== null)).toHaveLength(1);
    expect(await reminders(racing)).toEqual([{ framework_version_id: version, status: "DUE_SOON" }]);
    expect(await outbox(racing)).toHaveLength(1);
  });

  it("keeps tenants apart: a tenant neither reads nor is reminded for another tenant's framework", async () => {
    const x = createMrmfPgContext("fw-reminder-x");
    const y = createMrmfPgContext("fw-reminder-y");
    tenants.push(x, y);
    await seedFramework(x, { version: 1, reviewInDays: 1 });
    const repositoryY = new FrameworkReviewReminderRepository(y.appPool, "private-cloud");
    expect(await repositoryY.dueFramework(y.tenantId, LEAD_DAYS, now)).toBeNull();
    const repositoryX = new FrameworkReviewReminderRepository(x.appPool, "private-cloud");
    const due = await repositoryX.dueFramework(x.tenantId, LEAD_DAYS, now);
    expect(due).not.toBeNull();
    // Opening a reminder in tenant y for x's version finds no such version there: nothing is written.
    expect(await repositoryX.open(y.tenantId, due!, now, "system:mrmf-evaluation")).toBeNull();
    expect(await reminders(y)).toEqual([]);
    expect(await outbox(y)).toEqual([]);
    expect(await repositoryX.open(x.tenantId, due!, now, "system:mrmf-evaluation")).not.toBeNull();
    expect(await reminders(y)).toEqual([]);
    expect(await reminders(x)).toHaveLength(1);
  });
});
