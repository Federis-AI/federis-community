#!/usr/bin/env node
// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Offline/online auditor verification CLI for Federis's hash-chained audit ledger.
 *
 * Usage:
 *   node scripts/demo/verify-audit-chain.mjs [--trace-id <id>] [--file <export.json>]
 */

import { readFileSync } from "node:fs";

function parseArgs(argv) {
  const opts = {
    baseUrl: (process.env.FEDERIS_BASE_URL ?? "http://localhost:4000").replace(/\/$/, ""),
    apiKey: process.env.FEDERIS_API_KEY ?? "local-demo-key",
    userId: process.env.FEDERIS_USER_ID ?? "admin-fc28dc13",
    traceId: null,
    file: null
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--trace-id" && next) {
      opts.traceId = next;
      i += 1;
    } else if (arg === "--file" && next) {
      opts.file = next;
      i += 1;
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let payload;

  if (opts.file) {
    payload = JSON.parse(readFileSync(opts.file, "utf8"));
  } else {
    const url = new URL(`${opts.baseUrl}/api/audit`);
    if (opts.traceId) url.searchParams.set("traceId", opts.traceId);
    const res = await fetch(url, {
      headers: {
        authorization: `Bearer ${opts.apiKey}`,
        "x-federis-user-id": opts.userId
      },
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) {
      console.error(`Audit query failed with HTTP ${res.status}`);
      process.exit(1);
    }
    payload = await res.json();
  }

  const verification = payload?.verification ?? {};
  const verified = verification.verified === true;
  const eventCount = Number(verification.eventCount ?? 0);
  const chainHeadHash = String(verification.chainHeadHash ?? "");

  console.log(`Audit Chain Verified: ${verified}`);
  console.log(`Event Count:          ${eventCount}`);
  console.log(`Chain Head Hash:      ${chainHeadHash || "<none>"}`);

  if (!verified || eventCount < 1 || !chainHeadHash) {
    console.error("FAIL: Audit chain verification failed.");
    process.exit(1);
  }
}

void main();
