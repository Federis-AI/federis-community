import type { ChatIntent, Classification, QueryRequest } from "@federis/contracts";

import type { ChatPublicWebSearchProvider, WebSearchResult } from "../infrastructure/chat-capabilities.js";

// Public-web search for the API surfaces (/api/query, the OpenAI-compatible
// /v1/chat/completions), with the same rules chat.ts applies:
//   - it runs when the LLM routed the turn to WEB_SEARCH (or the caller
//     explicitly asked for it), never on keyword guesses;
//   - only PUBLIC-classified requests may reach an external search engine;
//   - the query is the LLM's standalone rewrite only when the request
//     carries no prior conversation that could leak into it — otherwise
//     just the current turn's own text;
//   - a search failure never fails the request (answer without it).
// Results go to QueryService as `webEvidence`, which makes them real
// evidence for every runtime (see mergeWebEvidence in query-service.ts).

export type PublicWebEvidenceDecision = {
  attempted: boolean;
  webEvidence: NonNullable<QueryRequest["webEvidence"]>;
  query?: string;
  error?: string;
  skippedReason?: string;
};

/**
 * Where a tenant's web searches should look first: its data-residency
 * country ("IN" for Federis Bank), else undefined (GLOBAL or unknown — the
 * search provider's own default).
 */
export const webSearchRegionFor = async (registry: unknown, tenantId: string | undefined): Promise<string | undefined> => {
  if (!tenantId || typeof (registry as { getTenant?: unknown } | undefined)?.getTenant !== "function") return undefined;
  try {
    const tenant = await (registry as { getTenant(id: string): Promise<{ dataResidency?: string } | null | undefined> }).getTenant(tenantId);
    const region = tenant?.dataResidency?.trim().toUpperCase();
    return region && /^[A-Z]{2}$/u.test(region) ? region : undefined;
  } catch {
    return undefined;
  }
};

export const gatherPublicWebEvidence = async (input: {
  /** The tenant's search region (webSearchRegionFor). */
  region?: string;
  provider: ChatPublicWebSearchProvider;
  intent: ChatIntent | undefined;
  explicitlyRequested: boolean;
  classification: Classification;
  currentTurn: string;
  hasPriorConversation: boolean;
}): Promise<PublicWebEvidenceDecision> => {
  const wanted = input.explicitlyRequested || (input.intent?.source === "llm" && input.intent.route === "WEB_SEARCH");
  if (!wanted) return { attempted: false, webEvidence: [] };
  if (!input.provider.enabled) {
    return { attempted: false, webEvidence: [], skippedReason: "Public-web search is disabled by administrator policy." };
  }
  if (input.classification !== "PUBLIC") {
    return {
      attempted: false,
      webEvidence: [],
      skippedReason: "Web search is restricted to PUBLIC-classified requests to prevent context leakage."
    };
  }
  const rawQuery =
    input.intent?.source === "llm" && !input.hasPriorConversation ? input.intent.standaloneQuery : input.currentTurn;
  let qEnd = rawQuery.length;
  while (qEnd > 0 && (rawQuery[qEnd - 1] === "?" || rawQuery[qEnd - 1] === "." || rawQuery[qEnd - 1] === "!")) {
    qEnd -= 1;
  }
  const query = rawQuery.slice(0, qEnd).trim().slice(0, 120);
  try {
    const outcome = await input.provider.searchPublicWeb({ query, limit: 5, ...(input.region ? { region: input.region } : {}) });
    return {
      attempted: true,
      query,
      webEvidence: outcome.results.slice(0, 10).map(toWebEvidence),
      ...(outcome.error ? { error: outcome.error } : {})
    };
  } catch (error) {
    return { attempted: true, query, webEvidence: [], error: error instanceof Error ? error.message : String(error) };
  }
};

export const toWebEvidence = (result: WebSearchResult): NonNullable<QueryRequest["webEvidence"]>[number] => ({
  title: result.title.slice(0, 500) || result.url.slice(0, 500),
  url: result.url.slice(0, 2000),
  excerpt: (result.excerpt || result.title).slice(0, 4000),
  score: Math.min(1, Math.max(0, result.score))
});
