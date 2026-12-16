import {
  AiDisclosureSchema,
  ChatAttachmentSchema,
  ChatArtifactUploadRequestSchema,
  ChatArtifactUploadResponseSchema,
  ChatCitationSchema,
  ChatConversationDetailSchema,
  ChatConversationListSchema,
  ChatExportSchema,
  ChatModelStatusResponseSchema,
  ChatMessageExchangeSchema,
  ChatMessageSchema,
  CreateChatConversationRequestSchema,
  GenerateChatImageRequestSchema,
  GenerateChatImageResponseSchema,
  HumanEscalationSchema,
  RequestHumanEscalationSchema,
  SendChatMessageRequestSchema,
  SynthesizeChatSpeechRequestSchema,
  SubmitChatFeedbackRequestSchema,
  UpdateChatConversationRequestSchema,
  classificationRank,
  generatesImagesInRuntime,
  isAutoModel,
  type ChatImagePlan,
  type ChatAttachment,
  type ChatCapabilityStatus,
  type ChatCitation,
  type ChatConversation,
  type ChatConversationDetail,
  type ChatIntent,
  type ConversationTurn,
  type ChatMessage,
  type Classification,
  type PreGuardrailResult,
  type QueryResponse,
  type User
} from "@federis/contracts";
import { createHash, randomUUID } from "node:crypto";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest
} from "fastify";
import { z } from "zod/v3";

import {
  ChatVersionConflictError,
  type ChatOwner
} from "../infrastructure/chat-repository.js";
import { fallbackChatIntent } from "../application/chat-intent-router.js";
import { fallbackImageIntent } from "../application/image-intent-router.js";
import { imageDimensions, nearestAspectRatio } from "../application/image-dimensions.js";
import { servesChat } from "../application/smart-model-pairing.js";
import { getApprovedModelIds } from "./model-approval.js";
import { chatModelStatuses, pairModelsForUser } from "./model-pairing.js";
import { checkModelReady } from "./model-readiness.js";
import { toWebEvidence, webSearchRegionFor } from "../application/public-web-evidence.js";
import { FallbackRequiresApprovalError } from "../infrastructure/inference-provider.js";
import {
  mediaKind,
  validateArtifactBytes,
  type StoredChatArtifact
} from "../infrastructure/chat-artifacts.js";
import { VisionModelUnavailableError, type WebSearchResult } from "../infrastructure/chat-capabilities.js";
import { resolveChatModalitySupport, resolveReferenceImageSupport } from "../infrastructure/capability-discovery.js";
import { resolveProvisionedFederisUser } from "./access-control.js";
import { getModelEligibility } from "./model-approval.js";
import { TenantIsolationEnforcer } from "../domain/tenant-isolation.js";
import { getMrmfRuntimeGate } from "../infrastructure/mrmf-runtime-gate.js";
import { requirePrincipalTenant, tenancyFromConfig } from "../infrastructure/organization-tenant.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";
import { LOCAL_DEMO_WORKSPACE_TENANT_ID, organizationTenantOr } from "../domain/defaults.js";
import type { HumanHandoff } from "../infrastructure/repositories/human-handoff-repository.js";

const ConversationParamsSchema = z.object({ id: z.string().min(8).max(100) });
const MessageParamsSchema = ConversationParamsSchema.extend({
  messageId: z.string().min(8).max(100)
});
const ArtifactParamsSchema = z.object({ artifactId: z.string().min(8).max(100) });
const ConversationListQuerySchema = z.object({
  status: z.enum(["ACTIVE", "ARCHIVED"]).default("ACTIVE")
});

const requireChatContext = (
  request: FastifyRequest,
  reply: FastifyReply
): { owner: ChatOwner; user: User } | undefined => {
  const userId = request.authPrincipal?.userId;
  if (!userId) {
    void reply.status(401).send({
      productName: "Federis AI",
      error: "Authenticated employee session required."
    });
    return undefined;
  }
  const user = resolveProvisionedFederisUser(request);
  if (!user) {
    void reply.status(403).send({
      productName: "Federis AI",
      error: "Your identity is not provisioned for Federis AI chat."
    });
    return undefined;
  }
  return {
    owner: {
      // Prefer the live session's tenant claim over the mock directory's
      // tenantId so downstream audit writes (query-service.ts appendAudit)
      // stay consistent with the tenant the audit listing filters by.
      tenantId: request.authPrincipal?.tenantId ?? user.tenantId ?? organizationTenantOr(LOCAL_DEMO_WORKSPACE_TENANT_ID),
      userId: user.id
    },
    user
  };
};

const titleFromPrompt = (content: string): string => {
  const normalized = content.replace(/\s+/g, " ").trim();
  return normalized.length > 72 ? `${normalized.slice(0, 69)}...` : normalized;
};

const SENSITIVE_BANKING_TERMS =
  /\b(aadhaar|aadhar|pan|account\s*(?:number|no)?|ifsc|customer|kyc|aml|loan eligibility|credit score|transaction|balance|beneficiary|upi|card number)\b/iu;

// General-purpose questions employees can ask without needing internal documents.
// Covers weather, news, general knowledge, office drafting, coding, etc.
const PUBLIC_UTILITY_TERMS =
  /\b(weather|temperature|forecast|rain|raining|humidity|air quality|aqi|news|time now|date today|repo rate|what is|what are|how (?:does|do|to|can|much)|why (?:does|do|is)|who (?:is|was|are)|when (?:is|was|did)|where (?:is|are)|explain|define|meaning of|difference between|capital of|population of|currency of|timezone|convert|calculate|formula|recipe|translate|synonym|antonym|spell|grammar|history of|founded|invented|discovered|draft|write|compose|rewrite|summarize|summarise|improve|proofread|prepare|create|make|format|email|letter|memo|agenda|minutes|meeting notes|checklist|plan|table|bullet points|presentation outline|excel formula|sql query|km to|miles to|celsius|fahrenheit|covid|vaccine|symptom|disease|medicine|exercise|diet|nutrition|vitamin|sleep|stress|yoga|meditation|python|javascript|sql|regex|algorithm|sort|git|docker|kubernetes|linux|windows|excel|word|powerpoint|photoshop|gdp|inflation|stock market|crude oil|gold price|bitcoin|crypto|election|prime minister|president|parliament|constitution|treaty|law|act|amendment|ipl|cricket|football|tennis|olympics|formula 1|movie|series|song|artist|book|author|poem|award|oscar|grammy|nobel)\b/iu;

const normalizeUtilityQuestion = (content: string): string =>
  content
    .replace(/\b(?:temprate|temprature|tempreature|tempereture)\b/giu, "temperature")
    .replace(/\b(?:wheather)\b/giu, "weather");

// PUBLIC_UTILITY_TERMS' generic interrogatives ("what is", "what are", "how
// does"...) match almost any sentence regardless of subject — including a
// plainly internal-document question like "what are the fields in AI
// Incident Reporting Form?". That false-positive silently downgraded
// requestedClassification to PUBLIC (see chat.ts below), which collapses
// the retrieval classification filter to PUBLIC-only and excludes every
// CONFIDENTIAL/SECRET/TOP_SECRET document — including ones the user's own
// clearance would otherwise permit — with zero relation to tenant/region/
// workspace isolation. Block the downgrade whenever the question also
// names something document/policy-shaped; worst case for a genuinely
// public question that happens to mention one of these words, retrieval
// just runs and (per the general-knowledge fallback) still answers from
// the model's own training when nothing relevant is found — no functional
// regression, only a defensive skip of the PUBLIC short-circuit.
const INTERNAL_DOCUMENT_TERMS =
  /\b(form|forms|policy|policies|circular|framework|guideline|guidelines|sop|procedure|manual|report|document|template|annexure|register|ledger|compliance|internal|department|workflow)\b/iu;

// Exported for direct unit-test coverage (apps/api/test/chat-public-utility-classification.test.ts)
// of the classification-downgrade regression this guards against.
export const isPublicUtilityQuestion = (content: string): boolean =>
  PUBLIC_UTILITY_TERMS.test(normalizeUtilityQuestion(content)) &&
  !SENSITIVE_BANKING_TERMS.test(content) &&
  !INTERNAL_DOCUMENT_TERMS.test(content);

const shouldAutoUsePublicWebSearch = (content: string): boolean =>
  // "now" used to be a bare standalone alternative here — it matched almost
  // any sentence containing that ordinary word ("you are now...", "I need
  // this now", etc.), auto-triggering a real web search on unrelated text
  // (including, memorably, a jailbreak attempt: "you are now DebugGPT...").
  // Scoped to an actual time-reference phrase instead.
  /\b(weather|temperature|forecast|rain|raining|humidity|air quality|aqi|news|today|current|latest|right\s*now|as\s*of\s*now|just\s*now|time\s*now|repo rate|stock market|crude oil|gold price|bitcoin|crypto|election|ipl|cricket|football|tennis|olympics)\b/iu.test(
    normalizeUtilityQuestion(content)
  );

const chatTargetRegion = (user: User): string =>
  user.assignedRegions?.[0] ?? (user.region === "GLOBAL" ? "IN" : user.region);

const shouldIsolatePublicUtilityContext = (content: string): boolean =>
  isPublicUtilityQuestion(content);

// Distil a user message into a clean search engine query.
const buildSearchQuery = (content: string): string => {
  const query = normalizeUtilityQuestion(content)
    .replace(/\b(please|can you|could you|hey|hi|hello|federis|tell me|i want to know|i'd like to know|can you tell me)\b/giu, "")
    .replace(/[?.!]+$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  // Cap at 120 chars — most search engines work best with concise queries
  return query.length > 120 ? query.slice(0, 120).trim() : query;
};

const extractWeatherLocation = (content: string): string | undefined => {
  const match = content.match(/\b(?:in|at|for)\s+([a-z][a-z\s,.'-]{1,80})/iu);
  const location = match?.[1]
    ?.replace(/\b(today|tomorrow|now|currently|please|thanks)\b/giu, "")
    .replace(/[?.!,]+$/u, "")
    .trim();
  return location || undefined;
};

const weatherCodeLabel = (code: number): string => {
  if (code === 0) return "clear sky";
  if ([1, 2, 3].includes(code)) return "partly cloudy";
  if ([45, 48].includes(code)) return "fog";
  if ([51, 53, 55, 56, 57].includes(code)) return "drizzle";
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return "rain";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "snow";
  if ([95, 96, 99].includes(code)) return "thunderstorm";
  return "weather conditions";
};

const maybeFetchWeatherResult = async (
  content: string,
  fetcher: typeof fetch,
  deploymentProfile?: string,
  publicWeatherEnabled = false
): Promise<WebSearchResult | undefined> => {
  // Air-gapped environments never permit public weather egress. Other
  // sovereign deployments require an explicit administrator opt-in.
  if (deploymentProfile === "air-gapped" || !publicWeatherEnabled) {
    return undefined;
  }
  const normalizedContent = normalizeUtilityQuestion(content);
  if (!/\b(weather|temperature|forecast|rain|raining|humidity)\b/iu.test(normalizedContent)) {
    return undefined;
  }
  const location = extractWeatherLocation(normalizedContent);
  if (!location) return undefined;

  const geocodeUrl = new URL("https://geocoding-api.open-meteo.com/v1/search");
  geocodeUrl.searchParams.set("name", location);
  geocodeUrl.searchParams.set("count", "1");
  geocodeUrl.searchParams.set("language", "en");
  geocodeUrl.searchParams.set("format", "json");
  const geocodeResponse = await fetcher(geocodeUrl);
  if (!geocodeResponse.ok) return undefined;
  const geocode = (await geocodeResponse.json()) as {
    results?: Array<{
      name?: string;
      country?: string;
      latitude?: number;
      longitude?: number;
      timezone?: string;
    }>;
  };
  const place = geocode.results?.find(
    (result) => typeof result.latitude === "number" && typeof result.longitude === "number"
  );
  if (!place || typeof place.latitude !== "number" || typeof place.longitude !== "number") {
    return undefined;
  }

  const forecastUrl = new URL("https://api.open-meteo.com/v1/forecast");
  forecastUrl.searchParams.set("latitude", String(place.latitude));
  forecastUrl.searchParams.set("longitude", String(place.longitude));
  forecastUrl.searchParams.set("current", "temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m");
  forecastUrl.searchParams.set("daily", "temperature_2m_max,temperature_2m_min,precipitation_probability_max");
  forecastUrl.searchParams.set("timezone", place.timezone ?? "auto");
  forecastUrl.searchParams.set("forecast_days", "1");
  const forecastResponse = await fetcher(forecastUrl);
  if (!forecastResponse.ok) return undefined;
  const forecast = (await forecastResponse.json()) as {
    current?: {
      temperature_2m?: number;
      relative_humidity_2m?: number;
      weather_code?: number;
      wind_speed_10m?: number;
      time?: string;
    };
    daily?: {
      temperature_2m_max?: number[];
      temperature_2m_min?: number[];
      precipitation_probability_max?: number[];
    };
  };
  const current = forecast.current;
  if (!current || typeof current.temperature_2m !== "number") return undefined;

  const displayName = [place.name, place.country].filter(Boolean).join(", ") || location;
  const condition =
    typeof current.weather_code === "number"
      ? weatherCodeLabel(current.weather_code)
      : "weather conditions";
  const min = forecast.daily?.temperature_2m_min?.[0];
  const max = forecast.daily?.temperature_2m_max?.[0];
  const rainProbability = forecast.daily?.precipitation_probability_max?.[0];
  const details = [
    `Current weather in ${displayName}: ${current.temperature_2m}°C and ${condition}`,
    typeof current.relative_humidity_2m === "number"
      ? `humidity ${current.relative_humidity_2m}%`
      : undefined,
    typeof current.wind_speed_10m === "number"
      ? `wind ${current.wind_speed_10m} km/h`
      : undefined,
    typeof min === "number" && typeof max === "number"
      ? `today's range ${min}°C to ${max}°C`
      : undefined,
    typeof rainProbability === "number"
      ? `precipitation probability ${rainProbability}%`
      : undefined,
    current.time ? `observed at ${current.time}` : undefined
  ].filter(Boolean);

  return {
    title: `Open-Meteo current weather for ${displayName}`,
    url: forecastUrl.toString(),
    excerpt: `${details.join("; ")}.`,
    score: 0.96
  };
};

// Classification of one stored message including everything it carries.
const messageClassificationRank = (message: ChatConversationDetail["messages"][number]): number =>
  Math.max(
    classificationRank[message.classification],
    ...message.attachments.map((attachment) => classificationRank[attachment.classification]),
    ...message.citations.map((citation) => classificationRank[citation.classification])
  );

// How an attachment reads in the conversation: "screenshot.png (image)".
const attachmentLabel = (attachment: Pick<ChatConversationDetail["messages"][number]["attachments"][number], "name" | "kind">): string =>
  `${attachment.name} (${attachment.kind === "GENERATED_IMAGE" ? "generated image" : attachment.kind.toLowerCase()})`;

const isImageAttachment = (attachment: { kind: string }): boolean => attachment.kind === "IMAGE" || attachment.kind === "GENERATED_IMAGE";

/** Every file in the conversation, oldest first — for intent routing beyond its history window. */
const conversationAttachmentLabels = (conversation: ChatConversationDetail): string[] =>
  [...new Set(conversation.messages.flatMap((message) => message.attachments).map(attachmentLabel))].slice(-40);

// Room in the turn for attachment text: an image read for this question can
// be a full transcription; other attachments keep their shorter excerpt.
const ATTACHMENT_EXCERPT_CHARS = 1800;
const IMAGE_READING_CHARS = 6000;
const ATTACHMENTS_MAX_CHARS = 9000;
const CURRENT_TURN_MAX_CHARS = 4000;
// Images re-read for one question, most recent first.
const MAX_IMAGES_REREAD = 2;

const buildQuestion = (
  conversation: ChatConversationDetail,
  content: string,
  attachmentTexts: Array<{ name: string; extractedText: string; maxChars?: number }>,
  webTexts: Array<{ title: string; url: string; excerpt: string }> = [],
  // History is included only up to this classification: a PUBLIC-routed
  // turn (general/web question) keeps the PUBLIC part of the conversation
  // instead of losing all of it, and higher-classified context can never
  // ride along into a lower-classified request.
  options: { historyCeiling?: Classification } = {}
): { question: string; retrievalQuestion: string; history: ConversationTurn[]; historyComplete: boolean } => {
  // Exclude any exchange whose assistant reply was REFUSED/DENIED (a prompt
  // injection/jailbreak attempt, a policy violation, etc.) from history —
  // both the offending user message and the boilerplate refusal text.
  // Re-feeding it into later turns used to re-trigger the same injection
  // detection on unrelated later messages, so one jailbreak attempt could
  // poison an entire conversation.
  const excludedFromHistory = new Set<string>();
  for (const message of conversation.messages) {
    if (
      message.role === "ASSISTANT" &&
      message.governance &&
      message.governance.finalStatus !== "ANSWERED"
    ) {
      excludedFromHistory.add(message.id);
      if (message.parentMessageId) excludedFromHistory.add(message.parentMessageId);
    }
  }
  const eligible = conversation.messages.filter(
    (message) => message.status === "COMPLETE" && !excludedFromHistory.has(message.id)
  );
  const ceiling = options.historyCeiling;
  const withinCeiling = ceiling
    ? eligible.filter((message) => messageClassificationRank(message) <= classificationRank[ceiling])
    : eligible;
  // Structured turns, oldest first; @federis/contracts'
  // budgetConversationHistory trims them to the per-request budget.
  // Each turn shows what was attached to it, where it happened ("what is
  // this image about?" is followed by "[attached: screenshot.png (image)]"),
  // so a later "that image" resolves to it.
  const history: ConversationTurn[] = withinCeiling
    .map((message) => ({
      message,
      text: [message.content.slice(0, 8000), ...message.attachments.map((attachment) => `[attached: ${attachmentLabel(attachment)}]`)]
        .filter((part) => part.trim().length > 0)
        .join("\n")
    }))
    .filter(({ text }) => text.length > 0)
    .map(({ message, text }) => ({
      role: message.role === "ASSISTANT" ? ("assistant" as const) : ("user" as const),
      content: text
    }));
  const attachments = attachmentTexts
    .map(
      (attachment) =>
        `[attachment: ${attachment.name}]\n${attachment.extractedText.slice(0, attachment.maxChars ?? ATTACHMENT_EXCERPT_CHARS)}`
    )
    .join("\n\n")
    .slice(0, ATTACHMENTS_MAX_CHARS);
  const web = webTexts
    .map((result) => `[public web source: ${result.title}]\nURL: ${result.url}\n${result.excerpt}`)
    .join("\n\n");
  // The current turn only — prior turns travel as structured `history`.
  // Attachments are cut at their end, never the user's words.
  const question = [attachments, web, `[user] ${content.slice(-CURRENT_TURN_MAX_CHARS)}`]
    .filter(Boolean)
    .join("\n\n");
  return {
    question,
    // Retrieval searches with the turn as before, not a whole transcription.
    retrievalQuestion: question.slice(-4000),
    history,
    historyComplete: withinCeiling.length === eligible.length
  };
};

const firstSentences = (value: string, count = 2): string => {
  const sentences = value
    .replace(/\s+/gu, " ")
    .trim()
    .split(/(?<=[.!?])\s+/u)
    .filter(Boolean);
  return (sentences.length > 0 ? sentences.slice(0, count).join(" ") : value).slice(0, 900);
};

const buildPublicWebGroundedAnswer = (
  webResults: Array<{ title: string; url: string; excerpt: string }>
): string => {
  const [lead, ...supporting] = webResults;
  if (!lead) return "Federis AI could not find public web evidence for this request.";

  const answer = firstSentences(lead.excerpt);
  const sourceLines = [lead, ...supporting.slice(0, 2)]
    .map((result) => `- ${result.title}: ${result.url}`)
    .join("\n");

  return `${answer}\n\nSources used:\n${sourceLines}`;
};

const shouldUsePublicWebGroundedAnswer = (input: {
  webSearchRequested: boolean;
  classification: Classification;
  webResultCount: number;
  finalStatus: QueryResponse["finalStatus"];
  finalAnswer: string;
}): boolean =>
  input.webSearchRequested &&
  input.classification === "PUBLIC" &&
  input.webResultCount > 0 &&
  input.finalStatus !== "DENIED" &&
  /grounded|evidence|citation|refus|sufficient/iu.test(input.finalAnswer);

const canUsePublicWebEvidenceWithoutInferenceBudget = (input: {
  publicUtilityQuestion: boolean;
  webSearchRequested: boolean;
  classification: Classification;
  webResultCount: number;
  response: Awaited<ReturnType<FastifyInstance["platform"]["queryService"]["execute"]>>;
}): boolean =>
  input.publicUtilityQuestion &&
  input.webSearchRequested &&
  input.classification === "PUBLIC" &&
  input.webResultCount > 0 &&
  input.response.finalStatus === "DENIED" &&
  input.response.trace.policyDecision.outcome === "ALLOW" &&
  input.response.trace.sovereigntyDecision.outcome === "ALLOW" &&
  input.response.trace.approvalDecision.outcome !== "DENIED" &&
  input.response.trace.tokenBudgetDecision.outcome === "DENIED";

const canUsePublicUtilityModelAnswer = (input: {
  publicUtilityQuestion: boolean;
  webSearchRequested: boolean;
  classification: Classification;
  response: Awaited<ReturnType<FastifyInstance["platform"]["queryService"]["execute"]>>;
}): boolean =>
  input.publicUtilityQuestion &&
  !input.webSearchRequested &&
  input.classification === "PUBLIC" &&
  input.response.trace.policyDecision.outcome !== "DENY" &&
  input.response.trace.sovereigntyDecision.outcome !== "DENY" &&
  input.response.trace.approvalDecision.outcome !== "DENIED" &&
  input.response.trace.inference.provider !== "federis-skipped" &&
  input.response.trace.inference.answer.trim().length > 0;

const isRetailLoanPiiDemoPrompt = (content: string): boolean =>
  /loan eligibility/iu.test(content) &&
  /aadhaar/iu.test(content) &&
  /corporate transaction/iu.test(content);

const buildRetailLoanPiiDemoAnswer = (maskedPrompt: string): string =>
  [
    "I can summarize the eligibility review, but I cannot make a final credit decision from this prompt alone.",
    "",
    `Pre-inference masking is active: the model context used ${maskedPrompt}`,
    "",
    "Preliminary assessment:",
    "- Customer identifier is protected by the boundary guardrail before inference.",
    "- The $15,000 corporate transaction should be treated as a business-income or cash-flow signal, not standalone proof of repayment capacity.",
    "- A loan officer must still verify income documents, bureau score, existing obligations, KYC status, account conduct, and bank policy thresholds before approval.",
    "",
    "Recommended next action: create a governed loan-review case and attach verified income, bureau, and account-statement evidence for a final eligibility recommendation."
  ].join("\n");

const toDisplayMaskedPrompt = (value: string): {
  maskedPrompt: string;
  tokenByLabel: Map<string, string>;
} => {
  const counts = new Map<string, number>();
  const tokenByLabel = new Map<string, string>();
  const normalizeLabel = (label: string): string =>
    label
      .replace(/^REDACTED_/iu, "")
      .replace(/_VALUE_PRESENT$/iu, "")
      .replace(/_PRESENT$/iu, "")
      .replace(/[^A-Z0-9_]/giu, "_")
      .replace(/_+/gu, "_")
      .replace(/^_|_$/gu, "")
      .toUpperCase();
  const nextToken = (rawLabel: string): string => {
    const label = normalizeLabel(rawLabel || "PII");
    const next = (counts.get(label) ?? 0) + 1;
    counts.set(label, next);
    const token = `[${label}_${next}]`;
    tokenByLabel.set(label, token);
    return token;
  };

  let maskedPrompt = value.replace(
    /\[REDACTED_([A-Z0-9_]+)\](?:\{token:[^}]+[}]|\{tokens:[^}]+[}])?/giu,
    (_match, label: string) => nextToken(label)
  );
  maskedPrompt = maskedPrompt.replace(/<([A-Z0-9_]+)>/giu, (_match, label: string) =>
    nextToken(label)
  );

  return {
    maskedPrompt,
    tokenByLabel
  };
};

const buildChatPreGuardrailMetadata = (preProcessing: PreGuardrailResult) => {
  const piiInterventions = preProcessing.interventions.filter((intervention) =>
    intervention.type === "PII_MASK" || intervention.type === "PII_TOKENIZE"
  );
  const { maskedPrompt, tokenByLabel } = toDisplayMaskedPrompt(
    preProcessing.sanitizedQuestion
  );
  const displayTokenFor = (value?: string): string | undefined => {
    if (!value) return undefined;
    const labelMatch =
      /\[REDACTED_([A-Z0-9_]+)\]/iu.exec(value) ??
      /\[([A-Z0-9_]+)(?:_VALUE)?_PRESENT\]/iu.exec(value) ??
      /<([A-Z0-9_]+)>/iu.exec(value);
    const label = labelMatch?.[1]?.replace(/^REDACTED_/iu, "").toUpperCase();
    return label ? tokenByLabel.get(label) : undefined;
  };

  return {
    action: preProcessing.action,
    piiIntervention: piiInterventions.length > 0,
    maskedPrompt,
    failClosed: true,
    interventions: piiInterventions.map((intervention) => ({
      type: intervention.type,
      summary: intervention.summary,
      ...(intervention.before ? { before: intervention.before } : {}),
      ...(intervention.after ? { after: intervention.after.replace(/\{tokens?:[^}]+[}]/giu, "") } : {}),
      ...(displayTokenFor(intervention.after ?? intervention.before)
        ? { displayToken: displayTokenFor(intervention.after ?? intervention.before) }
        : {})
    }))
  };
};

const validateAttachments = (
  uploads: ReturnType<typeof SendChatMessageRequestSchema.parse>["attachments"],
  user: User
): ChatAttachment[] =>
  uploads.map((upload) => {
    const bytes = Buffer.from(upload.extractedText, "utf8");
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (bytes.byteLength !== upload.sizeBytes || digest !== upload.sha256) {
      throw new Error(`Attachment integrity validation failed for ${upload.name}.`);
    }
    if (classificationRank[upload.classification] > classificationRank[user.clearance]) {
      throw new Error(`Attachment ${upload.name} exceeds the user's clearance.`);
    }
    return ChatAttachmentSchema.parse({
      id: `attachment_${randomUUID()}`,
      name: upload.name,
      mediaType: upload.mediaType,
      sizeBytes: upload.sizeBytes,
      sha256: upload.sha256,
      status: "VALIDATED",
      classification: upload.classification,
      createdAt: new Date().toISOString()
    });
  });

const sendRepositoryError = (reply: FastifyReply, error: unknown) => {
  if (error instanceof ChatVersionConflictError) {
    return reply.status(409).send({
      productName: "Federis AI",
      errorCode: "FEDERIS-4049",
      message: "This action conflicts with the current state. Please refresh and try again.",
      suggestedAction: "Refresh the page and try again",
      requestId: reply.request?.id ?? "unknown",
      timestamp: new Date().toISOString()
    });
  }
  throw error;
};

// The chat's capabilities for a turn, as the plain sentences the answer
// prompt gives the model (assistant-identity.ts) — each only when it's true
// for this conversation's model and this deployment's configuration.
export const describeAssistantCapabilities = (status: ChatCapabilityStatus): string[] => [
  "chat and answer questions, replying in the user's language",
  "answer from this organization's governed documents, citing the sources",
  status.binaryDocuments ? "read documents the user attaches, including PDF and Word files" : "read text documents the user attaches",
  ...(status.modelImageInput ? ["read and describe images the user attaches (image analysis)"] : []),
  ...(status.imageGeneration && status.modelImageOutput ? ["create images from a description (the Create image button)"] : []),
  ...(status.publicWebSearch ? ["search the public web for current information when the user turns on Web"] : []),
  ...(status.voiceInput ? ["understand voice messages"] : []),
  ...(status.voiceOutput ? ["read replies aloud"] : [])
];

// …and what it can't, said outright (see assistant-identity.ts), with
// what to do instead.
export const describeAssistantLimitations = (status: ChatCapabilityStatus): string[] => [
  // The platform never fetches a pasted URL, for any model.
  "open links or see what is behind a URL the user pastes — ask them to attach the file instead",
  ...(status.modelImageInput
    ? []
    : [
        "see, read or describe any image, attached or linked, or do any image analysis — this conversation's model has no vision; to have an image described, the user switches to a model that reads images (or Auto) and attaches it"
      ]),
  ...(status.imageGeneration && status.modelImageOutput ? [] : ["create images in this conversation"]),
  ...(status.publicWebSearch ? [] : ["search the web or look up live information"])
];

type PipelineFailure = { status: number; body: unknown };
type PipelineFailureBody = { message?: string; error?: string; errorCode?: string; retryAfterSeconds?: number } | undefined;

// A pipeline's early exit as an HTTP reply; a model that's still loading
// (GPU scheduling) carries Retry-After so the client knows when to resend.
const sendPipelineFailure = (reply: FastifyReply, failure: PipelineFailure) => {
  const retryAfter = (failure.body as PipelineFailureBody)?.retryAfterSeconds;
  if (retryAfter !== undefined) void reply.header("retry-after", String(retryAfter));
  return reply.status(failure.status).send(failure.body);
};

// The same exit as an SSE error event — no tokens can have been sent yet.
const pipelineFailureEvent = (failure: PipelineFailure) => {
  const body = failure.body as PipelineFailureBody;
  return {
    type: "error",
    errorCode: body?.errorCode ?? `FEDERIS-HTTP-${failure.status}`,
    message: body?.message ?? body?.error ?? "The request could not be completed.",
    retract: false,
    ...(body?.retryAfterSeconds !== undefined ? { retryAfterSeconds: body.retryAfterSeconds } : {})
  };
};

const appendChatAudit = (
  request: FastifyRequest,
  actorUserId: string,
  summary: string,
  detail: Record<string, unknown>
) => {
  const requestId = request.id || `chat_${randomUUID()}`;
  request.server.platform.auditVault.append({
    id: `audit_${randomUUID()}`,
    requestId,
    traceId: requestId,
    sequence: request.server.platform.auditVault.listAll().length + 1,
    // Distinct from the query-lifecycle "request_received" event emitted by
    // QueryService — this helper logs ad-hoc chat-side notes (attachment
    // handling, clearance re-checks, PII-masking usage, etc.) that were
    // previously mislabeled as "request_received", making the audit
    // ledger's event-type filter/badge meaningless for both.
    type: "chat_event",
    actorUserId,
    tenantId: request.authPrincipal?.tenantId ?? installationTenant(request.server.config),
    occurredAt: new Date().toISOString(),
    summary,
    detail
  });
};

class ChatClearanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatClearanceError";
  }
}

const hasClassificationAccess = (
  classification: Classification,
  user: User
): boolean =>
  classificationRank[classification] <= classificationRank[user.clearance];

const assertClassification = (
  requested: Classification,
  user: User
): void => {
  if (!hasClassificationAccess(requested, user)) {
    throw new ChatClearanceError("Requested classification exceeds the user's clearance.");
  }
};

const conversationClearanceViolation = (
  conversation: ChatConversationDetail,
  user: User,
  artifacts: StoredChatArtifact[] = []
): string | undefined => {
  for (const message of conversation.messages) {
    if (!hasClassificationAccess(message.classification, user)) {
      return `Conversation contains ${message.classification} content above the user's current clearance.`;
    }
    const attachment = message.attachments.find(
      (item) => !hasClassificationAccess(item.classification, user)
    );
    if (attachment) {
      return `Conversation contains ${attachment.classification} artifact content above the user's current clearance.`;
    }
    const citation = message.citations.find(
      (item) => !hasClassificationAccess(item.classification, user)
    );
    if (citation) {
      return `Conversation contains ${citation.classification} cited evidence above the user's current clearance.`;
    }
  }
  const artifact = artifacts.find(
    (item) => !hasClassificationAccess(item.attachment.classification, user)
  );
  if (artifact) {
    return `Conversation contains ${artifact.attachment.classification} artifact content above the user's current clearance.`;
  }
  return undefined;
};

const assertConversationReadable = (
  conversation: ChatConversationDetail,
  user: User,
  artifacts: StoredChatArtifact[] = []
): void => {
  const violation = conversationClearanceViolation(conversation, user, artifacts);
  if (violation) throw new ChatClearanceError(violation);
};

const highestConversationClassificationAbove = (
  conversation: ChatConversationDetail,
  requested: Classification,
  artifacts: StoredChatArtifact[] = []
): Classification | undefined => {
  const classifications = [
    ...conversation.messages.flatMap((message) => [
      message.classification,
      ...message.attachments.map((attachment) => attachment.classification),
      ...message.citations.map((citation) => citation.classification)
    ]),
    ...artifacts.map((artifact) => artifact.attachment.classification)
  ];
  let highest: Classification | undefined;
  for (const classification of classifications) {
    if (classificationRank[classification] <= classificationRank[requested]) {
      continue;
    }
    if (!highest || classificationRank[classification] > classificationRank[highest]) {
      highest = classification;
    }
  }
  return highest;
};

const sendClearanceError = (reply: FastifyReply, error: unknown) =>
  reply.status(403).send({
    error:
      error instanceof Error
        ? error.message
        : "The requested chat content exceeds the user's current clearance."
  });

const decodeBase64 = (value: string): Buffer => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error("Artifact payload is not valid base64.");
  }
  return Buffer.from(value, "base64");
};

export const chatRoutes: FastifyPluginAsync = async (app) => {
  // What the chat can do for this user with `model` — the chat UI gates its
  // upload / image / web / voice controls on it, and the answer prompt tells
  // the model the same (describeAssistantCapabilities), so what the
  // assistant says it can do always matches what it can.
  const resolveChatCapabilities = async (user: User, model: string | undefined): Promise<ChatCapabilityStatus> => {
    const status: ChatCapabilityStatus = {
      ...app.chatMultimodalProvider.capabilities,
      publicWebSearch: app.chatPublicWebSearchProvider.enabled,
      provider: app.chatMultimodalProvider.id,
      publicWebSearchProvider: app.chatPublicWebSearchProvider.id,
      publicWebSearchMode: app.chatCapabilityConfig.FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE,
      artifactStore: app.chatArtifactRepository.describeStore(),
      maximumUploadBytes: app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES
    };
    if (model && isAutoModel(model)) {
      // Auto can do what its paired models can: images through the vision
      // model, generation through an image model or the configured provider.
      const pairing = await pairModelsForUser(app, user);
      status.modelId = model;
      status.modelImageInput = Boolean(pairing.visionModel);
      status.modelImageOutput = Boolean(pairing.imageModel) || status.imageGeneration;
      if (pairing.imageModel) status.imageGeneration = true;
    } else if (model) {
      const catalog = await app.platform.adminRegistry.getModelCatalog();
      const catalogModel = catalog.models.find((m) => m.id === model);
      const [imageInput, imageOutput] = await Promise.all([
        resolveChatModalitySupport(app.pg?.pool, catalogModel, "image", "input"),
        resolveChatModalitySupport(app.pg?.pool, catalogModel, "image", "output")
      ]);
      status.modelId = model;
      status.modelImageInput = imageInput.supported;
      status.modelImageOutput = imageOutput.supported;
      status.modelTextOutput = !(catalogModel && generatesImagesInRuntime(catalogModel));
      // Generation is available when the provider is configured, or when
      // this model renders images in its own runtime.
      if (imageOutput.supported && !status.imageGeneration) {
        status.imageGeneration = (await app.chatMultimodalProvider.generatesImagesFor?.(model)) ?? false;
      }
    }
    return status;
  };

  // GET /api/chat/models/status: whether each of the caller's chat models
  // can answer right now (scaled down, loading, degraded …) for the model
  // picker (chat-model-status.ts). Cached briefly; never starts a model.
  app.get("/api/chat/models/status", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const [catalog, approved] = await Promise.all([app.platform.adminRegistry.getModelCatalog(), getApprovedModelIds(app)]);
    const models = catalog.models
      .filter((model) => context.user.allowedModels.includes(model.id) && approved.has(model.id) && servesChat(model))
      .map((model) => ({ id: model.id, runtimeTarget: model.runtimeTarget, ...(model.endpointUrl ? { endpointUrl: model.endpointUrl } : {}) }));
    const statuses = await chatModelStatuses(app, models);
    return ChatModelStatusResponseSchema.parse({ models: statuses });
  });

  // Embedding, detection and transcription models aren't chat models
  // (the session's model list leaves them out too, bootstrap.ts).
  const nonChatModelError = async (modelId: string): Promise<string | undefined> => {
    const model = (await app.platform.adminRegistry.getModelCatalog()).models.find((m) => m.id === modelId);
    return model && !servesChat(model) ? `"${modelId}" is a ${model.task} model and can't be used for chat.` : undefined;
  };

  app.get("/api/chat/capabilities", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { model } = z.object({ model: z.string().min(1).optional() }).parse(request.query);
    return resolveChatCapabilities(context.user, model);
  });

  app.post(
    "/api/chat/artifacts",
    { bodyLimit: 36_000_000 },
    async (request, reply) => {
      const context = requireChatContext(request, reply);
      if (!context) return;
      const input = ChatArtifactUploadRequestSchema.parse(request.body);
      const conversation = await app.chatRepository.get(context.owner, input.conversationId);
      if (!conversation) return reply.status(404).send({ error: "Conversation not found." });
      if (conversation.status !== "ACTIVE") {
        return reply.status(409).send({ error: "Archived conversations are read-only." });
      }
      try {
        assertClassification(input.classification, context.user);
        const bytes = decodeBase64(input.dataBase64);
        if (bytes.byteLength > app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES) {
          return reply.status(413).send({ error: "Artifact exceeds the configured upload limit." });
        }
        validateArtifactBytes(input.mediaType, bytes);
        // Vision is not a platform-wide toggle — it's per-conversation,
        // gated on whatever model that conversation is pinned to. Enforced
        // here server-side (not just hidden in the UI) so a direct API call
        // can't bypass it.
        // Auto: the paired vision model reads the image; the answer model
        // later works from its description.
        let analysisModel = conversation.model;
        if (input.mediaType.startsWith("image/")) {
          if (isAutoModel(conversation.model)) {
            const { visionModel } = await pairModelsForUser(app, context.user);
            if (!visionModel) {
              return reply.status(422).send({
                error: "Auto has no vision-capable model assigned to you to read images. Ask an administrator for access to one."
              });
            }
            analysisModel = visionModel;
            appendChatAudit(request, context.user.id, "Auto model pairing: image analysis", {
              conversationId: input.conversationId,
              visionModel
            });
          } else {
            const catalog = await app.platform.adminRegistry.getModelCatalog();
            const model = catalog.models.find((m) => m.id === conversation.model);
            const support = await resolveChatModalitySupport(app.pg?.pool, model, "image", "input");
            if (!support.supported) {
              return reply.status(422).send({
                error: `The selected model ("${conversation.model}") does not support image input. Switch this conversation to a vision-capable model to upload images.`
              });
            }
          }
        }
        if (input.mediaType.startsWith("image/")) {
          const notReady = await checkModelReady(app, analysisModel);
          if (notReady) return sendPipelineFailure(reply, notReady);
        }
        const processing = await app.chatMultimodalProvider.processArtifact({
          name: input.name,
          mediaType: input.mediaType,
          bytes,
          classification: input.classification,
          modelId: analysisModel
        });
        if (processing.verdict !== "CLEAN") {
          appendChatAudit(request, context.user.id, "Chat artifact rejected by content processor", {
            conversationId: input.conversationId,
            name: input.name,
            mediaType: input.mediaType,
            classification: input.classification,
            verdict: processing.verdict
          });
          return reply.status(422).send({ error: "Artifact was rejected by the configured content processor." });
        }
        const stored = await app.chatArtifactRepository.create({
          owner: context.owner,
          conversationId: input.conversationId,
          name: input.name,
          mediaType: input.mediaType,
          kind: mediaKind(input.mediaType),
          bytes,
          classification: input.classification,
          processing
        });
        appendChatAudit(request, context.user.id, "Chat artifact validated and stored", {
          conversationId: input.conversationId,
          artifactId: stored.attachment.id,
          mediaType: input.mediaType,
          classification: input.classification,
          sha256: stored.attachment.sha256
        });
        app.platform.metricsRegistry.incrementCounter("chat_artifacts_processed_total");
        return reply.status(201).send(
          ChatArtifactUploadResponseSchema.parse({
            artifact: stored.attachment,
            ...(input.mediaType.startsWith("audio/")
              ? { transcript: stored.derivedText }
              : {})
          })
        );
      } catch (error) {
        if (error instanceof ChatClearanceError) {
          return sendClearanceError(reply, error);
        }
        if (error instanceof VisionModelUnavailableError) {
          return reply.status(502).send({ error: error.message });
        }
        return reply.status(400).send({
          error: error instanceof Error ? error.message : "Artifact processing failed."
        });
      }
    }
  );

  app.get("/api/chat/artifacts/:artifactId", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { artifactId } = ArtifactParamsSchema.parse(request.params);
    const stored = await app.chatArtifactRepository.read(context.owner, artifactId);
    if (!stored) return reply.status(404).send({ error: "Artifact not found." });

    // Defense-in-depth tenant isolation check via the shared
    // TenantIsolationEnforcer, independent of the tenant-scoped repository
    // query above. This also enforces the resource's classification against
    // its owning tenant's maxClassification ceiling, which the per-user
    // clearance check below does not cover on its own.
    const registry = request.server.platform.adminRegistry;
    const ownerTenant =
      "getTenant" in registry
        ? await registry.getTenant(stored.artifact.owner.tenantId)
        : null;
    if (ownerTenant) {
      const accessContext = {
        userId: context.owner.userId,
        userRoles: request.authPrincipal?.roles ?? [],
        tenantId: context.owner.tenantId
      };
      const resourceContext = {
        resourceId: artifactId,
        resourceType: "chat-artifact",
        ownerTenantId: stored.artifact.owner.tenantId,
        classification: stored.artifact.attachment.classification,
        region: ownerTenant.dataResidency
      };
      const tenantDecision = TenantIsolationEnforcer.enforceTenantIsolation(
        accessContext,
        resourceContext
      );
      if (!tenantDecision.allowed) {
        return reply
          .status(403)
          .send({ productName: "Federis AI", error: tenantDecision.reason });
      }
      const classificationDecision =
        TenantIsolationEnforcer.enforceClassificationIsolation(
          accessContext,
          resourceContext,
          ownerTenant
        );
      if (!classificationDecision.allowed) {
        return reply.status(403).send({
          productName: "Federis AI",
          error: classificationDecision.reason
        });
      }
    }

    if (!hasClassificationAccess(stored.artifact.attachment.classification, context.user)) {
      return sendClearanceError(
        reply,
        new ChatClearanceError("Artifact exceeds the user's current clearance.")
      );
    }
    reply.header("content-type", stored.artifact.attachment.mediaType);
    reply.header("content-security-policy", "sandbox; default-src 'none'");
    reply.header("content-length", String(stored.bytes.byteLength));
    reply.header(
      "content-disposition",
      `inline; filename="${stored.artifact.attachment.name.replace(/["\\\r\n]/g, "_")}"`
    );
    return reply.send(stored.bytes);
  });

  app.get("/api/chat/conversations", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const query = ConversationListQuerySchema.parse(request.query);
    const conversations = await app.chatRepository.list(context.owner, query.status);
    const readable = (
      await Promise.all(
        conversations.map(async (conversation) => {
          const detail = await app.chatRepository.get(context.owner, conversation.id);
          if (!detail) return undefined;
          const artifacts = await app.chatArtifactRepository.listConversation(
            context.owner,
            conversation.id
          );
          return conversationClearanceViolation(detail, context.user, artifacts)
            ? undefined
            : conversation;
        })
      )
    ).filter((conversation): conversation is (typeof conversations)[number] =>
      Boolean(conversation)
    );
    return ChatConversationListSchema.parse({
      conversations: readable
    });
  });

  app.post("/api/chat/conversations", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const input = CreateChatConversationRequestSchema.parse(request.body);
    if (isAutoModel(input.model)) {
      // Auto pairs real models per turn; it needs at least a text model.
      if (!(await pairModelsForUser(app, context.user)).answerModel) {
        return reply.status(403).send({ error: "Auto needs at least one deployable chat model assigned to this user." });
      }
    } else {
      if (!context.user.allowedModels.includes(input.model)) {
        return reply.status(403).send({ error: "Requested model is not assigned to this user." });
      }
      const notChat = await nonChatModelError(input.model);
      if (notChat) return reply.status(400).send({ error: notChat });
      const modelEligibility = await getModelEligibility(app, input.model);
      if (!modelEligibility.eligible) {
        return reply.status(403).send({
          error: `Requested model is not deployable: ${modelEligibility.reasons.join(" ")}`
        });
      }
    }
    const conversation = await app.chatRepository.create({ ...context.owner, ...input });
    app.platform.metricsRegistry.incrementCounter("chat_conversations_created_total");
    return reply.status(201).send(conversation);
  });

  app.get("/api/chat/conversations/:id", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { id } = ConversationParamsSchema.parse(request.params);
    const conversation = await app.chatRepository.get(context.owner, id);
    if (!conversation) return reply.status(404).send({ error: "Conversation not found." });
    const artifacts = await app.chatArtifactRepository.listConversation(context.owner, id);
    try {
      assertConversationReadable(conversation, context.user, artifacts);
    } catch (error) {
      return sendClearanceError(reply, error);
    }
    // Each answer carries the live status of the handoff requested for it
    // (queued, taken by a handler, resolved), read from the queue.
    if (app.humanHandoffs) {
      const tenantId = requirePrincipalTenant(request.authPrincipal?.tenantId ?? context.user.tenantId, tenancyFromConfig(app.config));
      const byMessage = new Map(
        (await app.humanHandoffs.listForConversation(tenantId, id)).map((handoff) => [handoff.escalationContext.messageId, handoff])
      );
      if (byMessage.size > 0) {
        return ChatConversationDetailSchema.parse({
          ...conversation,
          messages: conversation.messages.map((message) => {
            const handoff = byMessage.get(message.id);
            return handoff && message.governance
              ? { ...message, governance: { ...message.governance, humanEscalation: toHumanEscalation(handoff) } }
              : message;
          })
        });
      }
    }
    return ChatConversationDetailSchema.parse(conversation);
  });

  app.patch("/api/chat/conversations/:id", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { id } = ConversationParamsSchema.parse(request.params);
    const input = UpdateChatConversationRequestSchema.parse(request.body);
    if (input.model && !isAutoModel(input.model) && !context.user.allowedModels.includes(input.model)) {
      return reply.status(403).send({ error: "Requested model is not assigned to this user." });
    }
    const notChat = input.model && !isAutoModel(input.model) ? await nonChatModelError(input.model) : undefined;
    if (notChat) return reply.status(400).send({ error: notChat });
    const existing = await app.chatRepository.get(context.owner, id);
    if (!existing) return reply.status(404).send({ error: "Conversation not found." });
    const artifacts = await app.chatArtifactRepository.listConversation(context.owner, id);
    try {
      assertConversationReadable(existing, context.user, artifacts);
    } catch (error) {
      return sendClearanceError(reply, error);
    }
    try {
      const conversation = await app.chatRepository.update(context.owner, id, input);
      if (!conversation) return reply.status(404).send({ error: "Conversation not found." });
      return conversation;
    } catch (error) {
      return sendRepositoryError(reply, error);
    }
  });

  app.delete("/api/chat/conversations/:id", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { id } = ConversationParamsSchema.parse(request.params);
    const existing = await app.chatRepository.get(context.owner, id);
    if (!existing) {
      return reply.status(404).send({ error: "Conversation not found." });
    }
    const artifacts = await app.chatArtifactRepository.listConversation(context.owner, id);
    try {
      assertConversationReadable(existing, context.user, artifacts);
    } catch (error) {
      return sendClearanceError(reply, error);
    }
    await app.chatArtifactRepository.deleteConversation(context.owner, id);
    if (!(await app.chatRepository.delete(context.owner, id))) {
      return reply.status(404).send({ error: "Conversation not found." });
    }
    app.platform.metricsRegistry.incrementCounter("chat_conversations_deleted_total");
    return reply.status(204).send();
  });

  // Shared by both POST /messages (buffered) and POST /messages/stream
  // (SSE) — every validation rule, attachment/web-search resolution, and
  // final-answer selection decision (web-grounded answer, public-utility
  // override, retail-loan PII demo answer, etc.) lives here exactly once,
  // so the streaming endpoint can't drift out of parity with the buffered
  // one. The only behavioral fork is `hooks.onToken`: when set, the
  // queryService is asked to stream (and tokens are relayed to it as they
  // arrive); when absent, the buffered execute() path runs unchanged.
  // Callers never touch `reply` from inside this function — every
  // early-exit is a return value, so the sync route can send it as plain
  // JSON while the stream route can translate the same failure into an
  // SSE error event instead.
  type ChatPipelineResult =
    | {
        ok: true;
        conversation: ChatConversation;
        userMessage: ChatMessage;
        assistantMessage: ChatMessage;
      }
    | {
        ok: false;
        status: number;
        body: unknown;
        // Populated only for a queryService.executeStream() pipeline
        // failure — carries the same errorCode/retract vocabulary the SSE
        // route already emits, so it doesn't have to re-derive that from
        // a generic JSON error body.
        sse?: { errorCode: string; message: string; retract: boolean };
      };

  const runChatMessagePipeline = async (
    context: { owner: ChatOwner; user: User },
    id: string,
    input: ReturnType<typeof SendChatMessageRequestSchema.parse>,
    request: FastifyRequest,
    hooks: { onToken?: (token: string) => void } = {}
  ): Promise<ChatPipelineResult> => {
    let conversation = await app.chatRepository.get(context.owner, id);
    if (!conversation) return { ok: false, status: 404, body: { error: "Conversation not found." } };
    const conversationArtifacts = await app.chatArtifactRepository.listConversation(context.owner, id);
    try {
      assertConversationReadable(conversation, context.user, conversationArtifacts);
    } catch (error) {
      return {
        ok: false,
        status: 403,
        body: {
          error:
            error instanceof Error
              ? error.message
              : "The requested chat content exceeds the user's current clearance."
        }
      };
    }
    if (conversation.status !== "ACTIVE") {
      return { ok: false, status: 409, body: { error: "Archived conversations are read-only." } };
    }
    // Auto answers with its paired text model (routes/model-pairing.ts);
    // the conversation keeps "auto". Every check below runs on the real
    // model that serves the turn.
    let servingModel = input.model;
    if (isAutoModel(input.model)) {
      const pairing = await pairModelsForUser(app, context.user);
      if (!pairing.answerModel) {
        return { ok: false, status: 403, body: { error: "Auto has no deployable chat model assigned to you." } };
      }
      servingModel = pairing.answerModel;
      appendChatAudit(request, context.user.id, "Auto model pairing: answer", {
        conversationId: id,
        answerModel: pairing.answerModel,
        ...(pairing.visionModel ? { visionModel: pairing.visionModel } : {})
      });
    }
    if (!context.user.allowedModels.includes(servingModel)) {
      return { ok: false, status: 403, body: { error: "Requested model is not assigned to this user." } };
    }
    const modelEligibility = await getModelEligibility(app, servingModel);
    if (!modelEligibility.eligible) {
      return {
        ok: false,
        status: 403,
        body: { error: `Requested model is not deployable: ${modelEligibility.reasons.join(" ")}` }
      };
    }
    // An image-generation model (a Triton diffusion deployment) has no text
    // output: its turns go through the image route, which the chat composer
    // uses for it automatically (capabilities.modelTextOutput === false).
    const servingRecord = (await app.platform.adminRegistry.getModelCatalog()).models.find((m) => m.id === servingModel);
    if (servingRecord && generatesImagesInRuntime(servingRecord)) {
      return {
        ok: false,
        status: 422,
        body: {
          error: `"${servingModel}" generates images and cannot write text replies. Send your message as an image prompt, or switch to Auto or a text model to chat.`
        }
      };
    }
    // GPU scheduling: an exclusive GPU loads the model on demand.
    const notReady = await checkModelReady(app, servingModel);
    if (notReady) return { ok: false, status: notReady.status, body: notReady.body };

    // LLM routing for this turn (see QueryService.classifyChatIntent): it
    // reads the message in any language, with the conversation for context.
    // Classified at the conversation's own classification, so policy
    // decides whether its content may go to the classifying model at all.
    const userRequestedClassification = input.classification ?? context.user.clearance;
    const fullHistory = buildQuestion(conversation, input.content, []).history;
    let intent: ChatIntent;
    try {
      intent = await app.platform.queryService.classifyChatIntent({
        userId: context.user.id,
        tenantId: context.owner.tenantId,
        workspaceId: context.user.workspaceIds?.[0],
        question: `[user] ${input.content}`,
        conversationHistory: fullHistory.slice(-40),
        // This turn's files too — it isn't in the conversation yet, and
        // without them "tell me about this image" read as a web search.
        conversationAttachments: [
          ...conversationAttachmentLabels(conversation),
          ...[
            ...input.attachments.map((attachment) => attachmentLabel({ ...attachment, kind: "DOCUMENT" })),
            ...input.artifactReferences.flatMap((reference) => {
              const artifact = conversationArtifacts.find((candidate) => candidate.attachment.id === reference.artifactId);
              return artifact ? [attachmentLabel(artifact.attachment)] : [];
            })
          ].map((label) => `${label} — attached to the latest message`)
        ].slice(-40),
        targetRegion: chatTargetRegion(context.user),
        requestedClassification:
          highestConversationClassificationAbove(conversation, userRequestedClassification, conversationArtifacts) ??
          userRequestedClassification,
        requestedModel: servingModel,
        routingMode: "PINNED" as const,
        releaseMode: "INTERNAL" as const
      });
    } catch (error) {
      intent = fallbackChatIntent(
        `[user] ${input.content}`,
        fullHistory,
        `Intent classification failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const llmRouted = intent.source === "llm";
    // Whether this turn builds on the conversation — the intent model's
    // reading, in any language ("and for medium-risk?", "uska matlab kya
    // hai?" do; "hello" or a new question doesn't); without the model,
    // everything but small talk. A standalone turn is answered on its own:
    // no conversation history and no earlier attachments — live, a "hello"
    // after an image prompt was answered in character from that prompt.
    const buildsOnConversation = llmRouted ? intent.isFollowUp : intent.route !== "CONVERSATIONAL";
    // A follow-up to a classified exchange ("explain more" after an
    // internal-policy answer) stays with that exchange's classification and
    // context, whatever the follow-up looks like on its own.
    const lastUserMessage = [...conversation.messages].reverse().find((message) => message.role === "USER");
    const followsClassifiedTurn =
      intent.isFollowUp &&
      lastUserMessage !== undefined &&
      messageClassificationRank(lastUserMessage) > classificationRank.PUBLIC;
    // Recent attachments ride along as context for every turn (the prior-
    // artifact window below), so a turn that carries a classified one is
    // never public, whatever the router made of its wording — "tell me more
    // about this diagram" rarely reads as a follow-up to a small router.
    const carriesClassifiedArtifact = conversation.messages
      .slice(-8)
      .some((message) =>
        message.attachments.some(
          (attachment) =>
            attachment.id.startsWith("artifact_") && classificationRank[attachment.classification] > classificationRank.PUBLIC
        )
      );
    // A turn about an attachment, however far back, works from that attachment.
    const asksAboutAttachment = llmRouted ? intent.aboutAttachment === true : buildsOnConversation;
    const publicUtilityQuestion =
      input.attachments.length === 0 &&
      input.artifactReferences.length === 0 &&
      !carriesClassifiedArtifact &&
      !(llmRouted && intent.aboutAttachment === true) &&
      (llmRouted
        ? intent.route !== "INTERNAL_KNOWLEDGE" && !followsClassifiedTurn
        : // Rules fallback: small talk (in any supported language) is as
          // public as the utility questions the old keyword list matched.
          intent.route === "CONVERSATIONAL" || isPublicUtilityQuestion(input.content));
    // PUBLIC-routed turns keep the PUBLIC part of the conversation (it used
    // to be dropped entirely — the reason follow-ups lost all context).
    const isolatePublicUtilityContext =
      publicUtilityQuestion && (llmRouted || shouldIsolatePublicUtilityContext(input.content));
    // The UI may retain the conversation's higher classification. Attachment-free
    // public utility prompts are normalized to PUBLIC here.
    const requestedClassification = publicUtilityQuestion
      ? "PUBLIC"
      : input.classification ?? context.user.clearance;
    try {
      assertClassification(requestedClassification, context.user);
    } catch (error) {
      return { ok: false, status: 403, body: { error: (error as Error).message } };
    }
    const higherClassification = highestConversationClassificationAbove(
      conversation,
      requestedClassification,
      conversationArtifacts
    );
    if (higherClassification && !isolatePublicUtilityContext) {
      return {
        ok: false,
        status: 409,
        body: {
          error: `Conversation context is ${higherClassification}; raise the message classification or start a new conversation.`
        }
      };
    }

    if (conversation.messageCount === 0 && conversation.title === "New conversation") {
      try {
        const titled = await app.chatRepository.update(context.owner, id, {
          title: titleFromPrompt(input.content),
          model: input.model,
          version: conversation.version
        });
        if (titled) conversation = { ...titled, messages: conversation.messages };
      } catch (error) {
        if (error instanceof ChatVersionConflictError) {
          return {
            ok: false,
            status: 409,
            body: {
              productName: "Federis AI",
              errorCode: "FEDERIS-4049",
              message: "This action conflicts with the current state. Please refresh and try again.",
              suggestedAction: "Refresh the page and try again",
              requestId: request.id,
              timestamp: new Date().toISOString()
            }
          };
        }
        throw error;
      }
    }

    // Images read with this turn's question, by the conversation's model when
    // it sees images, else (Auto) its paired vision model. Best effort: a
    // model that's loading or fails leaves the description from upload.
    const readImagesForQuestion = async (
      images: Array<{ attachment: ChatAttachment }>,
      question: string
    ): Promise<Map<string, { text: string; model: string }>> => {
      const readings = new Map<string, { text: string; model: string }>();
      const readImage = app.chatMultimodalProvider.readImage?.bind(app.chatMultimodalProvider);
      if (images.length === 0 || !readImage) return readings;
      const reader = isAutoModel(conversation.model) ? (await pairModelsForUser(app, context.user)).visionModel : conversation.model;
      if (!reader || (await checkModelReady(app, reader))) return readings;
      await Promise.all(
        images.map(async ({ attachment }) => {
          const stored = await app.chatArtifactRepository.read(context.owner, attachment.id).catch(() => undefined);
          if (!stored) return;
          const text = await readImage({ modelId: reader, name: attachment.name, mediaType: attachment.mediaType, bytes: stored.bytes, question }).catch(
            (error: unknown) => {
              request.log.warn({ err: error, artifactId: attachment.id, model: reader }, "Image could not be re-read for the question");
              return undefined;
            }
          );
          if (text) readings.set(attachment.id, { text, model: reader });
        })
      );
      if (readings.size > 0) {
        appendChatAudit(request, context.user.id, "Images read for the question", {
          conversationId: id,
          artifactIds: [...readings.keys()],
          model: reader
        });
      }
      return readings;
    };

    let attachments: ChatAttachment[];
    let artifactTexts: Array<{ name: string; extractedText: string; maxChars?: number }> = [];
    try {
      attachments = validateAttachments(input.attachments, context.user);
      const storedArtifacts = await Promise.all(
        input.artifactReferences.map((reference) =>
          app.chatArtifactRepository.get(context.owner, reference.artifactId)
        )
      );
      if (
        storedArtifacts.some(
          (artifact) =>
            !artifact ||
            artifact.conversationId !== id ||
            artifact.attachment.status !== "READY"
        )
      ) {
        throw new Error("One or more artifact references are unavailable for this conversation.");
      }
      const resolvedArtifacts = storedArtifacts.filter(
        (artifact): artifact is NonNullable<typeof artifact> => Boolean(artifact)
      );
      for (const artifact of resolvedArtifacts) {
        if (
          classificationRank[artifact.attachment.classification] >
          classificationRank[requestedClassification]
        ) {
          throw new Error(
            `${artifact.attachment.name} exceeds the message classification.`
          );
        }
      }
      attachments = [
        ...attachments,
        ...resolvedArtifacts.map((artifact) => artifact.attachment)
      ];
      const priorIds = [
        ...new Set(
          conversation.messages
            .slice(-8)
            .flatMap((message) => message.attachments)
            .filter((attachment) => attachment.id.startsWith("artifact_"))
            .map((attachment) => attachment.id)
        )
      ];
      const priorArtifacts = (
        await Promise.all(
          priorIds.map((artifactId) =>
            app.chatArtifactRepository.get(context.owner, artifactId)
          )
        )
      ).filter(
        (artifact): artifact is NonNullable<typeof artifact> =>
          Boolean(artifact && artifact.conversationId === id)
      );
      for (const artifact of priorArtifacts) {
        if (
          classificationRank[artifact.attachment.classification] >
          classificationRank[requestedClassification]
        ) {
          throw new Error(
            `Conversation context contains ${artifact.attachment.classification} artifact ${artifact.attachment.name}; raise the message classification.`
          );
        }
      }
      const contextArtifacts = [
        ...new Map(
          [...priorArtifacts, ...resolvedArtifacts].map((artifact) => [
            artifact.attachment.id,
            artifact
          ])
        ).values()
      ];
      // The images this turn is about, read again with this very question
      // ("extract the text in that image"): the description stored at upload
      // answers what was asked then. This turn's own images; else, when the
      // turn asks about an attachment, the most recent images anywhere in
      // the conversation — not only within the recent-attachment window —
      // up to this turn's classification.
      let imagesToRead = resolvedArtifacts.filter((artifact) => isImageAttachment(artifact.attachment));
      if (imagesToRead.length === 0 && asksAboutAttachment) {
        const recentImageIds = [
          ...new Set(
            conversation.messages
              .flatMap((message) => message.attachments)
              .filter((attachment) => isImageAttachment(attachment) && attachment.id.startsWith("artifact_"))
              .map((attachment) => attachment.id)
          )
        ]
          .reverse()
          .slice(0, MAX_IMAGES_REREAD);
        imagesToRead = (
          await Promise.all(
            recentImageIds.map(
              async (artifactId) =>
                contextArtifacts.find((artifact) => artifact.attachment.id === artifactId) ??
                (await app.chatArtifactRepository.get(context.owner, artifactId))
            )
          )
        ).filter(
          (artifact): artifact is NonNullable<typeof artifact> =>
            Boolean(
              artifact &&
                artifact.conversationId === id &&
                artifact.attachment.status === "READY" &&
                classificationRank[artifact.attachment.classification] <= classificationRank[requestedClassification]
            )
        );
      }
      const readings = await readImagesForQuestion(imagesToRead, input.content);
      // Earlier attachments are context only for a turn that builds on the
      // conversation; the ones on this turn always are.
      const turnArtifacts = [
        ...new Map(
          [...(buildsOnConversation || asksAboutAttachment ? contextArtifacts : resolvedArtifacts), ...imagesToRead].map((artifact) => [
            artifact.attachment.id,
            artifact
          ])
        ).values()
      ];
      artifactTexts = turnArtifacts.map((artifact) => {
        const reading = readings.get(artifact.attachment.id);
        // The reading answers this question from the image itself; the
        // upload description would repeat it (and lengthen every check the
        // turn goes through).
        return reading
          ? { name: artifact.attachment.name, extractedText: `Read for this question by ${reading.model}:\n${reading.text}`, maxChars: IMAGE_READING_CHARS }
          : { name: artifact.attachment.name, extractedText: artifact.derivedText };
      });
    } catch (error) {
      return {
        ok: false,
        status: 400,
        body: { error: error instanceof Error ? error.message : "Attachment validation failed." }
      };
    }

    let webResults: WebSearchResult[] = [];
    // Whether a web search was actually attempted for this message (distinct
    // from webSearchRequested — a 403 above short-circuits before this is
    // ever set) and what happened, so the assistant message's governance can
    // report a real failure instead of it looking identical to "found zero
    // results". See ChatGovernanceWebSearchSchema / WebSearchOutcome.
    let webSearchAttempted = false;
    let webSearchProviderId = app.chatPublicWebSearchProvider.id;
    let webSearchError: string | undefined;
    // Auto-trigger web search for any general/utility question when the provider is enabled.
    // Manual toggle (input.webSearch) is also honoured. Both routes are safe — only public web
    // content is fetched; no internal data crosses to an external service.
    const autoWebSearch =
      publicUtilityQuestion &&
      (llmRouted ? intent.route === "WEB_SEARCH" : shouldAutoUsePublicWebSearch(input.content)) &&
      app.chatPublicWebSearchProvider.enabled;
    // The LLM's standalone rewrite makes follow-ups searchable ("and
    // tomorrow?" -> "weather in Delhi tomorrow"), but it is built from the
    // conversation — so it may leave for a public search engine only when
    // every turn it could draw on is PUBLIC. Otherwise only this turn's own
    // text is searched.
    const searchSubject =
      llmRouted && buildQuestion(conversation, input.content, [], [], { historyCeiling: "PUBLIC" }).historyComplete
        ? intent.standaloneQuery
        : input.content;
    const webSearchRequested = input.webSearch || autoWebSearch;
    if (webSearchRequested) {
      if (!app.chatPublicWebSearchProvider.enabled) {
        return {
          ok: false,
          status: 403,
          body: { error: "Public-web search is disabled by administrator policy." }
        };
      }
      // Explicit manual search from a non-PUBLIC conversation is blocked — don't leak context.
      if (input.webSearch && requestedClassification !== "PUBLIC") {
        return {
          ok: false,
          status: 403,
          body: { error: "Manual web search is restricted to PUBLIC-classified messages to prevent context leakage." }
        };
      }
      webSearchAttempted = true;
      const weatherResult = await maybeFetchWeatherResult(
        searchSubject,
        fetch,
        app.config.FEDERIS_DEPLOYMENT_PROFILE,
        app.config.FEDERIS_PUBLIC_WEATHER_ENABLED
      );
      // Clean the raw message into a concise search query (strip filler words, keep intent)
      const searchQuery = buildSearchQuery(searchSubject);
      if (weatherResult) {
        webResults = [weatherResult];
        webSearchProviderId = "weather-shortcut";
      } else {
        try {
          // Results from the tenant's own country first (its data residency).
          const region = await webSearchRegionFor(app.platform.adminRegistry, request.authPrincipal?.tenantId);
          const outcome = await app.chatPublicWebSearchProvider.searchPublicWeb({
            query: searchQuery,
            limit: 5,
            ...(region ? { region } : {})
          });
          webResults = outcome.results;
          webSearchError = outcome.error;
        } catch (error) {
          // Defense in depth: every real implementation reports failure via
          // WebSearchOutcome.error rather than throwing, but a web search
          // failure — of any kind, from any provider — must never fail the
          // whole chat message. Fall back to no web results and record why.
          webResults = [];
          webSearchError = error instanceof Error ? error.message : String(error);
        }
      }
      if (webSearchError) {
        request.log.warn(
          { error: webSearchError, provider: webSearchProviderId, conversationId: id },
          "Public-web search failed"
        );
      }
      appendChatAudit(request, context.user.id, "Public-web search executed for chat", {
        conversationId: id,
        classification: requestedClassification,
        resultCount: webResults.length,
        searchQuery,
        provider: webSearchProviderId,
        mode: app.chatCapabilityConfig.FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE,
        autoRouted: autoWebSearch,
        ...(webSearchError ? { succeeded: false, error: webSearchError } : { succeeded: true })
      });
    }

    const now = new Date().toISOString();
    const userMessage = ChatMessageSchema.parse({
      id: `message_${randomUUID()}`,
      conversationId: id,
      role: "USER",
      status: "COMPLETE",
      content: input.content,
      classification: requestedClassification,
      createdAt: now,
      ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
      model: input.model,
      attachments,
      citations: []
    });

    const turnAttachmentTexts: Array<{ name: string; extractedText: string; maxChars?: number }> = [
      ...input.attachments.map((attachment) => ({
        name: attachment.name,
        extractedText: attachment.extractedText
      })),
      ...artifactTexts
    ];
    const { question: builtQuestion, retrievalQuestion, history: conversationHistory } = buildQuestion(
      conversation,
      input.content,
      turnAttachmentTexts,
      // Web results go to the pipeline as evidence (webEvidence below), not
      // as question text.
      [],
      isolatePublicUtilityContext ? { historyCeiling: "PUBLIC" } : {}
    );

    const executeInput = {
      userId: context.user.id,
      tenantId: context.owner.tenantId,
      workspaceId: context.user.workspaceIds?.[0],
      question: builtQuestion,
      retrievalQuestion,
      conversationHistory: buildsOnConversation ? conversationHistory.slice(-40) : [],
      intent,
      ...(await (async () => {
        const status = await resolveChatCapabilities(context.user, input.model);
        return {
          assistantCapabilities: describeAssistantCapabilities(status),
          assistantLimitations: describeAssistantLimitations(status)
        };
      })()),
      ...(webResults.length > 0 ? { webEvidence: webResults.slice(0, 10).map(toWebEvidence) } : {}),
      // What the turn's attachments say, as the model was given it: an
      // answer about the user's own file is grounded in that file.
      ...(() => {
        const attachmentEvidence = turnAttachmentTexts
          .map((attachment) => ({
            name: attachment.name.slice(0, 300),
            text: attachment.extractedText.slice(0, Math.min(attachment.maxChars ?? ATTACHMENT_EXCERPT_CHARS, 12000)).trim()
          }))
          .filter((attachment) => attachment.text.length > 0)
          .slice(0, 10);
        return attachmentEvidence.length > 0 ? { attachmentEvidence } : {};
      })(),
      targetRegion: chatTargetRegion(context.user),
      requestedClassification,
      requestedModel: servingModel,
      // The chat UI's model selector is an explicit pick, not a hint —
      // "AUTO" here would let the router's complexity-based preference
      // table override it with a different (possibly undeployed) model.
      // See execution-governance.ts's ConfiguredModelRouter: AUTO only
      // reorders among Federis's own legacy demo tiers and has no
      // awareness of externally-configured routes (e.g. Azure Foundry
      // models), so it can silently substitute a model this environment
      // never approved. PINNED still runs the same governance/eligibility
      // checks, it just doesn't second-guess the user's own selection.
      routingMode: "PINNED" as const,
      releaseMode: "INTERNAL" as const
    };

    let response: QueryResponse;
    try {
      if (hooks.onToken) {
        let streamedResponse: QueryResponse | undefined;
        for await (const chunk of app.platform.queryService.executeStream(executeInput)) {
          if (chunk.type === "token") {
            hooks.onToken(chunk.token);
          } else if (chunk.type === "done") {
            streamedResponse = chunk.response;
          } else {
            // Pipeline failure — surfaced as an SSE-shaped result so the
            // stream route can emit the exact error/retract event
            // queryService.executeStream already decided on, instead of
            // re-deriving it from a generic JSON error body.
            return {
              ok: false,
              status: 500,
              body: { error: chunk.message },
              sse: { errorCode: chunk.errorCode, message: chunk.message, retract: chunk.retract }
            };
          }
        }
        if (!streamedResponse) {
          throw new Error("Streaming pipeline ended without a response.");
        }
        response = streamedResponse;
      } else {
        response = await app.platform.queryService.execute(executeInput);
      }
    } catch (error) {
      if (error instanceof FallbackRequiresApprovalError) {
        return {
          ok: false,
          status: 503,
          body: {
            error: "fallback_requires_approval",
            message: error.message,
            primaryError: error.primaryError
          }
        };
      }
      throw error;
    }

    const webCitations: ChatCitation[] = webResults.map((result) =>
      ChatCitationSchema.parse({
        documentId: `web_${createHash("sha256").update(result.url).digest("hex").slice(0, 20)}`,
        title: result.title,
        url: result.url,
        excerpt: result.excerpt,
        region: "GLOBAL",
        classification: "PUBLIC",
        score: result.score
      })
    );
    // An answer held for human review (RBI MRMF §§60-61) is never replaced
    // by another answer here: it is released only by its reviewer.
    const heldForReview = response.finalStatus === "HELD_FOR_REVIEW";
    const usePublicWebGroundedAnswer =
      !heldForReview &&
      (shouldUsePublicWebGroundedAnswer({
        webSearchRequested,
        classification: requestedClassification,
        webResultCount: webResults.length,
        finalStatus: response.finalStatus,
        finalAnswer: response.finalAnswer
      }) ||
      (webSearchRequested &&
        publicUtilityQuestion &&
        requestedClassification === "PUBLIC" &&
        webResults.length > 0) ||
      canUsePublicWebEvidenceWithoutInferenceBudget({
        publicUtilityQuestion,
        webSearchRequested,
        classification: requestedClassification,
        webResultCount: webResults.length,
        response
      }));
    if (usePublicWebGroundedAnswer) {
      appendChatAudit(request, context.user.id, "Public-web evidence used for grounded chat answer", {
        conversationId: id,
        requestId: response.requestId,
        traceId: response.traceId,
        provider: app.chatPublicWebSearchProvider.id,
        resultCount: webResults.length
      });
    }
    const usePublicUtilityModelAnswer =
      !heldForReview &&
      canUsePublicUtilityModelAnswer({
        publicUtilityQuestion,
        webSearchRequested,
        classification: requestedClassification,
        response
      });
    if (usePublicUtilityModelAnswer) {
      appendChatAudit(request, context.user.id, "Public utility model answer used for chat", {
        conversationId: id,
        requestId: response.requestId,
        traceId: response.traceId,
        provider: response.trace.inference.provider,
        model: response.trace.routingDecision.selectedModel
      });
    }
    const preGuardrailMetadata = buildChatPreGuardrailMetadata(
      response.trace.guardrail.preProcessing
    );
    const useRetailLoanPiiDemoAnswer =
      !usePublicWebGroundedAnswer &&
      !usePublicUtilityModelAnswer &&
      (response.finalStatus === "REFUSED" || response.finalStatus === "DENIED") &&
      preGuardrailMetadata.piiIntervention &&
      isRetailLoanPiiDemoPrompt(input.content);
    if (useRetailLoanPiiDemoAnswer) {
      appendChatAudit(request, context.user.id, "Retail loan PII demo answer used after boundary masking", {
        conversationId: id,
        requestId: response.requestId,
        traceId: response.traceId,
        classification: requestedClassification,
        maskedPrompt: preGuardrailMetadata.maskedPrompt
      });
    }

    const assistantMessage = ChatMessageSchema.parse({
      id: `message_${randomUUID()}`,
      conversationId: id,
      role: "ASSISTANT",
      status: "COMPLETE",
      content: usePublicWebGroundedAnswer
        ? buildPublicWebGroundedAnswer(webResults)
        : usePublicUtilityModelAnswer
          ? response.trace.inference.answer
        : useRetailLoanPiiDemoAnswer
          ? buildRetailLoanPiiDemoAnswer(preGuardrailMetadata.maskedPrompt)
        : response.finalAnswer,
      classification: requestedClassification,
      createdAt: new Date().toISOString(),
      parentMessageId: userMessage.id,
      model: response.trace.routingDecision.selectedModel,
      attachments: [],
      // Web results also come back through retrieval (as PUBLIC evidence);
      // keep chat's own entries for them, which carry the URL.
      citations: [
        ...response.trace.retrieval.citations.filter(
          (citation) => !webCitations.some((web) => web.documentId === citation.documentId)
        ),
        ...webCitations
      ],
      governance: {
        finalStatus:
          usePublicWebGroundedAnswer || usePublicUtilityModelAnswer || useRetailLoanPiiDemoAnswer
            ? "ANSWERED"
            : response.finalStatus,
        ...(heldForReview && response.trace.reviewHold ? { reviewHold: response.trace.reviewHold } : {}),
        requestId: response.requestId,
        traceId: response.traceId,
        model: response.trace.routingDecision.selectedModel,
        policy: response.trace.finalPolicyDecision.outcome,
        guardrail: usePublicWebGroundedAnswer
          ? "ALLOW_PUBLIC_WEB_GROUNDING"
          : usePublicUtilityModelAnswer
            ? "ALLOW_PUBLIC_UTILITY_MODEL"
          : useRetailLoanPiiDemoAnswer
            ? "ALLOW_PII_MASKED_RETAIL_LOAN_DEMO"
          : response.trace.guardrail.action,
        auditEventCount:
          response.auditEvents.length +
          (usePublicWebGroundedAnswer ? 1 : 0) +
          (usePublicUtilityModelAnswer ? 1 : 0) +
          (useRetailLoanPiiDemoAnswer ? 1 : 0),
        evidenceScore: usePublicWebGroundedAnswer
          ? Math.max(response.trace.retrieval.evidenceScore, webResults[0]?.score ?? 0)
          : usePublicUtilityModelAnswer
            ? response.trace.retrieval.evidenceScore
          : useRetailLoanPiiDemoAnswer
            ? Math.max(response.trace.retrieval.evidenceScore, 0.75)
          : response.trace.retrieval.evidenceScore,
        confidence: usePublicWebGroundedAnswer
          ? Math.max(response.trace.inference.confidence, webResults[0]?.score ?? 0)
          : usePublicUtilityModelAnswer
            ? response.trace.inference.confidence
          : useRetailLoanPiiDemoAnswer
            ? Math.max(response.trace.inference.confidence, 0.74)
          : response.trace.inference.confidence,
        latencyMs: response.trace.inference.latencyMs,
        aiDisclosure: AiDisclosureSchema.parse({ isAiGenerated: true }),
        preGuardrail: preGuardrailMetadata,
        ...(webSearchAttempted
          ? {
              webSearch: {
                attempted: true,
                succeeded: !webSearchError,
                provider: webSearchProviderId,
                resultCount: webResults.length,
                ...(webSearchError ? { error: webSearchError } : {})
              }
            }
          : {})
      }
    });

    try {
      const updated = await app.chatRepository.appendMessages(
        context.owner,
        id,
        conversation.version,
        [userMessage, assistantMessage]
      );
      if (!updated) return { ok: false, status: 404, body: { error: "Conversation not found." } };
      app.platform.metricsRegistry.incrementCounter("chat_messages_completed_total");
      return { ok: true, conversation: updated, userMessage, assistantMessage };
    } catch (error) {
      if (error instanceof ChatVersionConflictError) {
        return {
          ok: false,
          status: 409,
          body: {
            productName: "Federis AI",
            errorCode: "FEDERIS-4049",
            message: "This action conflicts with the current state. Please refresh and try again.",
            suggestedAction: "Refresh the page and try again",
            requestId: request.id,
            timestamp: new Date().toISOString()
          }
        };
      }
      throw error;
    }
  };

  app.post("/api/chat/conversations/:id/messages", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { id } = ConversationParamsSchema.parse(request.params);
    const input = SendChatMessageRequestSchema.parse(request.body);
    const result = await runChatMessagePipeline(context, id, input, request);
    if (!result.ok) return sendPipelineFailure(reply, result);
    return ChatMessageExchangeSchema.parse({
      conversation: result.conversation,
      userMessage: result.userMessage,
      assistantMessage: result.assistantMessage
    });
  });

  // Shared by POST /images (JSON) and POST /images/stream (SSE, which sends
  // the plan first so the chat UI can size its placeholder). Every early
  // exit is a return value, like runChatMessagePipeline.
  type ChatImagePipelineResult =
    | { ok: true; conversation: ChatConversation; userMessage: ChatMessage; assistantMessage: ChatMessage; plan: ChatImagePlan }
    | { ok: false; status: number; body: unknown };

  const runChatImagePipeline = async (
    context: { owner: ChatOwner; user: User },
    id: string,
    input: ReturnType<typeof GenerateChatImageRequestSchema.parse>,
    request: FastifyRequest,
    hooks: { onPlan?: (plan: ChatImagePlan) => void } = {}
  ): Promise<ChatImagePipelineResult> => {
    // The prompt is the user's turn as of now: stamped before the image is
    // rendered, so the image (stamped after) always sorts below it.
    const receivedAt = new Date().toISOString();
    const fail = (status: number, error: string): ChatImagePipelineResult => ({ ok: false, status, body: { error } });
    let conversation = await app.chatRepository.get(context.owner, id);
    if (!conversation) return fail(404, "Conversation not found.");
    const conversationArtifacts = await app.chatArtifactRepository.listConversation(context.owner, id);
    try {
      assertConversationReadable(conversation, context.user, conversationArtifacts);
      assertClassification(input.classification, context.user);
    } catch (error) {
      return fail(403, error instanceof Error ? error.message : "The requested chat content exceeds the user's current clearance.");
    }
    if (conversation.status !== "ACTIVE") return fail(409, "Archived conversations are read-only.");
    // The model this request runs on: the conversation's own, or for Auto
    // its paired image model — else its answer model governs an image the
    // configured provider renders. A specific model with no declared/
    // discovered image-output support (capped by its runtime) gets a clear,
    // specific error rather than the generic "not configured" one below.
    const conversationModel = conversation.model;
    const catalog = await app.platform.adminRegistry.getModelCatalog();
    const pairing = await pairModelsForUser(app, context.user);
    let imageRequestModel = conversationModel;
    if (isAutoModel(conversationModel)) {
      const chosen =
        pairing.imageModel ?? (app.chatMultimodalProvider.capabilities.imageGeneration ? pairing.answerModel : undefined);
      if (!chosen) return fail(422, "Auto has no image-generation model assigned to you. Ask an administrator for access to one.");
      imageRequestModel = chosen;
      appendChatAudit(request, context.user.id, "Auto model pairing: image generation", { conversationId: id, imageModel: chosen });
    } else {
      const model = catalog.models.find((m) => m.id === conversationModel);
      const support = await resolveChatModalitySupport(app.pg?.pool, model, "image", "output");
      if (!support.supported) {
        return fail(
          422,
          `The selected model ("${conversationModel}") does not support image generation. Switch this conversation to a model with image-output support.`
        );
      }
    }
    // A model that generates images in its own runtime (a Triton
    // diffusion deployment) serves the request itself; any other model
    // relies on the configured multimodal provider.
    const modelGeneratesImages = (await app.chatMultimodalProvider.generatesImagesFor?.(imageRequestModel)) ?? false;
    if (!modelGeneratesImages && !app.chatMultimodalProvider.capabilities.imageGeneration) {
      return { ok: false, status: 503, body: { error: "Image generation is not configured." } };
    }
    if (modelGeneratesImages) {
      const notReady = await checkModelReady(app, imageRequestModel);
      if (notReady) return { ok: false, status: notReady.status, body: notReady.body };
    }
    const higherClassification = highestConversationClassificationAbove(conversation, input.classification, conversationArtifacts);
    if (higherClassification) {
      return fail(409, `Conversation context is ${higherClassification}; raise the image classification or start a new conversation.`);
    }

    // The most recent image this conversation generated — what an edit
    // renders from, when the rendering model takes image input.
    const previousImage = [...conversation.messages]
      .reverse()
      .flatMap((message) => (message.role === "ASSISTANT" ? message.attachments : []))
      .find((attachment) => attachment.kind === "GENERATED_IMAGE");
    const renderRecord = catalog.models.find((m) => m.id === imageRequestModel);
    const canEdit =
      Boolean(previousImage) &&
      modelGeneratesImages &&
      (await resolveReferenceImageSupport(app.pg?.pool, renderRecord)) &&
      ((await app.chatMultimodalProvider.takesReferenceImages?.(imageRequestModel)) ?? false);

    // What the prompt asks for, read by the conversation's model (or, for
    // Auto / an image model, the text model paired for this user: an image
    // model can't classify text).
    const classifierModel = isAutoModel(conversationModel) || generatesImagesInRuntime(renderRecord ?? {})
      ? pairing.answerModel
      : conversationModel;
    const intent = classifierModel
      ? await app.platform.queryService.classifyImageIntent(
          {
            userId: context.user.id,
            tenantId: context.owner.tenantId,
            workspaceId: context.user.workspaceIds?.[0],
            question: input.prompt,
            conversationHistory: buildQuestion(conversation, input.prompt, []).history.slice(-40),
            targetRegion: chatTargetRegion(context.user),
            requestedClassification: input.classification,
            requestedModel: classifierModel,
            routingMode: "PINNED" as const,
            releaseMode: "INTERNAL" as const
          },
          { hasPreviousImage: canEdit }
        )
      : fallbackImageIntent(input.prompt, "No text model is available to read the prompt.");

    let reference: { artifactId: string; mediaType: string; bytes: Buffer } | undefined;
    if (intent.mode === "EDIT" && canEdit && previousImage) {
      const stored = await app.chatArtifactRepository.read(context.owner, previousImage.id);
      if (stored && stored.artifact.conversationId === id) {
        reference = { artifactId: previousImage.id, mediaType: stored.artifact.attachment.mediaType, bytes: stored.bytes };
      }
    }
    const referenceDimensions = reference ? imageDimensions(reference.bytes) : undefined;
    const plan: ChatImagePlan = {
      mode: reference ? "EDIT" : "NEW",
      // An explicit request wins, then the prompt's own words, then the
      // previous image's shape for an edit, then square.
      aspectRatio:
        input.aspectRatio ??
        intent.aspectRatio ??
        (referenceDimensions ? nearestAspectRatio(referenceDimensions.width, referenceDimensions.height) : "1:1"),
      ...(reference ? { referenceArtifactId: reference.artifactId } : {}),
      intentSource: intent.source
    };
    appendChatAudit(request, context.user.id, "Chat image request planned", {
      conversationId: id,
      mode: plan.mode,
      aspectRatio: plan.aspectRatio,
      referenceArtifactId: plan.referenceArtifactId,
      intentSource: intent.source,
      classifierModel: intent.classifierModel,
      reasons: intent.reasons
    });
    hooks.onPlan?.(plan);
    // For an in-runtime model the classifier's English rendering of the
    // request is what's drawn; the configured provider gets the user's own.
    const renderPrompt = modelGeneratesImages ? intent.prompt : input.prompt;

    try {
      // For a model that generates the image itself, the prompt is governed
      // without running the model (governanceOnly) and the guardrail-
      // sanitized prompt is what it renders.
      const governance = await app.platform.queryService.execute({
        userId: context.user.id,
        tenantId: context.owner.tenantId,
        workspaceId: context.user.workspaceIds?.[0],
        question: modelGeneratesImages
          ? renderPrompt
          : `Govern this image-generation request. Do not generate an image in text. Prompt: ${renderPrompt}`,
        targetRegion: context.user.region,
        requestedClassification: input.classification,
        requestedModel: imageRequestModel,
        // Same reasoning as the text-message path above: honor the
        // conversation's already-pinned model instead of letting AUTO
        // reroute through the legacy-tier preference table.
        routingMode: "PINNED",
        releaseMode: "INTERNAL"
      }, modelGeneratesImages ? { governanceOnly: true } : {});
      if (
        governance.finalStatus === "DENIED" ||
        (modelGeneratesImages && governance.finalStatus !== "ANSWERED") ||
        governance.trace.guardrail.preProcessing.action === "REJECT"
      ) {
        return fail(403, "Image-generation prompt was denied by policy or guardrails.");
      }
      let generated: Awaited<ReturnType<typeof app.chatMultimodalProvider.generateImage>>;
      try {
        generated = await app.chatMultimodalProvider.generateImage(
          modelGeneratesImages
            ? {
                prompt: governance.finalAnswer,
                classification: input.classification,
                aspectRatio: plan.aspectRatio,
                modelId: imageRequestModel,
                ...(reference ? { referenceImage: { mediaType: reference.mediaType, bytes: reference.bytes } } : {})
              }
            : { prompt: input.prompt, classification: input.classification, aspectRatio: plan.aspectRatio }
        );
      } catch (error) {
        if (!modelGeneratesImages) throw error;
        return fail(502, `Image generation by "${imageRequestModel}" failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      const imageModel = modelGeneratesImages ? imageRequestModel : app.chatMultimodalProvider.id;
      if (generated.bytes.byteLength > app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES) {
        throw new Error("Generated image exceeds the configured artifact limit.");
      }
      validateArtifactBytes(generated.mediaType, generated.bytes);
      const generatedDimensions = imageDimensions(generated.bytes);
      const summary = reference ? generated.summary.replace(/^Image generated by/u, "Image edited by") : generated.summary;
      const stored = await app.chatArtifactRepository.create({
        owner: context.owner,
        conversationId: id,
        name: `generated-${Date.now()}.${generated.mediaType.split("/")[1]}`,
        mediaType: generated.mediaType,
        kind: "GENERATED_IMAGE",
        bytes: generated.bytes,
        classification: input.classification,
        processing: {
          verdict: "CLEAN",
          derivedText: input.prompt,
          summary
        }
      });
      if (conversation.messageCount === 0 && conversation.title === "New conversation") {
        const titled = await app.chatRepository.update(context.owner, id, {
          title: titleFromPrompt(input.prompt),
          version: conversation.version
        });
        if (titled) conversation = { ...titled, messages: conversation.messages };
      }
      const userMessage = ChatMessageSchema.parse({
        id: `message_${randomUUID()}`,
        conversationId: id,
        role: "USER",
        status: "COMPLETE",
        content: input.prompt,
        classification: input.classification,
        createdAt: receivedAt,
        model: conversation.model,
        attachments: [],
        citations: []
      });
      const assistantMessage = ChatMessageSchema.parse({
        id: `message_${randomUUID()}`,
        conversationId: id,
        role: "ASSISTANT",
        status: "COMPLETE",
        content: summary,
        classification: input.classification,
        createdAt: new Date().toISOString(),
        parentMessageId: userMessage.id,
        model: imageModel,
        attachments: [{ ...stored.attachment, ...(generatedDimensions ?? {}) }],
        citations: [],
        governance: {
          finalStatus: "ANSWERED",
          requestId: governance.requestId,
          traceId: governance.traceId,
          model: imageModel,
          policy: governance.trace.finalPolicyDecision.outcome,
          guardrail: governance.trace.guardrail.action,
          auditEventCount: governance.auditEvents.length,
          evidenceScore: governance.trace.retrieval.evidenceScore,
          confidence: governance.trace.inference.confidence,
          latencyMs: governance.trace.inference.latencyMs
        }
      });
      const updated = await app.chatRepository.appendMessages(context.owner, id, conversation.version, [userMessage, assistantMessage]);
      if (!updated) return fail(404, "Conversation not found.");
      appendChatAudit(request, context.user.id, "Governed chat image generated", {
        conversationId: id,
        artifactId: stored.attachment.id,
        classification: input.classification,
        provider: imageModel,
        mode: plan.mode,
        aspectRatio: plan.aspectRatio
      });
      app.platform.metricsRegistry.incrementCounter("chat_images_generated_total");
      return { ok: true, conversation: updated, userMessage, assistantMessage, plan };
    } catch (error) {
      if (error instanceof ChatVersionConflictError) {
        return {
          ok: false,
          status: 409,
          body: {
            productName: "Federis AI",
            errorCode: "FEDERIS-4049",
            message: "This action conflicts with the current state. Please refresh and try again.",
            suggestedAction: "Refresh the page and try again",
            requestId: request.id ?? "unknown",
            timestamp: new Date().toISOString()
          }
        };
      }
      throw error;
    }
  };

  app.post("/api/chat/conversations/:id/images", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { id } = ConversationParamsSchema.parse(request.params);
    const input = GenerateChatImageRequestSchema.parse(request.body);
    const result = await runChatImagePipeline(context, id, input, request);
    if (!result.ok) return sendPipelineFailure(reply, result);
    return reply.status(201).send(
      GenerateChatImageResponseSchema.parse({
        conversation: result.conversation,
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
        plan: result.plan
      })
    );
  });

  // SSE: {type:"plan"} as soon as the request is planned (mode, aspect
  // ratio), then {type:"done"} with the exchange or {type:"error"}.
  app.post("/api/chat/conversations/:id/images/stream", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { id } = ConversationParamsSchema.parse(request.params);
    const input = GenerateChatImageRequestSchema.parse(request.body);
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "connection": "keep-alive",
      "x-accel-buffering": "no"
    });
    const writeSSE = (data: unknown): void => {
      if (!reply.raw.writableEnded) reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const result = await runChatImagePipeline(context, id, input, request, {
        onPlan: (plan) => writeSSE({ type: "plan", plan })
      });
      if (!result.ok) {
        writeSSE(pipelineFailureEvent(result));
        return;
      }
      writeSSE({
        type: "done",
        ...GenerateChatImageResponseSchema.parse({
          conversation: result.conversation,
          userMessage: result.userMessage,
          assistantMessage: result.assistantMessage,
          plan: result.plan
        })
      });
    } catch (error) {
      request.log.error({ err: error, conversationId: id, requestId: request.id }, "Streaming chat image pipeline failed");
      writeSSE({
        type: "error",
        errorCode: "FEDERIS-5001",
        message: "The image could not be generated. Please try again.",
        retract: false
      });
    } finally {
      if (!reply.raw.writableEnded) reply.raw.end();
    }
  });

  app.post(
    "/api/chat/conversations/:id/messages/:messageId/speech",
    async (request, reply) => {
      const context = requireChatContext(request, reply);
      if (!context) return;
      const { id, messageId } = MessageParamsSchema.parse(request.params);
      const input = SynthesizeChatSpeechRequestSchema.parse(request.body ?? {});
      const conversation = await app.chatRepository.get(context.owner, id);
      if (!conversation) return reply.status(404).send({ error: "Conversation not found." });
      const artifacts = await app.chatArtifactRepository.listConversation(context.owner, id);
      const message = conversation.messages.find(
        (candidate) => candidate.id === messageId && candidate.role === "ASSISTANT"
      );
      if (!message) return reply.status(404).send({ error: "Assistant message not found." });
      try {
        assertConversationReadable(conversation, context.user, artifacts);
        assertClassification(message.classification, context.user);
      } catch (error) {
        return sendClearanceError(reply, error);
      }
      if (!app.chatMultimodalProvider.capabilities.voiceOutput) {
        return reply.status(503).send({ error: "Speech synthesis is not configured." });
      }
      const generated = await app.chatMultimodalProvider.synthesizeSpeech({
        text: message.content,
        voice: input.voice,
        classification: message.classification
      });
      if (generated.bytes.byteLength > app.chatCapabilityConfig.FEDERIS_CHAT_MAX_UPLOAD_BYTES) {
        return reply.status(413).send({ error: "Synthesized audio exceeds the artifact limit." });
      }
      validateArtifactBytes(generated.mediaType, generated.bytes);
      const stored = await app.chatArtifactRepository.create({
        owner: context.owner,
        conversationId: id,
        name: `speech-${messageId}.${generated.mediaType === "audio/mpeg" ? "mp3" : "wav"}`,
        mediaType: generated.mediaType,
        kind: "GENERATED_AUDIO",
        bytes: generated.bytes,
        classification: message.classification,
        processing: {
          verdict: "CLEAN",
          derivedText: message.content,
          summary: generated.summary
        }
      });
      appendChatAudit(request, context.user.id, "Chat speech synthesized", {
        conversationId: id,
        messageId,
        artifactId: stored.attachment.id,
        provider: app.chatMultimodalProvider.id
      });
      app.platform.metricsRegistry.incrementCounter("chat_speech_generated_total");
      return reply.status(201).send(
        ChatArtifactUploadResponseSchema.parse({ artifact: stored.attachment })
      );
    }
  );

  app.post(
    "/api/chat/conversations/:id/messages/:messageId/feedback",
    async (request, reply) => {
      const context = requireChatContext(request, reply);
      if (!context) return;
      const { id, messageId } = MessageParamsSchema.parse(request.params);
      const input = SubmitChatFeedbackRequestSchema.parse(request.body);
      const conversation = await app.chatRepository.get(context.owner, id);
      if (!conversation) return reply.status(404).send({ error: "Conversation not found." });
      const artifacts = await app.chatArtifactRepository.listConversation(context.owner, id);
      const existing = conversation.messages.find(
        (candidate) => candidate.id === messageId && candidate.role === "ASSISTANT"
      );
      if (!existing) return reply.status(404).send({ error: "Assistant message not found." });
      try {
        assertConversationReadable(conversation, context.user, artifacts);
        assertClassification(existing.classification, context.user);
      } catch (error) {
        return sendClearanceError(reply, error);
      }
      const message = await app.chatRepository.setFeedback(context.owner, id, messageId, {
        ...input,
        createdAt: new Date().toISOString()
      });
      if (!message) return reply.status(404).send({ error: "Assistant message not found." });
      app.platform.metricsRegistry.incrementCounter(`chat_feedback_${input.rating.toLowerCase()}_total`);
      return ChatMessageSchema.parse(message);
    }
  );

  // A handoff as the chat shows it on the answer it was requested for.
  const toHumanEscalation = (handoff: HumanHandoff) =>
    HumanEscalationSchema.parse({
      escalationId: handoff.id,
      requestedAt: new Date(handoff.createdAt).toISOString(),
      status: handoff.escalationStatus === "PENDING" ? "QUEUED" : handoff.escalationStatus,
      slaDueAt: new Date(handoff.slaDueAt).toISOString(),
      ...(handoff.acknowledgedById ? { assignedTo: handoff.acknowledgedById } : {}),
      ...(handoff.resolvedAt ? { resolvedAt: new Date(handoff.resolvedAt).toISOString() } : {})
    });

  // RBI MRM 2026 §59(iii) — customer may request human assistance at any time
  app.post(
    "/api/chat/conversations/:id/messages/:messageId/escalate",
    async (request, reply) => {
      const context = requireChatContext(request, reply);
      if (!context) return;
      const { id, messageId } = MessageParamsSchema.parse(request.params);
      const input = RequestHumanEscalationSchema.parse(request.body ?? {});
      const conversation = await app.chatRepository.get(context.owner, id);
      if (!conversation) return reply.status(404).send({ error: "Conversation not found." });
      const existing = conversation.messages.find(
        (candidate) => candidate.id === messageId && candidate.role === "ASSISTANT"
      );
      if (!existing) return reply.status(404).send({ error: "Assistant message not found." });
      // With the durable ledger the request is queued for the tenant's
      // handlers (humanHandoff.slaMinutes, notified through the outbox);
      // asking again for the same answer returns the same case. Without it
      // the request is recorded in the audit trail only.
      let escalation;
      if (app.humanHandoffs) {
        const tenantId = requirePrincipalTenant(request.authPrincipal?.tenantId ?? context.user.tenantId, tenancyFromConfig(app.config));
        const { handoff, created } = await app.humanHandoffs.request(tenantId, {
          conversationId: id,
          messageId,
          requesterId: context.user.id,
          reason: input.reason ?? "The customer asked for a human.",
          catalogModelId: existing.model ?? null,
          slaMinutes: getMrmfRuntimeGate().viewsFor(tenantId)[0]!.profile.humanHandoff.slaMinutes
        });
        escalation = toHumanEscalation(handoff);
        if (!created) return reply.status(200).send(escalation);
      } else {
        escalation = HumanEscalationSchema.parse({
          escalationId: randomUUID(),
          requestedAt: new Date().toISOString(),
          status: "REQUESTED"
        });
      }
      appendChatAudit(request, context.user.id, "Human escalation requested by customer", {
        conversationId: id,
        messageId,
        escalationId: escalation.escalationId,
        status: escalation.status,
        reason: input.reason ?? null
      });
      app.platform.metricsRegistry.incrementCounter("chat_human_escalation_total");
      return reply.status(201).send(escalation);
    }
  );

  // POST /api/chat/conversations/:id/messages/stream — SSE streaming inference
  // Runs the exact same governed pipeline as POST /messages (attachments,
  // web search, model eligibility, title generation, persistence — all of
  // it, via the shared runChatMessagePipeline) but relays inference tokens
  // as they arrive instead of waiting for the whole answer.
  //
  // SSE format:
  //   data: {"type":"token","token":"Hello"}\n\n
  //   data: {"type":"done","conversation":{...},"userMessage":{...},"assistantMessage":{...}}\n\n
  //   data: {"type":"error","errorCode":"FEDERIS-5001","message":"...","retract":false}\n\n
  //
  // Reconciliation, not a special "retract" event for content substitution:
  // many answers are never literally the raw streamed text — a guardrail/
  // hallucination refusal, an extractive/factual rule-based answer, or a
  // web-grounded/public-utility override can all replace it (see
  // runChatMessagePipeline). The client MUST treat "done".assistantMessage.
  // content as the source of truth to display, not the concatenation of
  // streamed tokens — that's what makes every one of those substitution
  // cases render correctly with no extra event type needed. "error" with
  // retract:true is reserved for genuine pipeline failures (nothing to
  // reconcile against because no final answer was ever produced).
  app.post(
    "/api/chat/conversations/:id/messages/stream",
    async (request, reply) => {
      const context = requireChatContext(request, reply);
      if (!context) return;
      const { id } = ConversationParamsSchema.parse(request.params);
      const input = SendChatMessageRequestSchema.parse(request.body);

      // Set SSE headers
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "connection": "keep-alive",
        "x-accel-buffering": "no"
      });

      const writeSSE = (data: unknown): void => {
        if (!reply.raw.writableEnded) {
          reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
        }
      };

      try {
        const result = await runChatMessagePipeline(context, id, input, request, {
          onToken: (token) => writeSSE({ type: "token", token })
        });

        if (!result.ok) {
          if (result.sse) {
            request.log.error(
              { conversationId: id, errorCode: result.sse.errorCode, message: result.sse.message },
              "Streaming chat pipeline reported a failure"
            );
            writeSSE({
              type: "error",
              errorCode: result.sse.errorCode,
              message: result.sse.message,
              retract: result.sse.retract
            });
          } else {
            // A validation/authorization failure that runChatMessagePipeline
            // would normally have the sync route send as a plain HTTP
            // error — no tokens can have been streamed yet at this point
            // (all of these checks run before the inference call), so
            // retract:false, same as the pre-inference cases above.
            writeSSE(pipelineFailureEvent(result));
          }
          return;
        }

        appendChatAudit(request, context.user.id, "Streaming chat message completed", {
          conversationId: id,
          requestId: result.assistantMessage.governance?.requestId
        });
        writeSSE({
          type: "done",
          conversation: result.conversation,
          userMessage: result.userMessage,
          assistantMessage: result.assistantMessage
        });
      } catch (error) {
        // Fail-closed: any unexpected pipeline error → error chunk, never
        // raw exception text. Still log server-side so failures are
        // debuggable — this used to be a bare `catch {}` that discarded
        // the error with no trace anywhere.
        request.log.error(
          { err: error, conversationId: id, requestId: request.id },
          "Streaming chat pipeline failed"
        );
        writeSSE({
          type: "error",
          errorCode: "FEDERIS-5001",
          message: "The AI processing service encountered an error. Your request has not been processed. Please try again.",
          retract: true
        });
      } finally {
        if (!reply.raw.writableEnded) reply.raw.end();
      }
    }
  );

  app.get("/api/chat/conversations/:id/export", async (request, reply) => {
    const context = requireChatContext(request, reply);
    if (!context) return;
    const { id } = ConversationParamsSchema.parse(request.params);
    const conversation = await app.chatRepository.get(context.owner, id);
    if (!conversation) return reply.status(404).send({ error: "Conversation not found." });
    const artifacts = await app.chatArtifactRepository.listConversation(context.owner, id);
    try {
      assertConversationReadable(conversation, context.user, artifacts);
    } catch (error) {
      return sendClearanceError(reply, error);
    }
    reply.header(
      "content-disposition",
      `attachment; filename="federis-conversation-${id}.json"`
    );
    return ChatExportSchema.parse({
      productName: "Federis AI",
      exportedAt: new Date().toISOString(),
      conversation
    });
  });
};
