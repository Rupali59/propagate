// #577: the plugin is served through a symlinked marketplace directory. Every hook whose direct-run
// check compared `import.meta.url` with the raw `process.argv[1]` decided it had been imported, ran
// nothing, and exited 0 — for four days, across every guard. These tests run hooks THROUGH a
// symlink, the way Claude Code does, and assert the effect (output), never the exit code.
//
// Also: every first-party entry point is derived from the source and must use `isMain`, with a
// floor so an empty scan reads as blind, not clean (rule:derive-dont-curate).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, symlinkSync, readFileSync, realpathSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv, withHermeticHome } from "../helpers/hermetic-env.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A temp dir holding `served -> REPO` and a seeded, isolated propagate state dir. */
function served() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "served-")));
  const link = path.join(dir, "served");
  symlinkSync(REPO, link);
  const state = path.join(dir, "state");
  mkdirSync(state);
  writeFileSync(path.join(state, "config.yml"), "taskNudge: true\n");
  writeFileSync(path.join(state, "identity-map.json"), JSON.stringify({ names: { Zebracorp: "client" } }));
  writeFileSync(path.join(state, "public-repos.json"), JSON.stringify({ "o/r": { private: false, at: Date.now() } }));
  // gh must never be reached: the visibility answer is seeded above.
  const gh = path.join(dir, "gh-stub");
  writeFileSync(gh, "#!/bin/sh\necho 'gh stub called: the test seeded visibility, this must not run' >&2\nexit 97\n");
  chmodSync(gh, 0o755);
  const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, PROPAGATE_GH_BIN: gh, CLAUDE_PLUGIN_ROOT: link };
  delete env.NODE_TEST_CONTEXT;
  return { dir, link, env };
}

function runHook(link, rel, payload, env) {
  return spawnSync(process.execPath, [path.join(link, rel)], { input: JSON.stringify(payload), encoding: "utf8", env, timeout: 30000 });
}

test("agent-nudge run through the symlink prints the Landed line for a commit", { tags: ["integration"] }, () => {
  const s = served();
  const r = runHook(s.link, "hooks/agent-nudge.mjs", {
    hook_event_name: "PostToolUse",
    session_id: `served-${process.pid}-${Date.now()}`,
    cwd: s.dir,
    tool_name: "Bash",
    tool_input: { command: "git commit -m x" },
    tool_response: { stdout: "[main abc1234] x", stderr: "", interrupted: false, gitOperation: { commit: { sha: "abc1234", kind: "committed", branch: "main" } } },
  }, s.env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Landed: commit `abc1234`/, `served-path agent-nudge printed nothing — the direct-run check is comparing an unresolved argv[1] again (stderr: ${r.stderr})`);
});

test("public-text-guard run through the symlink denies a /Users/ path in a public issue body", { tags: ["integration"] }, () => {
  const s = served();
  const r = runHook(s.link, "hooks/public-text-guard.mjs", {
    hook_event_name: "PreToolUse",
    cwd: s.dir,
    tool_name: "Bash",
    tool_input: { command: 'gh issue create -R o/r --title t --body "see /Users/someone/x"' },
  }, s.env);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /gh stub called/, "the guard reached gh although visibility was seeded");
  assert.match(r.stdout, /"permissionDecision":"deny"/, `served-path public-text-guard did not deny (stdout: ${r.stdout || "<empty>"})`);
});

test("importing a hook does not run another hook's main block (public-text-guard imports background-guard)", { tags: ["integration"] }, () => {
  const s = served();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(path.join(s.link, "hooks", "public-text-guard.mjs"))}); console.log("imported-ok")`], { input: "", encoding: "utf8", env: s.env, timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "imported-ok", `an imported hook wrote output or exited early: ${r.stdout}`);
});

/** Every tracked first-party .mjs that decides "was I run directly" from argv[1] and import.meta.url. */
function entryPoints() {
  const files = execFileSync("git", ["ls-files", "*.mjs"], { cwd: REPO, encoding: "utf8" }).trim().split("\n")
    .filter((f) => f && !/(^|\/)node_modules\//.test(f) && !f.startsWith("cli/vendor/") && !f.startsWith("tests/") && !f.endsWith(".test.mjs"));
  return files.filter((f) => {
    const s = readFileSync(path.join(REPO, f), "utf8");
    return /\bisMain\(import\.meta\.url\)/.test(s) || (/process\.argv\[1\]/.test(s) && /import\.meta\.url/.test(s));
  });
}

// Files that read argv[1] AND import.meta.url for a reason other than a direct-run check. Each needs a reason.
const NOT_A_MAIN_GUARD = {
  "scripts/test-impact/record.mjs": "reads argv[1] to find which test file owns the process, not to decide whether to run",
  "lib/core/is-main.mjs": "the helper itself",
};

test("every entry point uses isMain, never a raw argv[1] comparison", { tags: ["integration"] }, () => {
  const found = entryPoints();
  assert.ok(found.length >= 30, `only ${found.length} entry points found — the scan has gone blind, it has not found nothing`);
  const raw = [];
  let using = 0;
  for (const f of found) {
    if (NOT_A_MAIN_GUARD[f]) continue;
    const s = readFileSync(path.join(REPO, f), "utf8");
    if (/\bisMain\(import\.meta\.url\)/.test(s) && /from ["'][./]+(lib\/core\/)?is-main\.mjs["']|from ["'][^"']*lib\/core\/is-main\.mjs["']/.test(s)) using++;
    else raw.push(f);
  }
  assert.deepEqual(raw, [], `these decide "run directly?" without isMain, so they go silent through the served symlink: ${raw.join(", ")}`);
  assert.ok(using >= 30, `only ${using} files import isMain — fewer than the floor`);
});

test("every script registered in hooks.json is a converted entry point or declares no direct-run check", { tags: ["integration"] }, () => {
  const hooks = JSON.parse(readFileSync(path.join(REPO, "hooks", "hooks.json"), "utf8"));
  const scripts = new Set();
  for (const groups of Object.values(hooks.hooks || {})) {
    for (const g of groups) for (const h of g.hooks || []) {
      const m = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^"\s]+\.mjs)/.exec(h.command || "");
      if (m) scripts.add(m[1]);
    }
  }
  assert.ok(scripts.size >= 15, `only ${scripts.size} registered scripts parsed from hooks.json — the parser has gone blind`);
  const unguarded = [];
  for (const f of scripts) {
    const s = readFileSync(path.join(REPO, f), "utf8");
    if (/\bisMain\(import\.meta\.url\)/.test(s)) continue;
    if (/process\.argv\[1\]/.test(s)) unguarded.push(f); // compares argv[1] some other way
  }
  assert.deepEqual(unguarded, [], `registered hooks with a non-isMain direct-run check: ${unguarded.join(", ")}`);
});

test("hooks fire on the served path (doctor check): fires through the symlink, and reports silence as a failure", { tags: ["integration"] }, async () => {
  const { servedHookProbe } = await import("../../lib/report/doctor/delivery.mjs");
  const s = served();
  const ok = await withHermeticHome(() => servedHookProbe(s.link));
  assert.equal(ok.fires, true, ok.detail);
  // A served root whose hook is silent: a copy of handshake-guard with the direct-run check broken the #577 way.
  const broken = path.join(s.dir, "broken");
  mkdirSync(path.join(broken, "hooks"), { recursive: true });
  const src = readFileSync(path.join(REPO, "hooks", "handshake-guard.mjs"), "utf8")
    .replace('import { isMain } from "../lib/core/is-main.mjs";', "")
    .replace("if (isMain(import.meta.url)) {", 'if (import.meta.url === "file://" + process.argv[1]) {');
  writeFileSync(path.join(broken, "hooks", "handshake-guard.mjs"), src);
  const brokenLink = path.join(s.dir, "broken-served");
  symlinkSync(broken, brokenLink);
  const bad = await withHermeticHome(() => servedHookProbe(brokenLink));
  assert.equal(bad.fires, false, "a hook that exits 0 with no output must not read as firing");
  assert.match(bad.detail, /NO output/);
});
