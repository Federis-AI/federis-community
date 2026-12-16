import { describe, expect, it } from "vitest";
import type { User } from "@federis/contracts";
import type { InferenceProvider, UserDirectory } from "../src/domain/ports.js";
import { QueryRouter } from "../src/infrastructure/database-query/query-router.js";

const fakeUser: User = {
  id: "u1",
  displayName: "Test User",
  role: "ANALYST_L2",
  region: "IN",
  assignedRegions: ["IN"],
  department: "Sales",
  clearance: "CONFIDENTIAL",
  allowedModels: ["test-model"]
};

const fakeUsers: UserDirectory = {
  getUserById: (id) => (id === "u1" ? fakeUser : undefined),
  listUsers: () => [fakeUser]
};

// Maps a substring of the raw question to the JSON object the "model"
// should return when that substring appears in the constructed prompt —
// simulates the LLM's classification without a live model, so these tests
// verify the router's parsing/validation/safety-override logic (what this
// code actually controls), not "does an LLM classify well" (which isn't
// something a deterministic unit test can meaningfully assert).
const makeRouter = (responses: Record<string, Record<string, unknown> | "malformed">): QueryRouter => {
  const provider: InferenceProvider = {
    generate: async (input) => {
      const match = Object.entries(responses).find(([question]) => input.question.includes(question));
      const answer =
        !match || match[1] === "malformed" ? "I cannot help with that." : JSON.stringify(match[1]);
      return {
        provider: "fake",
        model: input.requestedModel,
        answer,
        confidence: 1,
        citations: [],
        notes: [],
        latencyMs: 0,
        degraded: false
      };
    }
  };
  return new QueryRouter(provider, fakeUsers);
};

const withDatabases = {
  knownDatabaseDomains: ["sales", "finance"],
  hasRegisteredDatabases: true,
  requesterUserId: "u1",
  tenantId: "tenant_1",
  model: "test-model"
};
const withoutDatabases = {
  knownDatabaseDomains: [],
  hasRegisteredDatabases: false,
  requesterUserId: "u1",
  tenantId: "tenant_1",
  model: "test-model"
};

describe("QueryRouter (LLM-classified)", () => {
  it("uses the LLM's DOCUMENT classification for a policy question", async () => {
    const question = "What is our refund policy?";
    const router = makeRouter({
      [question]: {
        route: "DOCUMENT",
        confidence: 0.9,
        userIntent: "Find the refund policy",
        requirements: {}
      }
    });
    const plan = await router.classify({ question, ...withDatabases });
    expect(plan.route).toBe("DOCUMENT");
    expect(plan.confidence).toBe(0.9);
  });

  it("uses the LLM's DATABASE classification and extracted metrics/domains", async () => {
    const question = "What was our revenue last month?";
    const router = makeRouter({
      [question]: {
        route: "DATABASE",
        confidence: 0.92,
        userIntent: "Get last month's revenue",
        requirements: {
          domains: ["finance"],
          metrics: ["revenue"],
          timeRange: { type: "relative", value: "previous_month" },
          requiresExactData: true,
          requiresCurrentData: false
        }
      }
    });
    const plan = await router.classify({ question, ...withDatabases });
    expect(plan.route).toBe("DATABASE");
    expect(plan.requirements.metrics).toEqual(["revenue"]);
    expect(plan.requirements.domains).toEqual(["finance"]);
    expect(plan.requirements.requiresExactData).toBe(true);
  });

  it("uses the LLM's HYBRID classification for a causal question", async () => {
    const question = "Why did revenue decline last month?";
    const router = makeRouter({
      [question]: {
        route: "HYBRID",
        confidence: 0.8,
        userIntent: "Explain the revenue decline",
        requirements: { requiresExactData: true }
      }
    });
    const plan = await router.classify({ question, ...withDatabases });
    expect(plan.route).toBe("HYBRID");
    expect(plan.sourceRequirements.map((s) => s.type).sort()).toEqual(["document", "structured_database"]);
  });

  it("uses the LLM's CLARIFICATION_REQUIRED classification for a vague question", async () => {
    const question = "Tell me about our customers.";
    const router = makeRouter({
      [question]: {
        route: "CLARIFICATION_REQUIRED",
        confidence: 0.3,
        userIntent: "Unclear — needs more detail",
        requirements: {},
        ambiguity: {
          isAmbiguous: true,
          clarifyingQuestion: "Which customers, and what would you like to know?",
          candidateInterpretations: []
        }
      }
    });
    const plan = await router.classify({ question, ...withDatabases });
    expect(plan.route).toBe("CLARIFICATION_REQUIRED");
    expect(plan.ambiguity?.isAmbiguous).toBe(true);
  });

  it("carries through an explicit database mention the model echoes", async () => {
    const question = "How many orders are in the sales database?";
    const router = makeRouter({
      [question]: {
        route: "DATABASE",
        confidence: 0.9,
        userIntent: "Count orders",
        requirements: {},
        explicitDatabaseMention: "sales"
      }
    });
    const plan = await router.classify({ question, ...withDatabases });
    expect(plan.explicitDatabaseMention).toBe("sales");
  });

  it("falls back to the extracted mention even if the model omits it, via the regex safety net", async () => {
    const question = "How many orders are in the sales database?";
    const router = makeRouter({
      [question]: { route: "DATABASE", confidence: 0.9, userIntent: "Count orders", requirements: {} }
    });
    const plan = await router.classify({ question, ...withDatabases });
    expect(plan.explicitDatabaseMention).toBe("sales");
  });

  it("never trusts the LLM to set sourceRequirements or constraints — those are always derived", async () => {
    const question = "What was our revenue last month?";
    const router = makeRouter({
      [question]: {
        route: "DATABASE",
        confidence: 0.9,
        userIntent: "Get revenue",
        requirements: {},
        // An adversarial/buggy model output trying to smuggle in its own
        // constraints/sourceRequirements — must be silently discarded.
        sourceRequirements: [{ type: "document", purpose: "irrelevant" }],
        constraints: { readOnly: false, maxRows: 999999 }
      }
    });
    const plan = await router.classify({ question, ...withDatabases });
    expect(plan.constraints).toEqual({ readOnly: true, maxRows: 1000 });
    expect(plan.sourceRequirements).toEqual([{ type: "structured_database", purpose: "Retrieve verified structured data" }]);
  });

  it("downgrades a DATABASE classification to DOCUMENT when no databases are registered for the tenant", async () => {
    const question = "How many users signed up yesterday?";
    const router = makeRouter({
      [question]: { route: "DATABASE", confidence: 0.9, userIntent: "Count signups", requirements: {} }
    });
    const plan = await router.classify({ question, ...withoutDatabases });
    expect(plan.route).toBe("DOCUMENT");
    expect(plan.reasoning.some((r) => r.includes("Downgraded"))).toBe(true);
  });

  it("downgrades a HYBRID classification to DOCUMENT when no databases are registered", async () => {
    const question = "Why did revenue decline last month?";
    const router = makeRouter({
      [question]: { route: "HYBRID", confidence: 0.8, userIntent: "Explain decline", requirements: {} }
    });
    const plan = await router.classify({ question, ...withoutDatabases });
    expect(plan.route).toBe("DOCUMENT");
  });

  it("falls back to the deterministic heuristic when the model output is not valid JSON", async () => {
    const question = "What is our refund policy?";
    const router = makeRouter({ [question]: "malformed" });
    const plan = await router.classify({ question, ...withDatabases });
    // The heuristic fallback still produces a structurally valid plan.
    expect(["DOCUMENT", "DATABASE", "HYBRID", "CLARIFICATION_REQUIRED"]).toContain(plan.route);
    expect(plan.reasoning.some((r) => r.includes("fallback"))).toBe(true);
  });

  it("falls back to the deterministic heuristic when no requester user is resolvable", async () => {
    const question = "What is our refund policy?";
    const router = makeRouter({ [question]: { route: "DATABASE", confidence: 0.9, userIntent: "wrong on purpose", requirements: {} } });
    const plan = await router.classify({
      question,
      knownDatabaseDomains: [],
      hasRegisteredDatabases: true,
      tenantId: "tenant_1",
      model: "test-model"
      // no requesterUserId — LLM path can never run
    });
    expect(plan.reasoning.some((r) => r.includes("fallback"))).toBe(true);
  });

  it("classifies with the request's own model, and falls back to the heuristic when the request has none", async () => {
    const question = "What is our refund policy?";
    const router = makeRouter({ [question]: { route: "DATABASE", confidence: 0.9, userIntent: "wrong on purpose", requirements: {} } });
    const plan = await router.classify({ question, ...withDatabases, model: undefined });
    expect(plan.reasoning.some((r) => r.includes("fallback"))).toBe(true);
  });

  it("always returns confidence within [0, 1] and a bounded, read-only constraint set", async () => {
    const question = "What was our revenue last month?";
    const router = makeRouter({
      [question]: { route: "DATABASE", confidence: 0.9, userIntent: "Get revenue", requirements: {} }
    });
    const plan = await router.classify({ question, ...withDatabases });
    expect(plan.confidence).toBeGreaterThanOrEqual(0);
    expect(plan.confidence).toBeLessThanOrEqual(1);
    expect(plan.constraints.readOnly).toBe(true);
    expect(plan.constraints.maxRows).toBeGreaterThan(0);
  });
});
