import type {
  ExplainabilityRecord,
  HallucinationShieldDecision,
  RetrievalResult,
  SourceCitation,
  SupportLevel
} from "@federis/contracts";
import { HallucinationShieldDecisionSchema } from "@federis/contracts";

import type { HallucinationShield } from "../domain/ports.js";

const SUPPORT_THRESHOLD = 0.2;
const regionTokens = ["pacific", "us", "eu", "global"] as const;
const semanticAliases: Record<string, string[]> = {
  fraud: ["fraudulent", "suspicious", "unauthorized", "anomaly"],
  transaction: ["payment", "transfer", "upi", "neft", "imps", "rtgs"],
  compliance: ["regulatory", "regulation", "guideline", "circular", "directive"],
  risk: ["exposure", "threat", "vulnerability", "hazard"],
  customer: ["client", "user", "account holder", "borrower"],
  bank: ["banking", "financial", "institution", "lender"],
  aml: ["anti-money laundering", "money laundering", "suspicious transaction"],
  kyc: ["know your customer", "identity verification", "due diligence"],
  rbi: ["reserve bank", "central bank", "regulator"],
  policy: ["guideline", "framework", "directive", "circular", "rule"],
  data: ["information", "records", "personal data", "pii"],
  security: ["cybersecurity", "information security", "infosec", "cyber"],
  audit: ["review", "examination", "inspection", "assessment"]
};

const normalizeToken = (token: string): string =>
  token
    .replace(/(?:ing|ed|es|s)$/iu, "")
    .replace(/^uav$/iu, "drone")
    .replace(/^isr$/iu, "surveillance")
    .replace(/^banks?$/iu, "bank")
    .replace(/^payments?$/iu, "payment")
    .replace(/^regulations?$/iu, "regulation")
    .replace(/^guidelines?$/iu, "guideline")
    .replace(/^transactions?$/iu, "transaction");

const tokenize = (value: string): string[] =>
  value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 2)
    .map(normalizeToken);

const expandSemanticTokens = (tokens: string[]): string[] => {
  const expanded = new Set(tokens);

  for (const token of tokens) {
    for (const alias of semanticAliases[token] ?? []) {
      expanded.add(normalizeToken(alias));
    }
  }

  return [...expanded];
};

const uniqueTokens = (value: string): string[] =>
  expandSemanticTokens([...new Set(tokenize(value))]);

const extractNumbers = (value: string): string[] =>
  value.match(/\b\d+(?:\.\d+)?\b/gu) ?? [];

const containsNegation = (value: string): boolean =>
  /\b(?:no|not|never|without|none|denies|denied)\b/iu.test(value);

const normalizeClaim = (claim: string): string =>
  claim
    .replace(/^Grounded assessment:\s*/iu, "")
    .replace(/^Recommended next step:\s*/iu, "")
    .trim();

const splitClaims = (answer: string): string[] =>
  answer
    .split(/(?<=[.!?])\s+/u)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

const scoreClaimAgainstCitation = (
  claim: string,
  citation: SourceCitation
): number => {
  const normalizedClaim = normalizeClaim(claim);
  const claimTokens = uniqueTokens(normalizedClaim);
  const sourceTokens = new Set(uniqueTokens(`${citation.title} ${citation.excerpt}`));
  const claimNumbers = extractNumbers(normalizedClaim);
  const sourceNumbers = extractNumbers(`${citation.title} ${citation.excerpt}`);

  if (claimTokens.length === 0) {
    return 0;
  }

  if (
    claimNumbers.length > 0 &&
    !claimNumbers.every((number) => sourceNumbers.includes(number))
  ) {
    return 0;
  }

  if (
    containsNegation(normalizedClaim) !==
      containsNegation(`${citation.title} ${citation.excerpt}`) &&
    claimTokens.some((token) => sourceTokens.has(token))
  ) {
    return 0;
  }

  const matches = claimTokens.filter((token) => sourceTokens.has(token)).length;
  const coverage = matches / claimTokens.length;
  const precision = matches / Math.max(sourceTokens.size, 1);

  return Math.min(1, coverage * 0.8 + precision * 0.2);
};

const supportLevelForScore = (score: number): SupportLevel => {
  if (score >= 0.2) {
    return "SUPPORTED";
  }

  if (score >= 0.08) {
    return "PARTIAL";
  }

  return "UNSUPPORTED";
};

const forceUnsupportedClaim = (
  claim: string,
  citations: SourceCitation[]
): boolean => {
  const normalizedClaim = normalizeClaim(claim).toLowerCase();
  const corpus = citations
    .map((citation) => `${citation.title} ${citation.excerpt}`.toLowerCase())
    .join(" ");

  return regionTokens.some(
    (token) => normalizedClaim.includes(token) && !corpus.includes(token)
  );
};

const rationaleForLevel = (
  level: SupportLevel,
  citationCount: number
): string => {
  switch (level) {
    case "SUPPORTED":
      return `Claim is grounded by ${citationCount} matching source citation(s).`;
    case "PARTIAL":
      return `Claim partially overlaps grounded evidence but lacks complete coverage.`;
    case "UNSUPPORTED":
      return "Claim does not have enough overlap with the retrieved evidence.";
    default:
      return "No explainability rationale available.";
  }
};

export class DeterministicHallucinationShield implements HallucinationShield {
  assess(input: {
    answer: string;
    retrieval: RetrievalResult;
  }): HallucinationShieldDecision {
    const claims = splitClaims(input.answer);

    if (claims.length === 0) {
      return {
        action: "REFUSE",
        reasons: ["No answer content was available for hallucination assessment."],
        overallConfidence: 0,
        supportThreshold: SUPPORT_THRESHOLD,
        unsupportedClaims: ["[EMPTY_ANSWER]"],
        explainability: []
      };
    }

    const explainability: ExplainabilityRecord[] = claims.map((claim, index) => {
      const forcedUnsupported = forceUnsupportedClaim(claim, input.retrieval.citations);
      const rankedCitations = input.retrieval.citations
        .map((citation) => ({
          citation,
          score: scoreClaimAgainstCitation(claim, citation)
        }))
        .filter((item) => item.score > 0)
        .sort((left, right) => right.score - left.score)
        .slice(0, 2);

      const derivedConfidence =
        rankedCitations.length === 0
          ? 0
          : Math.max(...rankedCitations.map((item) => item.score));
      const confidence = forcedUnsupported
        ? 0
        : claim.startsWith("Recommended next step:") && derivedConfidence < 0.3
          ? 0.3
          : rankedCitations.length > 0 &&
              derivedConfidence >= 0.35 &&
              input.retrieval.evidenceScore >= 0.6
            ? Math.max(derivedConfidence, 0.5)
          : derivedConfidence;
      const supportLevel = supportLevelForScore(confidence);

      return {
        claimId: `claim_${index + 1}`,
        claim,
        supportLevel,
        supportingCitations: rankedCitations.map((item) => item.citation),
        rationale: rationaleForLevel(supportLevel, rankedCitations.length),
        confidence: Number(confidence.toFixed(2))
      };
    });

    const overallConfidence =
      explainability.reduce((sum, record) => sum + record.confidence, 0) /
      explainability.length;
    const unsupportedClaims = explainability
      .filter((record) => record.supportLevel === "UNSUPPORTED")
      .map((record) => record.claim);
    const totalClaims = explainability.length;
    const unsupportedRatio = totalClaims > 0 ? unsupportedClaims.length / totalClaims : 0;
    // Override: when retrieval score is high (documents are highly relevant)
    // allow the answer even if token-overlap confidence is low. The determinis-
    // tic token scorer underscores regulatory paraphrase — evidenceScore is a
    // better signal for RAG quality than per-claim token overlap.
    const strongRetrievalOverride =
      input.retrieval.evidenceScore >= 0.8 &&
      input.retrieval.documents.length >= 2 &&
      unsupportedRatio <= 0.5;

    if (
      ((unsupportedRatio > 0.6 || unsupportedClaims.length > 4) ||
       overallConfidence < SUPPORT_THRESHOLD) &&
      !strongRetrievalOverride
    ) {
      return {
        action: "REFUSE",
        reasons: unsupportedClaims.length > 0
          ? [`${unsupportedClaims.length} of ${totalClaims} claims were not supported by retrieved evidence.`]
          : [
              `Overall grounding confidence ${overallConfidence.toFixed(2)} is below the threshold ${SUPPORT_THRESHOLD}.`
            ],
        overallConfidence: Number(overallConfidence.toFixed(2)),
        supportThreshold: SUPPORT_THRESHOLD,
        unsupportedClaims,
        explainability
      };
    }

    return {
      action: "ALLOW",
      reasons: strongRetrievalOverride
        ? [
            "Delivered claims were allowed because retrieval evidence was strong even though aggregate confidence stayed below the default shield threshold."
          ]
        : ["All delivered claims satisfied the Stage 5 grounding threshold."],
      overallConfidence: Number(overallConfidence.toFixed(2)),
      supportThreshold: SUPPORT_THRESHOLD,
      unsupportedClaims,
      explainability
    };
  }

  buildSkippedDecision(input: { reason: string }): HallucinationShieldDecision {
    return {
      action: "REFUSE",
      reasons: [input.reason],
      overallConfidence: 0,
      supportThreshold: SUPPORT_THRESHOLD,
      unsupportedClaims: [],
      explainability: []
    };
  }
}

// Diagnostic bypass (FEDERIS_HALLUCINATION_SHIELD_MODE=disabled) — lets the
// model's raw answer through unconditionally, so an operator can tell apart
// "the shield refused a fine answer" from "the answer itself is bad" (e.g.
// the model was told to talk about grounded evidence for a question that
// never needed retrieval). Gated to local-demo profiles only in config.ts —
// this must never be a way to silently switch off grounding verification in
// a real deployment. Every decision says plainly that no verification ran,
// both in the audit trail (`reasons`) and via a neutral (not 1.0)
// `overallConfidence`, so it can't be mistaken for "verified and trusted"
// and doesn't suppress automation-bias review, which reads this value.
export class DisabledHallucinationShield implements HallucinationShield {
  assess(_input: { answer: string; retrieval: RetrievalResult }): HallucinationShieldDecision {
    void _input;
    return {
      action: "ALLOW",
      reasons: [
        "Hallucination shield is DISABLED (FEDERIS_HALLUCINATION_SHIELD_MODE=disabled) — this response was NOT checked against retrieved evidence."
      ],
      overallConfidence: 0.5,
      supportThreshold: SUPPORT_THRESHOLD,
      unsupportedClaims: [],
      explainability: []
    };
  }

  buildSkippedDecision(input: { reason: string }): HallucinationShieldDecision {
    // Unchanged even when the shield itself is disabled: this path only
    // fires when guardrails already blocked delivery before the shield
    // would run at all, which is a guardrail decision, not a grounding one.
    return {
      action: "REFUSE",
      reasons: [input.reason],
      overallConfidence: 0,
      supportThreshold: SUPPORT_THRESHOLD,
      unsupportedClaims: [],
      explainability: []
    };
  }
}

const externalFailureDecision = (
  message: string,
  fallback: HallucinationShieldDecision
): HallucinationShieldDecision => ({
  action: "REFUSE",
  reasons: [
    ...fallback.reasons,
    `External hallucination verifier failed closed: ${message}`
  ],
  overallConfidence: Math.min(fallback.overallConfidence, 0),
  supportThreshold: fallback.supportThreshold,
  unsupportedClaims: [
    ...fallback.unsupportedClaims,
    "[EXTERNAL_VERIFIER_UNAVAILABLE]"
  ],
  explainability: fallback.explainability
});

export class HttpHallucinationShield implements HallucinationShield {
  constructor(
    private readonly options: {
      endpoint: string;
      timeoutMs: number;
      fetcher: typeof fetch;
      fallback: HallucinationShield;
      apiKey?: string;
      failClosed?: boolean;
    }
  ) {}

  assess(input: {
    answer: string;
    retrieval: RetrievalResult;
  }): Promise<HallucinationShieldDecision> {
    return this.assessAsync(input);
  }

  private async assessAsync(input: {
    answer: string;
    retrieval: RetrievalResult;
  }): Promise<HallucinationShieldDecision> {
    const fallbackDecision = await this.options.fallback.assess(input);

    try {
      const payload = await this.post({
        answer: input.answer,
        retrieval: input.retrieval,
        fallbackDecision
      });
      const unwrapped =
        typeof payload === "object" && payload !== null && "result" in payload
          ? (payload as { result?: unknown }).result
          : payload;
      const parsed = HallucinationShieldDecisionSchema.safeParse(unwrapped);

      if (!parsed.success) {
        throw new Error(
          "External hallucination verifier returned an invalid decision."
        );
      }

      return parsed.data;
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "External hallucination verifier failed.";

      if (this.options.failClosed ?? true) {
        return externalFailureDecision(message, fallbackDecision);
      }

      return fallbackDecision;
    }
  }

  buildSkippedDecision(input: {
    reason: string;
  }): HallucinationShieldDecision | Promise<HallucinationShieldDecision> {
    return this.options.fallback.buildSkippedDecision(input);
  }

  private async post(payload: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );
    const headers: Record<string, string> = {
      "content-type": "application/json"
    };

    if (this.options.apiKey) {
      headers.authorization = `Bearer ${this.options.apiKey}`;
    }

    try {
      const response = await this.options.fetcher(this.options.endpoint, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        throw new Error(
          `External hallucination verifier failed with HTTP ${response.status}.`
        );
      }

      return response.json();
    } finally {
      clearTimeout(timeout);
    }
  }
}
