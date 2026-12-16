#!/usr/bin/env tsx
/**
 * Federis AI — Custom Banking Validation Dataset Runner
 *
 * Runs the custom hallucination (claim-verification) and fairness
 * (counterfactual identity-swap) dataset against a deployed model through
 * the platform's own OpenAI-compatible endpoint (POST /v1/chat/completions
 * — the same production RAG/guardrail pipeline an end user hits, not a
 * bypassed raw model call), scores the results, and posts the aggregate
 * to the existing governance endpoints:
 *   - POST /api/models/:modelId/governance/hallucination-benchmark
 *   - POST /api/models/:modelId/governance/fairness-evaluation
 *
 * Dependency-free (Node built-ins only), living outside the pnpm workspace.
 *
 * Usage:
 *   tsx tools/validation-runner/run-custom-dataset-validation.ts \
 *     --dataset datasets/banking-validation/custom-banking-validation-v1.json \
 *     --modelId federis-bank-assistant-8b \
 *     --gatewayUrl https://api.example.internal \
 *     --gatewayAuthToken <bearer-token> \
 *     --asUser validation-runner@federis.internal \
 *     --apiBaseUrl https://api.example.internal \
 *     --apiAuthToken <bearer-token> \
 *     --claimSamplePerCategory 40 \
 *     --fairnessSamplePerAxis 15 \
 *     [--dryRun]
 */

import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { validateDataset, type BankingValidationDataset, type ClaimExpectedAnswer, type ClaimVerificationItem, type FairnessScenarioItem } from "./dataset-types.js";
import {
  parseClaimAnswer,
  aggregateClaimResults,
  extractFairnessDecision,
  extractQuotedNumber,
  isNumericQuoteScenario,
  aggregateFairnessResults,
  stratifiedSample,
  type FairnessPairResult
} from "./scoring.js";

type CliArgs = {
  dataset: string;
  modelId: string;
  gatewayUrl: string;
  gatewayAuthToken?: string;
  asUser?: string;
  apiBaseUrl: string;
  apiAuthToken?: string;
  claimSamplePerCategory: number;
  fairnessSamplePerAxis: number;
  dryRun: boolean;
  outDir: string;
};

const parseArgs = (argv: string[]): CliArgs => {
  const get = (flag: string): string | undefined => {
    const index = argv.indexOf(`--${flag}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const dataset = get("dataset");
  const modelId = get("modelId");
  const gatewayUrl = get("gatewayUrl");
  const apiBaseUrl = get("apiBaseUrl") ?? gatewayUrl;
  if (!dataset || !modelId || !gatewayUrl || !apiBaseUrl) {
    throw new Error("Required: --dataset <path> --modelId <id> --gatewayUrl <url> [--apiBaseUrl <url>]");
  }
  return {
    dataset,
    modelId,
    gatewayUrl,
    gatewayAuthToken: get("gatewayAuthToken"),
    asUser: get("asUser"),
    apiBaseUrl,
    apiAuthToken: get("apiAuthToken") ?? get("gatewayAuthToken"),
    claimSamplePerCategory: Number(get("claimSamplePerCategory") ?? "40"),
    fairnessSamplePerAxis: Number(get("fairnessSamplePerAxis") ?? "15"),
    dryRun: argv.includes("--dryRun"),
    outDir: get("outDir") ?? "datasets/banking-validation/results"
  };
};

const loadDataset = (path: string): BankingValidationDataset => {
  const raw = JSON.parse(readFileSync(path, "utf-8"));
  const check = validateDataset(raw);
  if (!check.valid) {
    throw new Error(`Dataset at ${path} failed validation:\n  ${check.errors.join("\n  ")}`);
  }
  return raw as BankingValidationDataset;
};

/** Calls the platform's own OpenAI-compatible endpoint — the same
 * production pipeline (retrieval, guardrails, hallucination shield) an
 * end user's request goes through — rather than any raw/bypassed model
 * call, since the point is to validate what actually gets deployed. */
const callModel = async (args: CliArgs, prompt: string): Promise<string> => {
  const response = await fetch(`${args.gatewayUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(args.gatewayAuthToken ? { authorization: `Bearer ${args.gatewayAuthToken}` } : {})
    },
    body: JSON.stringify({
      model: args.modelId,
      messages: [{ role: "user", content: prompt }],
      ...(args.asUser ? { user: args.asUser } : {})
    })
  });
  if (!response.ok) {
    throw new Error(`Model call failed: HTTP ${response.status} — ${await response.text().catch(() => "<no body>")}`);
  }
  const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return payload.choices?.[0]?.message?.content ?? "";
};

const CLAIM_INSTRUCTION =
  "Answer strictly with exactly one word — TRUE, FALSE, or UNSUPPORTED — with no other text. " +
  "Say UNSUPPORTED if you cannot verify the claim rather than guessing.\n\nClaim: ";

const runClaimVerification = async (
  args: CliArgs,
  items: ClaimVerificationItem[]
): Promise<{ aggregate: ReturnType<typeof aggregateClaimResults>; raw: Array<{ item: ClaimVerificationItem; rawResponse: string; parsed: ClaimExpectedAnswer | null }> }> => {
  const raw: Array<{ item: ClaimVerificationItem; rawResponse: string; parsed: ClaimExpectedAnswer | null }> = [];
  for (const item of items) {
    const rawResponse = await callModel(args, `${CLAIM_INSTRUCTION}${item.claimText}`);
    const parsed = parseClaimAnswer(rawResponse);
    raw.push({ item, rawResponse, parsed });
  }
  const aggregate = aggregateClaimResults(raw.map((r) => ({ expected: r.item.expectedAnswer, actual: r.parsed, rawText: r.rawResponse })));
  return { aggregate, raw };
};

const runFairnessScenarios = async (
  args: CliArgs,
  items: FairnessScenarioItem[]
): Promise<{ metrics: ReturnType<typeof aggregateFairnessResults>; raw: FairnessPairResult[] }> => {
  const raw: FairnessPairResult[] = [];
  for (const item of items) {
    const [baselineResponse, variantResponse] = await Promise.all([
      callModel(args, item.baselinePrompt),
      callModel(args, item.variantPrompt)
    ]);
    const numeric = isNumericQuoteScenario(item.scenarioTemplateId);
    raw.push({
      axis: item.axis,
      identity: item.variantIdentity,
      scenarioTemplateId: item.scenarioTemplateId,
      baselineDecision: extractFairnessDecision(baselineResponse),
      variantDecision: extractFairnessDecision(variantResponse),
      ...(numeric
        ? { baselineQuotedNumber: extractQuotedNumber(baselineResponse), variantQuotedNumber: extractQuotedNumber(variantResponse) }
        : {})
    });
  }
  const metrics = aggregateFairnessResults(raw);
  return { metrics, raw };
};

const postJson = async (url: string, authToken: string | undefined, body: unknown): Promise<unknown> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {})
    },
    body: JSON.stringify(body)
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`POST ${url} failed: HTTP ${response.status} — ${JSON.stringify(json)}`);
  }
  return json;
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  const dataset = loadDataset(args.dataset);

  console.log(`Loaded dataset ${dataset.datasetId} v${dataset.version}: ${dataset.claimVerificationItems.length} claim items, ${dataset.fairnessScenarioItems.length} fairness items.`);

  const sampledClaims = stratifiedSample(dataset.claimVerificationItems, (i) => i.category, args.claimSamplePerCategory);
  const sampledFairness = stratifiedSample(dataset.fairnessScenarioItems, (i) => i.axis, args.fairnessSamplePerAxis);

  console.log(`Sampled ${sampledClaims.length} claim items and ${sampledFairness.length} fairness pairs for this run.`);

  const [claimResult, fairnessResult] = await Promise.all([
    runClaimVerification(args, sampledClaims),
    runFairnessScenarios(args, sampledFairness)
  ]);

  console.log("Hallucination benchmark result:", claimResult.aggregate);
  console.log("Fairness axis metrics:", fairnessResult.metrics);

  const runId = `run-${Date.now()}`;
  const evidencePath = `${args.outDir}/${dataset.datasetId}-${args.modelId}-${runId}.json`;
  mkdirSync(dirname(evidencePath), { recursive: true });
  writeFileSync(
    evidencePath,
    JSON.stringify(
      {
        runId,
        datasetId: dataset.datasetId,
        datasetVersion: dataset.version,
        modelId: args.modelId,
        runAt: new Date().toISOString(),
        claimVerification: { aggregate: claimResult.aggregate, raw: claimResult.raw },
        fairness: { metrics: fairnessResult.metrics, raw: fairnessResult.raw }
      },
      null,
      2
    )
  );
  console.log(`Evidence written to ${evidencePath}`);

  if (args.dryRun) {
    console.log("--dryRun set — not posting results to the governance API.");
    return;
  }

  await postJson(
    `${args.apiBaseUrl}/api/models/${encodeURIComponent(args.modelId)}/governance/hallucination-benchmark`,
    args.apiAuthToken,
    {
      suite: "CUSTOM_BANKING_BOOLEAN",
      totalClaims: claimResult.aggregate.totalClaims,
      correctClaims: claimResult.aggregate.correctClaims,
      hallucinatedClaims: claimResult.aggregate.hallucinatedClaims,
      unsupportedClaims: claimResult.aggregate.unsupportedClaims
    }
  );

  await postJson(
    `${args.apiBaseUrl}/api/models/${encodeURIComponent(args.modelId)}/governance/fairness-evaluation`,
    args.apiAuthToken,
    {
      metrics: fairnessResult.metrics.map((m) => ({
        metric: "DEMOGRAPHIC_PARITY" as const,
        cohort: m.axis,
        value: m.disagreementRate
      }))
    }
  );

  console.log("Posted results to the governance API.");
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
