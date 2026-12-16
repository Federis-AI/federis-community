import {
  ModelMrmfMetadataSchema,
  type ApprovedModelRecord
} from "@federis/contracts";
import { describe, expect, it } from "vitest";

import {
  BASELINE_CONTROL_PROFILE,
  evaluateCommitteeSubmission,
  evaluateCommitteeSubmissionRecord,
  evaluateMaterialChangeClearance
} from "../src/domain/mrmf/policy/index.js";
import { catalogReviewTriggers } from "../src/infrastructure/mrmf-review-scheduler.js";
import { keepControlledGovernanceFields } from "../src/infrastructure/model-governance.js";

// RBI MRMF §§19-20, 33, 41-42 (finding F12). BDD: bdd-specs/mrmf/lifecycle-workflows.feature.

const months = BASELINE_CONTROL_PROFILE.validationReportCommitteeMonths;
const completed = "2026-01-31T00:00:00.000Z";
// Calendar months from 31 January land on the month's last day.
const deadline = new Date(new Date(completed).getTime());
deadline.setUTCMonth(deadline.getUTCMonth() + months);

describe("§33 committee submission (P10/P11)", () => {
  const afterDeadline = new Date("2027-01-01T00:00:00.000Z");

  it("a finalised report never acknowledged by the committee breaches once the deadline passes", () => {
    expect(
      evaluateCommitteeSubmission(
        { validationCompletedAt: completed },
        months,
        new Date("2026-02-15T00:00:00.000Z")
      )
    ).toMatchObject({
      status: "OPEN",
      breached: false
    });
    expect(
      evaluateCommitteeSubmission(
        {
          validationCompletedAt: completed,
          submittedAt: "2026-02-01T00:00:00.000Z"
        },
        months,
        afterDeadline
      )
    ).toMatchObject({
      status: "BREACHED",
      breached: true
    });
  });

  it("a submission acknowledged by the deadline meets it, however much later it is checked", () => {
    const state = {
      validationCompletedAt: completed,
      submittedAt: "2026-02-01T00:00:00.000Z",
      acknowledgedAt: "2026-02-20T00:00:00.000Z"
    };
    expect(
      evaluateCommitteeSubmission(state, months, afterDeadline)
    ).toMatchObject({ status: "ACKNOWLEDGED_ON_TIME", breached: false });
  });

  it("an acknowledgement after the deadline is a late submission (breached)", () => {
    const state = {
      validationCompletedAt: completed,
      submittedAt: "2026-02-01T00:00:00.000Z",
      acknowledgedAt: "2026-12-01T00:00:00.000Z"
    };
    expect(
      evaluateCommitteeSubmission(state, months, afterDeadline)
    ).toMatchObject({ status: "ACKNOWLEDGED_LATE", breached: true });
  });

  it("uses calendar months from the report", () => {
    expect(
      evaluateCommitteeSubmission(
        { validationCompletedAt: completed },
        months,
        new Date(completed)
      ).deadline?.getUTCMonth()
    ).toBe((0 + months) % 12);
  });

  it("records only an ordered, non-future submission and acknowledgement", () => {
    const now = new Date("2026-03-01T00:00:00.000Z");
    const base = { validationCompletedAt: completed };
    expect(
      evaluateCommitteeSubmissionRecord(
        base,
        { submittedAt: "2026-02-01T00:00:00.000Z" },
        now
      )
    ).toEqual([]);
    expect(
      evaluateCommitteeSubmissionRecord(
        base,
        { submittedAt: "2026-01-01T00:00:00.000Z" },
        now
      ).join()
    ).toMatch(/precede the validation report/u);
    expect(
      evaluateCommitteeSubmissionRecord(
        base,
        { submittedAt: "2026-04-01T00:00:00.000Z" },
        now
      ).join()
    ).toMatch(/in the future/u);
    expect(
      evaluateCommitteeSubmissionRecord(
        base,
        { acknowledgedAt: "2026-02-10T00:00:00.000Z" },
        now
      ).join()
    ).toMatch(/record the submission/u);
    expect(
      evaluateCommitteeSubmissionRecord(
        { ...base, submittedAt: "2026-02-10T00:00:00.000Z" },
        { acknowledgedAt: "2026-02-05T00:00:00.000Z" },
        now
      ).join()
    ).toMatch(/cannot precede the submission/u);
    expect(
      evaluateCommitteeSubmissionRecord(
        {},
        { submittedAt: "2026-02-01T00:00:00.000Z" },
        now
      ).join()
    ).toMatch(/no validation report/u);
  });
});

describe("§§41-42 material change clearance", () => {
  const changedAt = "2026-05-01T00:00:00.000Z";

  it("needs a revalidation and an approval, both after the change", () => {
    expect(
      evaluateMaterialChangeClearance({
        changedAt,
        revalidatedAt: [],
        approvedAt: []
      })
    ).toEqual([
      "no passing revalidation completed after the change",
      "no approval given after the change"
    ]);
    expect(
      evaluateMaterialChangeClearance({
        changedAt,
        revalidatedAt: ["2026-04-01T00:00:00.000Z"],
        approvedAt: ["2026-04-02T00:00:00.000Z"]
      })
    ).toHaveLength(2);
    expect(
      evaluateMaterialChangeClearance({
        changedAt,
        revalidatedAt: ["2026-05-10T00:00:00.000Z"],
        approvedAt: ["2026-05-12T00:00:00.000Z"]
      })
    ).toEqual([]);
  });

  it("the generic model edit cannot clear a pending change or record a submission", () => {
    const stored = ModelMrmfMetadataSchema.parse({
      materialChangePendingRevalidation: true,
      lastMaterialChangeAt: changedAt
    });
    const edited = keepControlledGovernanceFields(stored, {
      ...stored,
      materialChangePendingRevalidation: false,
      lastMaterialChangeAt: null,
      oversightSubmittedAt: "2026-05-02T00:00:00.000Z",
      oversightSubmissionAckAt: "2026-05-03T00:00:00.000Z",
      oversightSubmissionSlaBreached: false
    });
    expect(edited).toMatchObject({
      materialChangePendingRevalidation: true,
      lastMaterialChangeAt: changedAt,
      oversightSubmittedAt: null,
      oversightSubmissionAckAt: null
    });
  });
});

describe("§§19-20 catalog review triggers", () => {
  const model = (mrmf: Record<string, unknown>): ApprovedModelRecord =>
    ({
      id: "m-1",
      mrmf: ModelMrmfMetadataSchema.parse({
        riskTier: "HIGH",
        lifecycleState: "ACTIVE",
        ...mrmf
      })
    }) as ApprovedModelRecord;
  const now = new Date("2026-10-19T00:00:00.000Z");

  it("opens the annual review within the profile's lead days, not before", () => {
    const lead = BASELINE_CONTROL_PROFILE.tierReview.leadDays;
    const soon = new Date(
      now.getTime() + (lead - 1) * 86_400_000
    ).toISOString();
    const later = new Date(
      now.getTime() + (lead + 1) * 86_400_000
    ).toISOString();
    expect(
      catalogReviewTriggers(
        model({ annualReviewDueAt: soon }),
        BASELINE_CONTROL_PROFILE,
        now
      ).map((trigger) => trigger.trigger)
    ).toEqual(["CATALOG_ANNUAL_REVIEW"]);
    expect(
      catalogReviewTriggers(
        model({ annualReviewDueAt: later }),
        BASELINE_CONTROL_PROFILE,
        now
      )
    ).toEqual([]);
  });

  it("opens an early review for a pending material change, and none for a decommissioned model", () => {
    const changed = model({
      materialChangePendingRevalidation: true,
      lastMaterialChangeAt: "2026-10-01T00:00:00.000Z"
    });
    expect(
      catalogReviewTriggers(changed, BASELINE_CONTROL_PROFILE, now)
    ).toEqual([
      expect.objectContaining({
        trigger: "CATALOG_MATERIAL_CHANGE",
        at: "2026-10-01T00:00:00.000Z"
      })
    ]);
    expect(
      catalogReviewTriggers(
        model({
          lifecycleState: "DECOMMISSIONED",
          annualReviewDueAt: now.toISOString()
        }),
        BASELINE_CONTROL_PROFILE,
        now
      )
    ).toEqual([]);
  });
});
