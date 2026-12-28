#!/usr/bin/env node
// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Unified benchmark orchestrator: runs baseline latency, governed-chat latency,
 * and safety/PII catch-rate evaluation, printing a consolidated Markdown report.
 *
 * Defaults stay within docker-compose.yml's default FEDERIS_RATE_LIMIT_MAX=20
 * per minute on /v1/chat/completions; raise FEDERIS_RATE_LIMIT_MAX for higher
 * request counts via --chat-requests.
 *
 * Usage:
 *   node benchmarks/run-all.mjs [--out benchmarks/report.md] [--chat-requests 10]
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

function parseArgs(argv) {
  const opts = {
    outPath: null,
    baseUrl: (process.env.FEDERIS_BASE_URL ?? "http://localhost:4000")
      .replace(/\/+$/, "")
      .replace(/\/v1$/, ""),
    healthRequests: 50,
    chatRequests: 10,
    chatWarmup: 2
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--out" && next) {
      opts.outPath = next;
      i += 1;
    } else if (arg === "--base-url" && next) {
      opts.baseUrl = next.replace(/\/+$/, "").replace(/\/v1$/, "");
      i += 1;
    } else if (arg === "--chat-requests" && next) {
      opts.chatRequests = Math.max(1, Number(next));
      i += 1;
    } else if (arg === "--chat-warmup" && next) {
      opts.chatWarmup = Math.max(0, Number(next));
      i += 1;
    }
  }
  return opts;
}

function runStep(title, args, baseUrl) {
  const output = execFileSync(process.execPath, args, {
    encoding: "utf8",
    env: { ...process.env, FEDERIS_BASE_URL: baseUrl }
  });
  return `## ${title}\n\n${output.trim()}\n`;
}

const opts = parseArgs(process.argv.slice(2));

const sections = [
  `# Federis AI Benchmark Report\n\nGenerated: ${new Date().toISOString()}\n`,
  runStep(
    "1. Baseline Health Latency (/health/ready)",
    [
      "benchmarks/latency-overhead.mjs",
      "--url",
      `${opts.baseUrl}/health/ready`,
      "--requests",
      String(opts.healthRequests),
      "--concurrency",
      "10"
    ],
    opts.baseUrl
  ),
  runStep(
    "2. Governed Chat Latency (/v1/chat/completions)",
    [
      "benchmarks/latency-overhead.mjs",
      "--preset",
      "governed-chat",
      "--requests",
      String(opts.chatRequests),
      "--warmup",
      String(opts.chatWarmup),
      "--concurrency",
      "5"
    ],
    opts.baseUrl
  ),
  runStep(
    "3. Safety, PII & Injection Catch-Rate",
    ["benchmarks/safety-eval.mjs", "--url", `${opts.baseUrl}/v1/chat/completions`],
    opts.baseUrl
  )
];

const report = sections.join("\n");
console.log(report);

if (opts.outPath) {
  writeFileSync(opts.outPath, report);
}
