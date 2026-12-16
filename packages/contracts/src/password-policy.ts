// Single source of truth for password strength, mirrored on both sides of
// every credential-setting path in the platform:
//   - apps/api/src/infrastructure/keycloak-admin.ts validates with this
//     BEFORE ever calling the Keycloak Admin REST API, as defense in
//     depth — Keycloak's own realm passwordPolicy (see federis-realm*.json,
//     "length(12) and upperCase(1) and lowerCase(1) and digits(1) and
//     specialChars(1) and notUsername and notEmail and passwordHistory(3)")
//     is the real, unconditional enforcement point and can't be bypassed
//     by calling the Admin API directly, but rejecting early here gives a
//     caller a clear structured error instead of a raw Keycloak 400.
//   - deploy/keycloak/themes/federis/login/login-update-password.ftl
//     mirrors these same five rules in client-side JS for its live
//     strength meter, purely as a UX aid — Keycloak's realm policy above
//     is what actually rejects a weak password on that screen, this file
//     is not imported there (a Keycloak theme is static Freemarker/JS,
//     not part of this monorepo's TS build).
//
// Keep the two rule sets (the constants below, and the realm's
// passwordPolicy string) in sync if either changes — nothing enforces
// that automatically.
export const PASSWORD_POLICY = {
  minLength: 12,
  requireUpperCase: true,
  requireLowerCase: true,
  requireDigit: true,
  requireSpecialChar: true
} as const;

export type PasswordPolicyViolation =
  | "TOO_SHORT"
  | "MISSING_UPPERCASE"
  | "MISSING_LOWERCASE"
  | "MISSING_DIGIT"
  | "MISSING_SPECIAL_CHAR"
  | "MATCHES_USERNAME"
  | "MATCHES_EMAIL";

export interface PasswordStrengthResult {
  valid: boolean;
  violations: PasswordPolicyViolation[];
}

const SPECIAL_CHAR_PATTERN = /[^A-Za-z0-9]/u;

// identity fields are optional — a caller validating a password before it
// has a username/email yet (e.g. a "generate one for me" preview) can omit
// them and just get the shape checks.
export const validatePasswordStrength = (
  password: string,
  identity?: { username?: string; email?: string }
): PasswordStrengthResult => {
  const violations: PasswordPolicyViolation[] = [];

  if (password.length < PASSWORD_POLICY.minLength) violations.push("TOO_SHORT");
  if (PASSWORD_POLICY.requireUpperCase && !/[A-Z]/u.test(password)) violations.push("MISSING_UPPERCASE");
  if (PASSWORD_POLICY.requireLowerCase && !/[a-z]/u.test(password)) violations.push("MISSING_LOWERCASE");
  if (PASSWORD_POLICY.requireDigit && !/[0-9]/u.test(password)) violations.push("MISSING_DIGIT");
  if (PASSWORD_POLICY.requireSpecialChar && !SPECIAL_CHAR_PATTERN.test(password)) violations.push("MISSING_SPECIAL_CHAR");

  const normalizedPassword = password.toLowerCase();
  if (identity?.username && normalizedPassword === identity.username.toLowerCase()) {
    violations.push("MATCHES_USERNAME");
  }
  if (identity?.email && normalizedPassword === identity.email.toLowerCase()) {
    violations.push("MATCHES_EMAIL");
  }

  return { valid: violations.length === 0, violations };
};

const VIOLATION_MESSAGES: Record<PasswordPolicyViolation, string> = {
  TOO_SHORT: `Password must be at least ${PASSWORD_POLICY.minLength} characters long.`,
  MISSING_UPPERCASE: "Password must include at least one uppercase letter.",
  MISSING_LOWERCASE: "Password must include at least one lowercase letter.",
  MISSING_DIGIT: "Password must include at least one number.",
  MISSING_SPECIAL_CHAR: "Password must include at least one special character.",
  MATCHES_USERNAME: "Password must not be the same as the username.",
  MATCHES_EMAIL: "Password must not be the same as the email address."
};

export const describePasswordViolations = (violations: PasswordPolicyViolation[]): string[] =>
  violations.map((violation) => VIOLATION_MESSAGES[violation]);
