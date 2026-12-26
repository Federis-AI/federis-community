// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Minimal Model Context Protocol (MCP) tool-governance bridge.
 * Routes tool-assisted LLM calls through Federis /v1/chat/completions
 * and returns the governed response + x-federis-trace-id.
 */

const BASE_URL = (process.env.FEDERIS_BASE_URL ?? "http://localhost:4000").replace(/\/$/, "");
const API_KEY = process.env.FEDERIS_API_KEY ?? "local-demo-key";
const USER_ID = process.env.FEDERIS_USER_ID ?? "admin-fc28dc13";
const MODEL = process.env.FEDERIS_MODEL ?? "federis-secure-mini";

export async function runGovernedToolCall(prompt) {
  const res = await fetch(`${BASE_URL}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY}`,
      "x-federis-user-id": USER_ID
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "user", content: prompt }]
    }),
    signal: AbortSignal.timeout(15_000)
  });

  const traceId = res.headers.get("x-federis-trace-id");
  const body = await res.json();
  return { status: res.status, traceId, body };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await runGovernedToolCall("Summarize MCP tool governance in one sentence.");
  console.log(JSON.stringify(out, null, 2));
}
