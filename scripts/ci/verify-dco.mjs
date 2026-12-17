// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

// Checks that every commit a pull request adds carries a Developer Certificate
// of Origin sign-off by its author: a "Signed-off-by: Name <email>" trailer
// whose email matches the commit's author email (case ignored). A merge of the
// base branch into the pull request that adds nothing of its own needs no
// sign-off. See CONTRIBUTING.md, section 2.
//
//   node scripts/ci/verify-dco.mjs <base-sha> <head-sha> [--dependabot]
//   node scripts/ci/verify-dco.mjs --self-test
//
// Dependabot signs off with an address other than its author address. Pass
// --dependabot only for a pull request that Dependabot itself opened: an
// author email alone can be set by anyone.

import { execFileSync, spawnSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

/** True when `trailers` (git interpret-trailers --parse output) holds a sign-off by `email`. */
export const signedOffBy = (email, trailers) =>
  trailers.split("\n").some((line) => {
    const match = /^Signed-off-by:\s+[^<>]+<([^<>\s]+)>\s*$/i.exec(line);
    return match !== null && match[1].toLowerCase() === email.toLowerCase();
  });

const DEPENDABOT_AUTHOR = "49699333+dependabot[bot]@users.noreply.github.com";
const DEPENDABOT_SIGNER = "support@github.com";

/** True when the commit's author, or Dependabot for its own commits, signed it off. */
export const isSignedOff = (author, trailers, dependabot) =>
  signedOffBy(author, trailers) || (dependabot && author === DEPENDABOT_AUTHOR && signedOffBy(DEPENDABOT_SIGNER, trailers));

// Reads the whole message: by default git stops at a "---" line, which
// Dependabot's messages contain above their sign-off.
const trailersOf = (message) => execFileSync("git", ["interpret-trailers", "--parse", "--no-divider"], { input: message, encoding: "utf8" });

const isAncestor = (commit, base) => {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", commit, base]);
  if (result.status !== 0 && result.status !== 1) throw new Error(`git merge-base failed for ${commit}`);
  return result.status === 0;
};

// A merge whose second parent is on the base branch, whose first parent is
// the contribution, and whose tree is exactly what git would produce: it
// brings the pull request up to date and adds no change of its own.
const isCleanBaseSync = (commit, base) => {
  const parents = git("show", "-s", "--format=%P", commit).trim().split(" ");
  if (parents.length !== 2 || isAncestor(parents[0], base) || !isAncestor(parents[1], base)) return false;
  const merge = spawnSync("git", ["merge-tree", "--write-tree", ...parents], { encoding: "utf8" });
  return merge.status === 0 && merge.stdout.trim() === git("show", "-s", "--format=%T", commit).trim();
};

const selfTest = () => {
  const cases = [
    [signedOffBy("a@example.com", "Signed-off-by: A <a@example.com>"), true],
    [signedOffBy("A@Example.com", "Signed-off-by: A <a@example.com>"), true],
    [signedOffBy("a@example.com", "Signed-off-by: B <b@example.com>"), false],
    [signedOffBy("a@example.com", "Not-signed-off-by: A <a@example.com>"), false],
    [signedOffBy("a@example.com", "Signed-off-by: <a@example.com>"), false],
    [signedOffBy("a@example.com", ""), false],
    [isSignedOff(DEPENDABOT_AUTHOR, `Signed-off-by: dependabot[bot] <${DEPENDABOT_SIGNER}>`, true), true],
    [isSignedOff(DEPENDABOT_AUTHOR, `Signed-off-by: dependabot[bot] <${DEPENDABOT_SIGNER}>`, false), false],
    [isSignedOff("a@example.com", `Signed-off-by: dependabot[bot] <${DEPENDABOT_SIGNER}>`, true), false],
    [signedOffBy("a@example.com", trailersOf("chore: bump x\n\nBumps x.\n\n---\nupdated-dependencies:\n- dependency-name: x\n...\n\nSigned-off-by: A <a@example.com>\n")), true]
  ];
  cases.forEach(([actual, expected], index) => {
    if (actual !== expected) throw new Error(`self-test case ${index + 1}: expected ${expected}`);
  });
  console.log(`PASS: ${cases.length} DCO trailer cases`);
};

const verify = (base, head, dependabot) => {
  for (const revision of [base, head]) {
    if (!/^[0-9a-f]{40,64}$/.test(revision ?? "")) throw new Error("Expected two full commit SHAs: <base> <head>");
  }
  const commits = git("rev-list", `${base}..${head}`).split("\n").filter(Boolean);
  if (commits.length === 0) throw new Error("The pull request adds no commits");
  const unsigned = [];
  let signed = 0;
  let syncs = 0;
  for (const commit of commits) {
    const author = git("show", "-s", "--format=%ae", commit).trim();
    const trailers = trailersOf(git("show", "-s", "--format=%B", commit));
    if (isSignedOff(author, trailers, dependabot)) signed += 1;
    else if (isCleanBaseSync(commit, base)) syncs += 1;
    else unsigned.push(`${commit.slice(0, 12)} ${git("show", "-s", "--format=%s", commit).trim()} (author ${author})`);
  }
  if (unsigned.length > 0) {
    console.error(`Missing a Signed-off-by trailer that matches the commit author:\n  ${unsigned.join("\n  ")}`);
    console.error("Sign off with `git commit -s`; for existing commits run `git rebase --signoff <base>` and force-push the branch.");
    process.exit(1);
  }
  console.log(`PASS: ${signed} signed-off commits, ${syncs} clean base sync merges`);
};

const args = process.argv.slice(2);
try {
  if (args[0] === "--self-test") selfTest();
  else verify(args[0], args[1], args[2] === "--dependabot");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
