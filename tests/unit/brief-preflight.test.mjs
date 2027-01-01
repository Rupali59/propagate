// `propagate brief` and lane-preflight (propagate#351): a write lane is told to run the preflight once before reporting;
// a read-only lane is not; `--python` appears only for a Python repo. The dispatch hook does not require the line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildBrief } from "../../lib/lanes/brief.mjs";
import { AGENTS_DIR, noWriteAgentTypes } from "../../lib/lanes/agent-types.mjs";
import { readLaneChecks } from "../../lib/lanes/lane-checks.mjs";
import { hubStateDir } from "../../lib/core/hub-state.mjs";
import { LANE_CHECKS_RE } from "../../lib/lanes/guards.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const NOW = new Date();
const git = (cwd, ...a) => {
  const r = spawnSync("git", a, { cwd, encoding: "utf8", env: { ...hermeticEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  assert.equal(r.status, 0, r.stderr);
};

function fixture(pyFile) {
  const hub = realpathSync(mkdtempSync(path.join(tmpdir(), "brief-pf-")));
  mkdirSync(path.join(hub, "scripts"));
  writeFileSync(path.join(hub, "scripts", "worktree-new.sh"), "#!/bin/sh\n");
  const repo = path.join(hub, "other");
  mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "remote", "add", "origin", "https://github.com/owner/other.git");
  writeFileSync(path.join(repo, "README.md"), "x\n");
  if (pyFile) writeFileSync(path.join(repo, pyFile), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const stateDir = path.join(hub, "pstate");
  mkdirSync(path.join(stateDir, "day"), { recursive: true });
  const tasks = path.join(hub, "tasks.md");
  writeFileSync(tasks, "Do the thing.\n");
  return { hub, repo, stateDir, tasks };
}
const io = {
  readFile: (p) => readFileSync(p, "utf8"), exists: (p) => existsSync(p),
  run: (cmd, args, o) => (args[0] === "issue" ? { status: 0, stdout: JSON.stringify({ title: "Build it", body: "b", author: { login: "owner" } }), stderr: "" } : spawnSync(cmd, args, o)),
  noWrite: () => noWriteAgentTypes(), hubStateDir, readLaneChecks, now: () => NOW,
};
const build = (fx, extra) => buildBrief({ ref: "owner/other#9", repo: fx.repo, tasksFile: fx.tasks, agentType: "general-purpose", units: 2, hubRoot: fx.hub, stateDir: fx.stateDir, agentsDir: AGENTS_DIR, ...extra }, io);
const preflightLine = (b) => b.split("\n").find((l) => l.includes("lane-preflight") && l.startsWith("Before reporting"));
/** The command between the first pair of backticks on the instruction line. */
const commandOf = (b) => /`([^`]+)`/.exec(preflightLine(b))[1];
const tracked = (fx, rel) => { mkdirSync(path.dirname(path.join(fx.repo, rel)), { recursive: true }); writeFileSync(path.join(fx.repo, rel), "x\n"); git(fx.repo, "add", "-A"); git(fx.repo, "commit", "-q", "-m", `add ${rel}`); };

test("brief: a write lane carries the preflight instruction as a command a shell can run, with no --python for a repo that is not Python", { tags: ["integration"] }, () => {
  const fx = fixture(null);
  const r = build(fx);
  assert.equal(r.exit, 0, r.stderr.join("\n"));
  const cmd = commandOf(r.brief);
  assert.match(cmd, /^node "[^"]*\/cli\.mjs" lane-preflight --repo "[^"]*worktrees\/feat-9-build-it"$/);
  assert.doesNotMatch(preflightLine(r.brief), /--python/);
  assert.doesNotMatch(cmd, /[<>]/);
  assert.match(preflightLine(r.brief), /paste its verdict lines/);
});

test("brief: the printed command runs: from the worktree the brief names it exits through the real CLI, not 'command not found'", { tags: ["integration"] }, () => {
  for (const py of [null, "pyproject.toml"]) {
    const fx = fixture(py);
    const r = build(fx);
    const cmd = commandOf(r.brief);
    const wt = /--repo "([^"]+)"/.exec(cmd)[1];
    git(fx.repo, "worktree", "add", "-q", "-b", "pf-brief", wt);
    const out = spawnSync("sh", ["-c", cmd], { encoding: "utf8", cwd: fx.hub, env: { ...hermeticEnv(), PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, PROPAGATE_STATE_DIR: fx.stateDir } });
    assert.match(out.stdout, /lane-preflight: .*\(linked worktree\)/, out.stderr);
    assert.equal(out.status, py ? 2 : 0, `${py}: ${out.stdout}${out.stderr}`);
  }
});

test("brief: the lane-checks line is a command a lane without propagate on PATH can run, and the hook still reads it", { tags: ["integration"] }, () => {
  const fx = fixture(null);
  writeFileSync(path.join(fx.repo, ".lane-checks"), "run: true\n");
  git(fx.repo, "add", "-A");
  git(fx.repo, "commit", "-q", "-m", "checks");
  const r = build(fx);
  const l = r.brief.split("\n").find((x) => x.startsWith("lane-checks:"));
  assert.match(l, /^lane-checks: node "[^"]*\/cli\.mjs" lane-checks --repo "[^"]*worktrees\/feat-9-build-it"$/);
  assert.match(r.brief, LANE_CHECKS_RE);
});

test("brief: the --python sentence appears for the probe's own notion of a Python repo: tracked, anywhere in the tree", { tags: ["integration"] }, () => {
  for (const f of ["pyproject.toml", "setup.py", "setup.cfg", "sub/pyproject.toml"]) {
    const fx = fixture(null);
    tracked(fx, f);
    const l = preflightLine(build(fx).brief);
    assert.match(l, /--python/, f);
    assert.doesNotMatch(commandOf(build(fx).brief), /[<>]/, "the sentence is outside the backticked command");
    assert.doesNotMatch(l.replace(/`[^`]+`/, ""), /<[^>]*>/, "no <...> a shell could read as a redirect");
  }
  const untracked = fixture(null);
  writeFileSync(path.join(untracked.repo, "pyproject.toml"), "x\n");
  assert.doesNotMatch(preflightLine(build(untracked).brief), /--python/, "an untracked file is not a Python repo to the probe");
});

test("brief: a read-only lane does not carry it", { tags: ["integration"] }, () => {
  for (const t of ["Explore", "Plan"]) {
    const fx = fixture(null);
    tracked(fx, "pyproject.toml");
    const r = build(fx, { agentType: t, units: 0 });
    assert.equal(r.exit, 0, r.stderr.join("\n"));
    assert.equal(preflightLine(r.brief), undefined, t);
  }
});
