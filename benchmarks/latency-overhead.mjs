#!/usr/bin/env node
// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Zero-dependency latency & throughput benchmark runner for Federis AI.
 *
 * Usage:
 *   node benchmarks/latency-overhead.mjs --url http://localhost:4000/health/ready --requests 100 --concurrency 10
 */

import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

function parseArgs(argv) {
  const opts = {
    url: "http://localhost:4000/health/ready",
    requests: 100,
    concurrency: 10,
    timeoutMs: 15_000,
    jsonPath: null
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--url" && next) {
      opts.url = next;
      i += 1;
    } else if (arg === "--requests" && next) {
      opts.requests = Math.max(1, Number(next));
      i += 1;
    } else if (arg === "--concurrency" && next) {
      opts.concurrency = Math.max(1, Number(next));
      i += 1;
    } else if (arg === "--timeout-ms" && next) {
      opts.timeoutMs = Math.max(100, Number(next));
      i += 1;
    } else if (arg === "--json" && next) {
      opts.jsonPath = next;
      i += 1;
    }
  }
  return opts;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const latencies = [];
  let succeeded = 0;
  let failed = 0;
  let nextIndex = 0;

  const startedAt = performance.now();

  const worker = async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= opts.requests) return;

      const reqStart = performance.now();
      try {
        const res = await fetch(opts.url, {
          signal: AbortSignal.timeout(opts.timeoutMs)
        });
        await res.arrayBuffer();
        const elapsed = performance.now() - reqStart;
        latencies.push(elapsed);
        if (res.ok) succeeded += 1;
        else failed += 1;
      } catch {
        latencies.push(performance.now() - reqStart);
        failed += 1;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, opts.requests) }, () => worker())
  );

  const totalMs = performance.now() - startedAt;
  latencies.sort((a, b) => a - b);

  const summary = {
    url: opts.url,
    requests: opts.requests,
    concurrency: opts.concurrency,
    succeeded,
    failed,
    totalMs: Number(totalMs.toFixed(2)),
    rps: Number(((opts.requests / totalMs) * 1000).toFixed(2)),
    minMs: Number((latencies[0] ?? 0).toFixed(2)),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
    maxMs: Number((latencies[latencies.length - 1] ?? 0).toFixed(2))
  };

  console.log(`| Metric | Value |`);
  console.log(`| --- | --- |`);
  for (const [k, v] of Object.entries(summary)) {
    console.log(`| ${k} | ${v} |`);
  }

  if (opts.jsonPath) {
    writeFileSync(opts.jsonPath, JSON.stringify(summary, null, 2));
  }
}

void run();
