#!/usr/bin/env node
// Commit-time standards over STAGED files only (propagate#527, lane A). Called from .githooks/pre-commit.
//   test kinds   every staged tests/**/*.test.mjs carries a tag from tests/kinds.json (same rule as
//                tests/unit/test-kinds.test.mjs, shared through scripts/test-kinds-signals.mjs)
//   identity     no staged file (path or staged content) names a real client or workspace from the operator-local
//                identity map; the report names the file and a count, never the name (#486, tests/unit/no-identity-names.test.mjs)
// Exit 0 clean, 1 a check failed (each line names the check and the file). No identity map: that one check prints
// "skipped: <reason>" and the rest still run, so a skip is stated, never silent.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { problemsFor } from "./test-kinds-signals.mjs";
import { normalizeMap, findIdentityHits } from "../lib/core/public-scrub.mjs";
import { isMain } from "../lib/core/is-main.mjs";

const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 26 });

export function stagedFiles() {
  return git(["diff", "--cached", "--name-only", "--diff-filter=AM", "-z"]).split("\0").filter(Boolean);
}
const stagedText = (f) => {
  try {
    const buf = execFileSync("git", ["show", `:${f}`], { maxBuffer: 1 << 26 });
    return buf.includes(0) ? null : buf.toString("utf8");
  } catch {
    return null;
  }
};

export function identityMapPath(env = process.env) {
  return [env.PROPAGATE_IDENTITY_MAP, path.join(os.homedir(), ".propagate", "identity-map.json")].filter(Boolean).find((p) => existsSync(p)) ?? null;
}

export function run(root = git(["rev-parse", "--show-toplevel"]).trim()) {
  const staged = stagedFiles();
  const lines = [];
  const kindsPath = path.join(root, "tests/kinds.json");
  const tests = staged.filter((f) => /^tests\/.*\.test\.mjs$/.test(f));
  if (tests.length && !existsSync(kindsPath)) {
    lines.push(`test-kinds: tests/kinds.json is missing, so ${tests.length} staged test file(s) cannot be judged`);
  } else if (tests.length) {
    const cfg = JSON.parse(readFileSync(kindsPath, "utf8"));
    const allowed = new Set((cfg.allowlist || []).map((a) => a.file));
    for (const f of tests) if (!allowed.has(f)) for (const p of problemsFor(f, stagedText(f) ?? "", cfg.kinds)) lines.push(`test-kinds: ${p}`);
  }
  const mp = identityMapPath();
  if (!mp) process.stderr.write("commit-standards: identity check skipped: no identity map (PROPAGATE_IDENTITY_MAP or ~/.propagate/identity-map.json)\n");
  else {
    const { names } = normalizeMap(JSON.parse(readFileSync(mp, "utf8")));
    if (Object.keys(names).length < 1) lines.push("identity: the identity map holds no names, so this check has gone blind, it has not found nothing");
    else for (const h of findIdentityHits(staged, names, stagedText)) lines.push(`identity: ${h.file} names ${h.terms} real client or workspace name(s); run: node scripts/scrub-identity.mjs ${h.file} --apply`);
  }
  return lines;
}

if (isMain(import.meta.url)) {
  const lines = run();
  for (const l of lines) process.stderr.write(`commit-standards: ${l}\n`);
  process.exit(lines.length ? 1 : 0);
}
