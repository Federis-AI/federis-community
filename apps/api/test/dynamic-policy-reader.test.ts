import { describe, expect, it, vi } from "vitest";

import { PostgresDynamicPolicyReader } from "../src/infrastructure/dynamic-policy-reader.js";
import type { PostgresOpaPolicyRepository } from "../src/infrastructure/opa-policy-repository.js";

const buildRepository = (activeRego: string[]): PostgresOpaPolicyRepository =>
  ({ listActiveRego: vi.fn().mockResolvedValue(activeRego) }) as unknown as PostgresOpaPolicyRepository;

describe("PostgresDynamicPolicyReader", () => {
  it("returns query paths only for federis.custom.* packages", async () => {
    const reader = new PostgresDynamicPolicyReader(
      buildRepository([
        "package federis.custom.retail_hours\n\ndeny_rules contains rule if { true }",
        "package federis.control_plane\n\ndecision := 1",
        "package federis.custom.audit_flag\n\nconstrain_rules contains rule if { true }"
      ])
    );

    const paths = await reader.listActiveDynamicPolicyPaths();
    expect(new Set(paths)).toEqual(new Set(["federis/custom/retail_hours", "federis/custom/audit_flag"]));
  });

  it("returns an empty list when there are no active dynamic policies", async () => {
    const reader = new PostgresDynamicPolicyReader(buildRepository([]));
    expect(await reader.listActiveDynamicPolicyPaths()).toEqual([]);
  });

  it("ignores policies with no package declaration", async () => {
    const reader = new PostgresDynamicPolicyReader(buildRepository(["default allow = false"]));
    expect(await reader.listActiveDynamicPolicyPaths()).toEqual([]);
  });

  it("caches results within the TTL and does not re-query the repository", async () => {
    const repository = buildRepository(["package federis.custom.a\n\ndeny_rules contains rule if { true }"]);
    const reader = new PostgresDynamicPolicyReader(repository, 60_000);

    await reader.listActiveDynamicPolicyPaths();
    await reader.listActiveDynamicPolicyPaths();

    expect(repository.listActiveRego).toHaveBeenCalledTimes(1);
  });

  it("re-queries the repository once the cache TTL has elapsed", async () => {
    const repository = buildRepository(["package federis.custom.a\n\ndeny_rules contains rule if { true }"]);
    const reader = new PostgresDynamicPolicyReader(repository, 0);

    await reader.listActiveDynamicPolicyPaths();
    await reader.listActiveDynamicPolicyPaths();

    expect(repository.listActiveRego).toHaveBeenCalledTimes(2);
  });
});
