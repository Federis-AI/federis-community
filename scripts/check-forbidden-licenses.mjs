// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const runPnpmLicenses = () => {
  try {
    return execFileSync("pnpm", ["licenses", "list", "--prod", "--json"], {
      encoding: "utf8"
    });
  } catch {
    return execFileSync("corepack", ["pnpm", "licenses", "list", "--prod", "--json"], {
      encoding: "utf8"
    });
  }
};

const raw = runPnpmLicenses();
const inventory = JSON.parse(raw);
const forbidden = [];
const outsidePreferredAllowlist = [];
const preferred = /^(?:Apache-2\.0|MIT|BSD-2-Clause|BSD-3-Clause|0BSD)$/;
const prohibited = /(?:AGPL|SSPL|LGPL|(?:^|[^A-Z])GPL)/i;

const normalizeLicenseChoice = (value) =>
  value.trim().replace(/^\(+/u, "").replace(/\)+$/u, "").trim();

const hasPreferredSpdxAlternative = (license) =>
  license
    .split(/\s+OR\s+/iu)
    .map(normalizeLicenseChoice)
    .some((choice) => preferred.test(choice));

for (const [license, packages] of Object.entries(inventory)) {
  for (const pkg of packages) {
    const item = `${pkg.name}@${pkg.versions.join(",")} (${license})`;
    const preferredAlternative = hasPreferredSpdxAlternative(license);
    if (prohibited.test(license) && !preferredAlternative) forbidden.push(item);
    else if (!preferred.test(license) && !preferredAlternative) outsidePreferredAllowlist.push(item);
  }
}

const workspace = readFileSync("pnpm-workspace.yaml", "utf8");
if (workspace.includes("federis-ai-ui-prototype")) {
  forbidden.push("Legacy prototype must not be part of the core pnpm workspace.");
}

if (outsidePreferredAllowlist.length > 0) {
  console.warn("Permissive licenses outside the preferred Apache/MIT/BSD list require legal review:");
  for (const item of outsidePreferredAllowlist) console.warn(`- ${item}`);
}

if (forbidden.length > 0) {
  console.error("Forbidden copyleft or deployment-boundary violations found:");
  for (const item of forbidden) console.error(`- ${item}`);
  process.exit(1);
}

console.log("No GPL, LGPL, AGPL, or SSPL package is present in the deployable core dependency graph.");
