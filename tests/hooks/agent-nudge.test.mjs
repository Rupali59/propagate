// agent-nudge (propagate#251): the main session is told to dispatch edge-settler exactly when a settle worklist is
// big enough, and never otherwise (never inside a subagent, never for a small or all-NEVER_VERIFIED worklist).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { nudge, NUDGE_AT, taskNudge } from "../../hooks/agent-nudge.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "agent-nudge.mjs");
const worklist = (n, extra = {}) => JSON.stringify({ file: "/w/r/a.md", fileShort: "a.md", items: Array.from({ length: n }, (_, i) => ({ edge_id: `e${i}` })), ...extra });
const payload = (stdout, extra = {}) => ({ tool_name: "Bash", tool_input: { command: "node cli.mjs settle a.md --json" }, tool_response: { stdout }, ...extra });

test(`${NUDGE_AT}+ edges in the main session: the nudge names the agent and the --check gate`, { tags: ["integration"] }, () => {
  const line = nudge(payload(worklist(NUDGE_AT)));
  assert.match(line, /propagate:edge-settler/);
  assert.match(line, /settle '\/w\/r\/a\.md' --check/);
});

test("no nudge: fewer edges, all NEVER_VERIFIED, inside a subagent, a --check run, non-JSON, another command", { tags: ["integration"] }, () => {
  assert.equal(nudge(payload(worklist(NUDGE_AT - 1))), null);
  assert.equal(nudge(payload(worklist(5, { allNeverVerified: true }))), null);
  assert.equal(nudge(payload(worklist(5), { agent_type: "propagate:edge-settler" })), null);
  assert.equal(nudge({ ...payload(worklist(5)), tool_input: { command: "node cli.mjs settle a.md --check p.json --json" } }), null);
  assert.equal(nudge(payload("settle: could not derive")), null);
  assert.equal(nudge({ ...payload(worklist(5)), tool_input: { command: "git log --json" } }), null);
});

test("the real hook process: JSON additionalContext when it nudges, silent exit 0 otherwise", { tags: ["integration"] }, () => {
  const run = (p) => spawnSync(process.execPath, [HOOK], { env: hermeticEnv(), input: typeof p === "string" ? p : JSON.stringify(p), encoding: "utf8" });
  const yes = run(payload(worklist(4)));
  assert.equal(yes.status, 0);
  assert.equal(JSON.parse(yes.stdout).hookSpecificOutput.hookEventName, "PostToolUse");
  for (const p of [payload(worklist(1)), "junk"]) {
    const r = run(p);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  }
});

test("a large output: truncated stdout plus persistedOutputPath is read from the file (the first live run)", { tags: ["integration"] }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nudge-"));
  const full = worklist(10);
  const file = path.join(dir, "out.txt");
  writeFileSync(file, full);
  const truncated = full.slice(0, Math.floor(full.length / 2)); // what Claude Code puts in stdout
  const p = payload(truncated);
  assert.equal(nudge(p), null, "truncated JSON alone cannot parse");
  p.tool_response = { stdout: truncated, persistedOutputPath: file, persistedOutputSize: full.length };
  assert.match(nudge(p), /10 edges to settle/);
  p.tool_response.persistedOutputPath = path.join(dir, "gone.txt");
  assert.equal(nudge(p), null, "an unreadable persisted file falls back to stdout, which stays silent");
});

// ── the second job: derive the session's board item (propagate#442) ──────────
// Tested by EFFECT: the lines the real hook process appended to a temp state dir's assoc.jsonl (GOTCHAS G56).
const withState = () => {
  const state = mkdtempSync(path.join(tmpdir(), "nudge-state-"));
  const log = path.join(state, "sessions", "assoc.jsonl");
  const run = (p) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(p), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state } });
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { run, lines };
};
const bash = (command, extra = {}) => ({ session_id: "sess-1", tool_name: "Bash", tool_input: { command }, tool_response: { stdout: "ok" }, cwd: tmpdir(), ...extra });

test("a gh issue close payload appends one derived association", { tags: ["integration"] }, () => {
  const s = withState();
  const r = s.run(bash("gh issue close 5 -R o/r"));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "", "the derive is silent");
  const l = s.lines();
  assert.equal(l.length, 1);
  assert.equal(l[0].event, "associate");
  assert.equal(l[0].rowKey, "session:sess-1");
  assert.equal(l[0].item, "o/r#5");
  assert.equal(l[0].source, "derived");
  assert.equal(l[0].signal, "gh issue close");
  assert.equal(l[0].goal, null);
  assert.equal(l[0].goal_source, "not in today's snapshot");
});

test("the same item again appends nothing; a different item appends a second line", { tags: ["integration"] }, () => {
  const s = withState();
  s.run(bash("gh issue comment 5 -R o/r --body x"));
  s.run(bash("gh issue close 5 -R o/r"));
  assert.equal(s.lines().length, 1);
  s.run(bash("gh issue comment 9 -R o/r --body x"));
  assert.deepEqual(s.lines().map((e) => e.item), ["o/r#5", "o/r#9"]);
});

test("reads, a subagent payload and a payload with no session id append nothing", { tags: ["integration"] }, () => {
  const s = withState();
  s.run(bash("gh issue view 5 -R o/r"));
  s.run(bash("gh issue list -R o/r"));
  s.run(bash("gh issue close 5 -R o/r", { agent_type: "general-purpose" }));
  s.run(bash("gh issue close 5 -R o/r", { session_id: undefined }));
  assert.deepEqual(s.lines(), []);
});

test("a derive that fails stays silent and exits 0", { tags: ["integration"] }, () => {
  const s = withState();
  const r = s.run({ session_id: "x", tool_name: "Bash", tool_input: { command: 7 }, tool_response: 3, cwd: null });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

// ── the third job: ask the session to update its task list when work lands (propagate#574) ──────────
const ON = { taskNudge: true };
const T0 = new Date("2026-12-20T10:00:00Z");
const minutes = (n) => new Date(T0.getTime() + n * 60_000);
const tmpState = () => mkdtempSync(path.join(tmpdir(), "task-nudge-"));
const land = (command, stdout, extra = {}) => ({ session_id: "s1", tool_name: "Bash", tool_input: { command }, tool_response: { stdout }, ...extra });
const withOp = (gitOperation, extra = {}) => land("gh pr merge 12", "ok", { tool_response: { stdout: "ok", gitOperation }, ...extra });
const TAIL = "If this finishes a task, mark it completed; if not, note on the in-progress task where it stopped.";
const fire = (p, opts = {}) => taskNudge(p, { config: ON, dir: tmpState(), now: T0, ...opts });

test("task nudge fires: a commit with git's header, with its sha7 and the exact line", { tags: ["integration"] }, () => {
  assert.equal(fire(land('git commit -m "feat: x"', "[main abc1234def] feat: x\n 1 file changed")), `Landed: commit \`abc1234\`. ${TAIL}`);
  assert.match(fire(land("git commit -m x", "[feat/x 1a2b3c4d] x")), /commit `1a2b3c4`/);
  assert.match(fire(land("git commit -m x", "[main (root-commit) abc1234] x")), /commit `abc1234`/);
  assert.match(fire(land("git commit -m x", "[detached HEAD abc1234] x")), /commit `abc1234`/);
});

test("task nudge fires: git -C <path> and -c options before commit, and a commit after && in a chain", { tags: ["integration"] }, () => {
  assert.match(fire(land("git -C /w/repo commit -m x", "[main abc1234] x")), /commit `abc1234`/);
  assert.match(fire(land("git -c user.name=a -C /w/repo commit -m x", "[main abc1234] x")), /commit `abc1234`/);
  assert.match(fire(land("git add -A && git commit -m x", "[main abc1234] x")), /commit `abc1234`/);
});

test("task nudge fires: gitOperation commit committed, pr merged, branch merged", { tags: ["integration"] }, () => {
  assert.match(fire(land("git commit -m x", "", { tool_response: { stdout: "", gitOperation: { commit: { sha: "9f8e7d6c5b", kind: "committed" } } } })), /commit `9f8e7d6`/);
  assert.equal(fire(withOp({ pr: { number: 12, action: "merged" } })), `Landed: PR #12 merged. ${TAIL}`);
  assert.equal(fire(withOp({ branch: { ref: "feat/x", action: "merged" } })), `Landed: branch feat/x merged. ${TAIL}`);
  assert.match(fire(withOp({ pr: { number: 12, action: "merged" }, branch: { ref: "feat/x", action: "merged" } })), /PR #12 merged, branch feat\/x merged\./);
});

test("task nudge fires in an --agent main session (agent_type set, no agent_id)", { tags: ["integration"] }, () => {
  assert.match(fire(land("git commit -m x", "[main abc1234] x", { agent_type: "reviewer" })), /Landed/);
});

test("task nudge is silent: a rejected commit behind | tail -1, and heredoc text naming merge and --dry-run", { tags: ["integration"] }, () => {
  assert.equal(fire(land('git commit -m "x" 2>&1 | tail -1', "pre-commit hook failed")), null);
  assert.equal(fire(land("git commit -m x", "nothing to commit")), null);
  const heredoc = 'git commit -F - <<EOF\nmerge the thing; git commit --dry-run\nEOF';
  assert.equal(fire(land(heredoc, "hook refused")), null);
  // a header with no git commit segment is not a commit (a log line, an echo)
  assert.equal(fire(land("echo hi", "[main abc1234] x")), null);
  assert.equal(fire(land("git commit --dry-run -m x", "[main abc1234] x")), null);
});

test("task nudge is silent: amended, cherry-picked, rebased, auto-merge-enabled, git pull", { tags: ["integration"] }, () => {
  assert.equal(fire(land("git commit --amend --no-edit", "[main abc1234] x")), null);
  assert.equal(fire(land("git commit --amend", "[main abc1234] x", { tool_response: { stdout: "[main abc1234] x", gitOperation: { commit: { sha: "abc1234", kind: "amended" } } } })), null);
  assert.equal(fire(land("git cherry-pick abc", "[main def5678] x", { tool_response: { stdout: "[main def5678] x", gitOperation: { commit: { kind: "cherry-picked" } } } })), null);
  assert.equal(fire(withOp({ branch: { ref: "main", action: "rebased" } })), null);
  assert.equal(fire(withOp({ pr: { number: 12, action: "auto-merge-enabled" } })), null);
  assert.equal(fire(land("git pull", "Updating abc..def\nFast-forward")), null);
});

test("task nudge is silent: a backgrounded command, a subagent (agent_id), and the opt-in off", { tags: ["integration"] }, () => {
  assert.equal(fire(land("git commit -m x", "[main abc1234] x", { tool_response: { stdout: "[main abc1234] x", backgroundTaskId: "b1" } })), null);
  assert.equal(fire(land("git commit -m x", "[main abc1234] x", { agent_id: "a1", agent_type: "general-purpose" })), null);
  const p = land("git commit -m x", "[main abc1234] x");
  assert.equal(taskNudge(p, { config: {}, dir: tmpState(), now: T0 }), null);
  assert.equal(taskNudge(p, { config: { taskNudge: false }, dir: tmpState(), now: T0 }), null);
  assert.equal(taskNudge(p, { config: { taskNudge: "yes" }, dir: tmpState(), now: T0 }), null);
});

test("task nudge debounce: a second landing inside 10 minutes adds nothing; the next nudge names everything held back", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const go = (sha, at, extra) => taskNudge(land("git commit -m x", `[main ${sha}] x`, extra), { config: ON, dir, now: minutes(at) });
  assert.match(go("aaaaaaa", 0), /commit `aaaaaaa`\./);
  assert.equal(go("bbbbbbb", 3), null);
  assert.equal(taskNudge(withOp({ pr: { number: 7, action: "merged" } }), { config: ON, dir, now: minutes(5) }), null);
  assert.equal(go("ccccccc", 9), null);
  const next = go("ddddddd", 11);
  for (const part of ["`bbbbbbb`", "PR #7 merged", "`ccccccc`", "`ddddddd`"]) assert.ok(next.includes(part), `${part} in: ${next}`);
  assert.ok(!next.includes("aaaaaaa"), "the one already nudged is not repeated");
  assert.equal(go("eeeeeee", 12), null, "the window restarts at the nudge");
  // another session is independent
  assert.match(taskNudge(land("git commit -m x", "[main fffffff] x", { session_id: "s2" }), { config: ON, dir, now: minutes(12) }), /fffffff/);
});

test("task nudge: no session id means no debounce; an fs error stays silent", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const p = land("git commit -m x", "[main abc1234] x", { session_id: undefined });
  assert.match(taskNudge(p, { config: ON, dir, now: T0 }), /Landed/);
  assert.match(taskNudge(p, { config: ON, dir, now: minutes(1) }), /Landed/);
  const file = path.join(tmpState(), "occupied");
  writeFileSync(file, "x"); // a FILE where the state dir should be: mkdir/write fail
  assert.equal(taskNudge(land("git commit -m x", "[main abc1234] x"), { config: ON, dir: file, now: T0 }), null);
});

test("the real hook process: taskNudge from config.yml, joined with the settle nudge in one additionalContext", { tags: ["integration"] }, () => {
  const state = tmpState();
  writeFileSync(path.join(state, "config.yml"), "taskNudge: true\n");
  const run = (p) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(p), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state } });
  const r = run(land("git commit -m x", "[main abc1234] x"));
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /^Landed: commit `abc1234`\./);
  const both = run({ ...payload(worklist(4)), session_id: "s9", tool_input: { command: "node cli.mjs settle a.md --json; git commit -m x" }, tool_response: { stdout: worklist(4) + "\n[main abc1234] x" } });
  assert.equal(both.status, 0);
  // the settle nudge parses the LAST stdout line, so the header line hides the worklist: only the landing line is asserted here
  assert.match(JSON.parse(both.stdout).hookSpecificOutput.additionalContext, /Landed/);
  const off = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(land("git commit -m x", "[main abc1234] x", { session_id: "s3" })), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: tmpState() } });
  assert.equal(off.stdout, "", "no config.yml: off");
});

// ── landings are read from the COMMAND and its success, not from output (propagate#584) ──────────────
const gitIn = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
const repoWithCommit = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "task-nudge-repo-"));
  gitIn(dir, "init", "-q");
  gitIn(dir, "commit", "-q", "--allow-empty", "-m", "x");
  return { dir, sha7: gitIn(dir, "rev-parse", "--short=7", "HEAD").trim() };
};

test("task nudge fires on a quiet `git commit -q` (empty stdout), sha from git, with -C and cd forms", { tags: ["integration"] }, () => {
  const { dir, sha7 } = repoWithCommit();
  const quiet = (command, cwd) => land(command, "", { cwd });
  const fire = (p) => taskNudge(p, { config: ON, dir: tmpState(), now: new Date() }); // the commit is real, so the clock is too
  assert.match(fire(quiet('git commit -q -m "x"', dir)), new RegExp(`commit \`${sha7}\``));
  assert.match(fire(quiet('git add -A && git commit -q -m x && git push -q', dir)), new RegExp(`commit \`${sha7}\``));
  assert.match(fire(quiet(`git -C ${dir} commit -q -m x`, "/")), new RegExp(`commit \`${sha7}\``));
  assert.match(fire(quiet(`cd ${dir} && git commit -q -m x`, "/")), new RegExp(`commit \`${sha7}\``));
  // a commit that was rejected leaves an old HEAD: no nudge
  const old = mkdtempSync(path.join(tmpdir(), "task-nudge-old-"));
  gitIn(old, "init", "-q");
  execFileSync("git", ["-C", old, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "old"], { env: { ...hermeticEnv(), GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" } });
  assert.equal(fire(quiet("git commit -q -m x 2>&1 | tail -1", old)), null);
});

test("task nudge fires on `gh pr merge <n>` whose output is piped, with no gitOperation", { tags: ["integration"] }, () => {
  assert.match(fire(land("gh pr merge 12 --squash --delete-branch 2>&1 | tail -1", "")), /^Landed: PR #12 merged\./);
  assert.match(fire(land('gh pr merge 12 -R o/r --body "b 7" --squash', "")), /PR #12 merged/);
  assert.equal(fire(land("gh pr merge 12 --auto", "")), null);
  assert.equal(fire(land("gh pr merge 12", "X Pull request is not mergeable")), null);
});

test("task nudge is silent for a read-only command whose output only says a PR merged", { tags: ["integration"] }, () => {
  assert.equal(fire(land(`node -e "console.log('PR #3 merged')"`, "PR #3 merged")), null);
  assert.equal(fire(land("node -e x", "PR #3 merged", { tool_response: { stdout: "PR #3 merged", gitOperation: { pr: { number: 3, action: "merged" } } } })), null);
});
