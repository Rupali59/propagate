/**
 * broadcast-gate.test.mjs — the ack gate and the reminder (propagate#267). Real git repos under the temp dir, an isolated
 * state dir, and one real stdin run of each hook. Hostile inputs are written out as literals on purpose.
 */
// @size medium — builds throwaway git repos and spawns the hooks
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bashTarget, decide, gitCall, targetOf } from "../../hooks/broadcast-gate.mjs";
import { remind } from "../../hooks/broadcast-remind.mjs";
import { initUnderTmp } from "../helpers/tmp-git.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const REPO = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const GATE = path.join(REPO, "hooks", "broadcast-gate.mjs");
const NOW = Date.parse("2026-12-21T10:00:00Z");
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bgate-")));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
const mkrepo = (dir) => {
  mkdirSync(dir, { recursive: true });
  initUnderTmp(dir, { branch: "main" });
  git(dir, "commit", "--allow-empty", "-q", "-m", "x");
  return dir;
};
const hub = mkrepo(path.join(root, "hub"));
const a = mkrepo(path.join(hub, "a"));
const b = mkrepo(path.join(hub, "b"));
const wt = path.join(a, ".claude", "worktrees", "feat-x");
git(a, "worktree", "add", "-q", "-b", "feat/x", wt);
const plain = path.join(root, "plain");
mkdirSync(plain);

let n = 0;
/** A state dir with the cache and an index holding one open child per repo a and b. */
function state({ children, ageMs = 86400000, roles = null, cache = true } = {}) {
  const dir = path.join(root, `state${n++}`);
  mkdirSync(path.join(dir, "broadcast"), { recursive: true });
  mkdirSync(path.join(dir, "sessions"), { recursive: true });
  if (cache) writeFileSync(path.join(dir, "sessions", "checkouts.json"), JSON.stringify({ generatedAt: "x", checkouts: [{ path: hub, repo: "acme/hub" }, { path: a, repo: "acme/a" }, { path: b, repo: "acme/b" }] }));
  const kids = children ?? [{ repo: "acme/a", number: 11, title: "Do the thing", state: "open" }, { repo: "acme/b", number: 21, title: "Other", state: "open" }];
  writeFileSync(path.join(dir, "broadcast", "index.json"), JSON.stringify({ generatedAt: new Date(NOW - ageMs).toISOString(), truncated: false, parents: { "acme/hub#1": { title: "P", children: kids } } }));
  if (roles) writeFileSync(path.join(dir, "sessions", "roles.json"), JSON.stringify(roles));
  return dir;
}
const edit = (file, cwd = a) => ({ tool_name: "Edit", cwd, session_id: "s1", tool_input: { file_path: file } });
const bash = (command, cwd = a) => ({ tool_name: "Bash", cwd, session_id: "s1", tool_input: { command } });
const d = (input, dir, extra = {}) => decide(input, { stateDirPath: dir, now: NOW, ...extra });

test("gate: an Edit, a worktree Edit and a NotebookEdit in a child's repo are denied, naming the ack command", { tags: ["integration"] }, () => {
  const s = state();
  const r = d(edit(path.join(a, "src", "x.js")), s);
  assert.equal(r.deny, true);
  assert.match(r.reason, /acme\/a#11/);
  assert.match(r.reason, /propagate broadcast ack acme\/a#11 "/);
  assert.match(r.reason, /propagate broadcast status/);
  assert.equal(d(edit(path.join(wt, "y.js"), wt), s).deny, true, "a worktree of the repo");
  assert.equal(d({ tool_name: "NotebookEdit", cwd: a, tool_input: { notebook_path: path.join(a, "n.ipynb") } }, s).deny, true);
  assert.equal(d({ ...edit(path.join(a, "z.js")), agent_id: "lane-1", agent_type: "general-purpose" }, s).deny, true, "a subagent payload is gated the same way");
});

test("gate: allowed outside any child's repo, with no cache, in a non-repo dir, and after an ack", { tags: ["integration"] }, () => {
  const s = state();
  assert.equal(d(edit(path.join(plain, "x.js"), plain), s).deny, false, "a non-repo directory");
  assert.equal(d(edit(path.join(hub, "propagation", "x.md"), hub), s, { }).deny, false, "no hub root declared: the hub repo has no child here");
  assert.equal(d(edit(path.join(a, "x.js")), state({ cache: false })).deny, false, "missing checkouts.json");
  const acked = state({ children: [{ repo: "acme/a", number: 11, title: "t", state: "open", acked: { kind: "ack", at: "2026-12-20T00:00:00Z", line: "on it" } }] });
  assert.equal(d(edit(path.join(a, "x.js")), acked).deny, false, "acked in the index");
  const local = state();
  mkdirSync(path.join(local, "broadcast"), { recursive: true });
  writeFileSync(path.join(local, "broadcast", "acks-2026-12.jsonl"), `${JSON.stringify({ ts: "2026-12-21T09:00:00Z", session_id: "s1", child: "acme/a#11", kind: "ack", line: "on it" })}\n`);
  assert.equal(d(edit(path.join(a, "x.js")), local).deny, false, "acked only in the local log");
});

test("gate: git commit, cd && commit, git -C commit, push, gh pr create/merge and merge batch land are denied; status is not", { tags: ["integration"] }, () => {
  const s = state();
  for (const c of ["git commit -m wip", `cd ${a} && git commit -m wip`, `git -C ${a} commit -m wip`, "git push origin HEAD", "gh pr create --fill", "gh pr merge 5", "node cli.mjs merge batch land b1 --apply"]) {
    assert.equal(d(bash(c), s).deny, true, `${c} must be denied`);
  }
  assert.equal(d(bash(`git -C ${a} status`, plain), s).deny, false, "git -C <repo> status");
  assert.equal(d(bash("git status", a), s).deny, false);
  assert.equal(d(bash("git commit -m wip", plain), s).deny, false, "cwd outside any repo");
  assert.equal(d(bash(`git -C ${a} commit -m wip`, plain), s).deny, true, "git -C names the repo even from elsewhere");
  assert.equal(d(bash("echo 'git commit' > notes.txt", a), s).deny, false, "a quoted mention is not a command");
  assert.equal(d(bash("propagate broadcast ack acme/a#11 \"will git push later\"", a), s).deny, false, "the ack command itself is never gated");
});

test("gate: a stale index, a missing index, a corrupt index and a coordinator-scope repo allow", { tags: ["integration"] }, () => {
  assert.equal(d(edit(path.join(a, "x.js")), state({ ageMs: 31 * 86400000 })).deny, false, "31 days: stale");
  assert.equal(d(edit(path.join(a, "x.js")), state({ ageMs: 10 * 86400000 })).deny, true, "10 days: still gated");
  const noIndex = path.join(root, "empty-state");
  mkdirSync(noIndex);
  assert.equal(d(edit(path.join(a, "x.js")), noIndex).deny, false);
  const bad = state();
  writeFileSync(path.join(bad, "broadcast", "index.json"), "{not json");
  assert.equal(d(edit(path.join(a, "x.js")), bad).deny, false);
  const rows = readFileSync(path.join(bad, "broadcast", "hook-errors.jsonl"), "utf8").trim().split("\n");
  assert.equal(JSON.parse(rows[0]).hook, "broadcast-gate", "the error is recorded, not swallowed");
  const coord = state({ roles: { schema_version: 1, claims: [{ role: "coordinator", scope: ["a"], sessionId: null }] } });
  assert.equal(d(edit(path.join(a, "x.js")), coord).deny, false);
  assert.equal(d(edit(path.join(b, "x.js"), b), coord).deny, true, "a repo outside the scope is still gated");
});

test("bashTarget and targetOf: the target directory comes from cd, git -C or the cwd; ungated commands give null", { tags: ["integration"] }, () => {
  assert.equal(bashTarget("git status", "/w"), null);
  assert.deepEqual(bashTarget("git commit -m x", "/w"), { target: "/w" });
  assert.deepEqual(bashTarget("cd sub && git push", "/w"), { target: "/w/sub" });
  assert.deepEqual(bashTarget("git -C ../o commit", "/w/x"), { target: "/w/o" });
  assert.deepEqual(bashTarget("git -C $R commit", "/w"), { target: "/w" }, "a $VAR path is a stated gap: falls back to the cwd");
  assert.equal(targetOf({ tool_name: "Read", tool_input: { file_path: "/x" } }), null);
  assert.equal(targetOf({ tool_name: "Write", cwd: "/w", tool_input: { file_path: "rel/f.js" } }), "/w/rel");
});

test("reminder: lists each unacknowledged child with the ack command; silent when acked, none, or the list is 31 days old (one line)", { tags: ["integration"] }, () => {
  const s = state();
  const r = remind({ cwd: a }, { stateDirPath: s, now: NOW });
  assert.match(r.text, /acme\/a#11/);
  assert.match(r.text, /propagate broadcast ack acme\/a#11/);
  assert.equal(remind({ cwd: plain }, { stateDirPath: s, now: NOW }).text, null);
  const stale = remind({ cwd: a }, { stateDirPath: state({ ageMs: 31 * 86400000 }), now: NOW });
  assert.match(stale.text, /propagate broadcast status/);
  assert.match(stale.text, /gate is off/);
  assert.equal(remind({ cwd: a }, { stateDirPath: path.join(root, "empty-state"), now: NOW }).text, null);
});

test("real stdin run: the gate prints a deny for an Edit in the child's repo, and nothing after the ack", { tags: ["integration"] }, () => {
  const s = state({ ageMs: 1000 });
  const run = (input) => spawnSync(process.execPath, [GATE], { input: JSON.stringify(input), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: s, PROPAGATE_HUB_ROOT: "" } });
  const before = run(edit(path.join(a, "x.js")));
  assert.equal(before.status, 0);
  const out = JSON.parse(before.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /propagate broadcast ack acme\/a#11/);
  // the ack, through the real CLI and a gh stub
  const gh = path.join(root, "gh-stub");
  writeFileSync(gh, `#!/bin/sh\ncase "$1 $2" in\n  "repo view") printf '%s' '{"visibility":"PRIVATE"}' ;;\n  "issue view") printf '%s' '{"comments":[]}' ;;\n  "issue comment") exit 0 ;;\n  *) echo unexpected >&2; exit 9 ;;\nesac\n`);
  chmodSync(gh, 0o755);
  const ack = spawnSync(process.execPath, [path.join(REPO, "cli.mjs"), "broadcast", "ack", "acme/a#11", "will do it; nothing waits"], { cwd: a, encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: s, PROPAGATE_GH_BIN: gh, CLAUDE_CODE_SESSION_ID: "sess-1", NO_COLOR: "1" } });
  assert.equal(ack.status, 0, ack.stderr + ack.stdout);
  const after = run(edit(path.join(a, "x.js")));
  assert.equal(after.status, 0);
  assert.equal(after.stdout, "", "after the ack the same payload prints nothing");
});

test("gate: git global options before the subcommand do not bypass it (--no-pager, -P, -c k=v, --git-dir, --work-tree, -C)", { tags: ["integration"] }, () => {
  const s = state();
  for (const c of ["git --no-pager commit -m x", "git -P commit -m x", "git -c user.name=x commit -m x", "git -c a=b -c c=d push", `git --git-dir=${a}/.git commit -m x`, `git --work-tree=${a} push`, `git -C ${a} --no-pager commit -m x`, `git -c a=b -C ${a} push`, "git --paginate commit"]) {
    assert.equal(d(bash(c, a), s).deny, true, `${c} must be denied`);
  }
  assert.equal(d(bash(`git -C ${a} --no-pager status`, plain), s).deny, false, "a global option does not make status a commit");
  assert.equal(d(bash("git --no-pager log", a), s).deny, false);
  assert.deepEqual(gitCall("git -C /x -C ../y -c a=b commit"), { sub: "commit", dir: "../y" }, "the last -C wins, as in git");
});

test("gate: a quoted or unparseable -C falls back to the cwd, never to ungated", { tags: ["integration"] }, () => {
  const s = state();
  for (const c of [`git -C "${a}" commit -m x`, "git -C $REPO commit -m x", "git -C ~/x push", "git -C 'a b' commit"]) {
    assert.notEqual(bashTarget(c, a), null, `${c} is still a gated command`);
    assert.equal(bashTarget(c, a).target, a, `${c} falls back to the cwd`);
    assert.equal(d(bash(c, a), s).deny, true, `${c} is denied in a child's repo`);
  }
  assert.doesNotThrow(() => bashTarget("git -C", a), "a bare trailing -C is not a crash");
});

test("gate: git commit-tree, push-like and other near-miss subcommands are not commit or push", { tags: ["integration"] }, () => {
  const s = state();
  for (const c of ["git commit-tree HEAD^{tree} -m x", "git push-to-checkout x", "git commit-graph write", "git pushd", "git committed"]) {
    assert.equal(bashTarget(c, a), null, `${c} is not gated`);
    assert.equal(d(bash(c, a), s).deny, false);
  }
  assert.equal(gitCall("git commit").sub, "commit");
  assert.equal(gitCall("git commit -m x && git push").sub, "commit");
  assert.equal(gitCall("echo hi"), null);
  assert.equal(d(bash("git commit", a), s).deny, true, "bare commit at the end of the string");
  assert.equal(d(bash("git push", a), s).deny, true, "bare push at the end of the string");
});
