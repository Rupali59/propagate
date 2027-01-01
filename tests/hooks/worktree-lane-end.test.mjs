// SubagentStop releases the worktree WorktreeCreate made for that subagent (propagate#563), driven as the harness drives it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { initUnderTmp } from "../helpers/tmp-git.mjs";
import { endLaneWorktree, isHookLock } from "../../lib/worktrees/harness.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CREATE = path.join(ROOT, "hooks", "worktree-create.mjs");
const LANE_END = path.join(ROOT, "hooks", "worktree-lane-end.mjs");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "worktree-lane-end-")));
let n = 0;
const SID = "11111111-2222-3333-4444-555555555555";
const AGENT = "a1b2c3d4e5f60718";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const GIT_ID = ["-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false"];

function fixture() {
  const dir = path.join(scratch, `t${n++}`);
  mkdirSync(dir, { recursive: true });
  const repo = path.join(dir, "repo");
  initUnderTmp(repo, { branch: "main" });
  writeFileSync(path.join(repo, "README.md"), "x\n");
  git(repo, "add", "-A");
  execFileSync("git", ["-C", repo, ...GIT_ID, "commit", "-q", "-m", "init"], { stdio: "ignore" });
  const state = path.join(dir, "state");
  const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: state };
  const records = () => (existsSync(path.join(state, "worktrees.jsonl")) ? readFileSync(path.join(state, "worktrees.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { dir, repo, state, env, records };
}
const hook = (script, payload, env, cwd) => spawnSync("node", [script], { input: JSON.stringify(payload), encoding: "utf8", env, cwd });
/** The harness names a subagent's worktree `agent-<agent_id>`. */
const create = (f, id = AGENT) => {
  const r = hook(CREATE, { session_id: SID, cwd: f.repo, hook_event_name: "WorktreeCreate", name: `agent-${id}` }, f.env, f.repo);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const stop = (f, id = AGENT, extra = {}) => hook(LANE_END, { session_id: SID, cwd: f.repo, hook_event_name: "SubagentStop", agent_id: id, agent_type: "general-purpose", ...extra }, f.env, f.repo);
const lockedReason = (repo, wt) => {
  for (const block of git(repo, "worktree", "list", "--porcelain").split(/\n\n+/)) {
    if (block.split("\n")[0] === `worktree ${wt}`) return (block.match(/^locked ?(.*)$/m) ?? [])[1] ?? null;
  }
  return null;
};
const PARSEABLE = /^active: harness worktree agent-[0-9a-f]+, session [0-9a-f-]+; unlock when merged; since \d{4}-\d{2}-\d{2}$/;

test("a clean finished subagent's worktree is removed, lock and branch with it, and the outcome is recorded", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = create(f);
  assert.match(lockedReason(f.repo, wt), PARSEABLE, "precondition: create locked it");
  const r = stop(f);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "", "a SubagentStop hook writes nothing to stdout");
  assert.equal(existsSync(wt), false);
  assert.equal(git(f.repo, "branch", "--list", `worktree-agent-${AGENT}`).trim(), "");
  assert.ok(!git(f.repo, "worktree", "list", "--porcelain").includes(wt));
  // #647: the harness worktree is the lane's own, so its leftovers are reported (here: none) before it is removed.
  assert.deepEqual(f.records().map((x) => x.event), ["created", "lane-leftovers", "removed"]);
  assert.equal(f.records()[1].untracked_count, 0);
});

test("a dirty finished subagent's worktree is kept, still locked with a parseable reason", { tags: ["integration"] }, () => {
  for (const dirty of ["tracked", "untracked"]) {
    const f = fixture();
    const wt = create(f);
    writeFileSync(path.join(wt, dirty === "tracked" ? "README.md" : "report.md"), "precious\n");
    const r = stop(f);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(wt), `${dirty}: kept`);
    assert.match(lockedReason(f.repo, wt), PARSEABLE, `${dirty}: still locked, in the format the cleaner parses`);
    const last = f.records().at(-1);
    assert.equal(last.event, "kept");
    assert.match(last.reason, /uncommitted/);
    assert.equal(last.unlocked, false);
  }
});

test("a worktree with commits not on the default branch is kept locked", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = create(f);
  writeFileSync(path.join(wt, "work.txt"), "w\n");
  git(wt, "add", "work.txt");
  execFileSync("git", ["-C", wt, ...GIT_ID, "commit", "-q", "-m", "work"], { stdio: "ignore" });
  assert.equal(stop(f).status, 0);
  assert.ok(existsSync(wt));
  assert.match(lockedReason(f.repo, wt), PARSEABLE);
  assert.match(f.records().at(-1).reason, /1 commit\(s\) not on main/);
});

test("a lock this hook did not write stays exactly as found, even on a clean worktree", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = create(f);
  git(f.repo, "worktree", "unlock", wt);
  const human = "active: manual review by a person; unlock when I say so; since 2026-12-01";
  git(f.repo, "worktree", "lock", "--reason", human, wt);
  const r = stop(f);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(wt), "a human-locked worktree is not removed");
  assert.equal(lockedReason(f.repo, wt), human, "its lock reason is untouched");
  assert.equal(f.records().at(-1).event, "skipped");
  assert.match(f.records().at(-1).reason, /locked by another owner/);
});

test("a worktree locked with no reason, or not locked, is left alone", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = create(f);
  git(f.repo, "worktree", "unlock", wt);
  git(f.repo, "worktree", "lock", wt);
  stop(f);
  assert.ok(existsSync(wt));
  assert.equal(lockedReason(f.repo, wt), "");
  git(f.repo, "worktree", "unlock", wt);
  stop(f);
  assert.ok(existsSync(wt), "an unlocked worktree is not this hook's to remove");
  assert.equal(lockedReason(f.repo, wt), null);
});

test("another subagent's stop, a missing agent_id, junk stdin and stop_hook_active touch nothing", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = create(f);
  for (const r of [stop(f, "ffffffffffffffff"), stop(f, null), stop(f, AGENT, { stop_hook_active: true }), stop(f, AGENT, { hook_event_name: "SubagentStart" })]) {
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  }
  const junk = spawnSync("node", [LANE_END], { input: "not json", encoding: "utf8", env: f.env });
  assert.equal(junk.status, 0);
  assert.ok(existsSync(wt));
  assert.match(lockedReason(f.repo, wt), PARSEABLE);
  assert.deepEqual(f.records().map((x) => x.event), ["created"]);
});

test("an agent_id already carrying the agent- prefix resolves the same worktree", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = create(f);
  stop(f, `agent-${AGENT}`);
  assert.equal(existsSync(wt), false);
});

test("isHookLock accepts only the reason createWorktree writes, for that name", { tags: ["integration"] }, () => {
  assert.equal(isHookLock("active: harness worktree agent-a, session s1; unlock when merged; since 2026-12-20", "agent-a"), true);
  assert.equal(isHookLock("active: harness worktree agent-b, session s1; unlock when merged; since 2026-12-20", "agent-a"), false);
  assert.equal(isHookLock("active: lane 563; unlock when merged; since 2026-12-20", "agent-a"), false);
  assert.equal(isHookLock("", "agent-a"), false);
  assert.equal(isHookLock(null, "agent-a"), false);
});

test("no git argv built across the end-of-life outcomes carries a force flag", { tags: ["integration"] }, () => {
  const seen = [];
  const run = (cmd, args, o = {}) => {
    seen.push([cmd, ...args]);
    const x = spawnSync(cmd, args, { cwd: o.cwd, encoding: "utf8" });
    return { status: x.status ?? 1, out: x.stdout ?? "", err: x.stderr ?? "" };
  };
  const f = fixture();
  for (const [id, mode] of [["c1", "clean"], ["d1", "dirty"], ["h1", "human"]]) {
    const wt = create(f, id);
    if (mode === "dirty") writeFileSync(path.join(wt, "README.md"), "changed\n");
    if (mode === "human") {
      git(f.repo, "worktree", "unlock", wt);
      git(f.repo, "worktree", "lock", "--reason", "someone else", wt);
    }
    endLaneWorktree({ input: { agent_id: id, session_id: SID }, stateDir: f.state, run });
  }
  const banned = (a) => a === "--force" || a === "-f" || a === "-ff" || a === "-D" || /^--force/.test(a);
  assert.ok(seen.some((a) => a.includes("remove")), "the clean outcome ran a remove");
  for (const argv of seen) assert.ok(!argv.some(banned), `force flag in: ${argv.join(" ")}`);
});
