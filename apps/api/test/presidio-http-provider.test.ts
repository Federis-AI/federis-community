import { describe, expect, it } from "vitest";
import type { GuardrailDecision, InferenceResult, PreGuardrailResult, RetrievalResult } from "@federis/contracts";

import { DEFAULT_PRESIDIO_ENTITIES, PresidioHttpGuardrailProvider } from "../src/infrastructure/guardrails-engine.js";
import type { TokenVault } from "../src/domain/ports.js";

type Finding = { entity_type: string; start: number; end: number; score: number };

const analyzer = (findFor: (text: string) => Finding[]) => {
  const calls: Array<{ text: string; language: string; entities: string[]; score_threshold: number }> = [];
  const fetcher = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as (typeof calls)[number];
    calls.push(body);
    return new Response(JSON.stringify(findFor(body.text)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, fetcher };
};

// Finds every run of 12 digits (stand-in for the analyzer's Aadhaar recognizer).
const aadhaarFinder = (text: string): Finding[] =>
  [...text.matchAll(/\d{12}/gu)].map((m) => ({ entity_type: "IN_AADHAAR", start: m.index!, end: m.index! + 12, score: 0.9 }));

const vault = (): TokenVault & { values: string[] } => {
  const values: string[] = [];
  return {
    values,
    tokenize: ({ label, value }) => {
      values.push(value);
      return { token: `tok_${values.length}`, label, createdAt: "2026-09-26T00:00:00.000Z" };
    },
    unmask: () => {
      throw new Error("not used");
    },
    describe: () => ({ mode: "file", reversible: true, externalized: false })
  };
};

const localResult = (question: string): PreGuardrailResult => ({
  action: "ALLOW",
  sanitizedQuestion: question,
  reasons: [],
  interventions: []
});

const provider = (fetcher: typeof fetch, tokenVault?: TokenVault, failClosed = true) =>
  new PresidioHttpGuardrailProvider({ analyzerUrl: "http://presidio.test", fetcher, timeoutMs: 1000, failClosed, ...(tokenVault ? { tokenVault } : {}) });

describe("PresidioHttpGuardrailProvider", () => {
  it("gives a long text time in proportion to its length, and still fails when Presidio doesn't answer in it", async () => {
    // Presidio answers after 3 s — about what 3,000 characters take on a laptop CPU.
    const slow = (async (_url: string | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response("[]", { status: 200 })), 3_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      })) as typeof fetch;
    const text = "branch notice ".repeat(215); // ~3,000 characters
    const scaled = new PresidioHttpGuardrailProvider({ analyzerUrl: "http://presidio.test", fetcher: slow, timeoutMs: 1500, timeoutPerThousandCharsMs: 1000, failClosed: true });
    await expect(scaled.inspectInput({ question: text, localResult: localResult(text) })).resolves.toBeDefined();
    const flat = new PresidioHttpGuardrailProvider({ analyzerUrl: "http://presidio.test", fetcher: slow, timeoutMs: 1500, failClosed: true });
    await expect(flat.inspectInput({ question: text, localResult: localResult(text) })).rejects.toThrow();
  }, 15_000);


  it("tokenizes identifiers through the token vault with the built-in maskers' placeholder format", async () => {
    const { fetcher } = analyzer(aadhaarFinder);
    const tokenVault = vault();
    const result = await provider(fetcher, tokenVault).inspectInput({
      question: "my aadhaar is 234567890123 please check",
      localResult: localResult("my aadhaar is 234567890123 please check")
    });
    expect(result?.sanitizedQuestion).toBe("my aadhaar is [REDACTED_AADHAAR]{token:tok_1} please check");
    expect(tokenVault.values).toEqual(["234567890123"]);
    expect(result?.interventions.at(-1)?.type).toBe("PII_TOKENIZE");
  });

  it("sends Devanagari text to the Hindi recognizers, with Devanagari digits normalized", async () => {
    const { calls, fetcher } = analyzer(aadhaarFinder);
    const text = "मेरा आधार २३४५६७८९०१२३ है";
    const result = await provider(fetcher, vault()).inspectInput({ question: text, localResult: localResult(text) });
    expect(calls[0]).toMatchObject({ language: "hi", text: "मेरा आधार 234567890123 है" });
    // Masked in the ORIGINAL text at the same offsets.
    expect(result?.sanitizedQuestion).toBe("मेरा आधार [REDACTED_AADHAAR]{token:tok_1} है");
  });

  it("sends Latin text (English, Hinglish) to English, and only identifier entities by default", async () => {
    const { calls, fetcher } = analyzer(() => []);
    await provider(fetcher).inspectInput({ question: "mera aadhaar check karo", localResult: localResult("x") });
    expect(calls[0]!.language).toBe("en");
    expect(calls[0]!.entities).toEqual(DEFAULT_PRESIDIO_ENTITIES);
    expect(calls[0]!.entities).not.toContain("PERSON");
    expect(calls[0]!.entities).not.toContain("LOCATION");
  });

  it("never re-masks inside a placeholder an earlier layer wrote", async () => {
    const question = "id [REDACTED_ACCOUNT]{token:abc123456789012} and 234567890123";
    const { fetcher } = analyzer(aadhaarFinder);
    const result = await provider(fetcher, vault()).inspectInput({ question, localResult: localResult(question) });
    expect(result?.sanitizedQuestion).toBe("id [REDACTED_ACCOUNT]{token:abc123456789012} and [REDACTED_AADHAAR]{token:tok_1}");
  });

  it("returns the local result unchanged when nothing is found", async () => {
    const { fetcher } = analyzer(() => []);
    const local = localResult("hello");
    expect(await provider(fetcher).inspectInput({ question: "hello", localResult: local })).toBe(local);
  });

  it("retries Hindi text as English against an analyzer without a Hindi pipeline (stock Presidio)", async () => {
    const languages: string[] = [];
    const fetcher = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { language: string; text: string };
      languages.push(body.language);
      return body.language === "hi"
        ? new Response("No matching recognizers were found to serve the request.", { status: 500 })
        : new Response(JSON.stringify(aadhaarFinder(body.text)), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const text = "मेरा आधार २३४५६७८९०१२३ है";
    const result = await provider(fetcher, vault()).inspectInput({ question: text, localResult: localResult(text) });
    expect(languages).toEqual(["hi", "en"]);
    expect(result?.sanitizedQuestion).toBe("मेरा आधार [REDACTED_AADHAAR]{token:tok_1} है");
  });

  it("propagates analyzer failures (fails closed in the layered engine) instead of reporting no PII", async () => {
    const down = (async () => new Response("unavailable", { status: 503 })) as typeof fetch;
    const p = provider(down);
    expect(p.failClosed).toBe(true);
    await expect(p.inspectInput({ question: "234567890123", localResult: localResult("x") })).rejects.toThrow("status 503");
  });

  it("masks PII the model produced, but leaves values the local layer restored for an authorized viewer", async () => {
    // Raw answer: the user's own Aadhaar is still a placeholder; the model
    // also invented a different number.
    const raw = "Your Aadhaar [REDACTED_AADHAAR]{token:tok_9} is linked; also try 987654321098.";
    const restored = "Your Aadhaar 234567890123 is linked; also try 987654321098.";
    const { fetcher } = analyzer(aadhaarFinder);
    const decision = await provider(fetcher).reviewOutput({
      question: "q",
      sanitizedQuestion: "q",
      retrieval: {} as RetrievalResult,
      inference: { answer: raw } as InferenceResult,
      preProcessing: localResult("q"),
      localDecision: {
        action: "MODIFY",
        reasons: [],
        modifiedAnswer: restored,
        postProcessing: { action: "MODIFY", reasons: [], interventions: [] }
      } as unknown as GuardrailDecision
    });
    expect(decision?.modifiedAnswer).toBe("Your Aadhaar 234567890123 is linked; also try [REDACTED_AADHAAR].");
  });
});
