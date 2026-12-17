import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// The admin console and chat workspace must call only routes this API
// registers: a call to a route that does not exist is a 404 in the browser.
// Every URL literal in their sources is matched, segment by segment, against
// the API's routes (a route param or a template segment matches any
// segment). The API's routes are the ones the app registers here plus every
// route path its source registers (app.get("/api/...") and the like), since some register only with PostgreSQL
// or another backend configured. Comments and prose are not checked.

const repoRoot = join(import.meta.dirname, "..", "..", "..");
const sourceDirs = ["apps/admin/src", "apps/chat/src"].map((dir) => join(repoRoot, dir));
const apiSourceDir = join(repoRoot, "apps/api/src");
const urlLiteral = /(?<=["'`}])(\/(?:api|v1)\/(?:[A-Za-z0-9_.:-]|\/|\$\{[^}]*\})*)/g;

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });

// The routes Fastify reports, flattened from its route tree.
const registeredRoutes = (tree: string): string[] => {
  const stack: string[] = [];
  const routes = new Set<string>();
  for (const line of tree.split("\n")) {
    const match = /^([│ ]*)(?:├── |└── )(\S+)/.exec(line);
    if (!match) continue;
    const depth = match[1]!.length / 4;
    stack.length = depth;
    stack.push(match[2]!);
    routes.add(stack.join(""));
  }
  return [...routes].filter((route) => route !== "*");
};

const segments = (path: string) => path.split("/").filter(Boolean);
const segmentMatches = (route: string, used: string) =>
  route === used || route.startsWith(":") || used === "X" || (used.includes("X") && new RegExp(`^${used.split("X").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(route));

describe("admin console and chat API calls", () => {
  it("reference only routes the API registers", async () => {
    const app = createApp();
    try {
      await app.ready();
      const declared = sourceFiles(apiSourceDir).flatMap((file) => [...readFileSync(file, "utf8").matchAll(/\.(?:get|post|put|patch|delete|head|all)\(\s*["'`](\/(?:api|v1)\/[A-Za-z0-9_.:/|-]+)["'`]/g)].map((match) => match[1]!));
      const routes = [...registeredRoutes(app.printRoutes({ commonPrefix: false })), ...declared].map(segments);
      const isRegistered = (url: string) => {
        const used = segments(url);
        return routes.some((route) => route.length === used.length && route.every((part, index) => segmentMatches(part, used[index]!)));
      };

      const missing: string[] = [];
      for (const file of sourceDirs.flatMap(sourceFiles)) {
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, index) => {
            if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
            for (const match of line.matchAll(urlLiteral)) {
              const url = match[1]!
                .replace(/([^/])\$\{[^}]*\}$/g, "$1")
                .replace(/\$\{[^}]*\}/g, "X")
                .replace(/[.:]+$/, "")
                .replace(/\/$/, "");
              if (!isRegistered(url)) missing.push(`${relative(repoRoot, file)}:${index + 1} ${url}`);
            }
          });
      }
      expect(missing).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
