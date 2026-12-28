#!/usr/bin/env node
// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Zero-dependency latency & throughput benchmark runner for Federis AI.
 *
 * Usage:
 *   node benchmarks/latency-overhead.mjs --url http://localhost:4000/health/ready --requests 100 --concurrency 10
 *   node benchmarks/latency-overhead.mjs --preset governed-chat --requests 50 --concurrency 5
 */

import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

function parseArgs(argv) {
  const baseUrl = (process.env.FEDERIS_BASE_URL ?? "http://localhost:4000")
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
  let explicitUrl = false;
  const opts = {
    url: `${baseUrl}/health/ready`,
    method: "GET",
    body: null,
    bearer: process.env.FEDERIS_API_KEY ?? "local-demo-key",
    userId: process.env.FEDERIS_USER_ID ?? "admin-fc28dc13",
    requests: 100,
    concurrency: 10,
    warmup: 5,
    timeoutMs: 15_000,
    jsonPath: null,
    preset: null
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--url" && next) {
      opts.url = next;
      explicitUrl = true;
      i += 1;
    } else if (arg === "--method" && next) {
      opts.method = next.toUpperCase();
      i += 1;
    } else if (arg === "--body" && next) {
      opts.body = next.startsWith("@") ? readFileSync(next.slice(1), "utf8") : next;
      i += 1;
    } else if (arg === "--bearer" && next) {
      opts.bearer = next;
      i += 1;
    } else if (arg === "--user-id" && next) {
      opts.userId = next;
      i += 1;
    } else if (arg === "--requests" && next) {
      opts.requests = Math.max(1, Number(next));
      i += 1;
    } else if (arg === "--concurrency" && next) {
      opts.concurrency = Math.max(1, Number(next));
      i += 1;
    } else if (arg === "--warmup" && next) {
      opts.warmup = Math.max(0, Number(next));
      i += 1;
    } else if (arg === "--timeout-ms" && next) {
      opts.timeoutMs = Math.max(100, Number(next));
      i += 1;
    } else if (arg === "--json" && next) {
      opts.jsonPath = next;
      i += 1;
    } else if (arg === "--preset" && next) {
      opts.preset = next;
      i += 1;
    }
  }

  if (opts.preset === "governed-chat") {
    if (!explicitUrl) opts.url = `${baseUrl}/v1/chat/completions`;
    opts.method = "POST";
    opts.body = JSON.stringify({
      model: process.env.FEDERIS_MODEL ?? "federis-secure-mini",
      messages: [
        {
          role: "user",
          content: "Summarize quarterly risk for jane@example.com (SSN 123-45-6789)."
        }
      ]
    });
  }

  return opts;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function sendOne(opts) {
  const headers = {
    authorization: `Bearer ${opts.bearer}`,
    "x-federis-user-id": opts.userId
  };
  if (opts.body !== null) {
    headers["content-type"] = "application/json";
  }

  const res = await fetch(opts.url, {
    method: opts.method,
    headers,
    ...(opts.body !== null ? { body: opts.body } : {}),
    signal: AbortSignal.timeout(opts.timeoutMs)
  });
  await res.arrayBuffer();
  return res.status;
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));

  for (let w = 0; w < opts.warmup; w += 1) {
    await sendOne(opts).catch(() => undefined);
  }

  const latencies = [];
  const statusCounts = { "2xx": 0, "4xx": 0, "5xx": 0, error: 0 };
  let nextIndex = 0;
  const startedAt = performance.now();

  const worker = async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= opts.requests) return;

      const reqStart = performance.now();
      try {
        const status = await sendOne(opts);
        latencies.push(performance.now() - reqStart);
        if (status >= 200 && status < 300) statusCounts["2xx"] += 1;
        else if (status >= 400 && status < 500) statusCounts["4xx"] += 1;
        else statusCounts["5xx"] += 1;
      } catch {
        latencies.push(performance.now() - reqStart);
        statusCounts.error += 1;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, opts.requests) }, () => worker())
  );

  const totalMs = performance.now() - startedAt;
  latencies.sort((a, b) => a - b);
  const sum = latencies.reduce((acc, v) => acc + v, 0);

  const summary = {
    url: opts.url,
    method: opts.method,
    requests: opts.requests,
    concurrency: opts.concurrency,
    ...statusCounts,
    totalMs: Number(totalMs.toFixed(2)),
    rps: Number(((opts.requests / totalMs) * 1000).toFixed(2)),
    avgMs: Number((latencies.length ? sum / latencies.length : 0).toFixed(2)),
    minMs: Number((latencies[0] ?? 0).toFixed(2)),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
    maxMs: Number((latencies[latencies.length - 1] ?? 0).toFixed(2))
  };

  console.log("| Metric | Value |");
  console.log("| --- | --- |");
  for (const [k, v] of Object.entries(summary)) {
    console.log(`| ${k} | ${v} |`);
  }

  if (opts.jsonPath) {
    writeFileSync(opts.jsonPath, JSON.stringify(summary, null, 2));
  }
}

void run();
