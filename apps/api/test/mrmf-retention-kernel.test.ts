import { describe, expect, it } from "vitest";

import {
  ApprovedModelRecordSchema,
  ModelLifecycleProofResponseSchema,
  ModelMrmfMetadataSchema
} from "@federis/contracts";

import {
  BASELINE_CONTROL_PROFILE,
  computeRetainUntil,
  effectiveRetentionYears,
  evaluatePurge,
  type PurgeRecord
} from "../src/domain/mrmf/policy/index.js";

// bdd-specs/mrmf/retention.feature (F01, MRM-036/037/038).

const decommissioned = (overrides: Partial<PurgeRecord> = {}): PurgeRecord => ({
  lifecycleState: "DECOMMISSIONED",
  decommissionedAt: "2026-10-19T00:00:00.000Z",
  archivalRetainUntil: "2036-10-19T00:00:00.000Z",
  archivalRetentionYears: 10,
  legalRetentionYears: null,
  retainedAsBackupReference: false,
  backupReferenceEndedAt: null,
  legalHold: null,
  ...overrides
});

const PROFILE_MIN = BASELINE_CONTROL_PROFILE.retentionMinimumYears;


/** evaluatePurge under the baseline profile's retention minimum unless a test sets its own. */
const purge = (input: Omit<Parameters<typeof evaluatePurge>[0], "profileMinimumYears"> & { profileMinimumYears?: number }) =>
  evaluatePurge({ profileMinimumYears: BASELINE_CONTROL_PROFILE.retentionMinimumYears, ...input });

describe("effectiveRetentionYears", () => {
  it("never goes below the profile minimum (held to the regulation when the profile is resolved)", () => {
    const floor = BASELINE_CONTROL_PROFILE.retentionMinimumYears;
    expect(effectiveRetentionYears({ profileMinimumYears: floor, legalMinimumYears: 1, modelRetentionYears: 2 })).toBe(floor);
  });

  it("takes the longest of profile, legal and model retention", () => {
    expect(effectiveRetentionYears({ profileMinimumYears: 12, legalMinimumYears: null })).toBe(12);
    expect(effectiveRetentionYears({ profileMinimumYears: 10, legalMinimumYears: 15 })).toBe(15);
    expect(effectiveRetentionYears({ profileMinimumYears: 10, legalMinimumYears: 11, modelRetentionYears: 20 })).toBe(20);
  });

  it("ignores non-numeric legal and model inputs instead of producing NaN", () => {
    const floor = BASELINE_CONTROL_PROFILE.retentionMinimumYears;
    expect(effectiveRetentionYears({ profileMinimumYears: floor, legalMinimumYears: Number.POSITIVE_INFINITY, modelRetentionYears: Number.NaN })).toBe(floor);
  });

  it("refuses to compute without a valid profile minimum (never a zero-year retention)", () => {
    expect(() => effectiveRetentionYears({ profileMinimumYears: Number.NaN })).toThrow(/valid profile minimum/);
    expect(() => effectiveRetentionYears({ profileMinimumYears: 0 })).toThrow(/valid profile minimum/);
  });
});

describe("computeRetainUntil", () => {
  it("adds the retention years to the decommission date", () => {
    const retainUntil = computeRetainUntil({
      decommissionedAt: "2026-10-19T00:00:00.000Z",
      backupReferenceEndedAt: null,
      legalMinimumYears: null,
      profileMinimumYears: PROFILE_MIN
    });
    expect(retainUntil?.toISOString()).toBe("2036-10-19T00:00:00.000Z");
  });

  it("anchors on the later backup/benchmark end date", () => {
    const retainUntil = computeRetainUntil({
      decommissionedAt: "2026-10-19T00:00:00.000Z",
      backupReferenceEndedAt: "2027-03-31T00:00:00.000Z",
      retainedAsBackupReference: true,
      legalMinimumYears: null,
      profileMinimumYears: PROFILE_MIN
    });
    expect(retainUntil?.toISOString()).toBe("2037-03-31T00:00:00.000Z");
  });

  it("keeps the decommission anchor when the backup use ended before decommissioning", () => {
    const retainUntil = computeRetainUntil({
      decommissionedAt: "2026-10-19T00:00:00.000Z",
      backupReferenceEndedAt: "2026-01-01T00:00:00.000Z",
      legalMinimumYears: null,
      profileMinimumYears: PROFILE_MIN
    });
    expect(retainUntil?.toISOString()).toBe("2036-10-19T00:00:00.000Z");
  });

  it("returns null (retention not started) while the model is still a backup/benchmark", () => {
    expect(
      computeRetainUntil({
        decommissionedAt: "2026-10-19T00:00:00.000Z",
        backupReferenceEndedAt: null,
        retainedAsBackupReference: true,
        legalMinimumYears: null,
        profileMinimumYears: PROFILE_MIN
      })
    ).toBeNull();
  });

  it("returns null without a valid decommission date", () => {
    for (const decommissionedAt of [null, undefined, "not-a-date"]) {
      expect(
        computeRetainUntil({ decommissionedAt, backupReferenceEndedAt: null, legalMinimumYears: null, profileMinimumYears: PROFILE_MIN })
      ).toBeNull();
    }
  });

  it("returns null for an unparseable backup end date rather than ignoring it", () => {
    expect(
      computeRetainUntil({
        decommissionedAt: "2026-10-19T00:00:00.000Z",
        backupReferenceEndedAt: "soon",
        legalMinimumYears: null,
        profileMinimumYears: PROFILE_MIN
      })
    ).toBeNull();
  });

  it("uses the longest of legal, profile and model years", () => {
    const retainUntil = computeRetainUntil({
      decommissionedAt: "2026-10-19T00:00:00.000Z",
      backupReferenceEndedAt: null,
      legalMinimumYears: 15,
      profileMinimumYears: 12,
      modelRetentionYears: 10
    });
    expect(retainUntil?.toISOString()).toBe("2041-10-19T00:00:00.000Z");
  });

  it("rolls a 29 February anchor forward, never back, so retention is not shortened", () => {
    const retainUntil = computeRetainUntil({
      decommissionedAt: "2028-02-29T00:00:00.000Z",
      backupReferenceEndedAt: null,
      legalMinimumYears: null,
      profileMinimumYears: PROFILE_MIN
    });
    expect(retainUntil?.toISOString()).toBe("2038-03-01T00:00:00.000Z");
  });
});

describe("evaluatePurge", () => {
  const now = new Date("2026-10-19T00:00:00.000Z");

  it("P01: blocks a just-decommissioned model and reports the retain-until date", () => {
    const result = purge({ mrmf: decommissioned(), now });
    expect(result).toMatchObject({ allowed: false, code: "WITHIN_RETENTION", retainUntil: "2036-10-19T00:00:00.000Z" });
    expect(result.reason).toContain("2036-10-19T00:00:00.000Z");
  });

  it("P02: blocks when retain-until is missing (fails closed)", () => {
    const result = purge({ mrmf: decommissioned({ archivalRetainUntil: null }), now: new Date("2040-01-01T00:00:00.000Z") });
    expect(result).toMatchObject({ allowed: false, code: "RETAIN_UNTIL_MISSING" });
    expect(result.reason).toContain("retention cannot be verified");
  });

  it("blocks when retain-until is unparseable", () => {
    const result = purge({ mrmf: decommissioned({ archivalRetainUntil: "garbage" }), now });
    expect(result).toMatchObject({ allowed: false, code: "RETAIN_UNTIL_MISSING" });
  });

  it("blocks with no governance record", () => {
    expect(purge({ mrmf: undefined, now })).toMatchObject({ allowed: false, code: "NO_GOVERNANCE_RECORD" });
  });

  it("blocks a model that is not decommissioned", () => {
    const result = purge({ mrmf: decommissioned({ lifecycleState: "ACTIVE" }), now });
    expect(result).toMatchObject({ allowed: false, code: "NOT_DECOMMISSIONED" });
    expect(result.reason).toContain("lifecycleState=ACTIVE");
  });

  it("blocks while the model is still a backup/benchmark", () => {
    const result = purge({
      mrmf: decommissioned({ retainedAsBackupReference: true, archivalRetainUntil: null }),
      now: new Date("2050-01-01T00:00:00.000Z")
    });
    expect(result).toMatchObject({ allowed: false, code: "BACKUP_REFERENCE_IN_USE" });
  });

  it("blocks when a stored retain-until is earlier than the rule requires", () => {
    // A retain-until edited into the past cannot shorten retention.
    const result = purge({ mrmf: decommissioned({ archivalRetainUntil: "2020-01-01T00:00:00.000Z" }), now });
    expect(result).toMatchObject({ allowed: false, code: "WITHIN_RETENTION", retainUntil: "2036-10-19T00:00:00.000Z" });
  });

  it("uses the profile minimum when it is longer", () => {
    const result = purge({ mrmf: decommissioned(), now: new Date("2037-01-01T00:00:00.000Z"), profileMinimumYears: 12 });
    expect(result).toMatchObject({ allowed: false, retainUntil: "2038-10-19T00:00:00.000Z" });
  });

  it("legal hold blocks purge until cleared", () => {
    const after = new Date("2040-01-01T00:00:00.000Z");
    const held = purge({
      mrmf: decommissioned({
        legalHold: { active: true, reason: "Litigation 2026/114", setBy: "compliance-1", setAt: "2039-12-01T00:00:00.000Z" }
      }),
      now: after
    });
    expect(held).toMatchObject({ allowed: false, code: "LEGAL_HOLD" });
    expect(held.reason).toContain("Litigation 2026/114");

    const cleared = purge({
      mrmf: decommissioned({
        legalHold: { active: false, reason: "Matter closed", setBy: "compliance-1", setAt: "2039-12-15T00:00:00.000Z" }
      }),
      now: after
    });
    expect(cleared).toMatchObject({ allowed: true, code: null, reason: null });
  });

  it("allows purge once the retention window has elapsed", () => {
    const result = purge({ mrmf: decommissioned(), now: new Date("2036-10-19T00:00:00.000Z") });
    expect(result).toEqual({ allowed: true, code: null, reason: null, retainUntil: "2036-10-19T00:00:00.000Z" });
  });

  it("does not purge a legacy record without a decommission date, whatever its stored retain-until", () => {
    const result = purge({
      mrmf: decommissioned({ decommissionedAt: null, archivalRetainUntil: "2026-01-01T00:00:00.000Z" }),
      now
    });
    expect(result).toMatchObject({ allowed: false, code: "DECOMMISSION_DATE_MISSING" });
  });
});

describe("P03: retention below ten years is rejected by the contracts", () => {
  it("rejects archivalRetentionYears 1", () => {
    expect(ModelMrmfMetadataSchema.safeParse({ archivalRetentionYears: 1 }).success).toBe(false);
    expect(ModelMrmfMetadataSchema.safeParse({ archivalRetentionYears: 10 }).success).toBe(true);
  });

  it("reads a stored record holding 1-9 years as the ten-year floor instead of failing", () => {
    const stored = {
      id: "legacy",
      displayName: "legacy",
      status: "RETIRED",
      runtimeTarget: "vllm",
      providerModelId: "legacy/1b",
      tensorParallelSize: 1,
      pipelineParallelSize: 1,
      minClearance: "SECRET",
      approvedBy: "admin",
      approvedAt: "2020-01-01T00:00:00.000Z",
      notes: [],
      mrmf: { archivalRetentionYears: 1 }
    };
    expect(ApprovedModelRecordSchema.parse(stored).mrmf.archivalRetentionYears).toBe(10);
    expect(ApprovedModelRecordSchema.parse({ ...stored, mrmf: undefined }).mrmf.archivalRetentionYears).toBe(10);
    expect(ApprovedModelRecordSchema.parse({ ...stored, mrmf: { archivalRetentionYears: 15 } }).mrmf.archivalRetentionYears).toBe(15);
  });

  it("rejects legalRetentionYears below ten", () => {
    expect(ModelMrmfMetadataSchema.safeParse({ legalRetentionYears: 5 }).success).toBe(false);
    expect(ModelMrmfMetadataSchema.parse({ legalRetentionYears: 12 }).legalRetentionYears).toBe(12);
  });

  it("defaults the new retention fields", () => {
    const mrmf = ModelMrmfMetadataSchema.parse({});
    expect(mrmf).toMatchObject({
      legalRetentionYears: null,
      retainedAsBackupReference: false,
      backupReferenceEndedAt: null,
      legalHold: null
    });
  });

  it("rejects a lifecycle proof whose archive evidence reports fewer than ten years", () => {
    const archiveEvidence = ModelLifecycleProofResponseSchema.shape.archiveEvidence;
    const base = { lifecycleState: "DECOMMISSIONED", decommissionedAt: null, retainUntil: null, purgeAllowed: false, archiveRef: null };
    expect(archiveEvidence.safeParse({ ...base, retentionYears: 1 }).success).toBe(false);
    expect(archiveEvidence.safeParse({ ...base, retentionYears: 10 }).success).toBe(true);
  });
});
