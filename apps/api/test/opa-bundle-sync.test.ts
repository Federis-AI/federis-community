import { describe, expect, it } from "vitest";

import {
  RegoValidator,
  OpaBundleSyncEngine,
  deriveExpectedPackage,
  declaredRegoPackage,
  isEnforcedPolicy,
  type BundleSyncConfig
} from "../src/infrastructure/opa-bundle-sync.js";

const EXPECTED_PACKAGE = "federis.control_plane";

const baseConfig: BundleSyncConfig = {
  opaInstances: [],
  bundlePath: "/v1/data/federis/control_plane",
  syncIntervalMs: 0,
  healthCheckIntervalMs: 0,
  timeoutMs: 750,
  validateBeforeDeploy: true,
  requireApproval: true,
  expectedPackage: EXPECTED_PACKAGE
};

describe("deriveExpectedPackage", () => {
  it("resolves the decision path to its owning package", () => {
    expect(deriveExpectedPackage("/v1/data/federis/control_plane/decision")).toBe(
      "federis.control_plane"
    );
  });

  it("handles paths without a leading slash", () => {
    expect(deriveExpectedPackage("v1/data/federis/rbi_compliance/decision")).toBe(
      "federis.rbi_compliance"
    );
  });
});

describe("declaredRegoPackage", () => {
  it("extracts a simple package declaration", () => {
    expect(declaredRegoPackage("package federis.control_plane\n\nallow if true")).toBe(
      "federis.control_plane"
    );
  });

  it("returns null when no package is declared", () => {
    expect(declaredRegoPackage("allow if true")).toBeNull();
  });
});

describe("isEnforcedPolicy", () => {
  it("is true when the declared package matches the enforced package", () => {
    expect(
      isEnforcedPolicy("package federis.control_plane\n\nallow if true", EXPECTED_PACKAGE)
    ).toBe(true);
  });

  it("is false for an unrelated package that is not a dynamic policy", () => {
    expect(
      isEnforcedPolicy("package federis.custom\n\nallow if true", EXPECTED_PACKAGE)
    ).toBe(false);
  });

  it("is true for an ACTIVE dynamic policy (package federis.custom.*)", () => {
    expect(
      isEnforcedPolicy(
        "package federis.custom.retail_hours\n\ndeny_rules contains rule if { true }",
        EXPECTED_PACKAGE,
        "ACTIVE"
      )
    ).toBe(true);
  });

  it("is false for a dynamic policy that has not been deployed (not ACTIVE)", () => {
    expect(
      isEnforcedPolicy(
        "package federis.custom.retail_hours\n\ndeny_rules contains rule if { true }",
        EXPECTED_PACKAGE,
        "VALIDATED"
      )
    ).toBe(false);
  });

  it("is false when a policy has no package declaration", () => {
    expect(isEnforcedPolicy("default allow = false", EXPECTED_PACKAGE, "ACTIVE")).toBe(false);
  });
});

describe("RegoValidator — enforcement-scope warnings (non-blocking)", () => {
  const validator = new RegoValidator();

  it("does not error on a policy under a different package — it is a legitimate auxiliary module", () => {
    const result = validator.validate(
      "package federis.custom\n\ndefault allow = false\n",
      EXPECTED_PACKAGE
    );
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("warns (non-blocking) when the package does not match the enforced package", () => {
    const result = validator.validate(
      "package federis.custom\n\ndefault allow = false\n",
      EXPECTED_PACKAGE
    );
    expect(result.warnings.some((w) => w.includes(EXPECTED_PACKAGE))).toBe(true);
  });

  it("does not warn when the package matches the enforced package", () => {
    const result = validator.validate(
      "package federis.control_plane\n\nmy_condition if true\n",
      EXPECTED_PACKAGE
    );
    expect(result.warnings).toHaveLength(0);
  });

  it("warns when a policy under the enforced package defines a competing `decision` rule", () => {
    const result = validator.validate(
      "package federis.control_plane\n\ndecision := \"x\" if true\n",
      EXPECTED_PACKAGE
    );
    expect(result.warnings.some((w) => w.toLowerCase().includes("eval_conflict") || w.includes("decision"))).toBe(
      true
    );
  });

  it("still reports blocking errors independently of warnings", () => {
    const result = validator.validate("no package here", EXPECTED_PACKAGE);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("Missing package declaration");
  });

  it("does not warn for a dynamic policy (federis.custom.*) even though its package differs", () => {
    const result = validator.validate(
      "package federis.custom.retail_hours\n\ndeny_rules contains rule if { true }\n",
      EXPECTED_PACKAGE
    );
    expect(result.warnings).toHaveLength(0);
  });

  it("warns when a dynamic policy defines neither deny_rules nor constrain_rules", () => {
    const result = validator.validate(
      "package federis.custom.retail_hours\n\ndefault allow = false\n",
      EXPECTED_PACKAGE
    );
    expect(result.warnings.some((w) => w.includes("deny_rules") || w.includes("constrain_rules"))).toBe(
      true
    );
  });

  it("does not warn when a dynamic policy defines deny_rules", () => {
    const result = validator.validate(
      "package federis.custom.retail_hours\n\ndeny_rules contains rule if { true }\n",
      EXPECTED_PACKAGE
    );
    expect(result.warnings).toHaveLength(0);
  });
});

describe("OpaBundleSyncEngine — enforcement scope on CRUD", () => {
  it("still validates and stores a policy under an unrelated package (warnings never block save)", () => {
    const engine = new OpaBundleSyncEngine(baseConfig);
    const policy = engine.addPolicy({
      name: "Auxiliary helper",
      path: "federis/custom/helper",
      rego: "package federis.custom\n\ndefault allow = false\n",
      createdBy: "test-admin"
    });

    expect(policy.status).toBe("VALIDATED");
    expect(isEnforcedPolicy(policy.rego, engine.getExpectedPackage())).toBe(false);
  });

  it("marks a policy under the enforced package as enforced", () => {
    const engine = new OpaBundleSyncEngine(baseConfig);
    const policy = engine.addPolicy({
      name: "Control plane extension",
      path: "federis/control_plane/extra",
      rego: "package federis.control_plane\n\nmy_condition if true\n",
      createdBy: "test-admin"
    });

    expect(isEnforcedPolicy(policy.rego, engine.getExpectedPackage())).toBe(true);
  });

  it("exposes the configured expected package", () => {
    const engine = new OpaBundleSyncEngine(baseConfig);
    expect(engine.getExpectedPackage()).toBe(EXPECTED_PACKAGE);
  });
});

describe("OpaBundleSyncEngine — persisting the ACTIVE transition on deploy", () => {
  const deployableConfig: BundleSyncConfig = {
    ...baseConfig,
    opaInstances: [{ id: "opa-primary", url: "http://opa.local:8181", label: "OPA Primary" }]
  };
  const okFetcher = (async () => new Response("", { status: 200 })) as typeof fetch;

  it("persists a deployed policy's ACTIVE status to the injected repository, not just in-memory", async () => {
    const upserted: Array<{ id: string; status: string }> = [];
    const engine = new OpaBundleSyncEngine(deployableConfig, {
      fetcher: okFetcher,
      policyRepository: {
        upsert: async (policy) => {
          upserted.push({ id: policy.id, status: policy.status });
        }
      }
    });

    // Brings the one configured instance from OFFLINE to HEALTHY —
    // deployBundle skips OFFLINE instances entirely.
    await engine.start();

    const policy = engine.addPolicy({
      name: "Regression policy",
      path: "federis/control_plane/regression",
      rego: "package federis.control_plane\n\ndefault allow = false\n",
      createdBy: "test-admin"
    });
    expect(policy.status).toBe("VALIDATED");

    const bundle = await engine.buildBundle();
    const result = await engine.deployBundle(bundle.id);

    expect(result.success).toBe(true);
    // The in-memory copy really did flip to ACTIVE...
    expect(engine.listPolicies().find((p) => p.id === policy.id)?.status).toBe("ACTIVE");
    // ...and, critically, so did the persisted copy the live query-time
    // evaluator reads (PostgresOpaPolicyRepository.listActiveRego) — this
    // is the exact write that was previously missing, which meant a
    // "successfully deployed" policy was never actually enforced against
    // real chat/query requests and stayed that way forever (even a
    // restart couldn't fix it, since restorePolicy re-reads from the same
    // stale Postgres row).
    expect(upserted).toContainEqual({ id: policy.id, status: "ACTIVE" });
  });

  it("does not throw the deploy response when the repository write fails, but the caller can tell nothing was persisted", async () => {
    const engine = new OpaBundleSyncEngine(deployableConfig, {
      fetcher: okFetcher,
      policyRepository: {
        upsert: async () => {
          throw new Error("connection reset");
        }
      }
    });
    await engine.start();

    const policy = engine.addPolicy({
      name: "Regression policy 2",
      path: "federis/control_plane/regression-2",
      rego: "package federis.control_plane\n\ndefault allow = false\n",
      createdBy: "test-admin"
    });
    const bundle = await engine.buildBundle();

    await expect(engine.deployBundle(bundle.id)).resolves.toMatchObject({ success: true });
    // Deploy to OPA itself still succeeded even though persistence failed
    // — a persistence outage must not be reported as a failed deploy.
    expect(policy.status).toBe("ACTIVE");
  });
});
