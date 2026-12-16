import { describe, expect, it, vi } from "vitest";

import { hfServingParsers, reasoningParserForChatTemplate, servingParsersForChatTemplate, toolCallParserForChatTemplate } from "../src/routes/model-builds.js";

describe("tool-call parser from the chat template", () => {
  it("reads the parser from the markup the template writes tool calls in", () => {
    expect(toolCallParserForChatTemplate("{{ '<tool_call>\\n<function=' + name + '>\\n<parameter=' }}")).toBe("qwen3_coder");
    expect(toolCallParserForChatTemplate('<tool_call>\\n{"name": {{ tool.name }}, "arguments": ...}</tool_call>')).toBe("hermes");
    expect(toolCallParserForChatTemplate("[TOOL_CALLS] [{{ calls }}]")).toBe("mistral");
    expect(toolCallParserForChatTemplate("<|python_tag|>{{ call }}")).toBe("llama3_json");
    expect(toolCallParserForChatTemplate("<|turn>model\n<|tool_call>call:{{ name }}{...}<tool_call|>")).toBe("gemma4");
    expect(toolCallParserForChatTemplate("<start_function_call>call:{{ name }}{<escape>x<escape>}<end_function_call>")).toBe("functiongemma");
    expect(toolCallParserForChatTemplate("<start_of_turn>user\n{{ content }}<end_of_turn>")).toBeUndefined(); // Gemma 3: no tool markup
    expect(toolCallParserForChatTemplate("{{ message.content }}")).toBeUndefined();
  });

  // Marker excerpts from each family's real chat template (Hugging Face).
  it.each([
    ["Kimi-K2-Instruct", "<|tool_calls_section_begin|><|tool_call_begin|>{{ id }}<|tool_call_argument_begin|>", "kimi_k2", undefined],
    ["Kimi-K2-Thinking", "<think></think><|tool_calls_section_begin|><|tool_call_begin|>", "kimi_k2", "kimi_k2"],
    ["DeepSeek-V3", "<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>' + tool['type'] + '<｜tool▁sep｜>' + name + '\\n```json", "deepseek_v3", undefined],
    ["DeepSeek-R1-0528", "{% set content = content.split('</think>')[-1] %}<｜tool▁calls▁begin｜>function<｜tool▁sep｜>x\\n```json", "deepseek_v3", "deepseek_r1"],
    ["DeepSeek-V3.1", "<think></think><｜tool▁calls▁begin｜><｜tool▁call▁begin｜>'+ name + '<｜tool▁sep｜>' + arguments", "deepseek_v31", "deepseek_v3"],
    ["gpt-oss", "<|start|>assistant<|channel|>analysis<|message|>...<|call|>", "openai", "openai_gptoss"],
    ["Granite 3.3", "<|start_of_role|>assistant<|end_of_role|><think></think><|tool_call|>", "granite", undefined],
    ["Granite 4.0", "<|start_of_role|>assistant<|end_of_role|><tool_call>{json}</tool_call>", "granite4", undefined],
    ["GLM-4.5", "<think></think><tool_call>{function-name}\n<arg_key>{k}</arg_key>\n<arg_value>{v}</arg_value>", "glm45", "glm45"],
    ["GLM-4.7", "<think></think><tool_call>{function-name}<arg_key>{k}</arg_key><arg_value>{v}</arg_value>", "glm47", "glm47"],
    ["Gemma 4", "<|turn>model\n<|channel>thought\n<|tool_call>call:{{ name }}", "gemma4", "gemma4"],
    ["FunctionGemma", "<start_function_call>call:{{ name }}{<escape>x<escape>}", "functiongemma", undefined],
    ["Gemma 3", "<start_of_turn>user\n{{ content }}<end_of_turn>", undefined, undefined],
    ["Phi-4-mini", "<|system|>{{ content }}<|tool|>{{ tools }}<|/tool|><|end|>", "phi4_mini_json", undefined],
    ["Qwen3.5", "<think>\n<tool_call>\n<function=x>\n<parameter=y>", "qwen3_coder", "qwen3"],
    ["Qwen3", "<think>\n<tool_call>\n{\"name\": x}</tool_call>", "hermes", "qwen3"],
    ["Qwen2.5", "<tool_call>\n{\"name\": x}</tool_call>", "hermes", undefined],
    ["Mistral", "[TOOL_CALLS] [{{ calls }}]", "mistral", undefined],
    ["Llama 3.2", "<|start_header_id|>ipython<|end_header_id|>Given the following functions", "llama3_json", undefined]
  ])("%s → tool %s, reasoning %s", (_family, template, tool, reasoning) => {
    expect(servingParsersForChatTemplate(template)).toEqual({ ...(tool ? { toolCallParser: tool } : {}), ...(reasoning ? { reasoningParser: reasoning } : {}) });
  });

  it("serves a thinking model with thinking off by default when its template has the switch", () => {
    expect(servingParsersForChatTemplate("{%- if enable_thinking is false %}<think>\n\n</think>{%- endif %}<tool_call>\n<function=x><parameter=y>")).toEqual({
      toolCallParser: "qwen3_coder",
      reasoningParser: "qwen3",
      chatTemplateKwargs: { enable_thinking: false }
    });
    expect(servingParsersForChatTemplate("<think></think><|tool_calls_section_begin|>").chatTemplateKwargs).toBeUndefined();
  });

  it("names a reasoning parser only for a template that thinks", () => {
    expect(reasoningParserForChatTemplate("<think>\n<tool_call>{json}</tool_call>")).toBe("qwen3");
    expect(reasoningParserForChatTemplate("<think> {{ reasoning }} </think>")).toBe("deepseek_r1");
    expect(reasoningParserForChatTemplate("<tool_call>{json}</tool_call>")).toBeUndefined();
    expect(reasoningParserForChatTemplate("<|turn>model\n<|channel>thought\n...<|tool_call>")).toBe("gemma4");
  });

  it("reads chat_template.jinja, else tokenizer_config.json, and gives up quietly when neither can be read", async () => {
    const files = (map: Record<string, string>) =>
      vi.fn(async (url: string) => {
        const file = Object.keys(map).find((name) => url.endsWith(`/resolve/main/${name}`));
        return file ? new Response(map[file]) : new Response("", { status: 404 });
      }) as unknown as typeof fetch;

    expect(await hfServingParsers("Qwen/Qwen3.5-4B", { fetcher: files({ "chat_template.jinja": "<think>\n<tool_call><function=x><parameter=y>" }) })).toEqual({
      toolCallParser: "qwen3_coder",
      reasoningParser: "qwen3"
    });
    expect(
      await hfServingParsers("Qwen/Qwen2.5-0.5B-Instruct", { fetcher: files({ "tokenizer_config.json": JSON.stringify({ chat_template: "<tool_call>{json}</tool_call>" }) }) })
    ).toEqual({ toolCallParser: "hermes" });
    expect(
      await hfServingParsers("org/model", { fetcher: files({ "tokenizer_config.json": JSON.stringify({ chat_template: [{ name: "tool_use", template: "[TOOL_CALLS]" }] }) }) })
    ).toEqual({ toolCallParser: "mistral" });
    expect(await hfServingParsers("org/missing", { fetcher: files({}) })).toEqual({});
    const denied = vi.fn() as unknown as typeof fetch;
    expect(await hfServingParsers("Qwen/Qwen3.5-4B", { fetcher: denied, egressPolicyEngine: { check: () => ({ allowed: false, reason: "denied" }) } })).toEqual({});
    expect(denied).not.toHaveBeenCalled();
  });
});
