import { licensePolicyFor } from "@federis/contracts";

import type { BusinessCaseInput, PassportAttestationType } from "./policy/index.js";

// Model Factory is the one way a model enters the inventory and reaches a
// runtime, so the ledger's controls sit on it (RBI MRMF §§21, 26, 36): the
// request carries the §26 business case, its approval waits for the RMCB
// admin's decision on that case, and every deploy needs the tier's passport
// attestations and leaves a release manifest. Pure: only facts the request,
// the catalog record or the ledger hold; nothing is filled in.

export type RequestBusinessFacts = {
  businessUnit: string;
  operationalIntendedUse: string;
  targetCustomerImpact: "NONE" | "INDIRECT" | "DIRECT_ADVISORY" | "DIRECT_DECISIONING";
  financialMaterialityLevel: string;
  autonomyLevel: string;
  alternativesConsidered?: string | undefined;
  costBenefit?: string | undefined;
  fairnessEthicsAssessment?: string | undefined;
};

const CUSTOMER_IMPACT: Record<RequestBusinessFacts["targetCustomerImpact"], string> = {
  NONE: "none",
  INDIRECT: "indirect",
  DIRECT_ADVISORY: "direct, advisory",
  DIRECT_DECISIONING: "direct, decisioning"
};

/**
 * The §26 business case a Model Factory request states: rationale,
 * objectives and scope from what the requester declared, the alternatives,
 * cost-benefit and fairness assessment as they wrote them. Null when the
 * request has no text for one of them (requests made before the form asked).
 */
export const businessCaseFromRequest = (facts: RequestBusinessFacts): BusinessCaseInput | null => {
  const alternativesConsidered = facts.alternativesConsidered?.trim();
  const costBenefit = facts.costBenefit?.trim();
  const fairnessEthicsAssessment = facts.fairnessEthicsAssessment?.trim();
  if (!alternativesConsidered || !costBenefit || !fairnessEthicsAssessment) return null;
  return {
    rationale: `Requested by ${facts.businessUnit.trim()} for: ${facts.operationalIntendedUse.trim()}`,
    objectives: facts.operationalIntendedUse.trim(),
    scope:
      `Business unit: ${facts.businessUnit.trim()}. Customer impact: ${CUSTOMER_IMPACT[facts.targetCustomerImpact]}. ` +
      `Financial materiality: ${facts.financialMaterialityLevel}. Autonomy: ${facts.autonomyLevel}.`,
    alternativesConsidered,
    costBenefit,
    fairnessEthicsAssessment
  };
};

/** The dataset lineage (§28) as the ledger records it, without the model it belongs to. */
export type DatasetLineageStatement = {
  datasetName: string;
  source: string;
  legalBasis: string;
  licence: string;
  qualityChecks: Array<Record<string, unknown>>;
  representativenessNotes: string;
};

/** What a request says of its training data; every part in the requester's words. */
export type RequestTrainingData = {
  datasetName: string;
  source: string;
  legalBasis: string;
  licence: string;
  qualityChecks: readonly string[];
  representativenessNotes: string;
};

/**
 * The §28 dataset lineage a Model Factory request states. Null when there
 * is no statement or any part is blank: nothing is filled in, and a model
 * without lineage stays without it (the validation gate then says so).
 */
export const datasetLineageFromRequest = (statement: RequestTrainingData | undefined): DatasetLineageStatement | null => {
  if (!statement) return null;
  const datasetName = statement.datasetName.trim();
  const source = statement.source.trim();
  const legalBasis = statement.legalBasis.trim();
  const licence = statement.licence.trim();
  const representativenessNotes = statement.representativenessNotes.trim();
  const qualityChecks = statement.qualityChecks.map((check) => check.trim()).filter(Boolean).map((description) => ({ description }));
  if (!datasetName || !source || !legalBasis || !licence || !representativenessNotes || qualityChecks.length === 0) return null;
  return { datasetName, source, legalBasis, licence, qualityChecks, representativenessNotes };
};

export type BusinessCaseStatus = "PROPOSED" | "APPROVED" | "REJECTED";

/** Why Platform Admin approval of the request must wait; undefined once the RMCB admin approved the business case. */
export const businessCaseApprovalRefusal = (modelId: string, statuses: readonly BusinessCaseStatus[]): string | undefined => {
  if (statuses.includes("APPROVED")) return undefined;
  if (statuses.includes("PROPOSED")) {
    return `The business case for ${modelId} is awaiting the RMCB admin's decision (RBI MRMF §26). The request can be approved once the RMCB admin approves it in Lifecycle Gates.`;
  }
  if (statuses.includes("REJECTED")) {
    return `The RMCB admin rejected the business case for ${modelId} (RBI MRMF §26). Propose a revised business case in Lifecycle Gates; the request can be approved once it is approved.`;
  }
  return `${modelId} has no business case (RBI MRMF §26). Propose one in Lifecycle Gates; the request can be approved once the RMCB admin approves it.`;
};

/** The business case a model is governed by: an approved one, else the latest. */
export const governingBusinessCase = <T extends { status: BusinessCaseStatus; proposedAt: Date }>(cases: readonly T[]): T | null =>
  cases.find((entry) => entry.status === "APPROVED") ??
  [...cases].sort((left, right) => right.proposedAt.getTime() - left.proposedAt.getTime())[0] ??
  null;

export type AttestationRow = { attestationType: string; status: string; validFrom: Date; validUntil?: Date | null };

/** The tier's required attestations the model holds no current one of (as admission counts them). */
export const missingAttestations = (
  required: readonly PassportAttestationType[],
  attestations: readonly AttestationRow[],
  now: Date
): PassportAttestationType[] =>
  required.filter(
    (type) =>
      !attestations.some(
        (entry) =>
          entry.attestationType === type &&
          entry.status === "VALID" &&
          entry.validFrom <= now &&
          (!entry.validUntil || entry.validUntil > now)
      )
  );

export const attestationDeployRefusal = (modelId: string, tier: string, missing: readonly string[]): string | undefined =>
  missing.length === 0
    ? undefined
    : `${modelId} cannot be deployed: its ${tier} risk tier requires the passport attestation${missing.length > 1 ? "s" : ""} ${missing.join(", ")}, not recorded or not current. Record ${missing.length > 1 ? "them" : "it"} in Ledger Records › Attestations.`;

/** Served by the provider's API: the weights never leave the vendor. */
const PROVIDER_HOSTED_RUNTIMES = new Set(["external_openai", "external_anthropic", "bedrock"]);

export type LedgerOrigin = "INTERNAL" | "VENDOR" | "HYBRID" | "OPEN_SOURCE";

/**
 * The inventory origin of a catalog record. A third-party model is
 * OPEN_SOURCE when its weights are served here under an open-source licence
 * (Apache-2.0, MIT, BSD, as its model card states), else VENDOR — a
 * provider's API, or open weights under the publisher's own licence.
 */
export const ledgerOriginOf = (record: {
  runtimeTarget?: string | undefined;
  license?: string | undefined;
  mrmf?: { origin?: string | undefined } | undefined;
}): LedgerOrigin => {
  const origin = record.mrmf?.origin ?? "INTERNAL";
  if (origin === "INTERNAL" || origin === "HYBRID") return origin;
  const selfHosted = !PROVIDER_HOSTED_RUNTIMES.has(record.runtimeTarget ?? "");
  return selfHosted && record.license && licensePolicyFor(record.license) === "ALLOWED" ? "OPEN_SOURCE" : "VENDOR";
};

/**
 * The inventory lifecycle state of a catalog record. The ledger has no
 * OVERSIGHT_PENDING; awaiting the RMCB is its APPROVAL_PENDING.
 */
export const ledgerLifecycleStateOf = (record: { status: string; mrmf?: { lifecycleState?: string | undefined } | undefined }): string => {
  const state = record.mrmf?.lifecycleState ?? (record.status === "APPROVED" ? "ACTIVE" : "PROPOSED");
  return state === "OVERSIGHT_PENDING" ? "APPROVAL_PENDING" : state;
};

/**
 * The catalog origin a Model Factory request states by its source. Every
 * request names a published model (an "org/model" id on Hugging Face or
 * Ollama, or a custom registry): downloading or quantizing it brings in a
 * third party's model; fine-tuning it adds the organisation's own work to
 * it (HYBRID). The approver may still record another origin.
 */
export const originOfRequest = (request: { operationType: "DOWNLOAD" | "FINE_TUNE" | "QUANTIZE" }): "THIRD_PARTY" | "HYBRID" =>
  request.operationType === "FINE_TUNE" ? "HYBRID" : "THIRD_PARTY";

/**
 * The developer of record of a downloaded model: its publisher as
 * "vendor:<publisher>" (the Hugging Face namespace, also behind an Ollama
 * "hf.co/" name). Undefined when the source names no publisher.
 */
export const vendorDeveloperOf = (sourceModelId: string): string | undefined => {
  const path = sourceModelId.trim().replace(/^(?:https?:\/\/)?(?:hf\.co|huggingface\.co)\//iu, "");
  const slash = path.indexOf("/");
  const publisher = slash > 0 ? path.slice(0, slash).trim() : "";
  return publisher ? `vendor:${publisher}` : undefined;
};

/** §36: return to the previous release's version, when there is one; none otherwise (shown as missing). */
export const rollbackPlanFor = (
  previousVersionId: string | null
): { procedure: string; rollbackToVersionId: string; triggers: string[] } | null =>
  previousVersionId
    ? // No trigger is recorded for it: the deploy states none.
      { procedure: `Redeploy the previous release, model version ${previousVersionId}.`, rollbackToVersionId: previousVersionId, triggers: [] }
    : null;
