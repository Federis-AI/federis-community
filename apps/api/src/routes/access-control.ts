import type { AuthPrincipal } from "../domain/ports.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { User } from "@federis/contracts";
import {
  AccountDeprovisionedError,
  getTenantName,
  platformRoleForDirectoryRole,
  provisionAuthenticatedEmployee,
  UnverifiedTenantError
} from "../infrastructure/employee-directory.js";
import { isPostgresPoolTimeout } from "../infrastructure/postgres-pool.js";
import { deployableDefaultEmployeeModel } from "./model-approval.js";

export { AccountDeprovisionedError, UnverifiedTenantError };

export type RequiredRole =
  | "PLATFORM_ADMIN"
  | "DEVOPS"
  | "DEVELOPER"
  | "AUDITOR"
  | "COMPLIANCE"
  | "INCIDENT_MANAGER"
  // 2nd line of defence (RBI MRMF 2026 three-lines-of-defence model): the
  // independent model risk management / validation function — distinct
  // from PLATFORM_ADMIN, which is a general administrative role with no
  // implied independence from the 1st-line model owner/developer.
  | "MODEL_VALIDATOR"
  // The Risk Management Committee of the Board (or its delegate) — the
  // specific authority §12 requires for HIGH/CRITICAL model oversight
  // sign-off, distinct from routine validation (MODEL_VALIDATOR) or
  // general admin approval (PLATFORM_ADMIN).
  | "RMCB_ADMIN";

export type RequestUser = AuthPrincipal & {
  id: string;
  sub: string;
  roles: string[];
  tenantId?: string;
  tenant_id?: string;
  user_role?: string;
  tier?: string;
  metadata?: Record<string, unknown>;
  claims?: Record<string, unknown>;
};

export type ConsoleRole =
  | "devops"
  | "platform-admin"
  | "developer"
  | "end-user"
  | "compliance"
  // Step 6 added these as backend roles (RequiredRole) with real gates
  // (RMCB oversight approval, board governance writes, artifact
  // approval), but there was no console-role/login path for them at all
  // until now — "compliance" can't be reused since its own tab list
  // excludes model-risk-register (see the comment there), which is where
  // the only UI surface for these roles (the RMCB Oversight Queue) lives.
  | "model-validator"
  | "rmcb-admin";

export type ConsoleAuthorization = {
  role: ConsoleRole;
  roles: string[];
  permissions: string[];
  allowedTabs: string[];
};

type LocalDemoProfile = {
  id: string;
  role: string;
};

export const resolveLocalDemoProfileId = (
  users: LocalDemoProfile[],
  role: ConsoleRole
): string | undefined => {
  const rolePatterns: Record<ConsoleRole, RegExp> = {
    "platform-admin": /ADMIN/,
    devops: /COMMANDER|OPERATOR|DEVOPS|OPERATIONS/,
    developer: /DEVELOPER|ENGINEER/,
    compliance: /AUDIT|COMPLIANCE|RISK/,
    "end-user": /ANALYST|EMPLOYEE|END_USER/,
    "model-validator": /VALIDATOR|INTELLIGENCE_REVIEWER/,
    "rmcb-admin": /RMCB|OVERSIGHT_COMMITTEE|BOARD/
  };

  return users.find((user) => rolePatterns[role].test(user.role.toUpperCase()))
    ?.id;
};

const roleAllowedTabs: Record<ConsoleRole, string[]> = {
  devops: [
    "dashboard",
    "ai-assistant",
    "agent-studio-federis",
    "federis-ai",
    "llm-providers",
    "model-catalog",
    // Deploy (and the whole DevOps-facing queue) moved to model-catalog's
    // own "DevOps Deployment & Model Pull" tab — this list is the REAL,
    // server-side source of truth for authSession.allowedTabs (see
    // bootstrap.ts), which canAccessTab in App.tsx checks BEFORE falling
    // back to its own local roleAllowedTabs copy. Removing "model-risk-
    // register" only from the frontend copy (as was done first) had no
    // effect on a real logged-in session at all — this is the one that
    // actually gates a direct URL hit like /model-risk-register.
    "ingestion",
    "sovereignty-hub",
    "incidents",
    "backup-dr",
    "system-status",
    "observability",
    // Analytics (usage, cost, billing & observability, unified) — the
    // DevOps sidebar lists it; without it here a click redirected to the
    // dashboard. GET /api/admin/analytics/* already allows DEVOPS.
    "analytics",
    "siem-integration",
    "anomaly-detection",
    "gitops-workflows",
    "cicd-pipelines",
    "ingestion-scheduler",
    "opa-bundle-sync",
    "cloud-fabric",
    "ai-studio",
    "ciso-readiness"
  ],
  "platform-admin": [
    "dashboard",
    "ai-assistant",
    "agent-studio-federis",
    "federis-ai",
    "llm-providers",
    "agent-studio",
    // "model-catalog",
    "sovereignty-hub",
    "release-management",
    "forensics",
    "access-iam",
    "policies",
    "guardrails",
    "promptops",
    "ingestion",
    "api-keys",
    "audit-ledger",
    "cio-console",
    "audit-integrity",
    "incidents",
    "backup-dr",
    "model-provenance",
    "system-status",
    "tenant-isolation",
    "compliance-controls",
    "policy-lifecycle",
    "siem-integration",
    "spire-identity",
    "observability",
    "embedding-providers",
    "evidence-quality",
    "guardrails-rules",
    "sovereignty-enforcement",
    "anomaly-detection",
    "policy-synthesis",
    "cost-optimization",
    "federated-learning",
    "gitops-workflows",
    "cicd-pipelines",
    "ingestion-scheduler",
    "opa-bundle-sync",
    "department-management",
    "token-usage-analytics",
    "policy-reports",
    "policy-simulation",
    "analytics",
    "exec-ops-report",
    "regulatory-evidence",
    "breach-notification",
    "board-security-dashboard",
    "privileged-access",
    "directory-integration",
    "threat-intelligence",
    "zero-trust-posture",
    "cloud-fabric",
    "ai-studio",
    "gpu-provisioning",
    "environment-management",
    "capacity-planning",
    "change-management",
    "vendor-sla",
    "oncall-runbook",
    "it-roadmap",
    "loan-document-review",
    "opa-debugger",
    "model-risk-register",
    "mrmf-governance",
    "data-lineage",
    "governed-actions",
    "ciso-readiness",
    "settings"
  ],
  developer: ["dashboard", "ai-assistant", "agent-studio-federis", "federis-ai", "agent-studio", "ai-studio", "promptops", "api-keys", "model-risk-register"],
  "end-user": ["dashboard", "ai-assistant", "federis-ai", "sovereignty-hub", "model-risk-register"],
  compliance: [
    "dashboard",
    "ai-assistant",
    "federis-ai",
    "forensics",
    "policies",
    "guardrails",
    "audit-integrity",
    "incidents",
    "tenant-isolation",
    "compliance-controls",
    "policy-lifecycle",
    "evidence-quality",
    "sovereignty-enforcement",
    "anomaly-detection",
    "policy-synthesis",
    "ciso-readiness",
    "mrmf-governance"
  ],
  // Minimal, focused tab lists: validation and committee work happen on
  // MRMF Governance (validation, committee oversight, reports) and the
  // model risk register. The model validator also reviews the audit trail.
  "model-validator": [
    "dashboard",
    "ai-assistant",
    "agent-studio-federis",
    "federis-ai",
    "model-risk-register",
    "mrmf-governance",
    "audit-ledger",
    "forensics",
    "audit-integrity"
  ],
  "rmcb-admin": ["dashboard", "ai-assistant", "agent-studio-federis", "federis-ai", "model-risk-register", "mrmf-governance"]
};

const rolePermissions: Record<ConsoleRole, string[]> = {
  devops: [
    "runtime:read",
    "runtime:operate",
    "ingestion:operate",
    "deployments:read",
    "incidents:manage",
    "observability:read"
  ],
  "platform-admin": ["*"],
  developer: [
    "workflows:write",
    "promptops:write",
    "api-keys:manage-own",
    "models:invoke"
  ],
  "end-user": ["query:run", "evidence:read"],
  compliance: [
    "audit:read",
    "policy:read",
    "guardrails:read",
    "incidents:read",
    "evidence:read"
  ],
  "model-validator": ["evidence:read", "audit:read", "audit:verify", "query:run"],
  "rmcb-admin": ["evidence:read", "audit:read", "query:run"]
};

const normalizeRole = (role: string): string =>
  role.trim().replaceAll("-", "_").toUpperCase();

const requiredRoleAliases: Record<RequiredRole, string[]> = {
  PLATFORM_ADMIN: ["PLATFORM_ADMIN", "POLICY_ADMIN", "ADMIN"],
  DEVOPS: ["DEVOPS", "COMMANDER_OPS", "OPERATOR", "OPERATIONS"],
  DEVELOPER: ["DEVELOPER", "MODEL_DEVELOPER", "ML_ENGINEER"],
  // The model validator also does audit review (read and verify).
  AUDITOR: ["AUDITOR", "AUDIT_OFFICER", "INTELLIGENCE_REVIEWER", "MODEL_VALIDATOR"],
  COMPLIANCE: ["COMPLIANCE", "AUDIT_OFFICER", "RISK"],
  INCIDENT_MANAGER: ["INCIDENT_MANAGER", "COMMANDER_OPS", "OPERATOR"],
  // INTELLIGENCE_REVIEWER is the identity provider's and directory's name
  // for the model validator.
  MODEL_VALIDATOR: ["MODEL_VALIDATOR", "INDEPENDENT_VALIDATOR", "RISK_VALIDATOR", "INTELLIGENCE_REVIEWER"],
  // RMCB_MEMBER was this role's name before it became RMCB admin; existing
  // assignments (identity provider, directory) keep working under it.
  RMCB_ADMIN: ["RMCB_ADMIN", "RMCB_MEMBER", "RMCB", "OVERSIGHT_COMMITTEE"]
};

/** Every platform role name a policy may name (an approval authority, a handoff handler). */
export const REQUIRED_ROLES = Object.keys(requiredRoleAliases) as RequiredRole[];

/**
 * Identity-provider role names that are Federis roles. The Federis directory
 * is the authority for these (resolveEffectivePrincipal never unions them in
 * from a token), and role sync (keycloak-admin.ts) keeps exactly one of them
 * on a Keycloak user.
 */
export const FEDERIS_ROLE_NAMES: ReadonlySet<string> = new Set([
  "PLATFORM_ADMIN",
  "POLICY_ADMIN",
  "ADMIN",
  "DEVOPS",
  "COMMANDER_OPS",
  "OPERATOR",
  "OPERATIONS",
  "DEVELOPER",
  "MODEL_DEVELOPER",
  "ML_ENGINEER",
  "AUDITOR",
  "AUDIT_OFFICER",
  "INTELLIGENCE_REVIEWER",
  "COMPLIANCE",
  "RISK",
  "ANALYST_L2",
  "ANALYST",
  "END_USER",
  "MODEL_VALIDATOR",
  "INDEPENDENT_VALIDATOR",
  "RISK_VALIDATOR",
  "RMCB_ADMIN",
  "RMCB_MEMBER",
  "RMCB",
  "OVERSIGHT_COMMITTEE"
]);

/**
 * Which role an alias stands for. A name that is a role in its own right is
 * never an alias (AUDITOR lists MODEL_VALIDATOR, which stays a role). An alias
 * several roles list belongs to the first that lists it, except where the identity provider's own meaning is
 * another (INTELLIGENCE_REVIEWER is the model validator).
 */
const ALIAS_HOME_OVERRIDES: Readonly<Record<string, RequiredRole>> = { INTELLIGENCE_REVIEWER: "MODEL_VALIDATOR" };

const aliasHome: Readonly<Record<string, RequiredRole>> = (() => {
  const home: Record<string, RequiredRole> = {};
  for (const role of REQUIRED_ROLES) {
    for (const alias of requiredRoleAliases[role]) {
      if (alias !== role && !REQUIRED_ROLES.includes(alias as RequiredRole) && !(alias in home)) home[alias] = role;
    }
  }
  return { ...home, ...ALIAS_HOME_OVERRIDES };
})();

/**
 * One entry per role the platform knows, for choosing who something is for:
 * every Federis role name that is not another role's alias (so the user-tier
 * roles stay, ADMIN and RMCB_MEMBER do not), sorted.
 */
export const CANONICAL_ROLES: readonly string[] = [...FEDERIS_ROLE_NAMES].filter((name) => !(name in aliasHome)).sort();

/** Alias name to the role it stands for, for every alias the platform knows. */
export const roleAliases = (): Record<string, string> => ({ ...aliasHome });

/** The listed role a name stands for (any case or dash style); undefined for a name the platform does not know. */
export const canonicalRoleOf = (name: string): string | undefined => {
  const normalized = normalizeRole(name);
  if (CANONICAL_ROLES.includes(normalized)) return normalized;
  return aliasHome[normalized];
};

/** Role names stored before a rename (e.g. on approval steps), read as their current role. */
const LEGACY_ROLE_NAMES: Readonly<Record<string, RequiredRole>> = { RMCB_MEMBER: "RMCB_ADMIN" };

const hasRequiredRole = (
  normalizedRoles: Set<string>,
  allowedRoles: readonly RequiredRole[]
): boolean =>
  allowedRoles.some((role) =>
    requiredRoleAliases[role].some((alias) => normalizedRoles.has(alias))
  );

/** Whether any of the given role names (any case or dash style) is, or aliases, one of `allowedRoles`. */
export const holdsRequiredRole = (
  roles: readonly string[],
  allowedRoles: readonly RequiredRole[]
): boolean => hasRequiredRole(new Set(roles.map(normalizeRole)), allowedRoles);

/**
 * Whether `roles` satisfy a role named in stored data (e.g. an approval
 * step's required role), with the same aliases. An unknown name is never
 * held, so a mistyped stored role fails closed.
 */
export const holdsNamedRole = (roles: readonly string[], roleName: string): boolean => {
  const role = LEGACY_ROLE_NAMES[roleName] ?? roleName;
  return Object.prototype.hasOwnProperty.call(requiredRoleAliases, role) && holdsRequiredRole(roles, [role as RequiredRole]);
};

/**
 * The role a caller acted in on a route open to several: the first of the
 * route's roles (in its order) the caller holds — what an audit record
 * names, rather than assuming one. Call after requireRoles.
 */
export const actingRole = <R extends RequiredRole>(request: FastifyRequest, roles: readonly R[]): R => {
  const held = new Set((request.authPrincipal?.roles ?? []).map(normalizeRole));
  return roles.find((role) => requiredRoleAliases[role].some((alias) => held.has(alias))) ?? roles[0]!;
};

const toConsoleRole = (roles: string[]): ConsoleRole => {
  const normalizedRoles = new Set(roles.map(normalizeRole));

  if (
    normalizedRoles.has("PLATFORM_ADMIN") ||
    normalizedRoles.has("POLICY_ADMIN") ||
    normalizedRoles.has("ADMIN")
  ) {
    return "platform-admin";
  }
  if (
    normalizedRoles.has("DEVOPS") ||
    normalizedRoles.has("COMMANDER_OPS") ||
    normalizedRoles.has("OPERATOR") ||
    normalizedRoles.has("OPERATIONS")
  ) {
    return "devops";
  }
  if (
    normalizedRoles.has("DEVELOPER") ||
    normalizedRoles.has("MODEL_DEVELOPER") ||
    normalizedRoles.has("ML_ENGINEER")
  ) {
    return "developer";
  }
  if (
    normalizedRoles.has("COMPLIANCE") ||
    normalizedRoles.has("AUDIT_OFFICER") ||
    normalizedRoles.has("AUDITOR") ||
    normalizedRoles.has("RISK")
  ) {
    return "compliance";
  }
  // Step 6 added MODEL_VALIDATOR/RMCB_ADMIN as RequiredRole values with
  // real gates, but this function was never updated to recognize them —
  // buildLocalLoginResponse (bootstrap.ts) re-derives the console role
  // through here, so without these branches every login as either
  // persona silently fell through to "end-user" regardless of the
  // ConsoleRole originally requested.
  if (
    normalizedRoles.has("MODEL_VALIDATOR") ||
    normalizedRoles.has("INDEPENDENT_VALIDATOR") ||
    normalizedRoles.has("RISK_VALIDATOR") ||
    normalizedRoles.has("INTELLIGENCE_REVIEWER")
  ) {
    return "model-validator";
  }
  if (
    normalizedRoles.has("RMCB_ADMIN") ||
    normalizedRoles.has("RMCB_MEMBER") ||
    normalizedRoles.has("RMCB") ||
    normalizedRoles.has("OVERSIGHT_COMMITTEE")
  ) {
    return "rmcb-admin";
  }
  return "end-user";
};

export const getConsoleAuthorization = (principal: AuthPrincipal): ConsoleAuthorization => {
  const role = toConsoleRole(principal.roles);
  return {
    role,
    roles: principal.roles,
    permissions: rolePermissions[role],
    allowedTabs: roleAllowedTabs[role]
  };
};

const candidateIdentityValues = (
  principal: AuthPrincipal
): string[] => {
  const claims = principal.claims ?? {};
  const values = [
    principal.userId,
    principal.subject,
    claims.preferred_username,
    claims.email,
    claims.name,
    claims.given_name,
    claims.upn
  ];

  return [...new Set(values.filter((value): value is string =>
    typeof value === "string" && value.trim().length > 0
  ).map((value) => value.trim()))];
};

const withConfiguredDefaultModel = (
  request: FastifyRequest,
  user: User
): User => {
  const defaultModelId = request.server.config.FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID;
  if (!defaultModelId || user.allowedModels.includes(defaultModelId)) {
    return user;
  }

  return {
    ...user,
    allowedModels: [...user.allowedModels, defaultModelId]
  };
};

export const resolveProvisionedFederisUser = (
  request: FastifyRequest,
  principal: AuthPrincipal | undefined = request.authPrincipal
): User | undefined => {
  if (!principal) return undefined;

  const users = request.server.platform.queryService.listUsers();
  const candidateValues = candidateIdentityValues(principal);
  const candidateValuesLower = new Set(candidateValues.map((value) => value.toLowerCase()));

  // ID match must be checked across the ENTIRE list before displayName is
  // ever considered, not combined into one linear scan — display names are
  // not unique (e.g. two employees named "Anish" from a shared given_name
  // claim), so a wrong-but-earlier displayName hit must never shadow the
  // correct, later id match for the actual authenticated principal. This
  // was found live: a real user's chat requests were being silently
  // resolved to an unrelated stale test account that merely shared a
  // first name, because that account sorted earlier by user_id.
  const idMatchUser = users.find((user) => candidateValuesLower.has(user.id.toLowerCase()));
  if (idMatchUser) return withConfiguredDefaultModel(request, idMatchUser);

  const displayNameMatchUser = users.find((user) =>
    candidateValuesLower.has(user.displayName.toLowerCase())
  );
  if (displayNameMatchUser) return withConfiguredDefaultModel(request, displayNameMatchUser);

  const usernamePrefixUser = users.find((user) =>
    candidateValues.some((value) => user.id.toLowerCase().startsWith(`${value.toLowerCase()}-`))
  );
  if (usernamePrefixUser) {
    return withConfiguredDefaultModel(request, usernamePrefixUser);
  }

  // A role must never select another person's profile in a secured deployment.
  // This compatibility mapping exists only for explicitly enabled local demos.
  if (!isLocalAuthBypassAllowed(request)) return undefined;

  const role = getConsoleAuthorization(principal).role;
  if (role === "end-user") return undefined;

  const roleMatchedUserId = resolveLocalDemoProfileId(users, role);
  const roleMatchedUser = roleMatchedUserId
    ? request.server.platform.queryService.getUser(roleMatchedUserId)
    : undefined;
  return roleMatchedUser
    ? withConfiguredDefaultModel(request, roleMatchedUser)
    : undefined;
};

/**
 * Merge the persisted Federis directory assignment into the verified identity.
 *
 * Microsoft/Keycloak proves who the caller is, but the Federis directory is
 * the authoritative source for the role assigned by a platform administrator.
 * Keeping this in one resolver prevents individual routes from accidentally
 * using the token's default Analyst role after an admin changes the account.
 */
export const resolveEffectivePrincipal = async (
  request: FastifyRequest,
  principal: AuthPrincipal
): Promise<AuthPrincipal> =>
  (await resolveEffectivePrincipalWithDirectoryUser(request, principal)).principal;

/**
 * resolveEffectivePrincipal plus the directory user it was resolved from
 * (the persisted directory row merged with its workspace/data-domain
 * grants), for callers that also need what the caller belongs to.
 * `directoryUser` is absent when no persisted directory is in use.
 */
export const resolveEffectivePrincipalWithDirectoryUser = async (
  request: FastifyRequest,
  principal: AuthPrincipal
): Promise<{ principal: AuthPrincipal; directoryUser?: User }> => {
  if (
    !request.server.pg ||
    request.server.config.FEDERIS_BOOTSTRAP_DATA_MODE !== "external"
  ) {
    return { principal };
  }

  // A catalog that can't be read only means no PUBLIC models to start with.
  const publicModelIds = await (async () => {
    try {
      const catalog = await request.server.platform.adminRegistry.getModelCatalog();
      return catalog.models.filter((m) => m.status === "APPROVED" && m.accessScope === "PUBLIC").map((m) => m.id);
    } catch {
      return [] as string[];
    }
  })();
  const directoryUser = await provisionAuthenticatedEmployee(
    request.server.pg.pool,
    principal,
    await deployableDefaultEmployeeModel(request.server),
    isLocalAuthBypassAllowed(request),
    publicModelIds
  );

  // The verified identity proves who the caller is. The persisted Federis
  // directory assignment is the authority for what that identity may do.
  // Never union token roles with the directory role: a stale/default
  // Keycloak role must not elevate an analyst after an admin changes the
  // Federis assignment.
  const federisRoleAliases = FEDERIS_ROLE_NAMES;
  const identityProviderRoles = principal.roles.filter(
    (role) => !federisRoleAliases.has(normalizeRole(role))
  );
  const directoryRole = platformRoleForDirectoryRole(directoryUser.role);

  // The employee's actually-assigned tenant (directoryUser.tenantId) is
  // authoritative here, not the raw JWT claim — they match after a
  // successful validateTenantOrThrow, but this stays correct even under
  // the local-demo bypass path where that validation is skipped. This
  // must override principal.tenantId too, not just the display name: every
  // tenant-isolation check downstream (document sources, ingestion queue,
  // departments) reads request.user.tenantId, which is derived from
  // principal.tenantId. Leaving the raw JWT claim in place here let a
  // stale/shared tenant_id claim (e.g. a JWT re-used across a tenant
  // reassignment, or a realm without a properly scoped mapper) silently
  // bucket unrelated tenants' callers together and leak cross-tenant data.
  const tenantId = directoryUser.tenantId ?? principal.tenantId;
  const tenantName = directoryUser.tenantId
    ? await getTenantName(request.server.pg.pool, directoryUser.tenantId)
    : undefined;

  return {
    principal: {
      ...principal,
      userId: directoryUser.id,
      displayName: directoryUser.displayName,
      ...(tenantId ? { tenantId } : {}),
      tenantName,
      roles: [...new Set([...identityProviderRoles, directoryRole])]
    },
    directoryUser
  };
};

/**
 * Where a directory user belongs: department, granted workspaces and data
 * domains, with empty values when the user (or the field) is absent.
 */
export const directoryMembershipOf = (
  user: User | undefined
): { department: string; workspaceIds: string[]; allowedDataDomains: string[] } => ({
  department: user?.department ?? "",
  workspaceIds: [...(user?.workspaceIds ?? [])],
  allowedDataDomains: [...(user?.allowedDataDomains ?? [])]
});

export const isLocalAuthBypassAllowed = (request: FastifyRequest): boolean =>
  request.server.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo" &&
  request.server.config.FEDERIS_AUTH_MODE === "disabled" &&
  request.server.config.FEDERIS_ALLOW_LOCAL_AUTH_BYPASS;

const getAuthorizationHeader = (request: FastifyRequest): string | undefined =>
  Array.isArray(request.headers.authorization)
    ? request.headers.authorization[0]
    : request.headers.authorization;

export const verifyRequestPrincipal = async (
  request: FastifyRequest
): Promise<AuthPrincipal> => {
  const authHeader = getAuthorizationHeader(request);
  if (
    authHeader &&
    authHeader.startsWith("Bearer local-token-") &&
    isLocalAuthBypassAllowed(request)
  ) {
    const rolePart = authHeader.replace("Bearer local-token-", "");
    const users = request.server.platform.queryService.listUsers();
    if (rolePart === "platform-admin") {
      const userId =
        resolveLocalDemoProfileId(users, "platform-admin") ?? "admin";
      return {
        subject: userId,
        userId,
        roles: ["PLATFORM_ADMIN"]
      };
    }
    if (rolePart === "devops") {
      const userId = resolveLocalDemoProfileId(users, "devops") ?? "devops";
      return {
        subject: userId,
        userId,
        roles: ["DEVOPS"]
      };
    }
    if (rolePart === "developer") {
      const userId =
        resolveLocalDemoProfileId(users, "developer") ?? "developer";
      return {
        subject: userId,
        userId,
        roles: ["DEVELOPER"]
      };
    }
    if (rolePart === "analyst") {
      const userId =
        resolveLocalDemoProfileId(users, "end-user") ?? "analyst";
      return {
        subject: userId,
        userId,
        // Was ["AUDITOR"] — that's also a "compliance" alias in
        // toConsoleRole below, so this token resolved to the Compliance
        // console view instead of the intended end-user one, and AUDITOR
        // isn't in model-builds.ts's write allow-list, so this persona
        // 403'd submitting a Model Factory request (the maker-checker
        // flow's maker step). See bootstrap.ts's matching login-response
        // fix for the same root cause.
        roles: ["END_USER"]
      };
    }
    if (rolePart === "compliance") {
      const userId =
        resolveLocalDemoProfileId(users, "compliance") ?? "compliance";
      return {
        subject: userId,
        userId,
        roles: ["AUDITOR", "COMPLIANCE"]
      };
    }
    if (rolePart === "model-validator") {
      // No dedicated demo profile exists for this role yet (it's new —
      // see RequiredRole above) — resolveLocalDemoProfileId's role param is
      // the closed ConsoleRole union, which doesn't have a MODEL_VALIDATOR
      // variant, so a fixed literal id is used instead of a lookup.
      return {
        subject: "model-validator",
        userId: "model-validator",
        roles: ["MODEL_VALIDATOR"]
      };
    }
    if (rolePart === "rmcb-admin") {
      return {
        subject: "rmcb-admin",
        userId: "rmcb-admin",
        roles: ["RMCB_ADMIN"]
      };
    }
  }

  if (isLocalAuthBypassAllowed(request)) {
    return {
      subject: "local-demo-operator",
      userId: "local-demo-operator",
      roles: ["PLATFORM_ADMIN", "DEVOPS", "DEVELOPER", "AUDITOR", "COMPLIANCE"]
    };
  }

  if (request.server.config.FEDERIS_AUTH_MODE !== "keycloak") {
    throw new Error(
      "Authentication is not configured for this Federis AI surface."
    );
  }

  return await request.server.platform.authVerifier.verifyAuthorizationHeader(
    getAuthorizationHeader(request)
  );
};

export const buildRequestUser = (principal: AuthPrincipal): RequestUser => {
  const roles = principal.roles.map((role) =>
    role.toLowerCase().replaceAll("_", "-")
  );
  const tenantId =
    principal.tenantId ??
    (typeof principal.claims?.tenant_id === "string"
      ? principal.claims.tenant_id
      : undefined);

  return {
    ...principal,
    id: principal.userId,
    sub: principal.subject,
    roles,
    ...(tenantId ? { tenantId, tenant_id: tenantId } : {}),
    user_role: roles[0]
  };
};

export const requireAuthenticated =
  (surfaceName: string) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const principal =
        request.authPrincipal ??
        await resolveEffectivePrincipal(request, await verifyRequestPrincipal(request));
      request.authPrincipal = principal;
      request.user = buildRequestUser(principal);
    } catch (err) {
      if (isPostgresPoolTimeout(err)) throw err;
      request.server.platform.metricsRegistry.incrementCounter(
        "auth_rejections_total"
      );
      request.server.log.warn({ err, url: request.url }, "auth rejection");
      return reply.status(401).send({
        productName: "Federis AI",
        error: `Valid Keycloak bearer token required for Federis AI ${surfaceName} access.`
      });
    }
  };

// The roles each requireRoles() gate admits, so route-capabilities.ts can
// tell a signed-in person which actions they may take (the console shows
// only those) from the same gates the routes enforce.
const roleGates = new WeakMap<object, readonly RequiredRole[]>();

/** The roles a requireRoles() gate admits, or undefined for any other handler. */
export const roleGateOf = (handler: unknown): readonly RequiredRole[] | undefined =>
  typeof handler === "function" ? roleGates.get(handler) : undefined;

export const requireRoles = (allowedRoles: RequiredRole[], surfaceName: string) => {
  const gate = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    try {
      const principal =
        request.authPrincipal ??
        await resolveEffectivePrincipal(request, await verifyRequestPrincipal(request));
      const normalizedRoles = new Set(principal.roles.map(normalizeRole));
      const allowed = hasRequiredRole(normalizedRoles, allowedRoles);
      request.authPrincipal = principal;
      request.user = buildRequestUser(principal);

      if (!allowed) {
        return reply.status(403).send({
          productName: "Federis AI",
          error: `Authenticated subject is not authorized for this Federis AI ${surfaceName} surface.`
        });
      }
    } catch (error) {
      if (isPostgresPoolTimeout(error)) throw error;
      request.server.platform.metricsRegistry.incrementCounter(
        "auth_rejections_total"
      );
      return reply.status(401).send({
        productName: "Federis AI",
        error: `Valid Keycloak bearer token required for Federis AI ${surfaceName} access.`
      });
    }
  };
  roleGates.set(gate, allowedRoles);
  return gate;
};
