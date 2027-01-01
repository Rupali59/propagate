// @kind integration
// propagate#646: a new branch outside the convention is named (warn only). Real git repos in a temp directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { judge, respond } from "../../hooks/background-guard.mjs";
import { conforms, createdBranch } from "../../lib/core/branch-names.mjs";
import { branchCheck } from "../../lib/guard/branch.mjs";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "branch-name-")));
after(() => rmSync(root, { recursive: true, force: true }));
const state = path.join(root, "state");
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
const repo = (name) => {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x");
  return dir;
};
const r = repo("r");
const check = (command, cwd = r) => branchCheck({ tool_name: "Bash", tool_input: { command }, cwd }, { stateDirPath: state });
const warns = (command, cwd) => check(command, cwd).rows.some((x) => x.event === "warn");

test("a non-conforming name is named with the helper, and nothing is decided", { tags: ["integration"] }, () => {
  const out = check("git switch -c my_branch");
  assert.equal(out.decision, null);
  assert.match(out.context, /`my_branch`.*worktree-new\.sh/s);
  assert.deepEqual(out.rows.map((x) => [x.event, x.rule]), [["warn", "branch-name"]]);
});

test("every creating form is seen", { tags: ["integration"] }, () => {
  for (const command of [
    "git checkout -b wip", "git checkout -B wip", "git checkout -bwip", "git switch -C wip", "git switch --create=wip",
    "git switch --force-create wip", "git worktree add -b wip ../w", "git worktree add ../w -B wip", "git worktree add ../w/scratch_1",
    "git branch wip", "git branch -f wip main", "git branch --track wip origin/main", "git branch -c wip", "git branch -C main wip",
    "git branch -m wip", "git branch -M old wip", `git -C ${r} branch wip`, `cd ${r} && git checkout -b wip`, "bash -c 'git branch wip'",
  ]) assert.ok(warns(command), command);
});

test("a call that creates no branch is not checked", { tags: ["integration"] }, () => {
  for (const command of [
    "git branch", "git branch -a", "git branch --contains HEAD", "git branch -d wip", "git branch -D wip", "git branch --list 'w*'",
    "git branch --set-upstream-to origin/x wip", "git switch wip", "git checkout wip", "git checkout -- wip", "git worktree add ../w main",
    "git worktree add --detach ../wip", "git worktree list", "git switch -h", "git switch -c \"$NAME\"", "git commit -m 'git branch wip'",
  ]) assert.ok(!warns(command), command);
});

test("a conforming name passes, with and without an issue number", { tags: ["integration"] }, () => {
  for (const name of ["fix/279-reset-day-refusal", "docs/premise-and-routing", "feat/1-a-b-c-d-e"]) assert.ok(!warns(`git switch -c ${name}`), name);
  for (const name of ["feature/x", "fix/Upper", "fix/a-b-c-d-e-f", "fix/", "fix/a_b", "fix/12-"]) assert.ok(warns(`git switch -c '${name}'`), name);
});

test("exception: main and master", { tags: ["integration"] }, () => assert.ok(!warns("git branch -m main") && !warns("git checkout -b master")));
test("exception: a harness agent worktree", { tags: ["integration"] }, () => assert.ok(!warns("git switch -c worktree-agent-a1b2")));
test("exception: an epic branch, with its issue number", { tags: ["integration"] }, () => assert.ok(!warns("git switch -c epic/12-big") && warns("git switch -c epic/big")));
test("exception: a dated gate branch", { tags: ["integration"] }, () => assert.ok(!warns("git switch -c gate/2030-01-02b") && warns("git switch -c gate/today")));

// the worktree helper's accepted names, copied: it is in another repository, so it is not run here
test("parity with the worktree helper's accepted names", { tags: ["integration"] }, () => {
  for (const name of ["gate/2030-01-02", "gate/2030-01-02a", "feat/x", "fix/279-reset-day-refusal", "perf/a-b", "refactor/3-a", "docs/a", "test/a", "chore/merge-batch-12", "epic/3-a"])
    assert.ok(conforms(name), name);
  assert.equal(conforms("epic/a"), false, "known difference: the helper takes an epic with no number, the rule does not");
});

test("an existing local or remote-tracking branch is not checked", { tags: ["integration"] }, () => {
  const e = repo("existing");
  git(e, "branch", "old_name");
  git(e, "update-ref", "refs/remotes/origin/their_name", "HEAD");
  assert.ok(!warns("git branch -f old_name", e));
  assert.ok(!warns("git worktree add ../their_name", e));
  assert.ok(warns("git branch new_name", e));
});

test(".branch-names adds a repo's own prefixes, and its first line is a reason, not a prefix", { tags: ["integration"] }, () => {
  const d = repo("declares");
  writeFileSync(path.join(d, ".branch-names"), "release trains use their own names\nrelease/\n\n# note\n");
  assert.ok(!warns("git switch -c release/2030", d));
  assert.ok(warns("git switch -c releases/2030", d));
  assert.ok(warns("git switch -c 'release trains use their own names'", d));
  assert.ok(warns("git switch -c release/2030", r), "only the repo that declares it");
});

test("the escape writes a row and adds nothing", { tags: ["integration"] }, () => {
  const out = check("git switch -c wip # branch-ok: a throwaway");
  assert.equal(out.context, undefined);
  assert.deepEqual(out.rows.map((x) => x.event), ["allow-escape"]);
});

test("outside a repository nothing is said", { tags: ["integration"] }, () => assert.ok(!warns("git switch -c wip", root)));

test("the hook adds context without a permission decision, for a lane too, and logs a row", { tags: ["integration"] }, async () => {
  const input = { tool_name: "Bash", tool_input: { command: "git switch -c wip" }, cwd: r, agent_id: "a1" };
  const written = [], rows = [];
  const j = await respond(input, { write: (s) => written.push(s), append: (x) => rows.push(x), stateDir: state, env: {} });
  assert.equal(j.deny, false);
  const out = JSON.parse(written.join("")).hookSpecificOutput;
  assert.equal(out.permissionDecision, undefined);
  assert.match(out.additionalContext, /`wip`/);
  assert.ok(rows.some((x) => x.event === "warn" && x.rule === "branch-name"));
  assert.ok(!JSON.stringify(rows).includes("wip"), "rows carry no command text");
  assert.equal((await judge({ ...input, tool_input: { command: "git status" } }, undefined, {}, state)).context, undefined);
});

test("createdBranch reports the -C directories", { tags: ["integration"] }, () => assert.deepEqual(createdBranch(["-C", "a", "switch", "-c", "x"]).dirs, ["a"]));
