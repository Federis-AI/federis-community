import type { ApprovedModelRecord } from "@federis/contracts";

import { enterpriseAppetiteOf, evaluateEnterpriseRisk, type ControlProfile } from "../domain/mrmf/policy/index.js";
import type { AdminRegistry } from "./admin-registry.js";
import { modelScopeOf } from "../domain/mrmf/model-scope.js";
import type { MonitoringLogger } from "./evaluation/monitoring-result-recorder.js";
import { sweepOversightSubmissionSla } from "./model-governance.js";
import type { OrganizationTenantResolver } from "./organization-tenant.js";
import type { EnterpriseOversightRepository } from "./repositories/enterprise-oversight-repository.js";
import type { FrameworkReviewReminderRepository, OpenedFrameworkReminder } from "./repositories/framework-review-reminder-repository.js";
import type {
  CatalogReviewTrigger,
  OpenedTierReview,
  TierReviewRepository
} from "./repositories/tier-review-repository.js";

// RBI MRMF §§19-20, 33 (finding F12): the governance deadlines that must not
// wait for someone to look. Each sweep opens the tier reviews that are due
// (periodic, or early after a severe breach or a material change) in every
// tenant, and records §33 committee-submission breaches on the catalog.
// Reviews open once per trigger, so sweeps can run as often as needed.

const DAY_MS = 86_400_000;

export type MrmfReviewSchedulerDeps = {
  adminRegistry: Pick<AdminRegistry, "getModelCatalog" | "upsertModel">;
  repository: Pick<
    TierReviewRepository,
    "ledgerCandidates" | "catalogCandidates" | "open"
  >;
  listTenants: () => Promise<string[]>;
  profileFor: (tenantId: string) => ControlProfile;
  governanceTenantOf: OrganizationTenantResolver;
  /** §§11-12: aggregate exposure against the published appetite; breaches opened and resolved each sweep. */
  enterpriseRisk?: Pick<EnterpriseOversightRepository, "exposure" | "appetiteThresholds" | "syncBreaches">;
  /**
   * §§9-11: reminders that the approved framework is due for review, within
   * the profile's tier-review lead days of its review date and once it is
   * overdue; each is written once and notified through the outbox.
   */
  frameworkReminders?: Pick<FrameworkReviewReminderRepository, "dueFramework" | "open">;
  /** The service identity reviews are opened as. */
  actorId: string;
  logger: MonitoringLogger;
};

export type ReviewSweepOutcome = {
  opened: OpenedTierReview[];
  slaBreachesRecorded: number;
  enterpriseBreaches: { opened: number; resolved: number };
  frameworkReminders: OpenedFrameworkReminder[];
  failedTenants: string[];
};

/** The catalog's own review triggers for one model. */
export const catalogReviewTriggers = (
  model: ApprovedModelRecord,
  profile: ControlProfile,
  now: Date
): CatalogReviewTrigger[] => {
  const mrmf = model.mrmf;
  if (!mrmf || mrmf.lifecycleState === "DECOMMISSIONED") return [];
  const { leadDays, earlyReviewDueDays } = profile.tierReview;
  const triggers: CatalogReviewTrigger[] = [];
  if (
    mrmf.annualReviewDueAt &&
    new Date(mrmf.annualReviewDueAt).getTime() <=
      now.getTime() + leadDays * DAY_MS
  ) {
    triggers.push({
      trigger: "CATALOG_ANNUAL_REVIEW",
      catalogModelId: model.id,
      at: mrmf.annualReviewDueAt,
      dueAt: new Date(mrmf.annualReviewDueAt),
      tier: mrmf.riskTier
    });
  }
  if (mrmf.materialChangePendingRevalidation && mrmf.lastMaterialChangeAt) {
    triggers.push({
      trigger: "CATALOG_MATERIAL_CHANGE",
      catalogModelId: model.id,
      at: mrmf.lastMaterialChangeAt,
      dueAt: new Date(
        new Date(mrmf.lastMaterialChangeAt).getTime() +
          earlyReviewDueDays * DAY_MS
      ),
      tier: mrmf.riskTier
    });
  }
  return triggers;
};

export class MrmfReviewScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<ReviewSweepOutcome> | null = null;

  constructor(private readonly deps: MrmfReviewSchedulerDeps) {}

  start(intervalMs: number): void {
    if (this.timer) return;
    void this.runShared();
    this.timer = setInterval(() => void this.runShared(), intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  private runShared(): Promise<ReviewSweepOutcome> {
    this.running ??= this.runOnce().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** One sweep. Never throws: a failing tenant is logged, skipped and reported. */
  async runOnce(now = new Date()): Promise<ReviewSweepOutcome> {
    const { adminRegistry, repository, logger } = this.deps;
    const outcome: ReviewSweepOutcome = {
      opened: [],
      slaBreachesRecorded: 0,
      enterpriseBreaches: { opened: 0, resolved: 0 },
      frameworkReminders: [],
      failedTenants: []
    };

    let models: ApprovedModelRecord[] = [];
    let catalogRead = false;
    try {
      models = (await adminRegistry.getModelCatalog()).models;
      catalogRead = true;
      const breaches = await sweepOversightSubmissionSla(
        adminRegistry,
        (model) =>
          this.deps.profileFor(this.deps.governanceTenantOf(model))
            .validationReportCommitteeMonths,
        now
      );
      outcome.slaBreachesRecorded = breaches.filter(
        (result) => result.action === "SET_BREACHED"
      ).length;
    } catch (error) {
      logger.error({ err: error }, "mrmf.review_scheduler.catalog_failed");
    }

    let tenants: string[] = [];
    try {
      tenants = [
        ...new Set([
          ...(await this.deps.listTenants()),
          ...models.map((model) => this.deps.governanceTenantOf(model))
        ])
      ];
    } catch (error) {
      logger.error({ err: error }, "mrmf.review_scheduler.tenants_failed");
    }

    for (const tenantId of tenants) {
      try {
        const profile = this.deps.profileFor(tenantId);
        const catalogTriggers = models
          .filter((model) => this.deps.governanceTenantOf(model) === tenantId)
          .flatMap((model) => catalogReviewTriggers(model, profile, now));
        const candidates = [
          ...(await repository.ledgerCandidates(
            tenantId,
            profile.tierReview,
            now
          )),
          ...(await repository.catalogCandidates(tenantId, catalogTriggers))
        ];
        for (const candidate of candidates) {
          const opened = await repository.open(
            tenantId,
            candidate,
            profile.tierReview,
            this.deps.actorId
          );
          if (opened) {
            outcome.opened.push(opened);
            logger.info(
              {
                tenantId,
                modelId: candidate.modelId,
                trigger: candidate.trigger,
                caseId: opened.id
              },
              "mrmf.review_scheduler.review_opened"
            );
          }
        }
        if (this.deps.frameworkReminders) {
          const due = await this.deps.frameworkReminders.dueFramework(tenantId, profile.tierReview.leadDays, now);
          const reminder = due ? await this.deps.frameworkReminders.open(tenantId, due, now, this.deps.actorId) : null;
          if (reminder) {
            outcome.frameworkReminders.push(reminder);
            logger.info(
              { tenantId, frameworkVersionId: reminder.frameworkVersionId, status: reminder.status },
              "mrmf.review_scheduler.framework_review_reminder"
            );
          }
        }
        // Exposure counts models by their catalog tier: without the catalog
        // it cannot be measured, and no breach is opened or resolved.
        if (this.deps.enterpriseRisk && catalogRead) {
          const appetite = await this.deps.enterpriseRisk.appetiteThresholds(tenantId, now);
          if (appetite) {
            const exposure = await this.deps.enterpriseRisk.exposure(tenantId, now, modelScopeOf(models));
            const utilisation = evaluateEnterpriseRisk(exposure, enterpriseAppetiteOf(appetite.thresholds));
            const synced = await this.deps.enterpriseRisk.syncBreaches(tenantId, utilisation, this.deps.actorId);
            outcome.enterpriseBreaches.opened += synced.opened;
            outcome.enterpriseBreaches.resolved += synced.resolved;
          }
        }
      } catch (error) {
        outcome.failedTenants.push(tenantId);
        logger.error(
          { err: error, tenantId },
          "mrmf.review_scheduler.tenant_failed"
        );
      }
    }
    return outcome;
  }
}
