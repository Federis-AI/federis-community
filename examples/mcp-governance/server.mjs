#!/usr/bin/env node
// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Zero-dependency Model Context Protocol (MCP) stdio JSON-RPC 2.0 server
 * that exposes a `governed_complete` tool routed through Federis AI's
 * `/v1/chat/completions` endpoint with `x-federis-trace-id` propagation.
 *
 * Usage:
 *   node examples/mcp-governance/server.mjs                  # stdio MCP server
 *   node examples/mcp-governance/server.mjs --once "prompt"  # one-shot CLI test
 */

import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BASE_URL = (process.env.FEDERIS_BASE_URL ?? "http://localhost:4000")
  .replace(/\/+$/, "")
  .replace(/\/v1$/, "");
const API_KEY = process.env.FEDERIS_API_KEY ?? "local-demo-key";
const USER_ID = process.env.FEDERIS_USER_ID ?? "admin-fc28dc13";
const MODEL = process.env.FEDERIS_MODEL ?? "federis-secure-mini";

const SERVER_INFO = { name: "federis-mcp-governance", version: "0.1.0" };
const TOOLS = [
  {
    name: "governed_complete",
    description:
      "Send a prompt through Federis AI's governed /v1/chat/completions pipeline and return the response with trace metadata.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "User prompt to evaluate and complete." },
        model: { type: "string", description: "Optional governed model ID override." }
      },
      required: ["prompt"]
    }
  }
];

export async function runGovernedToolCall(prompt, model = MODEL) {
  const res = await fetch(`${BASE_URL}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY}`,
      "x-federis-user-id": USER_ID
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }]
    }),
    signal: AbortSignal.timeout(15_000)
  });

  const traceId = res.headers.get("x-federis-trace-id");
  const requestId = res.headers.get("x-federis-request-id");
  const body = await res.json();
  const choice = body?.choices?.[0];
  return {
    status: res.status,
    traceId,
    requestId,
    finishReason: choice?.finish_reason ?? null,
    content: choice?.message?.content ?? null,
    body
  };
}

function sendJsonRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function handleMessage(msg) {
  const { id, method, params } = msg ?? {};
  if (method === "notifications/initialized") return;

  if (method === "initialize") {
    sendJsonRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO
      }
    });
    return;
  }

  if (method === "ping") {
    sendJsonRpc({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    sendJsonRpc({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    if (params?.name !== "governed_complete" || typeof params?.arguments?.prompt !== "string") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid tool name or missing string argument 'prompt'." }
      });
      return;
    }

    try {
      const out = await runGovernedToolCall(
        params.arguments.prompt,
        typeof params.arguments.model === "string" ? params.arguments.model : MODEL
      );
      const isError = out.status >= 400 || out.finishReason === "content_filter";
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          isError,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: out.status,
                  finishReason: out.finishReason,
                  traceId: out.traceId,
                  requestId: out.requestId,
                  content: out.content
                },
                null,
                2
              )
            }
          ]
        }
      });
    } catch (error) {
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }]
        }
      });
    }
    return;
  }

  if (id !== undefined) {
    sendJsonRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` }
    });
  }
}

function startStdioServer() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" }
      });
      return;
    }
    void handleMessage(parsed);
  });
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const onceIdx = process.argv.indexOf("--once");
  if (onceIdx !== -1) {
    const prompt =
      process.argv[onceIdx + 1] ?? "Summarize MCP tool governance in one sentence.";
    const out = await runGovernedToolCall(prompt);
    console.log(JSON.stringify(out, null, 2));
  } else {
    startStdioServer();
  }
}
