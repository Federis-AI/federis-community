import { describe, expect, it } from "vitest";
import { describePasswordViolations, PASSWORD_POLICY, validatePasswordStrength } from "@federis/contracts";

describe("validatePasswordStrength", () => {
  it("rejects a short, all-lowercase password with every violation it actually has", () => {
    const result = validatePasswordStrength("weakpass");
    expect(result.valid).toBe(false);
    expect(result.violations).toEqual(
      expect.arrayContaining(["TOO_SHORT", "MISSING_UPPERCASE", "MISSING_DIGIT", "MISSING_SPECIAL_CHAR"])
    );
    expect(result.violations).not.toContain("MISSING_LOWERCASE");
  });

  it("accepts a password meeting every rule", () => {
    const result = validatePasswordStrength("Tr0ub4dor&Zebra!");
    expect(result).toEqual({ valid: true, violations: [] });
  });

  it(`rejects a password one character short of the ${PASSWORD_POLICY.minLength}-character minimum`, () => {
    // 11 chars, otherwise satisfies every other rule
    const result = validatePasswordStrength("Ab1!Ab1!Ab1".slice(0, PASSWORD_POLICY.minLength - 1));
    expect(result.valid).toBe(false);
    expect(result.violations).toContain("TOO_SHORT");
  });

  it("rejects a password that is exactly the account's username", () => {
    const result = validatePasswordStrength("RajeshSharma1!", { username: "RajeshSharma1!" });
    expect(result.valid).toBe(false);
    expect(result.violations).toContain("MATCHES_USERNAME");
  });

  it("rejects a password that is exactly the account's email, case-insensitively", () => {
    const result = validatePasswordStrength("Analyst@Bank.Com", { email: "analyst@bank.com" });
    expect(result.valid).toBe(false);
    expect(result.violations).toContain("MATCHES_EMAIL");
  });

  it("does not flag username/email reuse when the password merely contains them as a substring", () => {
    // Only an exact match is rejected here — Keycloak's own notUsername/
    // notEmail realm policy directives are the actual (substring-aware)
    // enforcement point; this check is a fast, cheap pre-filter for the
    // obvious case, not a full reimplementation of Keycloak's rule.
    const result = validatePasswordStrength("RajeshSharma1!Extra", { username: "RajeshSharma1!" });
    expect(result.violations).not.toContain("MATCHES_USERNAME");
  });

  it("describePasswordViolations returns one human-readable message per violation, in order", () => {
    const { violations } = validatePasswordStrength("short");
    const messages = describePasswordViolations(violations);
    expect(messages).toHaveLength(violations.length);
    expect(messages.every((message) => typeof message === "string" && message.length > 0)).toBe(true);
  });
});
