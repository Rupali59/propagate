// What a finished lane left in the worktree it owns (propagate#647): reported, never deleted; an unowned one is untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { initUnderTmp } from "../helpers/tmp-git.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "worktree-lane-end.mjs");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "lane-left-")));
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("leftovers are listed without node_modules and env copies, capped, and nothing is deleted; no record, no row", { tags: ["integration"] }, () => {
  const repo = path.join(scratch, "repo");
  initUnderTmp(repo, { branch: "main" });
  writeFileSync(path.join(repo, ".gitignore"), "*.log\nbuild/\n.env\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const wt = path.join(repo, ".claude", "worktrees", "feat-1");
  git(repo, "worktree", "add", "-q", "-b", "feat-1", wt);
  for (const d of ["node_modules/x", "sub/node_modules/y", "build", "notes"]) mkdirSync(path.join(wt, d), { recursive: true });
  const put = (f) => writeFileSync(path.join(wt, f), "x\n");
  ["node_modules/x/a.js", "sub/node_modules/y/b.js", ".env", ".env.local", "a.log", "build/out.js"].forEach(put);
  for (let i = 0; i < 25; i++) put(`notes/n${String(i).padStart(2, "0")}.txt`);
  const state = path.join(scratch, "state");
  mkdirSync(state);
  const ledger = path.join(state, "worktrees.jsonl");
  const stop = (id) => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: "SubagentStop", agent_id: id, session_id: "s" }), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
  };
  const rows = () => (existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.event === "lane-leftovers") : []);
  stop("stranger");
  assert.equal(existsSync(ledger), false, "a lane that owns nothing writes nothing");
  writeFileSync(ledger, JSON.stringify({ ts: "2027-01-01T00:00:00.000Z", event: "lane-owns", agent_id: "lane1", worktree: wt, at: "2027-01-01T00:00:00.000Z" }) + "\n");
  const before = git(wt, "status", "--porcelain", "--ignored", "-uall");
  stop("lane1");
  const [row] = rows();
  assert.equal(row.untracked_count, 25);
  assert.equal(row.untracked.length, 20);
  assert.ok(row.untracked.every((p) => p.startsWith("notes/")));
  assert.equal(row.ignored_count, 2, "a.log and build/, not the env copies or node_modules");
  assert.equal(git(wt, "status", "--porcelain", "--ignored", "-uall"), before, "nothing was deleted");
});
