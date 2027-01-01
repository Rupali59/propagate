// Which worktree a lane owns (propagate#647): only a record made from the lane's own helper call. A mention is not a claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { initUnderTmp } from "../helpers/tmp-git.mjs";
import { ownedWorktrees, recordOwnership, sessionWorktrees } from "../../lib/worktrees/owner.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "agent-nudge.mjs");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "lane-owns-")));
let n = 0;
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function fixture() {
  const dir = path.join(scratch, `t${n++}`);
  mkdirSync(dir, { recursive: true });
  const repo = path.join(dir, "repo");
  initUnderTmp(repo, { branch: "main" });
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const state = path.join(dir, "state");
  mkdirSync(path.join(state, "lanes", "live"), { recursive: true });
  const add = (name) => { const wt = path.join(repo, ".claude", "worktrees", name); git(repo, "worktree", "add", "-q", "-b", name, wt); return wt; };
  const live = (id, started = new Date(Date.now() - 60000).toISOString()) => writeFileSync(path.join(state, "lanes", "live", `${id}.json`), JSON.stringify({ agent_id: id, started }));
  const post = (id, command, stdout, extra = {}) => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", session_id: "s1", ...(id ? { agent_id: id } : {}), tool_input: { command }, tool_response: { stdout }, cwd: repo, ...extra }), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
  };
  const ledger = () => (existsSync(path.join(state, "worktrees.jsonl")) ? readFileSync(path.join(state, "worktrees.jsonl"), "utf8") : "");
  return { dir, repo, state, add, live, post, ledger };
}
const ready = (wt) => `▸ creating worktree ${wt}\n\n✅ worktree ready: ${wt}\n   cd ${wt}\n`;

test("a lane's helper call records the worktree, with the lane's start", { tags: ["integration"] }, () => {
  const f = fixture();
  f.live("lane1", new Date(Date.now() - 60000).toISOString());
  const wt = f.add("feat-1");
  f.post("lane1", "cd repo && scripts/worktree-new.sh feat/1", ready(wt));
  const owned = ownedWorktrees(f.state, "lane1");
  assert.deepEqual(owned.map((o) => o.worktree), [wt]);
  assert.equal(owned[0].since, JSON.parse(readFileSync(path.join(f.state, "lanes", "live", "lane1.json"), "utf8")).started);
  assert.deepEqual(ownedWorktrees(f.state, "agent-lane1").map((o) => o.worktree), [wt], "the agent- prefix is the same lane");
  assert.deepEqual(sessionWorktrees(f.state, "s1"), [wt]);
  assert.deepEqual(ownedWorktrees(f.state, "lane2"), []);
});

test("a worktree only mentioned is not owned: no helper call, a literal $WT, a main session, an older worktree", { tags: ["integration"] }, () => {
  const f = fixture();
  const old = f.add("feat-old");
  const past = new Date(Date.now() - 3600000);
  utimesSync(path.join(old, ".git"), past, past);
  f.live("lane1", new Date(Date.now() - 60000).toISOString());
  f.post("lane1", "cat notes.txt", ready(old));
  f.post("lane1", "cat scripts/worktree-new.sh", 'echo "✅ worktree ready: $WT"\n');
  f.post(null, "scripts/worktree-new.sh feat/x", ready(old));
  f.post("lane1", "grep worktree-new log.txt", ready(old));
  f.post("lane1", "scripts/worktree-new.sh feat/x", ready(f.repo));
  assert.equal(f.ledger(), "", "nothing was recorded");
});

// Directly, without the hook's own pre-checks in front: each guard of the recorder alone, on a FRESH worktree.
test("the recorder alone refuses: another command, no agent id, a plain clone, a worktree outside .claude/worktrees", { tags: ["integration"] }, () => {
  const f = fixture();
  const fresh = f.add("feat-fresh");
  const clone = path.join(f.repo, ".claude", "worktrees", "a-clone");
  initUnderTmp(clone, { branch: "main" });
  const elsewhere = path.join(f.dir, "elsewhere");
  git(f.repo, "worktree", "add", "-q", "-b", "elsewhere", elsewhere);
  const record = (wt, command, agent = "lane1") => recordOwnership({ input: { agent_id: agent, tool_name: "Bash", tool_input: { command }, tool_response: { stdout: ready(wt) } }, stateDir: f.state });
  assert.deepEqual(record(fresh, "cat notes.txt"), []);
  assert.deepEqual(record(fresh, "worktree-new.sh feat/x", null), []);
  assert.deepEqual(record(clone, "worktree-new.sh feat/x"), []);
  assert.deepEqual(record(elsewhere, "worktree-new.sh feat/x"), []);
  assert.equal(f.ledger(), "");
  assert.deepEqual(record(fresh, "worktree-new.sh feat/x"), [fresh], "the same worktree, from the lane's own helper call, is recorded");
});

test("the newest owner of a path wins, a removed row closes it, and a harness `created` row counts", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = f.add("feat-2");
  const row = (o) => writeFileSync(path.join(f.state, "worktrees.jsonl"), JSON.stringify({ ts: "2027-01-01T00:00:00.000Z", ...o }) + "\n", { flag: "a" });
  row({ event: "lane-owns", agent_id: "a", worktree: wt, at: "2027-01-01T00:00:00.000Z" });
  row({ event: "lane-owns", agent_id: "b", worktree: wt, at: "2027-01-01T01:00:00.000Z" });
  assert.deepEqual(ownedWorktrees(f.state, "a"), []);
  assert.equal(ownedWorktrees(f.state, "b").length, 1);
  row({ event: "removed", path: wt });
  assert.deepEqual(ownedWorktrees(f.state, "b"), []);
  row({ event: "created", path: wt, name: "agent-c" });
  assert.deepEqual(ownedWorktrees(f.state, "c").map((o) => o.worktree), [wt]);
});
