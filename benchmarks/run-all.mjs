#!/usr/bin/env node
// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

/**
 * Unified benchmark orchestrator: runs baseline latency, governed-chat latency,
 * and safety/PII catch-rate evaluation, printing a consolidated Markdown report.
 *
 * Usage:
 *   node benchmarks/run-all.mjs [--out benchmarks/report.md]
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

function parseOutPath(argv) {
  const idx = argv.indexOf("--out");
  return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : null;
}

function runStep(title, args) {
  const output = execFileSync(process.execPath, args, { encoding: "utf8" });
  return `## ${title}\n\n${output.trim()}\n`;
}

const sections = [
  `# Federis AI Benchmark Report\n\nGenerated: ${new Date().toISOString()}\n`,
  runStep("1. Baseline Health Latency (/health/ready)", [
    "benchmarks/latency-overhead.mjs",
    "--url",
    "http://localhost:4000/health/ready",
    "--requests",
    "50",
    "--concurrency",
    "10"
  ]),
  runStep("2. Governed Chat Latency (/v1/chat/completions)", [
    "benchmarks/latency-overhead.mjs",
    "--preset",
    "governed-chat",
    "--requests",
    "20",
    "--concurrency",
    "5"
  ]),
  runStep("3. Safety, PII & Injection Catch-Rate", [
    "benchmarks/safety-eval.mjs"
  ])
];

const report = sections.join("\n");
console.log(report);

const outPath = parseOutPath(process.argv.slice(2));
if (outPath) {
  writeFileSync(outPath, report);
}
