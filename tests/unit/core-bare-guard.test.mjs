/**
 * #532: something set `core.bare = true` in the main checkout's shared git config, twice on
 * 2026-12-01, breaking every git operation in the checkout and its worktrees. Three guards:
 *
 *   1. tests/helpers/tmp-git.mjs refuses a `git init` target that is not under the temp dir.
 *   2. scripts/core-bare-guard.mjs wraps the suite and fails when the hosting repo's flag changed.
 *   3. doctor's `# Checkout` section reports a live checkout with core.bare=true, with the fix.
 *
 * Every fixture is a real git repo under the OS temp dir; nothing here touches the hosting repo.
 * The hostile cases (a flag set behind the guard's back, an out-of-tmp path) are written as
 * literals on purpose: routing them through the guarded helpers would make them unreachable.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, realpathSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { assertUnderTmp, initUnderTmp } from "../helpers/tmp-git.mjs";
import { verdict, readCoreBare as guardRead, EXIT_FLIPPED, EXIT_UNREADABLE } from "../../scripts/core-bare-guard.mjs";
import { scrubGitLocationEnv, GIT_LOCATION_VARS } from "../../lib/core/git-location-env.mjs";
import { checkCoreBare, readCoreBare } from "../../lib/report/doctor/core-bare.mjs";
import { Reporter } from "../../lib/report/doctor/reporter.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GUARD = path.join(REPO, "scripts/core-bare-guard.mjs");

function scratchRepo() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "corebare-")));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  return dir;
}
const cfg = (dir, ...a) => execFileSync("git", ["-C", dir, "config", ...a], { encoding: "utf8" }).trim();

test("assertUnderTmp: a path under the temp dir passes, anything else throws", { tags: ["integration"] }, () => {
  const ok = path.join(tmpdir(), "x", "y.git");
  assert.equal(assertUnderTmp(ok).endsWith(path.join("x", "y.git")), true);
  // hostile literals: empty, the repo itself, a parent of the temp dir, a relative path
  assert.throws(() => assertUnderTmp(""), /empty/);
  assert.throws(() => assertUnderTmp(REPO), /not under the temp dir/);
  assert.throws(() => assertUnderTmp(path.dirname(tmpdir())), /not under the temp dir/);
  assert.throws(() => assertUnderTmp(tmpdir()), /not under the temp dir/);
  assert.throws(() => assertUnderTmp("relative/dir"), /not under the temp dir/);
});

test("initUnderTmp refuses before running git, and inits when the target is under tmp", { tags: ["integration"] }, () => {
  // The hostile target is a SCRATCH repo declared to sit outside the "temp root", never the hosting repo:
  // if the guard were removed, the init would hit the scratch repo and not the checkout under test.
  const victim = scratchRepo();
  const fakeRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "corebare-root-")));
  try {
    assert.equal(cfg(victim, "--get", "core.bare"), "false");
    assert.throws(() => initUnderTmp(victim, { bare: true, tmpRoot: fakeRoot }), /not under the temp dir/);
    assert.equal(cfg(victim, "--get", "core.bare"), "false", "the refused init must not have touched the repo");
    const ok = path.join(fakeRoot, "inside.git");
    initUnderTmp(ok, { bare: true, branch: "main", tmpRoot: fakeRoot });
    assert.equal(cfg(ok, "--get", "core.bare"), "true");
  } finally {
    rmSync(victim, { recursive: true, force: true });
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test("verdict: unchanged passes; a flip, an already-bare start, and an unreadable flag each fail with their own code", { tags: ["integration"] }, () => {
  assert.equal(verdict("false", "false").code, 0);
  assert.equal(verdict("unset", "unset").code, 0);
  assert.equal(verdict("false", "true").code, EXIT_FLIPPED);
  assert.equal(verdict("true", "true").code, EXIT_FLIPPED);
  assert.equal(verdict(null, "false").code, EXIT_UNREADABLE);
  assert.equal(verdict("false", null).code, EXIT_UNREADABLE);
});

test("the wrapper passes a command that leaves core.bare alone, keeping its exit code", { tags: ["integration"] }, () => {
  const repo = scratchRepo();
  try {
    const ok = spawnSync("node", [GUARD, "node", "-e", "process.exit(0)"], { env: hermeticEnv(), cwd: repo, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    const failing = spawnSync("node", [GUARD, "node", "-e", "process.exit(3)"], { env: hermeticEnv(), cwd: repo, encoding: "utf8" });
    assert.equal(failing.status, 3, "the wrapped command's own failure code passes through");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the wrapper FAILS a green command that set core.bare=true behind its back", { tags: ["integration"] }, () => {
  const repo = scratchRepo();
  try {
    // The command exits 0 (a green suite) while writing the flag, exactly the incident's shape.
    const flip = `require("node:child_process").execFileSync("git",["config","core.bare","true"])`;
    const r = spawnSync("node", [GUARD, "node", "-e", flip], { env: hermeticEnv(), cwd: repo, encoding: "utf8" });
    assert.equal(r.status, EXIT_FLIPPED, `a green command that flipped the flag must fail; stderr: ${r.stderr}`);
    assert.match(r.stderr, /false -> true/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the wrapper reads the SHARED config: a flag set from a linked worktree is seen", { tags: ["integration"] }, () => {
  const repo = scratchRepo();
  const wt = path.join(realpathSync(tmpdir()), `corebare-wt-${process.pid}`);
  try {
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i"]);
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "w", wt]);
    assert.equal(guardRead(wt), "false");
    execFileSync("git", ["-C", wt, "config", "core.bare", "true"]);
    assert.equal(guardRead(repo), "true", "worktrees share one config, so the flip is visible from the main checkout");
  } finally {
    rmSync(wt, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("doctor: a healthy checkout reads as a pass", { tags: ["integration"] }, () => {
  const repo = scratchRepo();
  try {
    const reporter = new Reporter();
    checkCoreBare({ reporter, repoRoot: repo });
    const entries = reporter.drain();
    assert.equal(reporter.problems, 0);
    const row = entries.find((e) => e.label === "core.bare");
    assert.equal(row.kind, "pass");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("doctor: core.bare=true is a failure whose action is the fix command", { tags: ["integration"] }, () => {
  const repo = scratchRepo();
  try {
    cfg(repo, "core.bare", "true");
    assert.equal(readCoreBare(repo).state, "bare");
    const reporter = new Reporter();
    checkCoreBare({ reporter, repoRoot: repo });
    const row = reporter.drain().find((e) => e.label === "core.bare");
    assert.equal(row.kind, "fail");
    assert.equal(reporter.problems, 1);
    assert.equal(row.action.kind, "command");
    assert.equal(row.action.target, `git --git-dir=${path.join(repo, ".git")} config core.bare false`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("doctor: a directory that is not a git repository is reported as not checked, never as healthy", { tags: ["integration"] }, () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "corebare-nogit-")));
  try {
    const reporter = new Reporter();
    checkCoreBare({ reporter, repoRoot: dir });
    const row = reporter.drain().find((e) => e.label === "core.bare");
    assert.notEqual(row.kind, "pass");
    assert.match(row.detail, /not checked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Every `git init --bare` call in the test tree, derived by scanning, not from a list. */
function bareInitSites() {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.name.endsWith(".test.mjs")) {
        readFileSync(f, "utf8").split("\n").forEach((line, i) => {
          if (/["']--bare["']/.test(line)) out.push({ file: path.relative(REPO, f), line: i + 1, text: line });
        });
      }
    }
  };
  walk(path.join(REPO, "tests"));
  walk(path.join(REPO, "hooks"));
  return out;
}

test("every `git init --bare` in the tests goes through assertUnderTmp", { tags: ["config"] }, () => {
  const sites = bareInitSites();
  // Floor: a scan that matches nothing has gone blind, it has not found a clean tree.
  assert.ok(sites.length >= 5, `only ${sites.length} bare-init sites found: the scan has gone blind, it has not found nothing`);
  const unguarded = sites.filter((s) => !s.text.includes("assertUnderTmp(")).filter((s) => !s.file.endsWith("core-bare-guard.test.mjs"));
  assert.deepEqual(unguarded.map((s) => `${s.file}:${s.line}`), [], "bare init whose target is not proven to be under the temp dir (#532)");
});

// THE MEASURED CULPRIT (#532). A git hook exports GIT_DIR (and friends) for the repo being committed to.
// A fixture's `git init .` run under it re-initialises THAT repo and sets core.bare. The hostile case
// is written literally, with the hook's env spelled out, rather than built through the scrubbing helper.
function hookEnv(gitDir) {
  return { ...hermeticEnv(), GIT_DIR: gitDir, GIT_INDEX_FILE: path.join(gitDir, "index"), GIT_PREFIX: "" };
}

test("under a worktree hook's inherited GIT_DIR, `git init .` in a fixture dir flips the hosting repo; a scrubbed env does not", { tags: ["integration"] }, () => {
  const host = scratchRepo();
  const wt = path.join(realpathSync(tmpdir()), `corebare-hookwt-${process.pid}`);
  const fixture = realpathSync(mkdtempSync(path.join(tmpdir(), "corebare-fixture-")));
  try {
    execFileSync("git", ["-C", host, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i"]);
    execFileSync("git", ["-C", host, "worktree", "add", "-q", "-b", "w", wt]);
    // What a hook run from a linked worktree is handed: the worktree's own admin dir.
    const gitDir = path.join(host, ".git", "worktrees", path.basename(wt));
    const run = (env) => spawnSync("git", ["init", "-q", "."], { cwd: fixture, env, encoding: "utf8" });
    run(scrubGitLocationEnv(hookEnv(gitDir)));
    assert.equal(cfg(host, "--get", "core.bare"), "false", "a scrubbed env must leave the hosting repo alone");
    run(hookEnv(gitDir));
    assert.equal(cfg(host, "--get", "core.bare"), "true", "the mechanism: an inherited worktree GIT_DIR makes the fixture's git init write the SHARED config");
  } finally {
    rmSync(wt, { recursive: true, force: true });
    rmSync(host, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("scrubGitLocationEnv drops every repository-location variable and keeps the rest", { tags: ["integration"] }, () => {
  const env = { PATH: "/x", HOME: "/h" };
  for (const k of GIT_LOCATION_VARS) env[k] = "v";
  const out = scrubGitLocationEnv(env);
  assert.deepEqual(Object.keys(out).sort(), ["HOME", "PATH"]);
  assert.ok(GIT_LOCATION_VARS.length >= 8, "the list has gone short");
});
