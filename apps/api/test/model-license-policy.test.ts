import { describe, expect, it } from "vitest";
import { licensePolicyFor, strictestLicensePolicy } from "@federis/contracts";

// AGENTS.md: Apache-2.0 / MIT / BSD allowed; AGPL / SSPL only as external
// integrations; everything else needs review.
describe("licensePolicyFor", () => {
  it.each([
    ["apache-2.0", "ALLOWED"],
    ["Apache-2.0", "ALLOWED"],
    ["mit", "ALLOWED"],
    ["bsd-3-clause", "ALLOWED"],
    ["agpl-3.0", "EXTERNAL_ONLY"],
    ["sspl-1.0", "EXTERNAL_ONLY"],
    ["llama3.2", "REVIEW_REQUIRED"],
    ["gemma", "REVIEW_REQUIRED"],
    ["creativeml-openrail-m", "REVIEW_REQUIRED"],
    ["cc-by-nc-4.0", "REVIEW_REQUIRED"],
    ["gpl-3.0", "REVIEW_REQUIRED"],
    [undefined, "REVIEW_REQUIRED"]
  ] as const)("%s -> %s", (license, policy) => {
    expect(licensePolicyFor(license)).toBe(policy);
  });

  it("an engine takes its strictest model's policy", () => {
    expect(strictestLicensePolicy(["apache-2.0", "mit"])).toBe("ALLOWED");
    expect(strictestLicensePolicy(["apache-2.0", "llama3.2"])).toBe("REVIEW_REQUIRED");
    expect(strictestLicensePolicy(["apache-2.0", "agpl-3.0"])).toBe("EXTERNAL_ONLY");
  });
});
