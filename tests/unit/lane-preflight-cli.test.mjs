// `propagate lane-preflight` (propagate#351): the CLI's exit codes and output, driven through the real cli.mjs on a real worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "cli.mjs");
const ENV = { ...hermeticEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", PROPAGATE_STATE_DIR: mkdtempSync(path.join(tmpdir(), "pf-state-")) };
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "VIRTUAL_ENV", "PYTHONPATH", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"]) delete ENV[k];
const sh = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: ENV });
const git = (cwd, ...a) => { const r = sh("git", a, cwd); assert.equal(r.status, 0, r.stderr); };

function fx() {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "pf cli-")));
  const main = path.join(tmp, "main repo");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  writeFileSync(path.join(main, "package.json"), JSON.stringify({ dependencies: { a: "1" } }));
  writeFileSync(path.join(main, "pyproject.toml"), "[project]\nname='p'\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "init");
  const lane = path.join(main, ".claude", "worktrees", "lane");
  git(main, "worktree", "add", "-q", "-b", "lane", lane);
  return { tmp, main, lane: realpathSync(lane) };
}
const cli = (args, cwd) => sh(process.execPath, [CLI, "lane-preflight", ...args], cwd);

test("lane-preflight: a leaking worktree exits 1 and prints the probe, the resolved path and the fix", { tags: ["integration"] }, () => {
  const f = fx();
  mkdirSync(path.join(f.main, "node_modules", "a"), { recursive: true });
  symlinkSync(path.join(f.main, "node_modules"), path.join(f.lane, "node_modules"));
  const r = cli(["--repo", f.lane], f.tmp);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /LEAK\s+node package\.json\s+.*main repo/);
  assert.match(r.stdout, /fix: install dependencies inside this worktree/);
  assert.match(r.stdout, /probes run: .*nothing to check: .*deploy \(pass --deploy\)/);
  rmSync(f.tmp, { recursive: true, force: true });
});

test("lane-preflight: --json carries the same lines and exit; a clean node tree with no python environment is exit 2", { tags: ["integration"] }, () => {
  const f = fx();
  mkdirSync(path.join(f.lane, "node_modules", "a"), { recursive: true });
  const r = cli(["--repo", f.lane, "--json"], f.tmp);
  const j = JSON.parse(r.stdout);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(j.exit, 2);
  assert.equal(j.lines.find((l) => l.probe.startsWith("node")).verdict, "own");
  rmSync(f.tmp, { recursive: true, force: true });
});

test("lane-preflight: the main checkout is exit 0 and says it is not a linked worktree; an unknown flag and a non-repo are exit 2", { tags: ["integration"] }, () => {
  const f = fx();
  const m = cli(["--repo", f.main], f.tmp);
  assert.equal(m.status, 0);
  assert.match(m.stdout, /not a linked worktree/);
  assert.equal(cli(["--bogus"], f.lane).status, 2);
  const nr = cli(["--repo", f.tmp], f.tmp);
  assert.equal(nr.status, 2);
  assert.match(nr.stderr, /not inside a git repo/);
  rmSync(f.tmp, { recursive: true, force: true });
});

test("lane-preflight: --deploy with no link is exit 1 naming the new project the CLI would create", { tags: ["integration"] }, () => {
  const f = fx();
  mkdirSync(path.join(f.lane, "node_modules", "a"), { recursive: true });
  const r = cli(["--repo", f.lane, "--deploy"], f.lane);
  assert.match(r.stdout, /no link: the CLI will create a new project/);
  assert.equal(r.status, 1);
  rmSync(f.tmp, { recursive: true, force: true });
});
