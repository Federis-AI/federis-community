// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

import OpenAI from "openai";

const REQUEST_TIMEOUT_MS = 30_000;
const AUDIT_TIMEOUT_MS = 15_000;

/**
 * Query GET /api/audit for hash-chain verification and trace-matched events.
 * @param {string} baseUrl
 * @param {string} traceId
 * @param {string} userId the demo user the request ran as; only read when sign-in is disabled
 * @param {string | undefined} auditToken
 */
async function fetchAuditVerification(baseUrl, traceId, userId, auditToken) {
  const auditUrl = `${baseUrl}/api/audit?traceId=${encodeURIComponent(traceId)}`;
  /** @type {Record<string, string>} */
  const headers = { Accept: "application/json", "x-federis-user-id": userId };
  if (auditToken) {
    headers.Authorization = `Bearer ${auditToken}`;
  }

  let response;
  try {
    response = await fetch(auditUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(AUDIT_TIMEOUT_MS)
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`\n[audit] Could not query ${auditUrl}: ${message}`);
    return;
  }

  if (response.status === 401 || response.status === 403) {
    console.log(
      `\n[audit] HTTP ${response.status}: /api/audit requires AUDITOR or PLATFORM_ADMIN credentials (set FEDERIS_AUDIT_TOKEN in Keycloak-enabled environments).`
    );
    return;
  }

  if (!response.ok) {
    console.error(`\n[audit] Lookup failed with HTTP ${response.status} ${response.statusText}`);
    return;
  }

  const payload = await response.json();
  const verification = payload?.verification ?? {};
  const events = Array.isArray(payload?.events) ? payload.events : [];

  console.log("\n--- Audit Chain Verification ---");
  console.log(`verified        : ${verification.verified}`);
  console.log(`ledger events   : ${verification.eventCount}`);
  console.log(`chainHeadHash   : ${verification.chainHeadHash}`);
  console.log(`trace events    : ${events.length} matched for traceId=${traceId}`);
  for (const event of events.slice(0, 5)) {
    console.log(`  - [${event.type}] ${event.summary}`);
  }
}

async function main() {
  const baseUrl = (process.env.FEDERIS_BASE_URL ?? "http://localhost:4000").replace(/\/+$/, "");
  const apiKey = process.env.FEDERIS_API_KEY ?? "local-demo-key";
  const model = process.env.FEDERIS_MODEL ?? "federis-secure-mini";
  const userId = process.env.FEDERIS_USER_ID ?? "admin-fc28dc13";
  const auditToken = process.env.FEDERIS_AUDIT_TOKEN;

  const client = new OpenAI({
    baseURL: `${baseUrl}/v1`,
    apiKey,
    timeout: REQUEST_TIMEOUT_MS,
    maxRetries: 1
  });

  const prompt =
    "Summarize recommended UPI fraud monitoring controls, and confirm " +
    "whether synthetic contact ops-analyst@example.invalid was masked.";

  const { data: completion, response } = await client.chat.completions
    .create(
      {
        model,
        user: userId,
        messages: [{ role: "user", content: prompt }]
      },
      {
        headers: { "x-federis-user-id": userId }
      }
    )
    .withResponse();

  const traceId = response.headers.get("x-federis-trace-id") ?? "";
  const requestId = response.headers.get("x-federis-request-id") ?? "";
  const answer = completion.choices?.[0]?.message?.content ?? "";

  console.log("--- Federis Governed Completion ---");
  console.log(`HTTP status            : ${response.status}`);
  console.log(`x-federis-trace-id     : ${traceId || "(not present)"}`);
  console.log(`x-federis-request-id   : ${requestId || "(not present)"}`);
  console.log(`model                  : ${completion.model}`);
  console.log(`\nAssistant reply:\n${answer}`);

  if (traceId) {
    await fetchAuditVerification(baseUrl, traceId, userId, auditToken);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Federis request failed: ${message}`);
  process.exitCode = 1;
});
