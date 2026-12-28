#!/usr/bin/env node
// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Cryptographic offline/online auditor verification CLI for Federis's
 * SHA-256 hash-chained audit ledger.
 *
 * Recomputes every event's SHA-256 hash using Federis's exact canonical
 * payload specification (apps/api/src/infrastructure/audit-vault.ts) and
 * verifies hash-chain continuity across the ledger or filtered slice.
 *
 * Usage:
 *   node scripts/demo/verify-audit-chain.mjs [--trace-id <id>] [--request-id <id>]
 *   node scripts/demo/verify-audit-chain.mjs --file <audit-export.json|audit-log.ndjson>
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const GENESIS_HASH = "GENESIS";

function parseArgs(argv) {
  const opts = {
    baseUrl: (process.env.FEDERIS_BASE_URL ?? "http://localhost:4000")
      .replace(/\/+$/, "")
      .replace(/\/v1$/, ""),
    apiKey: process.env.FEDERIS_API_KEY ?? "local-demo-key",
    userId: process.env.FEDERIS_USER_ID ?? "admin-fc28dc13",
    traceId: null,
    requestId: null,
    file: null
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--trace-id" && next) {
      opts.traceId = next;
      i += 1;
    } else if (arg === "--request-id" && next) {
      opts.requestId = next;
      i += 1;
    } else if (arg === "--file" && next) {
      opts.file = next;
      i += 1;
    }
  }
  return opts;
}

function computeEventHash(event, previousHash) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: event.id,
        requestId: event.requestId,
        traceId: event.traceId,
        sequence: event.sequence,
        type: event.type,
        actorUserId: event.actorUserId,
        occurredAt: event.occurredAt,
        summary: event.summary,
        detail: event.detail,
        workloadSpiffeId: event.workloadSpiffeId ?? null,
        identityIssuer: event.identityIssuer ?? null,
        previousHash
      })
    )
    .digest("hex");
}

function parseOfflineFile(filePath) {
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return { events: [], verification: null, isFullLedger: true };
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return { events: parsed, verification: null, isFullLedger: true };
      }
      const events = Array.isArray(parsed.events) ? parsed.events : [];
      const hasFilters =
        parsed.filters && Object.values(parsed.filters).some((v) => v !== undefined && v !== null && v !== "");
      const isFullLedger =
        !hasFilters &&
        (typeof parsed.total !== "number" || parsed.total === events.length);
      return { events, verification: parsed.verification ?? null, isFullLedger };
    } catch {
      // Fall through to NDJSON parsing below.
    }
  }
  const events = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { events, verification: null, isFullLedger: true };
}

function orderChainEvents(events) {
  const byPrev = new Map();
  const byHash = new Map();
  for (const event of events) {
    const prev = event?.integrity?.previousHash;
    const hash = event?.integrity?.eventHash;
    if (typeof prev === "string") {
      if (!byPrev.has(prev)) byPrev.set(prev, []);
      byPrev.get(prev).push(event);
    }
    if (typeof hash === "string") byHash.set(hash, event);
  }

  // If the chain starts at GENESIS and forms a linear chain, follow pointers.
  if (byPrev.has(GENESIS_HASH)) {
    const ordered = [];
    const seen = new Set();
    let cursor = GENESIS_HASH;
    while (byPrev.has(cursor)) {
      const candidates = byPrev.get(cursor).filter((e) => !seen.has(e));
      if (candidates.length === 0) break;
      const next = candidates[0];
      ordered.push(next);
      seen.add(next);
      cursor = next.integrity.eventHash;
    }
    if (ordered.length === events.length) return ordered;
  }

  // Otherwise sort by occurredAt ascending, then sequence ascending.
  return [...events].sort((a, b) => {
    const timeDiff = Date.parse(a?.occurredAt ?? "") - Date.parse(b?.occurredAt ?? "");
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) return timeDiff;
    return Number(a?.sequence ?? 0) - Number(b?.sequence ?? 0);
  });
}

function verifyEventsCryptographically(events, { requireFullChain, serverVerification }) {
  const errors = [];
  if (events.length === 0) {
    errors.push("No audit events present to verify.");
    return { ok: false, checked: 0, chainHeadHash: "", mode: requireFullChain ? "full-chain" : "event-hashes", errors };
  }

  const ordered = orderChainEvents(events);
  let verifiedCount = 0;

  for (let i = 0; i < ordered.length; i += 1) {
    const event = ordered[i];
    const integrity = event?.integrity;
    if (!integrity || typeof integrity.eventHash !== "string" || typeof integrity.previousHash !== "string") {
      errors.push(`Event ${event?.id ?? `#${i}`} is missing integrity hash metadata.`);
      continue;
    }
    if (integrity.algorithm && integrity.algorithm !== "sha256") {
      errors.push(`Event ${event.id} uses unsupported hash algorithm: ${integrity.algorithm}`);
      continue;
    }
    const expectedHash = computeEventHash(event, integrity.previousHash);
    if (expectedHash !== integrity.eventHash) {
      errors.push(
        `Hash mismatch on event ${event.id}: expected ${expectedHash}, found ${integrity.eventHash}`
      );
      continue;
    }
    if (requireFullChain) {
      const expectedPrev = i === 0 ? GENESIS_HASH : ordered[i - 1]?.integrity?.eventHash;
      if (integrity.previousHash !== expectedPrev) {
        errors.push(
          `Chain link broken at event ${event.id}: expected previousHash ${expectedPrev}, found ${integrity.previousHash}`
        );
        continue;
      }
    }
    verifiedCount += 1;
  }

  const localHeadHash = ordered.at(-1)?.integrity?.eventHash ?? "";
  if (serverVerification) {
    if (serverVerification.verified !== true) {
      errors.push("Server reported verification.verified !== true.");
    }
    if (requireFullChain && serverVerification.chainHeadHash && serverVerification.chainHeadHash !== localHeadHash) {
      errors.push(
        `Chain head mismatch: local ${localHeadHash} vs server ${serverVerification.chainHeadHash}`
      );
    }
  }

  return {
    ok: errors.length === 0 && verifiedCount === ordered.length,
    checked: verifiedCount,
    total: ordered.length,
    chainHeadHash: serverVerification?.chainHeadHash || localHeadHash,
    mode: requireFullChain ? "full-chain" : "filtered-slice",
    errors
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let events = [];
  let verification = null;
  let isFullLedger = false;

  if (opts.file) {
    const loaded = parseOfflineFile(opts.file);
    events = loaded.events;
    verification = loaded.verification;
    isFullLedger = loaded.isFullLedger;
  } else {
    const url = new URL(`${opts.baseUrl}/api/audit`);
    url.searchParams.set("limit", "500");
    if (opts.traceId) url.searchParams.set("traceId", opts.traceId);
    if (opts.requestId) url.searchParams.set("requestId", opts.requestId);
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
    const payload = await res.json();
    events = Array.isArray(payload?.events) ? payload.events : [];
    verification = payload?.verification ?? null;
    isFullLedger =
      !opts.traceId &&
      !opts.requestId &&
      typeof payload?.total === "number" &&
      payload.total === events.length;
  }

  const result = verifyEventsCryptographically(events, {
    requireFullChain: isFullLedger,
    serverVerification: verification
  });

  console.log(`Verification Mode:    ${result.mode}`);
  console.log(`Local SHA-256 Check:  ${result.checked}/${result.total ?? 0} events verified`);
  if (verification) {
    console.log(`Server Chain Status:  verified=${verification.verified === true} (ledger events=${verification.eventCount ?? 0})`);
  }
  console.log(`Chain Head Hash:      ${result.chainHeadHash || "<none>"}`);

  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`FAIL: ${err}`);
    }
    process.exit(1);
  }
}

void main();
