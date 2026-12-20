import type { HfDiscoveryOptions } from "./capability-discovery.js";

/**
 * A Hugging Face repo's chat template: chat_template.jinja, else
 * tokenizer_config.json's chat_template. Undefined when it can't be read
 * (egress denied, offline, gated) — callers treat that as unknown.
 */
const HF_REPO_ID = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/;

const encodeHfRepoPath = (sourceModelId: string): string | undefined => {
  if (!HF_REPO_ID.test(sourceModelId) || sourceModelId.includes("..")) return undefined;
  return sourceModelId.split("/").map(encodeURIComponent).join("/");
};

export const hfChatTemplate = async (
  sourceModelId: string,
  options: Pick<HfDiscoveryOptions, "fetcher" | "egressPolicyEngine" | "timeoutMs"> = {}
): Promise<string | undefined> => {
  const safeRepoPath = encodeHfRepoPath(sourceModelId);
  if (!safeRepoPath) return undefined;
  const read = async (file: string): Promise<string | undefined> => {
    const url = `https://huggingface.co/${safeRepoPath}/resolve/main/${encodeURIComponent(file)}`;
    if (options.egressPolicyEngine && !options.egressPolicyEngine.check(url).allowed) return undefined;
    try {
      const response = await (options.fetcher ?? fetch)(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 8_000) });
      return response.ok ? await response.text() : undefined;
    } catch {
      return undefined;
    }
  };
  const jinja = await read("chat_template.jinja");
  if (jinja) return jinja;
  const config = await read("tokenizer_config.json");
  if (!config) return undefined;
  try {
    const template = (JSON.parse(config) as { chat_template?: string | Array<{ template?: string }> }).chat_template;
    return typeof template === "string" ? template : (template ?? []).map((entry) => entry.template ?? "").join("\n");
  } catch {
    return undefined;
  }
};

/**
 * A guard model — one that answers whether a conversation shows a named
 * risk — reads its risk from the chat template's guardian_config (IBM
 * Granite Guardian); a chat model's template has no such argument.
 */
export const isGuardModelTemplate = (template: string): boolean => /\bguardian_config\b/u.test(template);

