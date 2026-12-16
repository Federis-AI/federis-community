import { z } from "zod/v3";
import type { RetrievalResult } from "@federis/contracts";
import type { InferenceProvider, Reranker, RetrievalSearchMatch, UserDirectory } from "../../domain/ports.js";
import { extractJsonObject } from "../database-query/llm-json.js";
import type { ModelRegistryService } from "./model-registry-service.js";

// Bounds cost/latency and keeps the prompt small — reranking only needs to
// re-order the already-overfetched top candidates (RETRIEVAL_OVERFETCH_LIMIT
// in retrieval-engine.ts already caps how many reach here), not the entire
// corpus. Each candidate is also truncated before going into the prompt.
const MAX_CANDIDATES_TO_RERANK = 20;
const EXCERPT_LENGTH = 300;

const RerankResponseSchema = z.object({
  scores: z.array(z.object({ index: z.number().int().nonnegative(), score: z.number().min(0).max(1) }))
});

// The "search" model role (spec: admin-selected, any chat_completion
// model — never an embedding model, since this is a text-judgment task,
// not a vector-space one). No-ops (returns candidates unchanged) whenever
// no search model is assigned for the tenant, so this is fully inert until
// an admin explicitly opts in via the Model Registry. Also no-ops, rather
// than failing the request, on any LLM/parse error — a reranker is a
// quality improvement over the underlying BM25/vector scores, never a
// required step; degrading to "use the original scores" must never block
// retrieval.
export class LlmReranker implements Reranker {
  constructor(
    private readonly inferenceProvider: InferenceProvider,
    private readonly users: UserDirectory,
    private readonly modelRegistry: ModelRegistryService
  ) {}

  async rerank(input: {
    question: string;
    candidates: RetrievalSearchMatch[];
    tenantId?: string;
    requesterUserId?: string;
  }): Promise<RetrievalSearchMatch[]> {
    if (input.candidates.length <= 1 || !input.tenantId) return input.candidates;

    const assignment = await this.modelRegistry.getRoleAssignment(input.tenantId).catch(() => undefined);
    const searchModelId = assignment?.searchModelId;
    if (!searchModelId) return input.candidates;

    const user = input.requesterUserId ? this.users.getUserById(input.requesterUserId) : undefined;
    if (!user) return input.candidates;

    const head = input.candidates.slice(0, MAX_CANDIDATES_TO_RERANK);
    const tail = input.candidates.slice(MAX_CANDIDATES_TO_RERANK);

    const prompt = [
      "Score how relevant each candidate passage is to the question, on a scale from 0 (irrelevant) to 1 (directly answers it).",
      "Output ONLY one JSON object, no prose: {\"scores\": [{\"index\": <candidate index>, \"score\": <0-1>}, ...]} — one entry per candidate, in any order.",
      "",
      `Question: ${input.question}`,
      "",
      "Candidates:",
      ...head.map((match, idx) => `[${idx}] ${match.document.body.slice(0, EXCERPT_LENGTH)}`)
    ].join("\n");

    const syntheticRetrieval: RetrievalResult = {
      query: input.question,
      documents: [],
      citations: [],
      reasoning: ["Synthetic context for internal reranking."],
      searchedRegions: [],
      excludedDocumentIds: [],
      evidenceScore: 1
    };

    try {
      const result = await this.inferenceProvider.generate({
        question: prompt,
        requestedModel: searchModelId,
        retrieval: syntheticRetrieval,
        user
      });
      const parsed = RerankResponseSchema.safeParse(extractJsonObject(result.answer));
      if (!parsed.success) return input.candidates;

      const scoreByIndex = new Map(parsed.data.scores.map((s) => [s.index, s.score]));
      const rescored = head.map((match, idx) => {
        const score = scoreByIndex.get(idx);
        return score === undefined ? match : { ...match, score };
      });
      rescored.sort((a, b) => b.score - a.score);
      return [...rescored, ...tail];
    } catch {
      return input.candidates;
    }
  }
}
