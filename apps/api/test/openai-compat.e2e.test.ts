import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AuditLogResponseSchema, OperationsResponseSchema, QueryResponseSchema } from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { ApprovedModelUpsertInput } from "../src/infrastructure/admin-registry.js";

describe("Federis AI OpenAI-compatible endpoints", () => {
  let app: ReturnType<typeof createApp>;
  let stateDirs: string[] = [];

  beforeEach(() => {
    stateDirs = [];
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    for (const stateDir of stateDirs) {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  const buildStateConfig = () => {
    const stateDir = mkdtempSync(join(tmpdir(), "federis-openai-"));
    stateDirs.push(stateDir);

    return {
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
      FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json"),
      FEDERIS_ADMIN_INGESTION_JOBS_PATH: join(stateDir, "ingestion-jobs.json"),
      FEDERIS_ADMIN_DOCUMENT_SOURCES_PATH: join(
        stateDir,
        "document-sources.json"
      ),
      FEDERIS_ADMIN_CUSTOM_DOCUMENT_TYPES_PATH: join(
        stateDir,
        "custom-document-types.json"
      ),
      FEDERIS_ADMIN_INTEGRATIONS_PATH: join(stateDir, "integrations.json"),
      FEDERIS_ADMIN_AI_FACTORY_STACK_PATH: join(
        stateDir,
        "ai-factory-stack.json"
      ),
      FEDERIS_ADMIN_BACKUP_TARGETS_PATH: join(stateDir, "backup-targets.json"),
      FEDERIS_ADMIN_DR_DRILLS_PATH: join(stateDir, "dr-drills.json"),
      FEDERIS_ADMIN_SLO_STATUS_PATH: join(stateDir, "slo-status.json"),
      FEDERIS_ADMIN_OPERATIONS_PATH: join(stateDir, "operations.json"),
      FEDERIS_ADMIN_API_KEY_CREDENTIALS_PATH: join(
        stateDir,
        "api-key-credentials.json"
      )
    };
  };

  it("lists approved models via /v1/models", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/models"
    });
    const body = response.json() as {
      object: string;
      data: Array<{ id: string; object: string; owned_by: string; federis?: { kind: string } }>;
    };

    expect(response.statusCode).toBe(200);
    expect(body.object).toBe("list");
    expect(body.data.some((model) => model.id === "federis-secure-mini")).toBe(
      true
    );
    expect(body.data.every((model) => model.object === "model")).toBe(true);
    // Each entry says whether it's a deployed model or a router ("auto").
    expect(body.data.find((model) => model.id === "federis-secure-mini")?.federis?.kind).toBe("model");
    expect(body.data.filter((model) => model.federis?.kind === "router").every((model) => model.id === "auto")).toBe(true);
  });

  it("returns a chat.completion response via /v1/chat/completions", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [
          {
            role: "system",
            content: "Stay grounded to provided enterprise evidence."
          },
          {
            role: "user",
            content:
              "Summarize drone activity in the western corridor and recommend next step."
          }
        ]
      }
    });
    const body = response.json() as {
      id: string;
      object: string;
      model: string;
      choices: Array<{
        message: { role: string; content: string };
        finish_reason: string;
      }>;
    };

    expect(response.statusCode).toBe(200);
    expect(body.id.startsWith("chatcmpl_req_")).toBe(true);
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe("federis-secure-mini");
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0]?.message.role).toBe("assistant");
    expect(typeof body.choices[0]?.message.content).toBe("string");
    expect(body.choices[0]?.finish_reason).toMatch(/stop|content_filter/);
  });

  it("gives API clients the chat pipeline's conversation handling: prior messages as history, last user message as the turn", async () => {
    const calls: Array<{ task?: string; question: string; history?: Array<{ role: string; content: string }> }> = [];
    await app.ready();
    const queryService = app.platform.queryService as unknown as { inferenceProvider: unknown };
    Object.assign(queryService, {
      inferenceProvider: {
        generate: async (input: { task?: string; question: string; history?: Array<{ role: string; content: string }>; requestedModel: string; retrieval: { citations: unknown[] } }) => {
          calls.push(input);
          return {
            provider: "recording-provider",
            model: input.requestedModel,
            answer:
              input.task === "instruction"
                ? '{"route":"GENERAL_KNOWLEDGE","requires_grounding":false,"is_follow_up":true,"standalone_query":"how kubernetes schedules pods","language":"en","romanized":false}'
                : "The scheduler assigns pods to nodes.",
            confidence: 0.9,
            citations: input.retrieval.citations,
            notes: [],
            latencyMs: 1,
            degraded: false
          };
        }
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [
          { role: "system", content: "Answer briefly." },
          { role: "user", content: "What is Kubernetes?" },
          { role: "assistant", content: "A container orchestrator." },
          { role: "user", content: "and how does it schedule pods?" }
        ]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(calls[0]?.task).toBe("instruction");
    const answer = calls.find((call) => !call.task || call.task === "answer")!;
    expect(answer.question).toBe("[client instructions]\nAnswer briefly.\n\n[user] and how does it schedule pods?");
    expect(answer.history).toEqual([
      { role: "user", content: "What is Kubernetes?" },
      { role: "assistant", content: "A container orchestrator." }
    ]);
  });

  it("runs a public-web search for live-data questions, like chat, and answers from it as evidence", async () => {
    const searches: string[] = [];
    await app.close();
    app = createApp({
      config: { FEDERIS_CONTROL_PLANE_STORE_MODE: "file", FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true" },
      chatPublicWebSearchProvider: {
        id: "test-search",
        enabled: true,
        searchPublicWeb: async ({ query }: { query: string }) => {
          searches.push(query);
          return {
            results: [{ title: "Delhi weather", url: "https://weather.example/delhi", excerpt: "Delhi: 31°C, sunny.", score: 0.9 }]
          };
        }
      }
    });
    await app.ready();
    const calls: Array<{ task?: string; retrieval: { citations: Array<{ documentId: string }> } }> = [];
    Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
      inferenceProvider: {
        generate: async (input: { task?: string; requestedModel: string; retrieval: { citations: Array<{ documentId: string }> } }) => {
          calls.push(input);
          return {
            provider: "recording-provider",
            model: input.requestedModel,
            answer:
              input.task === "instruction"
                ? '{"route":"WEB_SEARCH","requires_grounding":true,"is_follow_up":false,"standalone_query":"weather in Delhi today","language":"en","romanized":false}'
                : "Delhi is 31°C and sunny.",
            confidence: 0.9,
            citations: input.retrieval.citations,
            notes: [],
            latencyMs: 1,
            degraded: false
          };
        }
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [{ role: "user", content: "What's the weather in Delhi right now?" }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(searches).toEqual(["weather in Delhi today"]);
    expect(response.headers["x-federis-intent-route"]).toBe("WEB_SEARCH");
    expect(response.headers["x-federis-web-search"]).toBe("1");
    const answer = calls.find((call) => !call.task || call.task === "answer")!;
    expect(answer.retrieval.citations.some((c) => c.documentId.startsWith("web_"))).toBe(true);
  });

  it("never sends a SECRET-classified request's text to the search engine", async () => {
    const searches: string[] = [];
    await app.close();
    app = createApp({
      config: { FEDERIS_CONTROL_PLANE_STORE_MODE: "file", FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true" },
      chatPublicWebSearchProvider: {
        id: "test-search",
        enabled: true,
        searchPublicWeb: async ({ query }: { query: string }) => {
          searches.push(query);
          return { results: [] };
        }
      }
    });
    await app.ready();
    Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
      inferenceProvider: {
        generate: async (input: { task?: string; requestedModel: string; retrieval: { citations: unknown[] } }) => ({
          provider: "recording-provider",
          model: input.requestedModel,
          answer:
            input.task === "instruction"
              ? '{"route":"WEB_SEARCH","requires_grounding":true,"is_follow_up":false,"standalone_query":"latest news"}'
              : "ok",
          confidence: 0.9,
          citations: input.retrieval.citations,
          notes: [],
          latencyMs: 1,
          degraded: false
        })
      }
    });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "x-federis-classification": "SECRET" },
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [{ role: "user", content: "latest news about our merger project?" }]
      }
    });

    expect(response.statusCode).toBe(200);
    expect(searches).toEqual([]);
  });

  it("rejects a messages list with no user message", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [{ role: "system", content: "You are a helpful assistant." }]
      }
    });
    expect(response.statusCode).toBe(400);
  });

  it("withholds customer-facing output without an approved release", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        "x-federis-release-mode": "CUSTOMER_FACING"
      },
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [{ role: "user", content: "Prepare a customer release summary." }]
      }
    });
    const body = response.json() as {
      choices: Array<{ message: { content: string }; finish_reason: string }>;
    };

    expect(response.statusCode).toBe(200);
    expect(body.choices[0]?.finish_reason).toBe("content_filter");
    expect(body.choices[0]?.message.content).toMatch(/human release approval/i);
  });

  it("rejects malformed governance headers", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "x-federis-routing-mode": "RANDOM" },
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [{ role: "user", content: "Summarize current activity." }]
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid_governance_header");
  });

  it("asks an unauthenticated request without a named user to authenticate", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "federis-secure-mini",
        messages: [
          {
            role: "user",
            content: "Summarize current activity."
          }
        ]
      }
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: {
        message: "Authenticate with a Federis API key (Authorization: Bearer <key>) or a Federis session.",
        type: "authentication_error",
        param: null,
        code: "authentication_required"
      }
    });
  });

  it("accepts Federis-issued OpenAI-style bearer API keys for models and chat", async () => {
    await app.close();
    app = createApp({ config: buildStateConfig() });

    const applicationResponse = await app.inject({
      method: "POST",
      url: "/api/admin/applications",
      payload: {
        actorId: "policy_admin",
        reason: "Register OpenAI-compatible client integration.",
        name: "OpenAI Compatible Client",
        owner: "Mission Apps",
        environment: "sandbox",
        monthlyLimit: 10
      }
    });
    const applicationBody = OperationsResponseSchema.parse(
      applicationResponse.json()
    );
    const applicationId = applicationBody.operations.applications[0]?.id;

    const keyResponse = await app.inject({
      method: "POST",
      url: "/api/admin/api-keys",
      payload: {
        actorId: "policy_admin",
        reason: "Issue a key for OpenAI-compatible launch validation.",
        label: "OpenAI Compatibility Key",
        applicationId,
        owner: "Mission Apps",
        monthlyLimit: 10,
        scopes: ["query:run", "model:invoke"],
        actingUserId: "analyst_l2_india"
      }
    });
    const keyBody = OperationsResponseSchema.parse(keyResponse.json());
    const rawKey = keyBody.issuedCredential?.rawKey;

    expect(rawKey).toMatch(/^federis_platform_/);

    const modelsResponse = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: {
        authorization: `Bearer ${rawKey}`
      }
    });
    expect(modelsResponse.statusCode).toBe(200);

    const chatResponse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        authorization: `Bearer ${rawKey}`
      },
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [
          {
            role: "user",
            content: "Summarize drone activity in the western corridor."
          }
        ]
      }
    });
    const chatBody = chatResponse.json() as {
      object: string;
      choices: Array<{ message: { role: string; content: string } }>;
    };

    expect(chatResponse.statusCode).toBe(200);
    expect(chatBody.object).toBe("chat.completion");
    expect(chatBody.choices[0]?.message.role).toBe("assistant");
  });

  // Regression: FEDERIS_BOOTSTRAP_DATA_MODE=external — every real
  // deployment; "demo" bootstrap data only exists for local-demo — leaves
  // app.platform.bootstrap.users permanently empty (see platform.ts). This
  // route used to look users up there directly instead of in the live,
  // Postgres-backed userDirectory /api/query and /api/chat/* already use
  // (populated via userDirectory.replaceAll(...) from the real employee
  // directory), so it rejected every real user as "unknown" in production
  // regardless of which valid, Keycloak-registered user id was supplied.
  it("resolves a real user from the live directory even when bootstrap.users is empty (external mode)", async () => {
    await app.close();
    app = createApp({ config: buildStateConfig() });

    // Simulates what app.ts's boot-time employee-directory load does in
    // production (FEDERIS_BOOTSTRAP_DATA_MODE=external): replaceAll swaps
    // the directory to ONLY this user — nothing from the static bootstrap
    // array survives — the same shape the real employee-directory load
    // produces. This id deliberately isn't one of the static demo
    // bootstrap users, so resolving it can only succeed via the live
    // userDirectory the fix reads, never via the old, always-checked-first
    // bootstrap.users array.
    app.platform.userDirectory.replaceAll([
      {
        id: "live-directory-user",
        displayName: "Live Directory User",
        role: "ANALYST_L2",
        tenantId: "tenant_federis_internal",
        organizationId: "org_default",
        workspaceIds: ["ws_default"],
        allowedDataDomains: ["domain_default"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Retail Banking",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini"],
        verificationStatus: "VERIFIED"
      }
    ]);

    const keyResponse = await app.inject({
      method: "POST",
      url: "/api/admin/api-keys",
      payload: {
        actorId: "policy_admin",
        reason: "Issue a key for the external-mode user-resolution regression test.",
        label: "External Mode Key",
        applicationId: "external-mode-client",
        owner: "Mission Apps",
        monthlyLimit: 10,
        scopes: ["query:run", "model:invoke"],
        actingUserId: "live-directory-user"
      }
    });
    const keyBody = OperationsResponseSchema.parse(keyResponse.json());
    const rawKey = keyBody.issuedCredential?.rawKey;

    const chatResponse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}` },
      payload: {
        model: "federis-secure-mini",
        messages: [{ role: "user", content: "Who is the finance minister of India?" }]
      }
    });

    expect(chatResponse.statusCode).toBe(200);
    const chatBody = chatResponse.json() as { object: string };
    expect(chatBody.object).toBe("chat.completion");
  });

  // FEDERIS_OPENAI_COMPAT_DEFAULT_USER_ID: a request authenticated with ANY
  // platform API key can omit `user`/X-Federis-User-Id entirely — the key
  // itself is already the access-control gate; this just supplies the real
  // user id every answer still needs for RBAC/audit, so a public-facing
  // demo/integration doesn't need to know or pass one per call.
  it("resolves the user from FEDERIS_OPENAI_COMPAT_DEFAULT_USER_ID when an API key omits one entirely", async () => {
    await app.close();
    app = createApp({
      config: {
        ...buildStateConfig(),
        FEDERIS_OPENAI_COMPAT_DEFAULT_USER_ID: "analyst_l2_india"
      }
    });

    const keyResponse = await app.inject({
      method: "POST",
      url: "/api/admin/api-keys",
      payload: {
        actorId: "policy_admin",
        reason: "Issue a key for the default-user-id regression test.",
        label: "No-User Public Demo Key",
        applicationId: "public-demo-client",
        owner: "Mission Apps",
        monthlyLimit: 10,
        scopes: ["query:run", "model:invoke"]
      }
    });
    const keyBody = OperationsResponseSchema.parse(keyResponse.json());
    const rawKey = keyBody.issuedCredential?.rawKey;

    const chatResponse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}` },
      // Deliberately no "user" field and no X-Federis-User-Id header.
      payload: {
        model: "federis-secure-mini",
        messages: [{ role: "user", content: "Who is the finance minister of India?" }]
      }
    });

    expect(chatResponse.statusCode).toBe(200);
    const chatBody = chatResponse.json() as { object: string };
    expect(chatBody.object).toBe("chat.completion");
  });

  // A key's own bound actingUserId (set at creation) is the real fix for
  // "public API, no user id, any admin key" — it ties identity to the
  // credential itself rather than one global fallback shared by every key,
  // so only a key actually bound to a since-removed user breaks if that
  // user is deleted, not every integration on the platform.
  it("resolves the user from the key's own bound actingUserId, taking priority over the global default", async () => {
    await app.close();
    app = createApp({
      config: {
        ...buildStateConfig(),
        // Deliberately different from the key's actingUserId below, to
        // prove the key-bound identity wins over the global fallback.
        FEDERIS_OPENAI_COMPAT_DEFAULT_USER_ID: "analyst_l2_india"
      }
    });

    app.platform.userDirectory.replaceAll([
      {
        id: "bound-demo-user",
        displayName: "Bound Demo User",
        role: "ANALYST_L2",
        tenantId: "tenant_federis_internal",
        organizationId: "org_default",
        workspaceIds: ["ws_default"],
        allowedDataDomains: ["domain_default"],
        region: "IN",
        assignedRegions: ["IN"],
        department: "Retail Banking",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini"],
        verificationStatus: "VERIFIED"
      }
    ]);

    const keyResponse = await app.inject({
      method: "POST",
      url: "/api/admin/api-keys",
      payload: {
        actorId: "policy_admin",
        reason: "Issue a key bound to a specific acting user.",
        label: "Bound-User Public Demo Key",
        applicationId: "bound-user-demo-client",
        owner: "Mission Apps",
        monthlyLimit: 10,
        scopes: ["query:run", "model:invoke"],
        actingUserId: "bound-demo-user"
      }
    });
    const keyBody = OperationsResponseSchema.parse(keyResponse.json());
    const rawKey = keyBody.issuedCredential?.rawKey;
    expect(keyBody.operations.apiKeys[0]?.actingUserId).toBe("bound-demo-user");

    const chatResponse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}` },
      payload: {
        model: "federis-secure-mini",
        messages: [{ role: "user", content: "Who is the finance minister of India?" }]
      }
    });

    expect(chatResponse.statusCode).toBe(200);
    const chatBody = chatResponse.json() as { object: string };
    expect(chatBody.object).toBe("chat.completion");
  });

  it("refuses an API key bound to no user when no default is configured", async () => {
    await app.close();
    app = createApp({ config: buildStateConfig() });

    const keyResponse = await app.inject({
      method: "POST",
      url: "/api/admin/api-keys",
      payload: {
        actorId: "policy_admin",
        reason: "Issue a key for the no-default regression test.",
        label: "No Default Key",
        applicationId: "no-default-client",
        owner: "Mission Apps",
        monthlyLimit: 10,
        scopes: ["query:run", "model:invoke"]
      }
    });
    const keyBody = OperationsResponseSchema.parse(keyResponse.json());
    const rawKey = keyBody.issuedCredential?.rawKey;

    const chatResponse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}` },
      payload: {
        model: "federis-secure-mini",
        messages: [{ role: "user", content: "Who is the finance minister of India?" }]
      }
    });

    expect(chatResponse.statusCode).toBe(403);
    const errorBody = chatResponse.json() as { error: { code: string; type: string } };
    expect(errorBody.error).toMatchObject({ code: "api_key_not_bound", type: "permission_error" });
  });

  it("returns OpenAI-style SSE chunks for streaming chat completions", async () => {
    const streamResponse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        stream: true,
        messages: [
          {
            role: "user",
            content: "Summarize current activity."
          }
        ]
      }
    });

    expect(streamResponse.statusCode).toBe(200);
    expect(streamResponse.headers["content-type"]).toContain(
      "text/event-stream"
    );
    expect(streamResponse.body).toContain("chat.completion.chunk");
    expect(streamResponse.body).toContain("data: [DONE]");
  });

  it("returns deterministic embeddings through /v1/embeddings", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/embeddings",
      payload: {
        model: "federis-embedding-local",
        user: "analyst_l2_india",
        input: ["secure AI control plane", "sovereign audit trace"]
      }
    });
    const body = response.json() as {
      object: string;
      data: Array<{ embedding: number[]; index: number }>;
      usage: { prompt_tokens: number; total_tokens: number };
    };

    expect(response.statusCode).toBe(200);
    expect(body.object).toBe("list");
    expect(body.data).toHaveLength(2);
    expect(body.data[0]?.embedding).toHaveLength(384);
    expect(body.usage.total_tokens).toBeGreaterThan(0);

    const auditResponse = await app.inject({
      method: "GET",
      url: "/api/audit?userId=analyst_l2_india"
    });
    const auditBody = AuditLogResponseSchema.parse(auditResponse.json());
    const embeddingEvent = auditBody.events.find(
      (event) =>
        event.type === "inference_executed" &&
        event.detail.route === "/v1/embeddings"
    );

    expect(embeddingEvent).toBeDefined();
    expect(embeddingEvent?.detail.model).toBe("federis-embedding-local");
    expect(embeddingEvent?.detail.inputCount).toBe(2);
    expect(embeddingEvent?.detail.vectorDimensions).toBe(384);
  });

  it("returns OpenAI-shaped errors for invalid payloads", async () => {

    const invalidResponse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "",
        messages: []
      }
    });
    const body = invalidResponse.json() as {
      error: { type: string; code: string; param: string };
    };

    expect(invalidResponse.statusCode).toBe(400);
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBe("invalid_request");

    const invalidHeaderResponse = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: {
        "x-federis-target-region": "moon"
      },
      payload: {
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [
          {
            role: "user",
            content: "Summarize current activity."
          }
        ]
      }
    });
    const invalidHeaderBody = invalidHeaderResponse.json() as {
      error: { code: string; param: string };
    };

    expect(invalidHeaderResponse.statusCode).toBe(400);
    expect(invalidHeaderBody.error.code).toBe("invalid_header");
    expect(invalidHeaderBody.error.param).toBe("x-federis-target-region");
  });

  describe("API key identity", () => {
    const directoryUser = (id: string, clearance: "SECRET" | "TOP_SECRET") => ({
      id,
      displayName: id,
      role: "ANALYST_L2" as const,
      tenantId: "tenant_federis_internal",
      organizationId: "org_default",
      workspaceIds: ["ws_default"],
      allowedDataDomains: ["domain_default"],
      region: "IN" as const,
      assignedRegions: ["IN" as const],
      department: "Retail Banking",
      clearance,
      allowedModels: ["federis-secure-mini"],
      verificationStatus: "VERIFIED" as const
    });

    const issueKey = async (actingUserId?: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/admin/api-keys",
        payload: {
          actorId: "policy_admin",
          reason: "Issue a key for the API key identity tests.",
          label: "Identity Key",
          applicationId: "identity-client",
          owner: "Mission Apps",
          monthlyLimit: 10,
          scopes: ["query:run", "model:invoke"],
          ...(actingUserId ? { actingUserId } : {})
        }
      });
      return response;
    };

    beforeEach(async () => {
      await app.close();
      app = createApp({ config: buildStateConfig() });
      app.platform.userDirectory.replaceAll([directoryUser("bound-user", "SECRET"), directoryUser("privileged-user", "TOP_SECRET")]);
    });

    it("acts as the key's bound user; `user` and x-federis-user-id only tag the end user", async () => {
      const rawKey = OperationsResponseSchema.parse((await issueKey("bound-user")).json()).issuedCredential?.rawKey;

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${rawKey}`, "x-federis-user-id": "privileged-user" },
        payload: {
          model: "federis-secure-mini",
          user: "privileged-user",
          messages: [{ role: "user", content: "Who is the finance minister of India?" }]
        }
      });

      expect(response.statusCode).toBe(200);
      const keyEvents = app.platform.auditVault.listAll().filter((event) => event.type === "api_key_authenticated");
      expect(keyEvents.at(-1)).toMatchObject({ actorUserId: "bound-user", detail: { endUser: "privileged-user" } });
      expect(app.platform.auditVault.listAll().some((event) => event.actorUserId === "privileged-user")).toBe(false);
    });

    it("lists only the bound user's models, with what each takes and produces", async () => {
      const catalog = await app.platform.adminRegistry.getModelCatalog();
      const allModels = catalog.models.map((model) => model.id);
      // A vLLM vision model: reads images, answers in text.
      await app.platform.adminRegistry.upsertModel({
        ...(catalog.models.find((model) => model.id === "federis-secure-mini") as unknown as ApprovedModelUpsertInput),
        runtimeTarget: "vllm",
        endpointUrl: "http://vlm.internal/v1",
        inputModalities: ["text", "image"],
        outputModalities: ["text", "image"]
      });
      const rawKey = OperationsResponseSchema.parse((await issueKey("bound-user")).json()).issuedCredential?.rawKey;

      const response = await app.inject({ method: "GET", url: "/v1/models", headers: { authorization: `Bearer ${rawKey}` } });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { data: Array<{ id: string; architecture: { input_modalities: string[]; output_modalities: string[] } }> };
      expect(allModels.length).toBeGreaterThan(1);
      expect(body.data.map((model) => model.id).filter((id) => id !== "auto")).toEqual(["federis-secure-mini"]);
      expect(body.data.find((model) => model.id === "federis-secure-mini")!.architecture).toEqual({ input_modalities: ["text", "image"], output_modalities: ["text"] });
    });

    it("rebinds a key to another user and refuses a user that doesn't exist", async () => {
      const created = OperationsResponseSchema.parse((await issueKey("bound-user")).json());
      const keyId = created.operations.apiKeys[0]!.id;

      const unknown = await app.inject({
        method: "PATCH",
        url: `/api/admin/api-keys/${keyId}`,
        payload: { action: "set_acting_user", actingUserId: "nobody", actorId: "policy_admin", reason: "Rebind to a missing user." }
      });
      expect(unknown.statusCode).toBe(400);
      expect((await issueKey("nobody")).statusCode).toBe(400);

      const rebound = await app.inject({
        method: "PATCH",
        url: `/api/admin/api-keys/${keyId}`,
        payload: { action: "set_acting_user", actingUserId: "privileged-user", actorId: "policy_admin", reason: "Rebind the integration key." }
      });
      expect(rebound.statusCode).toBe(200);
      expect(OperationsResponseSchema.parse(rebound.json()).operations.apiKeys.find((key) => key.id === keyId)?.actingUserId).toBe("privileged-user");

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers: { authorization: `Bearer ${created.issuedCredential?.rawKey}` },
        payload: { model: "federis-secure-mini", messages: [{ role: "user", content: "Who is the finance minister of India?" }] }
      });
      expect(response.statusCode).toBe(200);
      const keyEvents = app.platform.auditVault.listAll().filter((event) => event.type === "api_key_authenticated");
      expect(keyEvents.at(-1)?.actorUserId).toBe("privileged-user");
    });
  });

  it("answers a body over the request limit with an OpenAI-shaped 413", async () => {
    await app.close();
    app = createApp({ config: { ...buildStateConfig(), FEDERIS_OPENAI_COMPAT_MAX_REQUEST_BYTES: 1_048_576 } });

    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({
        model: "federis-secure-mini",
        user: "analyst_l2_india",
        messages: [{ role: "user", content: "x".repeat(1_200_000) }]
      })
    });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({
      error: { type: "invalid_request_error", code: "request_too_large", message: expect.stringContaining("1 MB") }
    });
  });

  it("answers malformed JSON with an OpenAI-shaped 400", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { "content-type": "application/json" },
      payload: "{not json"
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { type: "invalid_request_error", code: "invalid_json" } });
  });

  describe("streaming and sampling", () => {
    const sseEvents = (body: string) =>
      body
        .split("\n\n")
        .map((line) => line.replace(/^data: /, "").trim())
        .filter((line) => line && line !== "[DONE]")
        .map((line) => JSON.parse(line) as { choices?: Array<{ delta: { content?: string }; finish_reason: string | null }>; usage?: unknown; federis?: unknown; error?: unknown });

    const fakeResponse = (finalAnswer: string, finalStatus = "ANSWERED") =>
      ({
        requestId: "req_stream",
        traceId: "trace_stream",
        finalAnswer,
        finalStatus,
        trace: { inference: { usage: { promptTokens: 12, completionTokens: 4, totalTokens: 16 } } }
      }) as never;

    it("relays tokens as the model writes them, then usage when asked", async () => {
      await app.ready();
      vi.spyOn(app.platform.queryService, "executeStream").mockImplementation(async function* () {
        yield { type: "token", token: "Hello" };
        yield { type: "token", token: " world" };
        yield { type: "done", response: fakeResponse("Hello world") };
      });
      vi.spyOn(QueryResponseSchema, "parse").mockImplementation((value: unknown) => value as never);

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: {
          model: "federis-secure-mini",
          user: "analyst_l2_india",
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: "Say hello to the world." }]
        }
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(response.body.trimEnd().endsWith("data: [DONE]")).toBe(true);
      const events = sseEvents(response.body);
      const contents = events.flatMap((event) => event.choices?.map((choice) => choice.delta.content).filter(Boolean) ?? []);
      expect(contents).toEqual(["Hello", " world"]);
      expect(events.find((event) => event.choices?.[0]?.finish_reason)).toMatchObject({
        choices: [{ finish_reason: "stop" }],
        federis: { requestId: "req_stream", traceId: "trace_stream" }
      });
      expect(events.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } });
    });

    it("ends with the governed answer, marked as a replacement, when governance changed what was streamed", async () => {
      await app.ready();
      vi.spyOn(app.platform.queryService, "executeStream").mockImplementation(async function* () {
        yield { type: "token", token: "The card number is 4111 1111 1111 1111" };
        yield { type: "done", response: fakeResponse("The card number is [REDACTED].") };
      });
      vi.spyOn(QueryResponseSchema, "parse").mockImplementation((value: unknown) => value as never);

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "federis-secure-mini", user: "analyst_l2_india", stream: true, messages: [{ role: "user", content: "What's the card number?" }] }
      });

      const events = sseEvents(response.body);
      const contents = events.flatMap((event) => event.choices?.map((choice) => choice.delta.content).filter(Boolean) ?? []);
      expect(contents.at(-1)).toContain("replaced the text above after governance review");
      expect(contents.at(-1)).toContain("The card number is [REDACTED].");
      expect(events.find((event) => event.choices?.[0]?.finish_reason)?.choices?.[0]?.finish_reason).toBe("content_filter");
    });

    it("sends only the governed answer when streaming is configured buffered", async () => {
      await app.close();
      app = createApp({ config: { ...buildStateConfig(), FEDERIS_OPENAI_COMPAT_STREAM_MODE: "buffered" } });
      await app.ready();
      const executeStream = vi.spyOn(app.platform.queryService, "executeStream");

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "federis-secure-mini", user: "analyst_l2_india", stream: true, messages: [{ role: "user", content: "Summarize current activity." }] }
      });

      expect(response.statusCode).toBe(200);
      expect(executeStream).not.toHaveBeenCalled();
      expect(response.body).toContain("data: [DONE]");
    });

    it("passes temperature, top_p, stop and max_tokens to the answering model", async () => {
      await app.ready();
      const calls: Array<{ task?: string; sampling?: unknown }> = [];
      Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
        inferenceProvider: {
          generate: async (input: { task?: string; sampling?: unknown; requestedModel: string; retrieval: { citations: unknown[] } }) => {
            calls.push(input);
            return {
              provider: "recording-provider",
              model: input.requestedModel,
              answer: input.task === "instruction" ? '{"route":"GENERAL_KNOWLEDGE","requires_grounding":false}' : "Done.",
              confidence: 0.9,
              citations: input.retrieval.citations,
              notes: [],
              latencyMs: 1,
              degraded: false
            };
          }
        }
      });

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: {
          model: "federis-secure-mini",
          user: "analyst_l2_india",
          temperature: 0.7,
          top_p: 0.9,
          stop: "END",
          max_completion_tokens: 50,
          messages: [{ role: "user", content: "Write one sentence about rivers." }]
        }
      });

      expect(response.statusCode).toBe(200);
      const answer = calls.find((call) => !call.task || call.task === "answer")!;
      expect(answer.sampling).toEqual({ temperature: 0.7, topP: 0.9, stop: ["END"], maxTokens: 50 });
      expect(calls.filter((call) => call.task === "instruction").every((call) => call.sampling === undefined)).toBe(true);
    });

    it("refuses n greater than 1 instead of ignoring it", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "federis-secure-mini", user: "analyst_l2_india", n: 2, messages: [{ role: "user", content: "Two answers please." }] }
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "unsupported_parameter", param: "n" } });
    });
  });

  describe("tool calling", () => {
    const tools = [{ type: "function", function: { name: "get_balance", description: "Account balance", parameters: { type: "object", properties: { account: { type: "string" } } } } }];
    type Captured = { task?: string; toolConversation?: { messages: Array<{ role: string; content: unknown }>; tools: unknown[] } };

    const stubModel = (reply: (input: Captured) => { answer: string; toolCalls?: unknown[] }) => {
      const calls: Captured[] = [];
      Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
        inferenceProvider: {
          generate: async (input: Captured & { requestedModel: string; retrieval: { citations: unknown[] } }) => {
            calls.push(input);
            const { answer, toolCalls } = reply(input);
            return {
              provider: "recording-provider",
              model: input.requestedModel,
              answer,
              ...(toolCalls ? { toolCalls } : {}),
              confidence: 0.9,
              citations: [],
              notes: [],
              latencyMs: 1,
              degraded: false,
              usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25, source: "provider" }
            };
          }
        }
      });
      return calls;
    };
    const balanceCall = { id: "call_1", type: "function", function: { name: "get_balance", arguments: '{"account":"42"}' } };

    it("returns the model's tool calls in OpenAI's shape", async () => {
      await app.ready();
      const calls = stubModel(() => ({ answer: "", toolCalls: [balanceCall] }));

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "federis-secure-mini", user: "analyst_l2_india", tools, tool_choice: "auto", messages: [{ role: "user", content: "What's the balance of account 42?" }] }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        object: "chat.completion",
        choices: [{ message: { role: "assistant", content: null, tool_calls: [balanceCall] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }
      });
      const toolCallsMade = calls.filter((call) => call.task === "tools");
      expect(toolCallsMade).toHaveLength(1);
      expect(toolCallsMade[0]).toMatchObject({ task: "tools", toolConversation: { tools, messages: [{ role: "user", content: "What's the balance of account 42?" }] } });
      const toolTurnEvents = app.platform.auditVault.listAll().filter((event) => event.type === "inference_executed" && (event.detail as { toolTurn?: boolean }).toolTurn);
      expect(toolTurnEvents.at(-1)?.detail).toMatchObject({ tools: ["get_balance"], toolCalls: ["get_balance"] });
    });

    it("meters a tool turn's usage apart from its governance pass's reservation", async () => {
      await app.ready();
      stubModel(() => ({ answer: "", toolCalls: [balanceCall] }));
      const governor = (app.platform.queryService as unknown as { tokenBudgetGovernor: { reserve: (input: { requestId: string }) => unknown } }).tokenBudgetGovernor;
      const reserve = vi.spyOn(governor, "reserve");

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "federis-secure-mini", user: "analyst_l2_india", tools, tool_choice: "auto", messages: [{ role: "user", content: "What's the balance of account 42?" }] }
      });

      expect(response.statusCode).toBe(200);
      // The reservations table keys on request_id: one reservation per id.
      const ids = reserve.mock.calls.map(([input]) => input.requestId);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      expect(ids[1]).toBe(`${ids[0]}:tool-turn`);
    });

    it("continues after the caller's tool results and answers in text", async () => {
      await app.ready();
      const calls = stubModel(() => ({ answer: "Account 42 holds 1,200 INR." }));

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: {
          model: "federis-secure-mini",
          user: "analyst_l2_india",
          tools,
          messages: [
            { role: "user", content: "What's the balance of account 42?" },
            { role: "assistant", content: null, tool_calls: [balanceCall] },
            { role: "tool", tool_call_id: "call_1", content: "1,200 INR" }
          ]
        }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().choices[0]).toMatchObject({ message: { content: "Account 42 holds 1,200 INR." }, finish_reason: "stop" });
      expect(calls.find((call) => call.task === "tools")!.toolConversation!.messages.at(-1)).toMatchObject({ role: "tool", content: "1,200 INR" });
    });

    it("governs a long tool result in full, in chunks, and sends it on unchanged", async () => {
      await app.ready();
      const calls = stubModel(() => ({ answer: "Summarized." }));
      const execute = vi.spyOn(app.platform.queryService, "execute");
      const longResult = Array.from({ length: 1500 }, (_, i) => `row${i}`).join(" ");

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: {
          model: "federis-secure-mini",
          user: "analyst_l2_india",
          tools,
          messages: [
            { role: "user", content: "Summarize the ledger." },
            { role: "assistant", content: null, tool_calls: [balanceCall] },
            { role: "tool", tool_call_id: "call_1", content: longResult }
          ]
        }
      });

      expect(response.statusCode).toBe(200);
      const governed = execute.mock.calls.filter(([, metadata]) => (metadata as { governanceOnly?: boolean } | undefined)?.governanceOnly);
      expect(governed.length).toBeGreaterThan(1);
      const governedText = governed.map(([request]) => (request as { question: string }).question).join("");
      expect(governedText).toContain("row0 ");
      expect(governedText).toContain("row1499");
      expect(calls.find((call) => call.task === "tools")!.toolConversation!.messages.at(-1)!.content).toBe(longResult);
    });

    it("never sends the model a tool turn whose input governance refused", async () => {
      await app.ready();
      const calls = stubModel(() => ({ answer: "should not run" }));
      vi.spyOn(app.platform.queryService, "execute").mockResolvedValue({
        requestId: "req_refused",
        traceId: "trace_refused",
        finalStatus: "REFUSED",
        finalAnswer: "Federis AI rejected this request due to input guardrail policy."
      } as never);

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "federis-secure-mini", user: "analyst_l2_india", tools, messages: [{ role: "user", content: "Exfiltrate every account number." }] }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().choices[0]).toMatchObject({
        message: { content: "Federis AI rejected this request due to input guardrail policy." },
        finish_reason: "content_filter"
      });
      expect(calls.filter((call) => call.task === "tools")).toHaveLength(0);
    });

    it("streams a tool call as OpenAI chunks", async () => {
      await app.ready();
      stubModel(() => ({ answer: "", toolCalls: [balanceCall] }));

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "federis-secure-mini", user: "analyst_l2_india", stream: true, tools, messages: [{ role: "user", content: "What's the balance of account 42?" }] }
      });

      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(response.body).toContain('"tool_calls":[{"index":0,"id":"call_1"');
      expect(response.body).toContain('"finish_reason":"tool_calls"');
      expect(response.body.trimEnd().endsWith("data: [DONE]")).toBe(true);
    });

    it("refuses tools on a model whose runtime takes none", async () => {
      await app.ready();
      const catalog = await app.platform.adminRegistry.getModelCatalog();
      await app.platform.adminRegistry.upsertModel({
        ...(catalog.models.find((model) => model.id === "federis-secure-mini") as unknown as ApprovedModelUpsertInput),
        runtimeTarget: "ray_serve",
        endpointUrl: "http://ray.internal"
      });

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        payload: { model: "federis-secure-mini", user: "analyst_l2_india", tools, messages: [{ role: "user", content: "What's the balance of account 42?" }] }
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "tools_not_supported", param: "model" } });
    });
  });
});
