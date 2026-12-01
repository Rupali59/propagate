// Shared code signals for test kinds (#473). Used by propose-test-kinds.mjs and
// tests/unit/test-kinds.test.mjs, so the proposer and the check cannot disagree.
import fs from "node:fs";
import path from "node:path";

/** Every tests/**\/*.test.mjs under root, derived by walking, never a list. */
export function listTestFiles(root = "tests") {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".test.mjs")) out.push(p);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort();
}

// A real subprocess: node:child_process in any form, or a git repo made on disk.
const SPAWN_RE = /\b(spawnSync|execFileSync|execSync|spawn|execFile|fork)\s*\(/;
const CHILD_IMPORT_RE = /from\s+["'](?:node:)?child_process["']/;
const CLI_RE = /\bcli\.mjs\b/;
const GIT_REPO_RE = /["'`]git["'`]\s*,\s*\[?\s*["'`](init|clone|worktree)\b|git\s+(init|clone)\b/;

/** True when the file's code starts a subprocess or builds a git repo. */
export function spawnsProcess(src) {
  return CHILD_IMPORT_RE.test(src) && SPAWN_RE.test(src) || GIT_REPO_RE.test(src);
}

// A helper under tests/ that itself spawns (runCli, runHook, ...) makes its importer spawn too.
function helperSpawns(file, src) {
  for (const m of src.matchAll(/from\s+["'](\.{1,2}\/[^"']*helpers\/[^"']+)["']/g)) {
    const p = path.resolve(path.dirname(file), m[1]);
    if (fs.existsSync(p) && spawnsProcess(fs.readFileSync(p, "utf8"))) return true;
  }
  return false;
}

/** Propose a kind from code signals. Returns { kind, signals }. */
export function proposeKind(file, src) {
  const signals = [];
  if (spawnsProcess(src)) signals.push("spawns-process");
  else if (helperSpawns(file, src)) signals.push("spawns-via-helper");
  if (CLI_RE.test(src) && /(spawnSync|execFileSync|execFile|spawn)\s*\(/.test(src)) signals.push("runs-cli");
  if (signals.length) return { kind: "integration", signals };
  if (/from\s+["']\.\.\/\.\.\/cli(\.mjs|\/[^"']*)["']/.test(src)) {
    return { kind: "component", signals: ["imports-cli-in-process"] };
  }
  if (/\/docs\//.test("/" + file) || /\bconfig\b/i.test(path.basename(file))) {
    return { kind: "config", signals: ["docs-or-config-name"] };
  }
  if (/readFileSync\([^)]*(fixtures|\.json|\.ya?ml)/.test(src) && /fixtures/.test(src)) {
    return { kind: "config", signals: ["reads-fixtures"] };
  }
  return { kind: "unit", signals: ["no-process"] };
}

/** True when the file spawns, directly or through a tests/ helper: the contradiction signal for `unit`. */
export function spawnsAnyWay(file, src) {
  return spawnsProcess(src) || helperSpawns(file, src);
}

/** Tags declared on the file's top-level test() calls (the option list before the callback). */
export function tagsOf(src) {
  const out = [];
  for (const h of src.matchAll(/^test(?:\.\w+)?\(/gm)) {
    const head = src.slice(h.index, h.index + 400).split(/=>|function\b/)[0];
    for (const m of head.matchAll(/\btags\s*:\s*\[([^\]]*)\]/g)) {
      for (const t of m[1].matchAll(/["'`]([^"'`]+)["'`]/g)) out.push(t[1]);
    }
  }
  return out;
}

/** Problems found in one test file, given the kinds vocabulary. [] when it is clean. */
export function problemsFor(file, src, kinds) {
  const tags = tagsOf(src);
  if (tags.length === 0) return [`${file}: no tag (add { tags: ["<kind>"] } to its tests)`];
  const out = [];
  for (const t of tags) if (!(t in kinds)) out.push(`${file}: tag "${t}" is not in tests/kinds.json`);
  if (tags.includes("unit") && spawnsAnyWay(file, src)) {
    out.push(`${file}: tagged unit but its code spawns a subprocess or builds a git repo`);
  }
  return out;
}
