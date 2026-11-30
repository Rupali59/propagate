/**
 * Shared helpers for the test-impact tooling (static.mjs, map.mjs, affected.mjs).
 *
 * Repo tooling, NOT shipped: it sits under scripts/, which is outside package.json
 * "files". Nothing under lib/ may import it.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// TEST_IMPACT_MAP exists so a test can point affected.mjs at a fixture map without
// touching the committed one.
export const MAP_PATH = process.env.TEST_IMPACT_MAP || path.join(REPO, "tests", "impact-map.json");

// The same globs as package.json "test:propagate". The skills/curate-docs suite is
// a separate `npm test --prefix` run with its own package; it is NOT in this map,
// so a change under skills/curate-docs/ is unknown to the map and falls back to the
// full run (affected.mjs says so).
export const TEST_ROOTS = ["tests", "hooks"];

/** Repo-relative, forward-slash path of an absolute path. */
export function rel(abs) {
  return path.relative(REPO, abs).split(path.sep).join("/");
}

/**
 * Every `*.test.mjs` under TEST_ROOTS, derived by walking the disk rather than from
 * git, so a brand-new untracked test is seen (G76 is about the opposite tool).
 * Floor: an empty walk is a blind scan, not an empty suite.
 */
export function listTestFiles(repo = REPO) {
  const out = [];
  for (const root of TEST_ROOTS) {
    let entries;
    try {
      entries = readdirSync(path.join(repo, root), { recursive: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const f = String(e).split(path.sep).join("/");
      if (f.endsWith(".test.mjs") && !f.includes("node_modules/")) out.push(`${root}/${f}`);
    }
  }
  out.sort();
  if (out.length < 50) {
    throw new Error(`only ${out.length} test files found under ${TEST_ROOTS.join(", ")} — the scan has gone blind, it has not found a small suite`);
  }
  return out;
}

/**
 * `// @size small|medium|large` in the first 40 lines of a test file; default small.
 *
 * This header is a stand-in. Node's native test tags arrive in v26.2 and this repo's
 * floor is ">=22.13", so a comment is the only portable carrier today. When the floor
 * reaches 26.2, move these to `{ tags: [...] }` with --experimental-test-tag-filter
 * and delete this parser.
 */
export function readSize(file, repo = REPO) {
  let head;
  try {
    head = readFileSync(path.join(repo, file), "utf8").split("\n", 40).join("\n");
  } catch {
    return "small";
  }
  const m = head.match(/^\s*\/\/\s*@size\s+(small|medium|large)\b/m);
  return m ? m[1] : "small";
}

/** Branches on which a stale map is a failure, not a warning (#452): main re-records the map after each merge. */
export const STRICT_BRANCHES = ["main", "master"];

/**
 * The checked-out branch of `repo`, or null when it cannot be determined (detached HEAD, not a repo, git
 * missing). `git symbolic-ref` reads HEAD itself, so it needs no network and no remote.
 */
export function currentBranch(repo = REPO) {
  try {
    return execFileSync("git", ["-C", repo, "symbolic-ref", "--short", "-q", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * True only when the repo is positively on a feature branch. An unknown branch (null) is NOT a feature
 * branch: failing safe means the strict behaviour, which is what CI's detached HEAD gets.
 */
export function isFeatureBranch(repo = REPO) {
  const b = currentBranch(repo);
  return b !== null && !STRICT_BRANCHES.includes(b);
}

/**
 * Why `map.mjs --after-merge` must refuse in `repo`, or null when it may go ahead: HEAD has to be on
 * main (the map describes main) and the tree has to be clean (a dirty tree would be recorded as if it were
 * the merge).
 */
export function afterMergeRefusal(repo = REPO) {
  const b = currentBranch(repo);
  if (b === null) return "HEAD is detached or the branch is unknown — --after-merge runs only on main";
  if (!STRICT_BRANCHES.includes(b)) return `HEAD is on ${b}, not main — the map is re-recorded on main only (#452)`;
  let dirty;
  try {
    dirty = execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "git status failed — cannot show the tree is clean";
  }
  return dirty ? "the working tree is not clean — commit or discard first, so the map records the merge and nothing else" : null;
}

/**
 * How the committed map differs from the test files on disk, and whether that is a failure here.
 * `added` = on disk, not in the map; `removed` = in the map, gone from disk. Drift of this one kind (test
 * files added or removed) is `tolerated` on a feature branch only, because the branch does not re-record
 * the map, main does after each merge (#452). On main, or when the branch cannot be determined, it is not.
 * Any other staleness (a mapped test's deps changed shape) is not this function's business and stays strict.
 */
export function membershipDrift(onDisk, mapKeys, repo = REPO) {
  const inMap = new Set(mapKeys);
  const onDiskSet = new Set(onDisk);
  const added = onDisk.filter((f) => !inMap.has(f));
  const removed = [...mapKeys].filter((f) => !onDiskSet.has(f));
  const branch = currentBranch(repo);
  const tolerated = (added.length > 0 || removed.length > 0) && isFeatureBranch(repo);
  return { added, removed, branch, tolerated };
}
