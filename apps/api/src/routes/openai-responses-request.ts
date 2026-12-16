import { z } from "zod/v3";

// OpenAI Responses requests (/v1/responses) as the Chat Completions request
// the governed pipeline already serves: `instructions` becomes a system
// message, `input` (a string or items) becomes messages — input_text,
// input_image and input_file parts, earlier function_call items as an
// assistant's tool_calls and function_call_output items as tool messages —
// and flat function tools become chat-shaped ones.

const ResponsesContentPartSchema = z
  .object({
    type: z.string(),
    text: z.string().optional(),
    image_url: z.string().optional(),
    file_id: z.string().optional(),
    filename: z.string().optional(),
    file_data: z.string().optional()
  })
  .passthrough();

const ResponsesInputItemSchema = z
  .object({
    type: z.string().optional(),
    role: z.enum(["user", "assistant", "system", "developer"]).optional(),
    content: z.union([z.string(), z.array(ResponsesContentPartSchema)]).optional(),
    call_id: z.string().optional(),
    name: z.string().optional(),
    arguments: z.string().optional(),
    output: z.union([z.string(), z.array(ResponsesContentPartSchema)]).optional()
  })
  .passthrough();

const ResponsesToolSchema = z
  .object({
    type: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    parameters: z.record(z.unknown()).optional()
  })
  .passthrough();

export const ResponsesRequestSchema = z
  .object({
    model: z.string().min(1),
    input: z.union([z.string().min(1), z.array(ResponsesInputItemSchema).min(1)]),
    instructions: z.string().nullish(),
    max_output_tokens: z.number().int().min(1).max(32768).nullish(),
    temperature: z.number().min(0).max(2).nullish(),
    top_p: z.number().gt(0).max(1).nullish(),
    stream: z.boolean().nullish(),
    tools: z.array(ResponsesToolSchema).nullish(),
    tool_choice: z
      .union([z.enum(["auto", "none", "required"]), z.object({ type: z.literal("function"), name: z.string() }).passthrough()])
      .nullish(),
    user: z.string().min(1).nullish(),
    previous_response_id: z.string().nullish(),
    store: z.boolean().nullish()
  })
  .passthrough();
export type ResponsesRequest = z.infer<typeof ResponsesRequestSchema>;

type ChatPart = Record<string, unknown>;
type ChatMessage = { role: string; content?: string | ChatPart[] | null; tool_calls?: unknown[]; tool_call_id?: string };

const toChatParts = (content: string | Array<z.infer<typeof ResponsesContentPartSchema>> | undefined): string | ChatPart[] | { error: string } => {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  const parts: ChatPart[] = [];
  for (const part of content) {
    if (part.type === "input_text" || part.type === "output_text" || part.type === "text") {
      parts.push({ type: "text", text: part.text ?? "" });
    } else if (part.type === "input_image") {
      // An uploaded image (/v1/files) travels as a file reference; the
      // completion resolves it to the image.
      if (part.image_url) parts.push({ type: "image_url", image_url: { url: part.image_url } });
      else if (part.file_id) parts.push({ type: "file", file: { file_id: part.file_id } });
      else return { error: "input_image needs image_url or file_id" };
    } else if (part.type === "input_file") {
      parts.push({ type: "file", file: { ...(part.filename ? { filename: part.filename } : {}), ...(part.file_data ? { file_data: part.file_data } : {}), ...(part.file_id ? { file_id: part.file_id } : {}) } });
    } else {
      return { error: `content part type "${part.type}" is not supported` };
    }
  }
  return parts;
};

/**
 * The Chat Completions request a Responses request means, or why it can't
 * be served. `previous_response_id` is resolved by the caller beforehand
 * (`priorMessages` — the stored conversation it names).
 */
export const responsesToChatRequest = (
  input: ResponsesRequest,
  priorMessages: ChatMessage[] = []
): { request: Record<string, unknown> } | { error: { message: string; param: string } } => {
  const messages: ChatMessage[] = [...priorMessages];
  if (input.instructions) messages.unshift({ role: "system", content: input.instructions });

  if (typeof input.input === "string") {
    messages.push({ role: "user", content: input.input });
  } else {
    for (const [index, item] of input.input.entries()) {
      if (item.type === "function_call") {
        if (!item.call_id || !item.name) return { error: { message: "A function_call item needs call_id and name.", param: `input[${index}]` } };
        const call = { id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments ?? "{}" } };
        const last = messages.at(-1);
        if (last?.role === "assistant") last.tool_calls = [...(last.tool_calls ?? []), call];
        else messages.push({ role: "assistant", content: null, tool_calls: [call] });
      } else if (item.type === "function_call_output") {
        if (!item.call_id) return { error: { message: "A function_call_output item needs call_id.", param: `input[${index}]` } };
        const output = typeof item.output === "string" ? item.output : (item.output ?? []).map((part) => part.text ?? "").join("\n");
        messages.push({ role: "tool", tool_call_id: item.call_id, content: output });
      } else if (item.role && (item.type === undefined || item.type === "message")) {
        const content = toChatParts(item.content);
        if (typeof content === "object" && !Array.isArray(content)) {
          return { error: { message: `Unsupported input: ${content.error}.`, param: `input[${index}].content` } };
        }
        messages.push({ role: item.role === "developer" ? "system" : item.role, content });
      } else {
        return { error: { message: `Input item type "${item.type ?? "unknown"}" is not supported.`, param: `input[${index}]` } };
      }
    }
  }

  const tools: unknown[] = [];
  for (const [index, tool] of (input.tools ?? []).entries()) {
    if (tool.type !== "function" || !tool.name) {
      return { error: { message: `Tool type "${tool.type}" is not available; only function tools are supported.`, param: `tools[${index}]` } };
    }
    tools.push({ type: "function", function: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), ...(tool.parameters ? { parameters: tool.parameters } : {}) } });
  }
  const toolChoice = input.tool_choice
    ? typeof input.tool_choice === "string"
      ? input.tool_choice
      : { type: "function", function: { name: input.tool_choice.name } }
    : undefined;

  return {
    request: {
      model: input.model,
      messages,
      ...(input.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...(input.user ? { user: input.user } : {}),
      ...(input.max_output_tokens ? { max_tokens: input.max_output_tokens } : {}),
      ...(input.temperature !== undefined && input.temperature !== null ? { temperature: input.temperature } : {}),
      ...(input.top_p !== undefined && input.top_p !== null ? { top_p: input.top_p } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {})
    }
  };
};
