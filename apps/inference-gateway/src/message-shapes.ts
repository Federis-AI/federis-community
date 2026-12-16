import { splitSystemMessage, type ChatRoleMessage, type InferenceFabricRequest, type ToolCall, type ToolConversationMessage } from "@federis/contracts";

// Request shapes beyond a plain text conversation: the current turn's images
// for a model that reads them itself, and tool turns (OpenAI function
// calling) — in OpenAI's chat-completions shape and in Anthropic's Messages
// API shape.

/** Sent ahead of a tool conversation: the caller's own system messages follow it. */
const TOOL_TURN_SYSTEM =
  "You are served through Federis AI, a governed enterprise AI platform. Follow the calling application's instructions and use its tools when they help. Never claim to have run a tool yourself; ask for it with a tool call.";

const isToolTurn = (input: InferenceFabricRequest): input is InferenceFabricRequest & { toolConversation: NonNullable<InferenceFabricRequest["toolConversation"]> } =>
  input.task === "tools" && Boolean(input.toolConversation);

const dataUri = (image: { mediaType: string; dataBase64: string }) => `data:${image.mediaType};base64,${image.dataBase64}`;

const withoutUndefined = (message: ToolConversationMessage): Record<string, unknown> =>
  Object.fromEntries(Object.entries(message).filter(([, value]) => value !== undefined));

/** OpenAI chat-completions messages: a tool turn as given, else `base` with the turn's images on the last user message. */
export const openAiMessagesFor = (input: InferenceFabricRequest, base: ChatRoleMessage[]): Array<Record<string, unknown>> => {
  if (isToolTurn(input)) {
    return [{ role: "system", content: TOOL_TURN_SYSTEM }, ...input.toolConversation.messages.map(withoutUndefined)];
  }
  if (!input.images?.length) return base;
  const lastUser = base.map((message) => message.role).lastIndexOf("user");
  return base.map((message, index) =>
    index === lastUser
      ? {
          role: "user",
          content: [{ type: "text", text: message.content }, ...input.images!.map((image) => ({ type: "image_url", image_url: { url: dataUri(image) } }))]
        }
      : message
  );
};

/** tools / tool_choice for an OpenAI-compatible tool turn. */
export const openAiToolFields = (input: InferenceFabricRequest): Record<string, unknown> =>
  isToolTurn(input)
    ? {
        tools: input.toolConversation.tools,
        ...(input.toolConversation.toolChoice ? { tool_choice: input.toolConversation.toolChoice } : {})
      }
    : {};

/** tool_calls from an OpenAI-compatible reply's message. */
export const parseOpenAiToolCalls = (message: { tool_calls?: unknown } | undefined): ToolCall[] | undefined => {
  const calls = Array.isArray(message?.tool_calls) ? (message!.tool_calls as Array<Record<string, unknown>>) : [];
  const parsed = calls.flatMap((call, index) => {
    const fn = call.function as { name?: unknown; arguments?: unknown } | undefined;
    if (typeof fn?.name !== "string") return [];
    const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    return [{ id: typeof call.id === "string" ? call.id : `call_${index}`, type: "function" as const, function: { name: fn.name, arguments: args } }];
  });
  return parsed.length > 0 ? parsed : undefined;
};

const textOf = (content: ToolConversationMessage["content"]): string =>
  typeof content === "string"
    ? content
    : (content ?? []).map((part) => (typeof part.text === "string" ? part.text : "")).filter(Boolean).join("\n");

const anthropicImageBlock = (url: string): Array<Record<string, unknown>> => {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/u.exec(url);
  return match ? [{ type: "image", source: { type: "base64", media_type: match[1], data: match[2] } }] : [];
};

const anthropicContentOf = (content: ToolConversationMessage["content"]): Array<Record<string, unknown>> => {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  return (content ?? []).flatMap((part): Array<Record<string, unknown>> => {
    if (part.type === "image_url") {
      const url = (part.image_url as { url?: unknown } | undefined)?.url;
      return typeof url === "string" ? anthropicImageBlock(url) : [];
    }
    return typeof part.text === "string" && part.text ? [{ type: "text", text: part.text }] : [];
  });
};

/**
 * Anthropic Messages API: `system` plus alternating turns. A tool turn maps
 * OpenAI's assistant tool_calls to tool_use blocks and tool messages to
 * tool_result blocks on a user turn; images become base64 image blocks.
 */
export const anthropicRequestFor = (
  input: InferenceFabricRequest,
  base: ChatRoleMessage[]
): { system?: string; messages: Array<{ role: "user" | "assistant"; content: unknown }>; tools?: unknown[]; tool_choice?: unknown } => {
  if (!isToolTurn(input)) {
    const { system, turns } = splitSystemMessage(base);
    const lastUser = turns.map((turn) => turn.role).lastIndexOf("user");
    const messages = turns.map((turn, index) =>
      index === lastUser && input.images?.length
        ? { role: turn.role, content: [...input.images.flatMap((image) => anthropicImageBlock(dataUri(image))), { type: "text", text: turn.content }] }
        : turn
    );
    return { system, messages };
  }

  const conversation = input.toolConversation;
  const system = [TOOL_TURN_SYSTEM, ...conversation.messages.filter((m) => m.role === "system").map((m) => textOf(m.content))].join("\n\n");
  const messages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];
  const push = (role: "user" | "assistant", blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const last = messages.at(-1);
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const message of conversation.messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: message.tool_call_id ?? "", content: textOf(message.content) }]);
    } else if (message.role === "assistant") {
      push("assistant", [
        ...anthropicContentOf(message.content),
        ...(message.tool_calls ?? []).map((call) => ({
          type: "tool_use",
          id: call.id,
          name: call.function.name,
          input: (() => {
            try {
              return JSON.parse(call.function.arguments || "{}") as unknown;
            } catch {
              return {};
            }
          })()
        }))
      ]);
    } else {
      push("user", anthropicContentOf(message.content));
    }
  }
  const choice = conversation.toolChoice;
  return {
    system,
    messages,
    tools: conversation.tools.map((tool) => ({
      name: tool.function.name,
      ...(tool.function.description ? { description: tool.function.description } : {}),
      input_schema: tool.function.parameters ?? { type: "object", properties: {} }
    })),
    ...(choice === "required"
      ? { tool_choice: { type: "any" } }
      : choice === "none"
        ? { tool_choice: { type: "none" } }
        : typeof choice === "object"
          ? { tool_choice: { type: "tool", name: choice.function.name } }
          : {})
  };
};

/** tool_use blocks from an Anthropic reply, as OpenAI tool calls. */
export const parseAnthropicToolCalls = (content: Array<{ type?: string; id?: string; name?: string; input?: unknown }> | undefined): ToolCall[] | undefined => {
  const calls = (content ?? []).flatMap((block) =>
    block.type === "tool_use" && block.name
      ? [{ id: block.id ?? `toolu_${block.name}`, type: "function" as const, function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } }]
      : []
  );
  return calls.length > 0 ? calls : undefined;
};
