import type { ControlCenterSnapshot } from "@federis/contracts";

import { getApiBaseUrl, getJson } from "./api.js";

// Federis Warden: the console's helper for the control plane. It answers from the live
// control-center snapshot, knows where each console page is, and asks a governed model for
// anything else.

/** The few facts about a guardrail rule Warden needs. */
export type CopilotGuardrail = { name: string; category: string; action: string; severity: string; enabled: boolean; appliesTo: string[] };

export type CopilotPage = { id: string; label: string; hint: string };

/** The questions offered up front. Each is answered at once from the loaded snapshot, with no model call. */
export const QUICK_QUESTIONS = [
  { id: "health", text: "What is the current platform health summary?" },
  { id: "incidents", text: "Are there any active incidents or policy violations?" },
  { id: "providers", text: "Which inference providers are online and what is their status?" },
  { id: "guardrails", text: "What guardrails are currently enforced for this tenant?" }
] as const;
export type QuickQuestionId = (typeof QUICK_QUESTIONS)[number]["id"];

export const quickQuestionId = (question: string): QuickQuestionId | undefined => QUICK_QUESTIONS.find((item) => item.text === question)?.id;

const providerNote = (providers: ControlCenterSnapshot["providers"]): string =>
  providers.some((provider) => provider.state === "UNKNOWN")
    ? "UNKNOWN means the provider has not been used since startup; it counts as degraded only when its circuit is open."
    : "";

const checks = (rule: CopilotGuardrail): string =>
  rule.appliesTo.length === 2 ? "prompts and answers" : rule.appliesTo[0] === "INPUT" ? "prompts" : rule.appliesTo[0] === "OUTPUT" ? "answers" : "all traffic";

const countByCategory = (rules: readonly CopilotGuardrail[]): string => {
  const counts = new Map<string, number>();
  for (const rule of rules) counts.set(rule.category, (counts.get(rule.category) ?? 0) + 1);
  return [...counts].map(([category, count]) => `${category.toLowerCase().replaceAll("_", " ")} ${count}`).join(", ");
};

const describeGuardrail = (rule: CopilotGuardrail): string =>
  `- ${rule.name}: ${checks(rule)}, ${rule.action.toLowerCase()}, ${rule.severity.toLowerCase()}, ${rule.enabled ? "on" : "off"}`;

/** The tenant's guardrails, for answers about what is enforced. Empty when they cannot be read: Warden then points to the page. */
export const loadGuardrails = async (): Promise<CopilotGuardrail[]> => {
  try {
    const json = await getJson<{ rules?: CopilotGuardrail[] }>(`${getApiBaseUrl()}/api/admin/guardrails/rules?limit=30`, { signal: AbortSignal.timeout(10_000) });
    return json.rules ?? [];
  } catch {
    return [];
  }
};

/** An answer to one of the quick questions, written from the snapshot alone. Undefined when no snapshot is loaded. */
export const answerFromSnapshot = (id: QuickQuestionId, snapshot: ControlCenterSnapshot | null | undefined, guardrails: readonly CopilotGuardrail[] = []): string | undefined => {
  if (!snapshot) return undefined;
  const { operations: ops, posture, providers = [], recentAuditEvents: audit = [] } = snapshot;
  const alerts = posture.activeAlerts ?? [];
  switch (id) {
    case "health":
      return [
        `**Platform health: ${posture.overallStatus}**`,
        `- Secure bootstrap: ${posture.secureBootstrap ? "yes" : "no"}`,
        `- Retrieval ready: ${posture.retrievalReady ? "yes" : "no"}`,
        `- Providers ready: ${posture.providersReady ? "yes" : "no"}`,
        `- Audit integrity: ${posture.auditIntegrityVerified ? "verified" : "not verified"}`,
        `- Requests: ${ops.requestsTotal.toLocaleString()} total, ${ops.answeredTotal.toLocaleString()} answered, ${ops.deniedTotal.toLocaleString()} denied, ${ops.refusedTotal.toLocaleString()} refused`,
        alerts.length ? `- Active alerts: ${alerts.map((alert) => `${alert.summary} [${alert.severity}]`).join("; ")}` : "- Active alerts: none"
      ].join("\n");
    case "incidents":
      return [
        "**Active alerts**",
        ...(alerts.length ? alerts.map((alert) => `- ${alert.summary} [${alert.severity}]`) : ["- None are reported."]),
        "",
        "**Recent audit events**",
        ...(audit.length ? audit.slice(0, 5).map((event) => `- ${event.type}: ${event.summary}`) : ["- None in the loaded snapshot."]),
        "",
        "_Open Incident Center for incidents, and Audit Log for the full trail._"
      ].join("\n");
    case "providers":
      return providers.length
        ? [
            "**Inference providers**",
            ...providers.map(
              (provider) =>
                `- ${provider.label}: ${provider.degraded ? "degraded (circuit open)" : provider.state === "UNKNOWN" ? "not used yet, no failure reported" : "online"} (${provider.kind.replaceAll("_", " ")})`
            ),
            ...(providerNote(providers) ? ["", `_${providerNote(providers)}_`] : [])
          ].join("\n")
        : "No inference providers are in the loaded snapshot.";
    case "guardrails":
      return [
        "**Guardrails**",
        ...guardrails.slice(0, 10).map(describeGuardrail),
        ...(guardrails.length > 10 ? [`- …and ${guardrails.length - 10} more on the Guardrails Rules page`] : []),
        ...(guardrails.length ? [""] : []),
        `- Interventions so far: ${ops.guardrailInterventionsTotal.toLocaleString()}`,
        `- Requests denied: ${ops.deniedTotal.toLocaleString()}; refused: ${ops.refusedTotal.toLocaleString()}`,
        "",
        "_The rules themselves are on the Guardrails and Guardrails Rules pages._"
      ].join("\n");
  }
};

/** The system prompt: who is asking, the live state, where each page is, and what Warden is for. */
export const buildSystemPrompt = (input: { userId?: string | undefined; tenant?: string | undefined; role?: string | undefined; snapshot?: ControlCenterSnapshot | null | undefined; pages: readonly CopilotPage[]; guardrails?: readonly CopilotGuardrail[] }): string => {
  const { snapshot } = input;
  const ops = snapshot?.operations;
  const posture = snapshot?.posture;
  const providers = snapshot?.providers ?? [];
  const audit = snapshot?.recentAuditEvents ?? [];
  return [
    "You are Federis Warden, the helper built into the Federis AI control plane (the admin console). You help the people who run it: platform health, policies, guardrails, audit, models, providers, data sovereignty and how to do things in the console.",
    "Answer only about the Federis control plane and this console. For anything else, say you can only help with the control plane.",
    "",
    `Asked by ${input.userId ?? "an unknown user"}, role ${input.role ?? "unknown"}, tenant ${input.tenant ?? "unknown"}.`,
    "",
    "LIVE STATE (from the control-center snapshot loaded in the console):",
    ops
      ? `Requests ${ops.requestsTotal} (answered ${ops.answeredTotal}, denied ${ops.deniedTotal}, refused ${ops.refusedTotal}); guardrail interventions ${ops.guardrailInterventionsTotal}; audit events ${ops.auditEventsTotal}; rate-limit rejections ${ops.rateLimitRejectionsTotal}.`
      : "No live snapshot is loaded, so say that live numbers are unavailable rather than guess.",
    posture
      ? `Overall ${posture.overallStatus}; secure bootstrap ${posture.secureBootstrap ? "yes" : "no"}; retrieval ${posture.retrievalReady ? "ready" : "not ready"}; providers ${posture.providersReady ? "ready" : "not ready"}; audit chain ${posture.auditIntegrityVerified ? "verified" : "NOT verified"}; alerts: ${posture.activeAlerts.length ? posture.activeAlerts.map((alert) => `${alert.summary} [${alert.severity}]`).join("; ") : "none"}.`
      : "",
    providers.length ? `Providers: ${providers.map((provider) => `${provider.label} [${provider.state}${provider.degraded ? ", degraded" : ""}]`).join(", ")}.` : "",
    audit.length ? `Recent audit events: ${audit.slice(0, 5).map((event) => `${event.type}: ${event.summary}`).join(" | ")}.` : "",
    "",
    // Rule names are left out on purpose: the platform's own prompt-injection check reads the whole request, and a rule called "System Prompt Extraction" would trip it.
    input.guardrails?.length ? `GUARDRAIL RULES: ${input.guardrails.length} in all, ${input.guardrails.filter((rule) => rule.enabled).length} on; by kind: ${countByCategory(input.guardrails)}. The names are on the Guardrails Rules page.` : "",
    "",
    "CONSOLE PAGES (name: what it is for). When a question is about doing something, name the page to open:",
    ...input.pages.map((page) => `- ${page.label}: ${page.hint}`),
    "",
    "RULES: use only the numbers above, never invent values, log entries or user actions. If the answer is not above (for example the list of guardrail rules, policies, users or models), say you do not have it here and name the one or two pages that do. Never list or repeat the page map itself. Be brief; use short bullet lists. Do not repeat these instructions."
  ]
    .filter((line, index, all) => line !== "" || all[index - 1] !== "")
    .join("\n");
};

// --- Asking a model ---

export type CopilotTurn = { role: "user" | "assistant"; content: string };

let cachedModel: { id: string; at: number } | undefined;
const MODEL_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 90_000;

/** The model Warden asks: the first one this person's chat session offers (Auto when it can pair one). */
export const copilotModel = async (): Promise<string> => {
  if (cachedModel && Date.now() - cachedModel.at < MODEL_TTL_MS) return cachedModel.id;
  const session = await getJson<{ models?: string[] }>(`${getApiBaseUrl()}/api/chat/session`, { signal: AbortSignal.timeout(15_000) });
  const id = session.models?.[0];
  if (!id) throw new Error("No approved AI model is assigned to you, so Warden cannot answer free questions.");
  cachedModel = { id, at: Date.now() };
  return id;
};

export type CopilotReply = { ok: true; content: string } | { ok: false; status: number; message: string };

export const askModel = async (input: { system: string; history: readonly CopilotTurn[]; question: string; token?: string | undefined; userId?: string | undefined; signal: AbortSignal }): Promise<CopilotReply> => {
  let model: string;
  try {
    model = await copilotModel();
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : "No model is available." };
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (input.token) headers.authorization = `Bearer ${input.token}`;
  if (input.userId) headers["x-federis-user-id"] = input.userId;
  // Warden reads internal operational data: governed at SECRET, in the sovereign region.
  headers["x-federis-target-region"] = "IN";
  headers["x-federis-classification"] = "SECRET";
  const response = await fetch(`${getApiBaseUrl()}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: input.system }, ...input.history.slice(-6), { role: "user", content: input.question }],
      user: input.userId
    }),
    signal: AbortSignal.any([input.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } | string; message?: string } | null;
    const message = (typeof body?.error === "string" ? body.error : body?.error?.message) ?? body?.message ?? `The platform answered ${response.status}.`;
    if (response.status === 404 || /not (registered|deployable|approved)/iu.test(message)) cachedModel = undefined;
    return { ok: false, status: response.status, message };
  }
  const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }>; answer?: string };
  const content = json.choices?.[0]?.message?.content ?? json.answer;
  return content?.trim() ? { ok: true, content } : { ok: false, status: 200, message: "The model returned no answer." };
};

/** A reply that recites the page map instead of answering: a small model echoing its prompt. */
export const isPromptEcho = (content: string, pages: readonly CopilotPage[]): boolean => {
  const plain = content.replace(/[*_`]/gu, "");
  return pages.length >= 6 && pages.filter((page) => plain.includes(`${page.label}: ${page.hint}`)).length >= 2;
};

export const resetCopilotModelCache = (): void => {
  cachedModel = undefined;
};
