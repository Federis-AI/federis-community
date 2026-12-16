import type { ToolCall } from "@federis/contracts";

// How a governed completion is presented: OpenAI's Chat Completions shape
// (/v1/chat/completions) or its Responses shape (/v1/responses). The
// pipeline behind both is the same; only the wire format differs.

export type FinishReason = "stop" | "content_filter" | "tool_calls";

export type CompletionResult = {
  /** Request-scoped id the format prefixes (chatcmpl_ / resp_). */
  id: string;
  model: string;
  content: string | null;
  toolCalls?: ToolCall[];
  finishReason: FinishReason;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
  federis?: { requestId: string; traceId: string };
};

/** One streamed completion: each call returns complete SSE frames. */
export type CompletionStream = {
  open(): string[];
  text(delta: string): string[];
  close(result: CompletionResult, options: { includeUsage: boolean }): string[];
};

export type CompletionFormat = {
  body(result: CompletionResult): unknown;
  stream(meta: { id: string; model: string }): CompletionStream;
};

const now = () => Math.floor(Date.now() / 1000);

// ── Chat Completions ────────────────────────────────────────────────────

const chatUsage = (usage: CompletionResult["usage"]) => ({
  prompt_tokens: usage.promptTokens,
  completion_tokens: usage.completionTokens,
  total_tokens: usage.totalTokens
});

export const chatCompletionFormat: CompletionFormat = {
  body: (result) => ({
    id: `chatcmpl_${result.id}`,
    object: "chat.completion",
    created: now(),
    model: result.model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: result.content, ...(result.toolCalls?.length ? { tool_calls: result.toolCalls } : {}) },
        finish_reason: result.finishReason
      }
    ],
    usage: chatUsage(result.usage)
  }),
  stream: (meta) => {
    const base = { id: `chatcmpl_${meta.id}`, object: "chat.completion.chunk", created: now(), model: meta.model };
    const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
      frame({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] });
    return {
      open: () => [chunk({ role: "assistant" })],
      text: (delta) => (delta ? [chunk({ content: delta })] : []),
      close: (result, { includeUsage }) => [
        ...(result.toolCalls?.length ? [chunk({ tool_calls: result.toolCalls.map((call, index) => ({ index, ...call })) })] : []),
        frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }], ...(result.federis ? { federis: result.federis } : {}) }),
        ...(includeUsage ? [frame({ ...base, choices: [], usage: chatUsage(result.usage) })] : []),
        "data: [DONE]\n\n"
      ]
    };
  }
};

// ── Responses ───────────────────────────────────────────────────────────

const messageItem = (id: string, text: string, status: "in_progress" | "completed") => ({
  type: "message",
  id: `msg_${id}`,
  status,
  role: "assistant",
  content: status === "completed" ? [{ type: "output_text", text, annotations: [] }] : []
});

const functionCallItem = (call: ToolCall, status: "in_progress" | "completed") => ({
  type: "function_call",
  id: `fc_${call.id}`,
  call_id: call.id,
  name: call.function.name,
  arguments: call.function.arguments,
  status
});

const responseObject = (result: CompletionResult, createdAt: number, text: string | null) => {
  const incomplete = result.finishReason === "content_filter";
  return {
    id: `resp_${result.id}`,
    object: "response",
    created_at: createdAt,
    status: incomplete ? "incomplete" : "completed",
    incomplete_details: incomplete ? { reason: "content_filter" } : null,
    model: result.model,
    output: [
      ...(text !== null ? [messageItem(result.id, text, "completed")] : []),
      ...(result.toolCalls ?? []).map((call) => functionCallItem(call, "completed"))
    ],
    // Not in OpenAI's raw response (its SDKs derive it); included so plain
    // HTTP callers get the answer text directly.
    output_text: text ?? "",
    usage: { input_tokens: result.usage.promptTokens, output_tokens: result.usage.completionTokens, total_tokens: result.usage.totalTokens },
    ...(result.federis ? { federis: result.federis } : {})
  };
};

export const responsesFormat: CompletionFormat = {
  body: (result) => responseObject(result, now(), result.content),
  stream: (meta) => {
    const createdAt = now();
    let sequence = 0;
    let streamedText = "";
    let messageOpen = false;
    const event = (type: string, data: Record<string, unknown>) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`;
    const itemId = `msg_${meta.id}`;
    const openMessage = (): string[] => {
      if (messageOpen) return [];
      messageOpen = true;
      return [
        event("response.output_item.added", { output_index: 0, item: messageItem(meta.id, "", "in_progress") }),
        event("response.content_part.added", { item_id: itemId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })
      ];
    };
    return {
      open: () => [
        event("response.created", {
          response: { id: `resp_${meta.id}`, object: "response", created_at: createdAt, status: "in_progress", model: meta.model, output: [] }
        })
      ],
      text: (delta) => {
        if (!delta) return [];
        streamedText += delta;
        return [...openMessage(), event("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta })];
      },
      close: (result) => {
        // What was streamed is the message's text (a governance replacement
        // arrives as a final delta), else the result's own content.
        const text = messageOpen ? streamedText : result.content;
        const frames: string[] = [];
        if (text !== null && !messageOpen && text) frames.push(...openMessage(), event("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta: text }));
        if (messageOpen) {
          frames.push(
            event("response.output_text.done", { item_id: itemId, output_index: 0, content_index: 0, text: text ?? "" }),
            event("response.content_part.done", { item_id: itemId, output_index: 0, content_index: 0, part: { type: "output_text", text: text ?? "", annotations: [] } }),
            event("response.output_item.done", { output_index: 0, item: messageItem(meta.id, text ?? "", "completed") })
          );
        }
        const firstToolIndex = messageOpen ? 1 : 0;
        for (const [index, call] of (result.toolCalls ?? []).entries()) {
          const outputIndex = firstToolIndex + index;
          frames.push(
            event("response.output_item.added", { output_index: outputIndex, item: functionCallItem(call, "in_progress") }),
            event("response.function_call_arguments.done", { item_id: `fc_${call.id}`, output_index: outputIndex, arguments: call.function.arguments }),
            event("response.output_item.done", { output_index: outputIndex, item: functionCallItem(call, "completed") })
          );
        }
        const response = responseObject({ ...result, id: meta.id }, createdAt, messageOpen ? streamedText : text);
        frames.push(event(response.status === "incomplete" ? "response.incomplete" : "response.completed", { response }));
        return frames;
      }
    };
  }
};
