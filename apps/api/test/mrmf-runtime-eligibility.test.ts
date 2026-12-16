import { afterEach, describe, expect, it, vi } from "vitest";
import { blockingAssessmentProfile } from "./helpers/blocking-assessments.js";

import { ModelMrmfMetadataSchema, type ApprovedModelRecord } from "@federis/contracts";

import { BUNDLED_POLICY, resolveControlProfile, type AssuranceException } from "../src/domain/mrmf/policy/index.js";
import { evaluateModelDeploymentEligibility } from "../src/infrastructure/model-governance.js";
import { passedPreProductionValidation } from "./helpers/pre-production.js";
import {
  ActiveControlProfileProvider,
  MrmfRuntimeGate,
  composePublishedOverrides,
  setMrmfRuntimeGate,
  type RuntimeGovernanceSource,
  type TenantGovernanceData
} from "../src/infrastructure/mrmf-runtime-gate.js";

// BDD: bdd-specs/mrmf/runtime-eligibility.feature (F06, probes P04/P06).

const now = new Date("2026-10-19T00:00:00.000Z");

const model = (extra: Record<string, unknown> = {}, id = "audit-synthetic"): ApprovedModelRecord => ({
  id,
  displayName: "Audit synthetic model",
  status: "APPROVED",
  runtimeTarget: "vllm",
  providerModelId: "audit/model",
  tensorParallelSize: 1,
  pipelineParallelSize: 1,
  minClearance: "SECRET",
  approvedBy: "audit-checker",
  approvedAt: "2026-10-16T00:00:00.000Z",
  accessScope: "RESTRICTED",
  notes: [],
  mrmf: ModelMrmfMetadataSchema.parse({
    origin: "INTERNAL",
    lifecycleState: "ACTIVE",
    riskTier: "MEDIUM",
    materiality: "MEDIUM",
    complexity: "MEDIUM",
    autonomy: "LOW",
    ...extra
  })
});

// A HIGH model that passes every rule, so each test changes one thing.
const compliantHigh = (extra: Record<string, unknown> = {}) =>
  model({
    riskTier: "HIGH",
    materiality: "HIGH",
    complexity: "LOW",
    oversightApprovalStatus: "APPROVED",
    businessOwner: "owner-1",
    modelDeveloper: "dev-1",
    independentValidator: "val-1",
    approver: "appr-1",
    fairnessEvaluationStatus: "PASS",
    hallucinationEvaluationStatus: "PASS",
    preProductionValidation: passedPreProductionValidation({ providerModelId: "audit/model" }),
    ...extra
  });

const failedAssurance = {
  fairnessEvaluationStatus: "FAIL",
  hallucinationEvaluationStatus: "FAIL",
  oosEvaluationStatus: "FAIL",
  redTeamStatus: "FAIL",
  redTeamRequiredBeforeDeployment: true,
  redTeamFindingsCritical: 2,
  explainabilityScore: null
};

const baseline = resolveControlProfile(undefined);
/** An organisation whose approved profile makes fairness and hallucination results blocking. */
const blocking = blockingAssessmentProfile();

const exception = (overrides: Partial<AssuranceException> = {}): AssuranceException => ({
  id: "exc-1",
  status: "ACTIVE",
  expiresAt: "2026-12-31T00:00:00.000Z",
  controls: ["fairness", "hallucination", "outOfSample", "redTeam"],
  ...overrides
});

let restoreGate: (() => void) | undefined;
afterEach(() => {
  restoreGate?.();
  restoreGate = undefined;
});


/** The runtime-governance provider with the bundled policy and a refresh interval tests never wait for. */
const newProvider = (source: RuntimeGovernanceSource, logger: { warn: (obj: object, msg: string) => void }) =>
  new ActiveControlProfileProvider(source, logger, 60_000, BUNDLED_POLICY);

describe("P06: assurance failures bind runtime eligibility", () => {
  it("blocks a model with FAIL fairness/hallucination/OOS/red-team and 2 open critical findings (enforce)", () => {
    const result = evaluateModelDeploymentEligibility(model(failedAssurance), undefined, {
      gateMode: "enforce",
      profile: blocking,
      exceptions: [],
      now
    });
    expect(result.eligible).toBe(false);
    for (const text of [
      "fairness is FAIL",
      "hallucination is FAIL",
      "outOfSample is FAIL",
      "redTeam is FAIL",
      "2 open critical red-team findings exceed the tier maximum of 0"
    ]) {
      expect(result.reasons.some((reason) => reason.includes(text))).toBe(true);
    }
  });

  it("blocks the same HIGH model with failed assurance", () => {
    const result = evaluateModelDeploymentEligibility(compliantHigh(failedAssurance), undefined, {
      gateMode: "enforce",
      profile: blocking,
      exceptions: [],
      now
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("fairness is FAIL"))).toBe(true);
  });

  it("an ACTIVE, unexpired exception naming the controls waives them", () => {
    const result = evaluateModelDeploymentEligibility(compliantHigh(failedAssurance), undefined, {
      gateMode: "enforce",
      profile: baseline,
      exceptions: [exception()],
      now
    });
    expect(result.reasons).toEqual([]);
    expect(result.eligible).toBe(true);
    expect(result.waivedControls?.length).toBeGreaterThan(0);
    for (const waived of result.waivedControls ?? []) {
      expect(waived.exceptionId).toBe("exc-1");
      expect(waived.exceptionExpiresAt).toBe("2026-12-31T00:00:00.000Z");
    }
  });

  it("an expired exception does not waive", () => {
    const result = evaluateModelDeploymentEligibility(compliantHigh(failedAssurance), undefined, {
      gateMode: "enforce",
      profile: baseline,
      exceptions: [exception({ expiresAt: "2026-10-18T00:00:00.000Z" })],
      now
    });
    expect(result.eligible).toBe(false);
  });

  it("an exception without an expiry never waives", () => {
    const result = evaluateModelDeploymentEligibility(compliantHigh(failedAssurance), undefined, {
      gateMode: "enforce",
      profile: baseline,
      exceptions: [exception({ expiresAt: null })],
      now
    });
    expect(result.eligible).toBe(false);
  });

  it("an exception only waives the controls it names", () => {
    const result = evaluateModelDeploymentEligibility(compliantHigh(failedAssurance), undefined, {
      gateMode: "enforce",
      profile: blocking,
      exceptions: [exception({ controls: ["fairness"] })],
      now
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("fairness is FAIL"))).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("hallucination is FAIL"))).toBe(true);
  });

  it("under the baseline a HIGH model's fairness and hallucination results are information; where the profile requires PASS they block", () => {
    const failed = compliantHigh({ fairnessEvaluationStatus: "FAIL", hallucinationEvaluationStatus: "NOT_ASSESSED" });
    const informational = evaluateModelDeploymentEligibility(failed, undefined, { gateMode: "enforce", profile: baseline, exceptions: [], now });
    expect(informational.reasons.filter((reason) => /fairness|hallucination/u.test(reason))).toEqual([]);
    const required = evaluateModelDeploymentEligibility(failed, undefined, { gateMode: "enforce", profile: blocking, exceptions: [], now });
    expect(required.eligible).toBe(false);
    expect(required.reasons.some((reason) => reason.includes("hallucination is NOT_ASSESSED; this tier requires PASS"))).toBe(true);
  });

  it("a published profile requiring PASS blocks NOT_ASSESSED out-of-sample", () => {
    const published = resolveControlProfile({ byTier: { HIGH: { outOfSample: "REQUIRE_PASS" } } });
    const result = evaluateModelDeploymentEligibility(compliantHigh(), undefined, {
      gateMode: "enforce",
      profile: published,
      exceptions: [],
      now
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("outOfSample is NOT_ASSESSED; this tier requires PASS"))).toBe(true);
  });

  it("explainability below the model's threshold fails; without a threshold it is only observed", () => {
    const below = evaluateModelDeploymentEligibility(
      compliantHigh({ explainabilityScore: 0.4, explainabilityThresholdOverride: 0.6 }),
      undefined,
      { gateMode: "enforce", profile: baseline, exceptions: [], now }
    );
    expect(below.eligible).toBe(false);
    expect(below.reasons.some((reason) => reason.includes("explainability is FAIL"))).toBe(true);

    const noThreshold = evaluateModelDeploymentEligibility(
      compliantHigh({ explainabilityScore: 0.4 }),
      undefined,
      { gateMode: "enforce", profile: baseline, exceptions: [], now }
    );
    expect(noThreshold.eligible).toBe(true);
  });

  it("drift FAIL blocks under the baseline", () => {
    const result = evaluateModelDeploymentEligibility(compliantHigh({ driftStatus: "FAIL" }), undefined, {
      gateMode: "enforce",
      profile: baseline,
      exceptions: [],
      now
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("drift is FAIL"))).toBe(true);
  });
});

describe("P04: HIGH model with NOT_REQUIRED oversight and an unassigned validator", () => {
  const p04 = () =>
    compliantHigh({ oversightApprovalStatus: "NOT_REQUIRED", independentValidator: "Unassigned", validatorId: null });

  it("is ineligible in enforce mode, naming RMCB oversight and the validator", () => {
    const result = evaluateModelDeploymentEligibility(p04(), undefined, {
      gateMode: "enforce",
      profile: baseline,
      exceptions: [],
      now
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("RMCB oversight approval"))).toBe(true);
    expect(result.reasons.some((reason) => reason.includes("no independent validator"))).toBe(true);
  });

  it("stays eligible in shadow mode and records the would-be denial", () => {
    const result = evaluateModelDeploymentEligibility(p04(), undefined, {
      gateMode: "shadow",
      profile: baseline,
      exceptions: [],
      now
    });
    expect(result.eligible).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.shadowDenials?.some((reason) => reason.includes("RMCB oversight approval"))).toBe(true);
    expect(result.shadowDenials?.some((reason) => reason.includes("no independent validator"))).toBe(true);
  });

  it("a MEDIUM model keeps NOT_REQUIRED oversight (rule is HIGH/CRITICAL only)", () => {
    const result = evaluateModelDeploymentEligibility(
      model({ oversightApprovalStatus: "NOT_REQUIRED", independentValidator: "Unassigned" }),
      undefined,
      { gateMode: "enforce", profile: baseline, exceptions: [], now }
    );
    expect(result.eligible).toBe(true);
  });

  it("logs mrmf.gate.shadow_denial with the model id from the process gate, once per interval", () => {
    const warn = vi.fn();
    restoreGate = setMrmfRuntimeGate(new MrmfRuntimeGate({ mode: "shadow", logging: { logger: { warn }, shadowLogIntervalMs: 600_000 } }));
    const first = evaluateModelDeploymentEligibility(p04());
    evaluateModelDeploymentEligibility(p04());
    expect(first.eligible).toBe(true);
    const shadowLogs = warn.mock.calls.filter(([obj]) => (obj as { event?: string }).event === "mrmf.gate.shadow_denial");
    expect(shadowLogs).toHaveLength(1);
    expect(shadowLogs[0]![0]).toMatchObject({ modelId: "audit-synthetic" });
  });
});

describe("rules that blocked before this plan enforce in both modes", () => {
  it.each(["shadow", "enforce"] as const)("productionSuspended blocks in %s", (gateMode) => {
    const result = evaluateModelDeploymentEligibility(compliantHigh({ productionSuspended: true }), undefined, {
      gateMode,
      profile: baseline,
      exceptions: [],
      now
    });
    expect(result.eligible).toBe(false);
  });

  it.each(["shadow", "enforce"] as const)("PENDING oversight on HIGH blocks in %s", (gateMode) => {
    const result = evaluateModelDeploymentEligibility(
      compliantHigh({ oversightApprovalStatus: "PENDING" }),
      undefined,
      { gateMode, profile: baseline, exceptions: [], now }
    );
    expect(result.eligible).toBe(false);
  });
});

describe("§33 committee SLA breach warns instead of blocking", () => {
  it("does not change eligibility and reports a warning", () => {
    const result = evaluateModelDeploymentEligibility(
      compliantHigh({ oversightSubmissionSlaBreached: true, validationReportFinalizedAt: "2026-01-15T00:00:00.000Z" }),
      undefined,
      { gateMode: "enforce", profile: baseline, exceptions: [], now }
    );
    expect(result.eligible).toBe(true);
    expect(result.reasons.some((reason) => reason.includes("§33"))).toBe(false);
    expect(result.warnings?.some((warning) => warning.includes("§33"))).toBe(true);
  });
});

describe("malformed governance data never crashes eligibility", () => {
  it("an unknown risk tier is ineligible with a reason", () => {
    const record = compliantHigh();
    (record.mrmf as unknown as { riskTier: string }).riskTier = "EXTREME";
    const result = evaluateModelDeploymentEligibility(record, undefined, {
      gateMode: "shadow",
      profile: baseline,
      exceptions: [],
      now
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((reason) => reason.includes("could not be evaluated"))).toBe(true);
  });
});

describe("ActiveControlProfileProvider", () => {
  const fakeSource = (data: Record<string, TenantGovernanceData | Error>, tenants = Object.keys(data)) => {
    const source: RuntimeGovernanceSource & { loads: number } = {
      loads: 0,
      listTenantIds: async () => tenants,
      loadTenant: async (tenantId) => {
        source.loads += 1;
        const entry = data[tenantId];
        if (!entry) return { publishedOverrides: null, exceptions: [] };
        if (entry instanceof Error) throw entry;
        return entry;
      }
    };
    return source;
  };

  const waiver = (modelId: string) => ({ ...exception(), modelId });

  it("feeds a tenant's published profile and exceptions to eligibility without per-request I/O", async () => {
    const source = fakeSource({
      "tenant-a": { publishedOverrides: { byTier: { HIGH: { outOfSample: "REQUIRE_PASS" } } }, exceptions: [] }
    });
    const provider = newProvider(source, { warn: vi.fn() });
    await provider.refresh();
    const loadsAfterRefresh = source.loads;
    restoreGate = setMrmfRuntimeGate(new MrmfRuntimeGate({ mode: "enforce", provider }));

    const result = evaluateModelDeploymentEligibility(compliantHigh(), undefined, { tenantId: "tenant-a", now });
    expect(result.eligible).toBe(false);
    expect(result.controlProfile).toMatchObject({ source: "PUBLISHED", approved: true });
    expect(source.loads).toBe(loadsAfterRefresh);
  });

  it("uses the baseline and WARNs when a tenant fails to load (never 'no rules')", async () => {
    const warn = vi.fn();
    const provider = newProvider(fakeSource({ "tenant-a": new Error("db down") }), { warn });
    await provider.refresh();
    const [view] = provider.viewsFor("tenant-a");
    expect(view!.profile.source).toBe("BASELINE");
    expect(view!.exceptionsByModel.size).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "mrmf.gate.profile_load_failed", tenantId: "tenant-a" }), expect.any(String));
  });

  it("drops every view and WARNs when the tenant list cannot be read", async () => {
    const warn = vi.fn();
    const source = fakeSource({ "tenant-a": { publishedOverrides: null, exceptions: [waiver("m1")] } });
    const provider = newProvider(source, { warn });
    await provider.refresh();
    source.listTenantIds = async () => {
      throw new Error("db down");
    };
    await provider.refresh();
    const views = provider.viewsFor();
    expect(views).toHaveLength(1);
    expect(views[0]!.exceptionsByModel.size).toBe(0);
    expect(warn).toHaveBeenCalled();
  });

  it("keeps tenants apart: one tenant's waiver does not apply to another tenant", async () => {
    const provider = newProvider(
      fakeSource({
        "tenant-a": { publishedOverrides: null, exceptions: [waiver("audit-synthetic")] },
        "tenant-b": { publishedOverrides: null, exceptions: [] }
      }),
      { warn: vi.fn() }
    );
    await provider.refresh();
    restoreGate = setMrmfRuntimeGate(new MrmfRuntimeGate({ mode: "enforce", provider }));
    const failing = compliantHigh(failedAssurance);
    expect(evaluateModelDeploymentEligibility(failing, undefined, { tenantId: "tenant-a", now }).eligible).toBe(true);
    expect(evaluateModelDeploymentEligibility(failing, undefined, { tenantId: "tenant-b", now }).eligible).toBe(false);
  });

  it("without a tenant, every tenant with governance data must allow the model", async () => {
    const provider = newProvider(
      fakeSource({
        "tenant-a": { publishedOverrides: null, exceptions: [waiver("audit-synthetic")] },
        "tenant-c": { publishedOverrides: { byTier: { HIGH: { drift: "REQUIRE_PASS" } } }, exceptions: [] }
      }),
      { warn: vi.fn() }
    );
    await provider.refresh();
    restoreGate = setMrmfRuntimeGate(new MrmfRuntimeGate({ mode: "enforce", provider }));
    const failing = compliantHigh(failedAssurance);
    const shared = evaluateModelDeploymentEligibility(failing, undefined, { now });
    expect(shared.eligible).toBe(false);
  });

  it("a single governing tenant's waiver opens the shared catalog", async () => {
    const provider = newProvider(
      fakeSource({
        "tenant-a": { publishedOverrides: null, exceptions: [waiver("audit-synthetic")] },
        "tenant-b": { publishedOverrides: null, exceptions: [] }
      }),
      { warn: vi.fn() }
    );
    await provider.refresh();
    restoreGate = setMrmfRuntimeGate(new MrmfRuntimeGate({ mode: "enforce", provider }));
    expect(evaluateModelDeploymentEligibility(compliantHigh(failedAssurance), undefined, { now }).eligible).toBe(true);
  });

  it("refreshTenant picks up a newly granted exception", async () => {
    const data: Record<string, TenantGovernanceData> = { "tenant-a": { publishedOverrides: null, exceptions: [] } };
    const provider = newProvider(fakeSource(data), { warn: vi.fn() });
    await provider.refresh();
    data["tenant-a"] = { publishedOverrides: null, exceptions: [waiver("m1")] };
    await provider.refreshTenant("tenant-a");
    expect(provider.viewsFor("tenant-a")[0]!.exceptionsByModel.get("m1")).toHaveLength(1);
  });

  it("an invalid published profile falls back to the whole baseline and says so", async () => {
    const provider = newProvider(
      fakeSource({ "tenant-a": { publishedOverrides: { byTier: { HIGH: { fairnes: "INFORMATIONAL" } } }, exceptions: [] } }),
      { warn: vi.fn() }
    );
    await provider.refresh();
    expect(provider.viewsFor("tenant-a")[0]!.profile.source).toBe("BASELINE_INVALID_PUBLISHED");
  });
});

describe("composePublishedOverrides", () => {
  it("combines an ALL row with per-tier rows", () => {
    const { overrides, rejection } = composePublishedOverrides([
      { profile_code: "base", tier_threshold: "ALL", control_overrides: { validationReportCommitteeMonths: 2 } },
      { profile_code: "high", tier_threshold: "TIER_2_HIGH", control_overrides: { drift: "REQUIRE_PASS" } }
    ]);
    expect(rejection).toBeUndefined();
    expect(overrides).toEqual({ validationReportCommitteeMonths: 2, byTier: { HIGH: { drift: "REQUIRE_PASS" } } });
    expect(resolveControlProfile(overrides).byTier.HIGH.drift).toBe("REQUIRE_PASS");
  });

  it("rejects two rows that set the same field", () => {
    const { rejection } = composePublishedOverrides([
      { profile_code: "a", tier_threshold: "TIER_2_HIGH", control_overrides: { drift: "REQUIRE_PASS" } },
      { profile_code: "b", tier_threshold: "ALL", control_overrides: { byTier: { HIGH: { drift: "INFORMATIONAL" } } } }
    ]);
    expect(rejection).toMatch(/both set byTier.HIGH.drift/);
  });

  it("no rows means no published profile", () => {
    expect(composePublishedOverrides([]).overrides).toBeNull();
  });
});
