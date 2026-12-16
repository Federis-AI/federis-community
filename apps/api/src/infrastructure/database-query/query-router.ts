import { z } from "zod/v3";
import { QueryPlanSchema, type QueryPlan, type QueryRoute } from "@federis/contracts";
import type { RetrievalResult } from "@federis/contracts";
import type { InferenceProvider, UserDirectory } from "../../domain/ports.js";
import { extractJsonObject } from "./llm-json.js";

// LLM-driven intent classification (spec section 4): a regex/keyword bank
// can only ever recognize the phrasings someone thought to enumerate, which
// is exactly the failure mode this replaces — an LLM call reads the actual
// intent, extracts entities/metrics/dimensions/time-range freeform, and
// handles paraphrases a fixed pattern list never would.
//
// Never trusted unvalidated, per spec 4.1/4.2: every field returned here is
// re-parsed against QueryPlanSchema (structural validation), route/
// domain-eligibility is cross-checked against what the tenant's catalog
// actually has (a DATABASE/HYBRID route is downgraded to DOCUMENT if no
// database is registered at all — the LLM cannot invent a source), and
// `sourceRequirements`/`constraints` are never taken from the model at
// all — they're derived deterministically from the validated route, since
// those are policy, not classification. A confidence score, however high,
// never substitutes for the authorization checks DiscoveryService/
// QueryExecutionService independently perform downstream.
const LlmQueryPlanSchema = QueryPlanSchema.omit({ sourceRequirements: true, constraints: true }).extend({
  databases: z.array(z.string()).optional()
});

/**
 * The route plus the names of the listed databases the model said hold the
 * answer — several when the question spans them. It authorizes nothing: the
 * provider only ever queries databases this user may use.
 */
export type RoutedQueryPlan = QueryPlan & { targetDatabases?: string[] };

const EXPLICIT_SOURCE_MENTION = /\bin the ([a-z0-9_\- ]+?)\s+(database|db|table)\b/iu;

const buildSourceRequirements = (route: QueryRoute) => [
  ...(route === "DATABASE" || route === "HYBRID"
    ? [{ type: "structured_database" as const, purpose: "Retrieve verified structured data" }]
    : []),
  ...(route === "DOCUMENT" || route === "HYBRID"
    ? [{ type: "document" as const, purpose: "Retrieve grounding context from documents" }]
    : [])
];

const buildPrompt = (
  question: string,
  knownDatabaseDomains: string[],
  explicitHint: string | undefined,
  databaseSummaries: string[]
): string =>
  [
    "Classify a user's natural-language question for a retrieval router that can answer from documents, structured databases, or both.",
    ...(databaseSummaries.length > 0
      ? [
          "",
          "The databases this user's questions can be answered from, and what they hold:",
          ...databaseSummaries.map((summary) => `- ${summary}`),
          "Route to DATABASE (or HYBRID) whenever the answer is a fact, figure, list or record held in these tables — e.g. a record's status, a balance, counts, totals, the latest entries.",
          'Set "databases" to the exact quoted names of the databases that hold the answer. Several databases can hold similar tables — use each database\'s description and tables to tell them apart. List every database the question spans (e.g. a total or comparison across them), and when a specific record could be in more than one of them, list all of those. Omit "databases" when the route is not DATABASE or HYBRID.',
          ""
        ]
      : []),
    "Output ONLY one JSON object, no prose, no markdown, matching exactly this shape:",
    `{
  "route": "DOCUMENT" | "DATABASE" | "HYBRID" | "API" | "CLARIFICATION_REQUIRED" | "UNSUPPORTED",
  "confidence": 0.0-1.0,
  "userIntent": "<one-sentence restatement of what the user wants>",
  "requirements": {
    "domains": ["<business domain names relevant to the question>"],
    "entities": ["<named entities/objects the question is about>"],
    "metrics": ["<metrics the question asks for, if any>"],
    "dimensions": ["<grouping/breakdown dimensions, if any>"],
    "filters": { },
    "timeRange": { "type": "relative" | "absolute" | "none", "value": "<e.g. previous_month>" },
    "requiresExactData": true | false,
    "requiresCurrentData": true | false
  },
  "explicitDatabaseMention": "<a database/table name the user literally named, omit if none>",
  "databases": ["<exact name of each listed database that holds the answer>"],
  "ambiguity": { "isAmbiguous": true | false, "clarifyingQuestion": "<question to ask, if ambiguous>", "candidateInterpretations": [] },
  "reasoning": ["<short reason(s) for the chosen route>"]
}`,
    "",
    "Routing guide:",
    "- DOCUMENT: the answer lives in policies, manuals, architecture docs, explanations (e.g. 'What is our refund policy?', 'Explain the architecture of our payment service.').",
    "- DATABASE: the answer requires an exact, current, or aggregated fact from structured records (e.g. 'How many users signed up yesterday?', 'What was our revenue last month?', 'Show customers who spent more than ₹1 lakh.').",
    "- HYBRID: the question needs both a measured structured fact and document-grounded explanation/context (e.g. 'Why did revenue decline last month?', 'Compare actual sales with the targets in the strategy document.').",
    "- CLARIFICATION_REQUIRED: the question is too vague to resolve a specific source, domain, entity, or time range (e.g. 'Tell me about our customers.', 'Show me the latest report.') — set ambiguity.isAmbiguous true and provide a clarifyingQuestion.",
    "- UNSUPPORTED: the question isn't answerable from documents or databases at all (e.g. asks the assistant to take an unrelated action).",
    `- Known business domains this tenant's registered databases cover: ${knownDatabaseDomains.length > 0 ? knownDatabaseDomains.join(", ") : "(none registered)"}. Populate requirements.domains only from ones actually relevant to the question.`,
    explicitHint ? `- The question appears to literally name a source: "${explicitHint}". If that reading is correct, echo it in explicitDatabaseMention.` : "",
    "",
    `Question: ${question}`
  ]
    .filter(Boolean)
    .join("\n");

const ROUTER_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    route: { type: "string", enum: ["DOCUMENT", "DATABASE", "HYBRID", "API", "CLARIFICATION_REQUIRED", "UNSUPPORTED"] },
    confidence: { type: "number" },
    userIntent: { type: "string" },
    requirements: {
      type: "object",
      properties: {
        domains: { type: "array", items: { type: "string" } },
        entities: { type: "array", items: { type: "string" } },
        metrics: { type: "array", items: { type: "string" } },
        dimensions: { type: "array", items: { type: "string" } },
        filters: { type: "object" },
        requiresExactData: { type: "boolean" },
        requiresCurrentData: { type: "boolean" }
      }
    },
    explicitDatabaseMention: { type: "string" },
    databases: { type: "array", items: { type: "string" } },
    reasoning: { type: "array", items: { type: "string" } }
  },
  required: ["route", "confidence", "userIntent", "requirements"]
};

export type QueryRouterInput = {
  question: string;
  /** One line per registered database: its quoted name, purpose and tables. */
  databaseSummaries?: string[];
  /** Table/collection names across the registered databases (heuristic fallback). */
  knownTableNames?: string[];
  // Business domains actually present in this tenant's registered database
  // catalog — used only to decide whether DATABASE/HYBRID routes have
  // anything to discover against, never to authorize access.
  knownDatabaseDomains: string[];
  hasRegisteredDatabases: boolean;
  requesterUserId?: string;
  targetRegion?: string;
  tenantId?: string;
  // The model the request runs on — the user's chosen model classifies its
  // own prompt. Without one, classify() uses the deterministic heuristic.
  model?: string;
};

export class QueryRouter {
  constructor(
    private readonly inferenceProvider: InferenceProvider,
    private readonly users: UserDirectory
  ) {}

  async classify(input: QueryRouterInput): Promise<RoutedQueryPlan> {
    const question = input.question.trim();
    const explicitHint = EXPLICIT_SOURCE_MENTION.exec(question)?.[1]?.trim();

    const llmPlan = await this.classifyWithLlm(question, input, explicitHint);
    const base = llmPlan ?? this.classifyHeuristic(question, input, explicitHint);

    // Safety override: the LLM (or the fallback heuristic) cannot invent a
    // database that doesn't exist for this tenant — downgrade rather than
    // attempt discovery against an empty catalog. HYBRID drops to
    // DOCUMENT-only in that case too: its structured half has nothing to
    // query, so only the document half can actually be served.
    let route = base.route;
    const reasoning = [...base.reasoning];
    if (!input.hasRegisteredDatabases && (route === "DATABASE" || route === "HYBRID")) {
      reasoning.push(`Downgraded from ${route}: no databases are registered for this tenant.`);
      route = "DOCUMENT";
    }

    const explicitDatabaseMention = base.explicitDatabaseMention ?? explicitHint;

    return {
      ...base,
      route,
      reasoning,
      ...(explicitDatabaseMention ? { explicitDatabaseMention } : {}),
      sourceRequirements: buildSourceRequirements(route),
      // Policy, not classification — never taken from the model.
      constraints: { readOnly: true, maxRows: 1000 }
    };
  }

  private async classifyWithLlm(
    question: string,
    input: QueryRouterInput,
    explicitHint: string | undefined
  ): Promise<RoutedQueryPlan | undefined> {
    const user = input.requesterUserId ? this.users.getUserById(input.requesterUserId) : undefined;
    if (!user) return undefined;

    // The request's own model classifies it. No model on the request: the
    // LLM path doesn't run and classify() uses the heuristic classifier.
    const requestedModel = input.model;
    if (!requestedModel) return undefined;

    const syntheticRetrieval: RetrievalResult = {
      query: question,
      documents: [],
      citations: [],
      reasoning: ["Synthetic context for internal query-routing classification."],
      searchedRegions: [],
      excludedDocumentIds: [],
      evidenceScore: 1
    };

    try {
      // A raw instruction with a JSON response schema (like the chat intent
      // router), not the answer prompt: the output is a routing plan.
      const result = await this.inferenceProvider.generate({
        question: buildPrompt(question, input.knownDatabaseDomains, explicitHint, input.databaseSummaries ?? []),
        requestedModel,
        retrieval: syntheticRetrieval,
        user,
        task: "instruction",
        responseSchema: ROUTER_RESPONSE_SCHEMA,
        targetRegion: input.targetRegion
      });
      const parsed = extractJsonObject(result.answer);
      const validated = LlmQueryPlanSchema.safeParse(parsed);
      if (!validated.success) return undefined;
      const { databases, ...plan } = validated.data;
      const targetDatabases = [...new Set((databases ?? []).map((name) => name.trim()).filter(Boolean))];
      return {
        ...plan,
        ...(targetDatabases.length > 0 ? { targetDatabases } : {}),
        sourceRequirements: [],
        constraints: { readOnly: true, maxRows: 1000 }
      };
    } catch {
      return undefined;
    }
  }

  // Fallback only — used when the LLM call/parse fails (outage, malformed
  // output, or no resolvable requester user for the internal call). Kept
  // deliberately simple: this exists for availability, not as the primary
  // classifier, so it only needs to be a reasonable default, not exhaustive.
  private classifyHeuristic(question: string, input: QueryRouterInput, explicitHint: string | undefined): RoutedQueryPlan {
    const lower = question.toLowerCase();
    const looksNumeric = /\b(how many|revenue|inventory|total|average|count|customers? who)\b/u.test(lower) || /[₹$]\s?\d/u.test(lower);
    const looksDocumenty = /\b(policy|explain|manual|documentation|summarize|procedure|guideline)\b/u.test(lower);
    // Names a table the registered databases hold ("loans", "customer"),
    // singular or plural.
    const questionWords = new Set(lower.split(/[^a-z0-9]+/u).filter(Boolean).flatMap((word) => [word, word.replace(/(es|s)$/u, "")]));
    const namesATable = (input.knownTableNames ?? []).some((table) =>
      table
        .toLowerCase()
        .split(/[^a-z0-9]+/u)
        .filter((part) => part.length > 2)
        .some((part) => questionWords.has(part) || questionWords.has(part.replace(/(es|s)$/u, "")))
    );
    const looksVague = question.split(/\s+/u).length <= 5 && !looksNumeric && !looksDocumenty && !explicitHint;

    let route: QueryRoute;
    let confidence: number;
    const reasoning = ["LLM classification unavailable — used deterministic fallback heuristic."];

    if (looksVague) {
      route = "CLARIFICATION_REQUIRED";
      confidence = 0.3;
    } else if (looksNumeric && looksDocumenty) {
      route = "HYBRID";
      confidence = 0.5;
    } else if (looksNumeric || explicitHint || namesATable) {
      route = input.hasRegisteredDatabases ? "DATABASE" : "DOCUMENT";
      confidence = 0.5;
    } else {
      route = "DOCUMENT";
      confidence = 0.4;
    }

    return {
      route,
      confidence,
      userIntent: question,
      requirements: {
        domains: input.knownDatabaseDomains.filter((domain) =>
          lower.includes(domain.toLowerCase().replace(/^domain_/, "").replace(/_/g, " "))
        ),
        entities: [],
        metrics: [],
        dimensions: [],
        filters: {},
        requiresExactData: looksNumeric,
        requiresCurrentData: /\b(current|latest|today|now|as of)\b/u.test(lower)
      },
      sourceRequirements: [],
      constraints: { readOnly: true, maxRows: 1000 },
      ...(route === "CLARIFICATION_REQUIRED"
        ? {
            ambiguity: {
              isAmbiguous: true,
              clarifyingQuestion: "Could you specify which database, table, time range, or business domain you mean?",
              candidateInterpretations: []
            }
          }
        : {}),
      ...(explicitHint ? { explicitDatabaseMention: explicitHint } : {}),
      reasoning
    };
  }
}
