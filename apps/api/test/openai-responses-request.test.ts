import { describe, expect, it } from "vitest";

import { ResponsesRequestSchema, responsesToChatRequest } from "../src/routes/openai-responses-request.js";

const translate = (body: unknown) => responsesToChatRequest(ResponsesRequestSchema.parse(body));

describe("responsesToChatRequest", () => {
  it("turns a plain input string and instructions into chat messages", () => {
    expect(translate({ model: "m", input: "Hello", instructions: "Be brief.", max_output_tokens: 50, temperature: 0.2 })).toEqual({
      request: {
        model: "m",
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Hello" }
        ],
        max_tokens: 50,
        temperature: 0.2
      }
    });
  });

  it("maps input_text, input_image and input_file parts to chat parts", () => {
    const result = translate({
      model: "m",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "Describe these." },
            { type: "input_image", image_url: "https://example.com/a.png" },
            { type: "input_file", filename: "notes.pdf", file_data: "data:application/pdf;base64,JVBERi0=" }
          ]
        }
      ]
    });
    expect(result).toMatchObject({
      request: {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe these." },
              { type: "image_url", image_url: { url: "https://example.com/a.png" } },
              { type: "file", file: { filename: "notes.pdf", file_data: "data:application/pdf;base64,JVBERi0=" } }
            ]
          }
        ]
      }
    });
  });

  it("turns function_call items into an assistant's tool_calls and outputs into tool messages", () => {
    const result = translate({
      model: "m",
      input: [
        { role: "user", content: "Balances of 42 and 7?" },
        { type: "function_call", call_id: "c1", name: "get_balance", arguments: '{"account":"42"}' },
        { type: "function_call", call_id: "c2", name: "get_balance", arguments: '{"account":"7"}' },
        { type: "function_call_output", call_id: "c1", output: "1,200 INR" },
        { type: "function_call_output", call_id: "c2", output: "90 INR" }
      ],
      tools: [{ type: "function", name: "get_balance", description: "Balance", parameters: { type: "object" } }],
      tool_choice: { type: "function", name: "get_balance" },
      stream: true
    });
    expect(result).toEqual({
      request: {
        model: "m",
        messages: [
          { role: "user", content: "Balances of 42 and 7?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "c1", type: "function", function: { name: "get_balance", arguments: '{"account":"42"}' } },
              { id: "c2", type: "function", function: { name: "get_balance", arguments: '{"account":"7"}' } }
            ]
          },
          { role: "tool", tool_call_id: "c1", content: "1,200 INR" },
          { role: "tool", tool_call_id: "c2", content: "90 INR" }
        ],
        stream: true,
        stream_options: { include_usage: true },
        tools: [{ type: "function", function: { name: "get_balance", description: "Balance", parameters: { type: "object" } } }],
        tool_choice: { type: "function", function: { name: "get_balance" } }
      }
    });
  });

  it("refuses built-in tool types and unknown items instead of ignoring them", () => {
    expect(translate({ model: "m", input: "Hi", tools: [{ type: "web_search" }] })).toMatchObject({ error: { param: "tools[0]" } });
    expect(translate({ model: "m", input: [{ type: "reasoning", summary: [] }] })).toMatchObject({ error: { param: "input[0]" } });
    expect(translate({ model: "m", input: [{ role: "user", content: [{ type: "input_image" }] }] })).toMatchObject({
      error: { param: "input[0].content" }
    });
  });

  it("passes an uploaded image's file_id on as a file reference", () => {
    expect(translate({ model: "m", input: [{ role: "user", content: [{ type: "input_image", file_id: "file-1" }] }] })).toMatchObject({
      request: { messages: [{ role: "user", content: [{ type: "file", file: { file_id: "file-1" } }] }] }
    });
  });
});
