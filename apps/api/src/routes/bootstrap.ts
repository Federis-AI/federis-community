import type { FastifyPluginAsync } from "fastify";
import { AUTO_MODEL_ID } from "@federis/contracts";

import { servesChat } from "../application/smart-model-pairing.js";
import { loginLockout } from "../infrastructure/login-lockout.js";
import { isPostgresPoolTimeout } from "../infrastructure/postgres-pool.js";
import { getApprovedModelIds } from "./model-approval.js";
import { pairModelsForUser } from "./model-pairing.js";
import {
  AccountDeprovisionedError,
  buildRequestUser,
  directoryMembershipOf,
  getConsoleAuthorization,
  requireRoles,
  resolveEffectivePrincipalWithDirectoryUser,
  resolveProvisionedFederisUser,
  UnverifiedTenantError,
  verifyRequestPrincipal,
  type ConsoleRole
} from "./access-control.js";

const localPrincipalForRole = (
  role: ConsoleRole,
  userId: string
) => {
  switch (role) {
    case "platform-admin":
      return { subject: userId, userId, roles: ["PLATFORM_ADMIN"] };
    case "devops":
      return { subject: userId, userId, roles: ["DEVOPS"] };
    case "developer":
      return { subject: userId, userId, roles: ["DEVELOPER"] };
    case "compliance":
      return { subject: userId, userId, roles: ["AUDITOR", "COMPLIANCE"] };
    case "end-user":
      // Was ["AUDITOR"] — that role is also one of toConsoleRole's
      // "compliance" aliases (access-control.ts), so this login silently
      // landed on the Compliance console view instead of the intended
      // simplified end-user one, AND "AUDITOR" isn't in model-builds.ts's
      // roleRequest allow-list, so this persona got a 403 submitting a
      // Model Factory request — the maker step of the maker-checker flow.
      // "END_USER" matches neither toConsoleRole alias set (falls through
      // to the correct "end-user" console role) and is explicitly listed
      // in roleRequest.
      return { subject: userId, userId, roles: ["END_USER"] };
    case "model-validator":
      return { subject: userId, userId, roles: ["MODEL_VALIDATOR"] };
    case "rmcb-admin":
      return { subject: userId, userId, roles: ["RMCB_ADMIN"] };
  }
};

const localTokenForRole = (role: ConsoleRole): string => {
  switch (role) {
    case "platform-admin":
      return "local-token-platform-admin";
    case "devops":
      return "local-token-devops";
    case "developer":
      return "local-token-developer";
    case "compliance":
      return "local-token-compliance";
    case "end-user":
      return "local-token-analyst";
    case "model-validator":
      return "local-token-model-validator";
    case "rmcb-admin":
      return "local-token-rmcb-admin";
  }
};

const buildLocalLoginResponse = (
  role: ConsoleRole,
  userId: string
) => {
  const principal = localPrincipalForRole(role, userId);
  const authorization = getConsoleAuthorization(principal);

  return {
    accessToken: localTokenForRole(role),
    role: authorization.role,
    roles: authorization.roles,
    permissions: authorization.permissions,
    allowedTabs: authorization.allowedTabs,
    userId
  };
};

export const bootstrapRoutes: FastifyPluginAsync = async (app) => {
  app.get("/api/chat/session", async (request, reply) => {
    const userId = request.authPrincipal?.userId;

    if (!userId) {
      return reply.status(401).send({
        productName: "Federis AI",
        error: "Authenticated employee session required."
      });
    }

    const user = resolveProvisionedFederisUser(request);

    if (!user) {
      request.log.warn(
        {
          principalUserId: request.authPrincipal?.userId,
          principalSubject: request.authPrincipal?.subject
        },
        "Federis AI chat session denied because the identity is not provisioned."
      );
      return reply.status(403).send({
        productName: "Federis AI",
        error:
          "Your corporate identity is valid but has not been provisioned for Federis AI."
      });
    }

    const approvedModels = await getApprovedModelIds(app);
    // Embedding, detection and transcription models serve their own
    // endpoints, not chat.
    const nonChatModels = new Set(
      (await app.platform.adminRegistry.getModelCatalog()).models
        .filter((model) => !servesChat(model))
        .map((model) => model.id)
    );

    const models = user.allowedModels.filter((modelId) =>
      approvedModels.has(modelId) && !nonChatModels.has(modelId)
    );

    if (models.length === 0) {
      request.log.warn(
        {
          userId: user.id,
          assignedModels: user.allowedModels,
          approvedModels: [...approvedModels]
        },
        "Federis AI chat session denied because no assigned model is deployable."
      );
      return reply.status(403).send({
        productName: "Federis AI",
        error: "No approved AI model is assigned to your Federis AI profile."
      });
    }

    // "Auto" first when it can pair at least a text model for this user
    // (routes/model-pairing.ts); specific models follow.
    const pairing = await pairModelsForUser(app, user).catch(() => undefined);
    return { user, models: pairing?.answerModel ? [AUTO_MODEL_ID, ...models] : models };
  });

  app.get(
    "/api/bootstrap",
    {
      preHandler: requireRoles(
        ["DEVOPS", "PLATFORM_ADMIN", "AUDITOR"],
        "bootstrap"
      )
    },
    async () => app.platform.bootstrap
  );

  app.get(
    "/api/admin/config",
    {
      preHandler: requireRoles(
        ["DEVOPS", "PLATFORM_ADMIN", "AUDITOR"],
        "admin-config"
      )
    },
    async () => {
      const config = app.config;
      return {
        FEDERIS_API_HOST: config.FEDERIS_API_HOST,
        FEDERIS_API_PORT: config.FEDERIS_API_PORT,
        FEDERIS_DEPLOYMENT_PROFILE: config.FEDERIS_DEPLOYMENT_PROFILE,
        FEDERIS_AUTH_MODE: config.FEDERIS_AUTH_MODE,
        FEDERIS_KEYCLOAK_ISSUER: config.FEDERIS_KEYCLOAK_ISSUER,
        FEDERIS_KEYCLOAK_AUDIENCE: config.FEDERIS_KEYCLOAK_AUDIENCE,
        FEDERIS_KEYCLOAK_JWKS_URL: config.FEDERIS_KEYCLOAK_JWKS_URL,
        FEDERIS_POLICY_ENGINE_MODE: config.FEDERIS_POLICY_ENGINE_MODE,
        FEDERIS_OPA_URL: config.FEDERIS_OPA_URL,
        FEDERIS_OPA_POLICY_PATH: config.FEDERIS_OPA_POLICY_PATH,
        FEDERIS_GUARDRAILS_PROVIDER_MODE: config.FEDERIS_GUARDRAILS_PROVIDER_MODE,
        FEDERIS_GUARDRAILS_ENDPOINT: config.FEDERIS_GUARDRAILS_ENDPOINT,
        FEDERIS_GUARDRAILS_FAIL_CLOSED: config.FEDERIS_GUARDRAILS_FAIL_CLOSED,
        FEDERIS_LLM_OBSERVABILITY_MODE: config.FEDERIS_LLM_OBSERVABILITY_MODE,
        FEDERIS_MLFLOW_URL: config.FEDERIS_MLFLOW_URL,
        FEDERIS_LLM_OBSERVABILITY_ENDPOINT: config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT,
        FEDERIS_INFERENCE_FABRIC_MODE: config.FEDERIS_INFERENCE_FABRIC_MODE,
        FEDERIS_VLLM_RUNTIME_URL: config.FEDERIS_VLLM_RUNTIME_URL,
        FEDERIS_TRITON_RUNTIME_URL: config.FEDERIS_TRITON_RUNTIME_URL,
        FEDERIS_RETRIEVAL_PROVIDER_MODE: config.FEDERIS_RETRIEVAL_PROVIDER_MODE,
        FEDERIS_OPENSEARCH_URL: config.FEDERIS_OPENSEARCH_URL,
        FEDERIS_SOLR_URL: config.FEDERIS_SOLR_URL,
        FEDERIS_QDRANT_URL: config.FEDERIS_QDRANT_URL,
        FEDERIS_MILVUS_URL: config.FEDERIS_MILVUS_URL,
        FEDERIS_AUDIT_VAULT_MODE: config.FEDERIS_AUDIT_VAULT_MODE,
        FEDERIS_AUDIT_ARCHIVE_S3_BUCKET: config.FEDERIS_AUDIT_ARCHIVE_S3_BUCKET,
        FEDERIS_SECRET_PROVIDER_MODE: config.FEDERIS_SECRET_PROVIDER_MODE,
        FEDERIS_WORKLOAD_IDENTITY_MODE: config.FEDERIS_WORKLOAD_IDENTITY_MODE,
        FEDERIS_SERVICE_MTLS_MODE: config.FEDERIS_SERVICE_MTLS_MODE,
        FEDERIS_CONTROL_PLANE_STORE_MODE: config.FEDERIS_CONTROL_PLANE_STORE_MODE,
      };
    }
  );

  app.get("/api/auth/session", async (request, reply) => {
    try {
      const { principal, directoryUser } = await resolveEffectivePrincipalWithDirectoryUser(
        request,
        request.authPrincipal ?? await verifyRequestPrincipal(request)
      );
      request.authPrincipal = principal;
      request.user = buildRequestUser(principal);
      const authorization = getConsoleAuthorization(principal);
      // What the caller belongs to, from their own directory record (the
      // persisted one with its workspace/data-domain grants, else the
      // in-memory directory) — never from the request.
      const membership = directoryMembershipOf(
        directoryUser ?? resolveProvisionedFederisUser(request, principal)
      );

      return {
        userId: principal.userId,
        displayName: principal.displayName,
        subject: principal.subject,
        tenantId: principal.tenantId,
        tenantName: principal.tenantName,
        role: authorization.role,
        roles: authorization.roles,
        permissions: authorization.permissions,
        allowedTabs: authorization.allowedTabs,
        department: membership.department,
        workspaceIds: membership.workspaceIds,
        allowedDataDomains: membership.allowedDataDomains
      };
    } catch (err) {
      if (isPostgresPoolTimeout(err)) throw err;
      request.server.log.warn({ err }, "auth/session rejection");
      if (err instanceof UnverifiedTenantError) {
        return reply.status(403).send({
          productName: "Federis AI",
          errorCode: "FEDERIS-4030",
          message: "Your organization's tenant is not active. Contact your administrator."
        });
      }
      if (err instanceof AccountDeprovisionedError) {
        return reply.status(403).send({
          productName: "Federis AI",
          errorCode: "FEDERIS-4031",
          message: "Your account has been blocked. Contact your administrator."
        });
      }
      return reply.status(401).send({
        productName: "Federis AI",
        error: "Authenticated session required."
      });
    }
  });

  app.post(
    "/api/auth/login",
    async (request, reply) => {
      const body = request.body as Record<string, string> | null;
      const username = body?.username?.trim();
      const password = body?.password?.trim();
      const config = app.config;

      if (
        config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" ||
        config.FEDERIS_AUTH_MODE !== "disabled" ||
        !config.FEDERIS_ALLOW_LOCAL_AUTH_BYPASS
      ) {
        return reply.status(403).send({
          error:
            "Local credential login is disabled. Use the configured identity provider."
        });
      }

      if (!username || !password) {
        return reply.status(400).send({ error: "Username and password are required." });
      }

      const isBankHqDemoAdmin =
        username === "r.mehta" &&
        password === config.FEDERIS_DEMO_ADMIN_PASSWORD;

      const isBankHqDemoDevops =
        username === "a.sharma" &&
        password === config.FEDERIS_DEMO_DEVOPS_PASSWORD;

      const isValidCredential =
        isBankHqDemoAdmin ||
        isBankHqDemoDevops ||
        (username === config.FEDERIS_SUPER_ADMIN_USERNAME &&
          password === config.FEDERIS_SUPER_ADMIN_PASSWORD) ||
        (username === config.FEDERIS_DEMO_ADMIN_USERNAME &&
          password === config.FEDERIS_DEMO_ADMIN_PASSWORD) ||
        (username === config.FEDERIS_DEMO_DEVOPS_USERNAME &&
          password === config.FEDERIS_DEMO_DEVOPS_PASSWORD) ||
        (username === config.FEDERIS_DEMO_DEVELOPER_USERNAME &&
          password === config.FEDERIS_DEMO_DEVELOPER_PASSWORD) ||
        (username === config.FEDERIS_DEMO_ANALYST_USERNAME &&
          password === config.FEDERIS_DEMO_ANALYST_PASSWORD) ||
        (username === config.FEDERIS_DEMO_COMPLIANCE_USERNAME &&
          password === config.FEDERIS_DEMO_COMPLIANCE_PASSWORD) ||
        (username === config.FEDERIS_DEMO_MODEL_VALIDATOR_USERNAME &&
          password === config.FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD) ||
        (username === config.FEDERIS_DEMO_RMCB_ADMIN_USERNAME &&
          password === config.FEDERIS_DEMO_RMCB_ADMIN_PASSWORD);

      if (isValidCredential) {
        loginLockout.recordSuccess(username);
      }

      // Check lockout before attempting credential validation.
      if (!isValidCredential && loginLockout.isLocked(username)) {
        const { remainingMs } = loginLockout.getLockoutInfo(username);
        const remainingMinutes = Math.ceil(remainingMs / 60_000);
        request.server.log.warn(
          { username, remainingMs, event: "SECURITY_ALERT" },
          "Login attempt on locked account"
        );
        return reply.status(429).send({
          error: "account_locked",
          message: `Account locked due to repeated failed attempts. Try again in ${remainingMinutes} minute${remainingMinutes === 1 ? "" : "s"}.`
        });
      }

      if (!isValidCredential) {
        loginLockout.recordFailure(username);
        const info = loginLockout.getLockoutInfo(username);
        request.server.log.warn(
          {
            username,
            failures: info.failures,
            locked: info.locked,
            event: "SECURITY_ALERT"
          },
          "Failed login attempt"
        );
        return reply.status(401).send({ error: "Invalid credentials." });
      }

      // Successful authentication — clear any accumulated failure state.
      loginLockout.recordSuccess(username);

      if (isBankHqDemoAdmin) {
        return buildLocalLoginResponse("platform-admin", "r.mehta");
      }

      if (isBankHqDemoDevops) {
        return buildLocalLoginResponse("devops", "a.sharma");
      }

      if (
        username === config.FEDERIS_SUPER_ADMIN_USERNAME &&
        password === config.FEDERIS_SUPER_ADMIN_PASSWORD
      ) {
        return buildLocalLoginResponse("platform-admin", username);
      }

      if (
        username === config.FEDERIS_DEMO_ADMIN_USERNAME &&
        password === config.FEDERIS_DEMO_ADMIN_PASSWORD
      ) {
        return buildLocalLoginResponse("platform-admin", username);
      }

      if (
        username === config.FEDERIS_DEMO_DEVOPS_USERNAME &&
        password === config.FEDERIS_DEMO_DEVOPS_PASSWORD
      ) {
        return buildLocalLoginResponse("devops", username);
      }

      if (
        username === config.FEDERIS_DEMO_DEVELOPER_USERNAME &&
        password === config.FEDERIS_DEMO_DEVELOPER_PASSWORD
      ) {
        return buildLocalLoginResponse("developer", username);
      }

      if (
        username === config.FEDERIS_DEMO_ANALYST_USERNAME &&
        password === config.FEDERIS_DEMO_ANALYST_PASSWORD
      ) {
        return buildLocalLoginResponse("end-user", username);
      }

      if (
        username === config.FEDERIS_DEMO_MODEL_VALIDATOR_USERNAME &&
        password === config.FEDERIS_DEMO_MODEL_VALIDATOR_PASSWORD
      ) {
        return buildLocalLoginResponse("model-validator", username);
      }

      if (
        username === config.FEDERIS_DEMO_RMCB_ADMIN_USERNAME &&
        password === config.FEDERIS_DEMO_RMCB_ADMIN_PASSWORD
      ) {
        return buildLocalLoginResponse("rmcb-admin", username);
      }

      // FEDERIS_DEMO_COMPLIANCE_USERNAME / PASSWORD
      return buildLocalLoginResponse("compliance", username);
    }
  );
};
