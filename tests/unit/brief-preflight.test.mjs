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

const NOW = new Date();
const git = (cwd, ...a) => {
  const r = spawnSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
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
const preflightLine = (b) => b.split("\n").find((l) => l.includes("propagate lane-preflight"));

test("brief: a write lane carries the preflight instruction, without --python for a repo that is not Python", { tags: ["integration"] }, () => {
  const r = build(fixture(null));
  assert.equal(r.exit, 0, r.stderr.join("\n"));
  const l = preflightLine(r.brief);
  assert.match(l, /propagate lane-preflight --repo .*worktrees\/feat-9-build-it`/);
  assert.doesNotMatch(l, /--python/);
  assert.match(l, /paste its verdict lines/);
});

test("brief: --python <the interpreter your tests use> appears for pyproject.toml, setup.py and setup.cfg repos", { tags: ["integration"] }, () => {
  for (const f of ["pyproject.toml", "setup.py", "setup.cfg"]) {
    const l = preflightLine(build(fixture(f)).brief);
    assert.match(l, /--python <the interpreter your tests use>/, f);
  }
});

test("brief: a read-only lane does not carry it", { tags: ["integration"] }, () => {
  for (const t of ["Explore", "Plan"]) {
    const r = build(fixture("pyproject.toml"), { agentType: t, units: 0 });
    assert.equal(r.exit, 0, r.stderr.join("\n"));
    assert.equal(preflightLine(r.brief), undefined, t);
  }
});
