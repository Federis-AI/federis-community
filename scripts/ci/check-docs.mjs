// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

// Checks the Markdown docs: every relative link must point to a file that
// exists (and, for a Markdown target, to a heading that exists), and every
// fenced mermaid block must render. External links are not checked.
//
//   node scripts/ci/check-docs.mjs [--links-only] [file.md ...]
//
// Without files it checks every tracked *.md. Rendering runs mermaid-cli
// through npx; FEDERIS_MMDC overrides that command.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RENDER_TIMEOUT_MS = 180_000;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const linksOnly = args.includes("--links-only");
const named = args.filter((arg) => !arg.startsWith("--"));
const files = named.length > 0
  ? named.map((file) => relative(root, resolve(file)))
  : execFileSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);

const problems = [];

/** Splits Markdown into its lines outside fenced blocks and its mermaid blocks, both with 1-based line numbers. */
const parse = (text) => {
  const prose = [];
  const diagrams = [];
  let fence = null;
  text.split(/\r?\n/).forEach((line, index) => {
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence.marker[0] && close[1].length >= fence.marker.length) {
        if (fence.language === "mermaid") diagrams.push({ line: fence.line, source: fence.body.join("\n") });
        fence = null;
      } else fence.body.push(line);
      return;
    }
    const open = /^\s*(?:>\s*|[-*+]\s+|\d+\.\s+)*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (open) fence = { marker: open[1], language: open[2].toLowerCase(), line: index + 1, body: [] };
    else prose.push({ line: index + 1, text: line });
  });
  if (fence?.language === "mermaid") diagrams.push({ line: fence.line, source: fence.body.join("\n") });
  return { prose, diagrams };
};

/** The anchors GitHub gives a Markdown file: heading slugs (repeats get -1, -2, ...) and explicit ids. */
const anchorsOf = (path) => {
  const anchors = new Set();
  const seen = new Map();
  for (const { text } of parse(readFileSync(path, "utf8")).prose) {
    for (const match of text.matchAll(/<[^>]+\s(?:id|name)="([^"]+)"/g)) anchors.add(match[1].toLowerCase());
    const heading = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(text);
    if (!heading) continue;
    let plainHeading = heading[1].replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
    let prevHeading;
    do {
      prevHeading = plainHeading;
      plainHeading = plainHeading.replace(/<[^>]+>/g, "");
    } while (plainHeading !== prevHeading);
    const slug = plainHeading
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replace(/ /g, "-");
    const repeats = seen.get(slug) ?? 0;
    seen.set(slug, repeats + 1);
    anchors.add(repeats === 0 ? slug : `${slug}-${repeats}`);
  }
  return anchors;
};

const decode = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Why a link target does not resolve, or null when it does. */
const linkProblem = (file, target) => {
  const [rawPath, ...rest] = target.split("#");
  const anchor = decode(rest.join("#")).toLowerCase();
  const path = decode(rawPath.split("?")[0]);
  const absolute = path === "" ? join(root, file) : path.startsWith("/") ? join(root, path) : resolve(root, dirname(file), path);
  if (!existsSync(absolute)) return `${relative(root, absolute)} does not exist`;
  if (anchor && absolute.endsWith(".md") && statSync(absolute).isFile() && !anchorsOf(absolute).has(anchor)) {
    return `no heading "${anchor}" in ${relative(root, absolute)}`;
  }
  return null;
};

let links = 0;
const diagrams = [];
for (const file of files) {
  const parsed = parse(readFileSync(join(root, file), "utf8"));
  diagrams.push(...parsed.diagrams.map((diagram) => ({ file, ...diagram })));
  for (const { line, text } of parsed.prose) {
    const visible = text.replace(/(`+)(?:(?!\1).)+\1/g, "code");
    const targets = [
      ...visible.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g),
      ...visible.matchAll(/^\s*\[[^\]]+\]:\s+<?([^\s>]+)>?/g),
      ...visible.matchAll(/\s(?:href|src)="([^"]+)"/g)
    ].map((match) => match[1]);
    for (const target of targets) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue;
      links += 1;
      const problem = linkProblem(file, target);
      if (problem) problems.push(`${file}:${line} broken link ${target}: ${problem}`);
    }
  }
}

if (!linksOnly && diagrams.length > 0) {
  const work = mkdtempSync(join(tmpdir(), "federis-docs-"));
  const [command, ...prefix] = (process.env.FEDERIS_MMDC ?? "npx --yes @mermaid-js/mermaid-cli@12.2.0").split(" ");
  try {
    diagrams.forEach(({ file, line, source }, index) => {
      const input = join(work, `${index}.mmd`);
      const output = join(work, `${index}.svg`);
      writeFileSync(input, source);
      const result = spawnSync(command, [...prefix, "-p", join(root, "scripts/ci/puppeteer-config.json"), "-i", input, "-o", output, "-q"], { encoding: "utf8", timeout: RENDER_TIMEOUT_MS });
      if (result.status !== 0 || !existsSync(output)) {
        const detail = (result.error?.message ?? result.stderr ?? "").trim().split("\n").slice(0, 6).join("\n    ");
        problems.push(`${file}:${line} mermaid diagram does not render:\n    ${detail}`);
      }
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (problems.length > 0) {
  console.error(`${problems.join("\n")}\nFAIL: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log(`PASS: ${links} relative links in ${files.length} files, ${linksOnly ? "diagrams skipped" : `${diagrams.length} mermaid diagrams`}`);
