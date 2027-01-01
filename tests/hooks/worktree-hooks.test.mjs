// WorktreeCreate and WorktreeRemove hooks (propagate#560), driven as the harness drives them: a payload on stdin, the path on stdout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { initUnderTmp } from "../helpers/tmp-git.mjs";
import { addArgv, branchDeleteArgv, createWorktree, lockArgv, lockReason, removeArgv, removeWorktree, unlockArgv, validName } from "../../lib/worktrees/harness.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CREATE = path.join(ROOT, "hooks", "worktree-create.mjs");
const REMOVE = path.join(ROOT, "hooks", "worktree-remove.mjs");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "worktree-hooks-")));
let n = 0;
const SID = "d652aba2-6fb7-4373-ab27-542f2c57ea68";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const GIT_ID = ["-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false"];
const commit = (cwd, msg) => execFileSync("git", ["-C", cwd, ...GIT_ID, "commit", "-q", "--allow-empty", "-m", msg], { stdio: "ignore" });

/** A temp repo on `main` with one commit, plus its own state dir and a PATH whose `npm` is a recording shim. */
function fixture({ lock = false, npmExit = 0 } = {}) {
  const dir = path.join(scratch, `t${n++}`);
  mkdirSync(dir, { recursive: true });
  const repo = path.join(dir, "repo");
  initUnderTmp(repo, { branch: "main" });
  writeFileSync(path.join(repo, "README.md"), "x\n");
  if (lock) {
    writeFileSync(path.join(repo, "package.json"), "{}\n");
    writeFileSync(path.join(repo, "package-lock.json"), "{}\n");
    writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
  }
  git(repo, "add", "-A");
  execFileSync("git", ["-C", repo, ...GIT_ID, "commit", "-q", "-m", "init"], { stdio: "ignore" });
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "npm.log");
  writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho "$PWD $@" >> "${log}"\nexit ${npmExit}\n`);
  chmodSync(path.join(bin, "npm"), 0o755);
  const state = path.join(dir, "state");
  const env = { ...hermeticEnv(), PATH: `${bin}:${process.env.PATH}`, PROPAGATE_STATE_DIR: state };
  const records = () => (existsSync(path.join(state, "worktrees.jsonl")) ? readFileSync(path.join(state, "worktrees.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { dir, repo, state, env, log, records };
}
const hook = (script, payload, env, cwd) => spawnSync("node", [script], { input: JSON.stringify(payload), encoding: "utf8", env, cwd });
const create = (f, name = "bold-oak-a3f2") => hook(CREATE, { session_id: SID, cwd: f.repo, hook_event_name: "WorktreeCreate", name }, f.env, f.repo);
const remove = (f, wt) => hook(REMOVE, { session_id: SID, cwd: f.repo, hook_event_name: "WorktreeRemove", worktree_path: wt }, f.env, f.repo);
const lastLine = (s) => s.split("\n").filter((l) => l.trim()).at(-1);
const lockedReason = (repo, wt) => {
  for (const block of git(repo, "worktree", "list", "--porcelain").split(/\n\n+/)) {
    if (block.split("\n")[0] === `worktree ${wt}`) return (block.match(/^locked ?(.*)$/m) ?? [])[1] ?? null;
  }
  return null;
};

test("create prints exactly the path last, and the worktree exists, locked, on its own branch, with a record", { tags: ["integration"] }, () => {
  const f = fixture();
  const r = create(f);
  assert.equal(r.status, 0, r.stderr);
  const wt = path.join(f.repo, ".claude", "worktrees", "bold-oak-a3f2");
  assert.equal(r.stdout, `${wt}\n`, "stdout carries only the path");
  assert.equal(lastLine(r.stdout), wt);
  assert.ok(existsSync(path.join(wt, "README.md")));
  assert.equal(git(wt, "symbolic-ref", "--short", "HEAD").trim(), "worktree-bold-oak-a3f2");
  const reason = lockedReason(f.repo, wt);
  assert.equal(reason, lockReason({ name: "bold-oak-a3f2", sessionId: SID, date: new Date().toISOString().slice(0, 10) }));
  assert.match(reason, /^active: harness worktree bold-oak-a3f2, session [0-9a-f-]+; unlock when merged; since \d{4}-\d{2}-\d{2}$/);
  const recs = f.records();
  assert.equal(recs.length, 1);
  assert.deepEqual(Object.keys(recs[0]).slice(0, 6), ["ts", "event", "path", "branch", "session_id", "name"]);
  assert.equal(recs[0].event, "created");
  assert.equal(recs[0].path, wt);
  assert.equal(recs[0].session_id, SID);
});

test("create clones node_modules copy-on-write, never as a symlink, then installs", { tags: ["integration"] }, () => {
  const f = fixture({ lock: true });
  mkdirSync(path.join(f.repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(path.join(f.repo, "node_modules", "dep", "index.js"), "1\n");
  const r = create(f);
  assert.equal(r.status, 0, r.stderr);
  const nm = path.join(f.repo, ".claude", "worktrees", "bold-oak-a3f2", "node_modules");
  if (process.platform === "darwin") {
    assert.ok(existsSync(path.join(nm, "dep", "index.js")), "the primary's node_modules was cloned");
    assert.equal(lstatSync(nm).isSymbolicLink(), false, "G11: never a symlink");
  }
  assert.match(readFileSync(f.log, "utf8"), /install --silent/);
});

test("create still prints the path, exit 0, when the clone and the install both fail", { tags: ["integration"], skip: process.platform === "win32" }, () => {
  const f = fixture({ lock: true, npmExit: 1 });
  const bad = path.join(f.repo, "node_modules", "dep");
  mkdirSync(bad, { recursive: true });
  writeFileSync(path.join(bad, "secret.js"), "1\n");
  chmodSync(bad, 0o000); // cp -R cannot read the directory: the clone step fails
  try {
    const r = create(f);
    assert.equal(r.status, 0, r.stderr);
    const wt = path.join(f.repo, ".claude", "worktrees", "bold-oak-a3f2");
    assert.equal(r.stdout, `${wt}\n`);
    assert.ok(existsSync(wt));
    assert.ok(lockedReason(f.repo, wt) !== null, "locked despite the failed extras");
    assert.match(r.stderr, /install failed/);
    const rec = f.records()[0];
    assert.equal(rec.event, "created");
    assert.ok(rec.warnings.some((w) => /npm install failed/.test(w)), JSON.stringify(rec));
  } finally {
    chmodSync(bad, 0o755);
  }
});

test("create still returns the path when the lock step throws (injected runner)", { tags: ["integration"] }, () => {
  const f = fixture();
  const real = (cmd, args, o = {}) => {
    const x = spawnSync(cmd, args, { cwd: o.cwd, encoding: "utf8" });
    return { status: x.status ?? 1, out: x.stdout ?? "", err: x.stderr ?? "" };
  };
  const run = (cmd, args, o) => (args.includes("lock") ? { status: 128, out: "", err: "boom" } : real(cmd, args, o));
  const r = createWorktree({ input: { name: "n1", session_id: SID, cwd: f.repo }, stateDir: f.state, run });
  assert.ok(existsSync(r.path));
  assert.ok(r.warnings.some((w) => /^lock: boom/.test(w)));
});

test("create fails with the reason, exit non-zero and no stdout, when git worktree add fails", { tags: ["integration"] }, () => {
  const f = fixture();
  assert.equal(create(f).status, 0);
  const again = create(f); // same name: the directory exists
  assert.notEqual(again.status, 0);
  assert.equal(again.stdout, "");
  assert.match(again.stderr, /already exists/);
  const bad = create(f, "../escape");
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /refusing worktree name/);
  assert.equal(validName("a/b"), false);
  assert.equal(validName("bold-oak-a3f2"), true);
});

test("remove deletes a clean worktree whose branch has nothing of its own, unlocks it, and drops its branch", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = lastLine(create(f).stdout);
  const r = remove(f, wt);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(wt), false);
  assert.equal(git(f.repo, "branch", "--list", "worktree-bold-oak-a3f2").trim(), "");
  assert.deepEqual(f.records().map((x) => x.event), ["created", "removed"]);
});

test("remove deletes a worktree whose commit is already on the default branch (by cherry)", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = lastLine(create(f).stdout);
  writeFileSync(path.join(wt, "feature.txt"), "f\n");
  git(wt, "add", "feature.txt");
  execFileSync("git", ["-C", wt, ...GIT_ID, "commit", "-q", "-m", "feature"], { stdio: "ignore" });
  git(f.repo, ...GIT_ID, "cherry-pick", "worktree-bold-oak-a3f2"); // lands the same patch on main, as a different commit
  const r = remove(f, wt);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(wt), false);
});

test("remove keeps a dirty worktree (tracked change and untracked file), unlocks it, and records why", { tags: ["integration"] }, () => {
  for (const dirty of ["tracked", "untracked"]) {
    const f = fixture();
    const wt = lastLine(create(f, `d-${dirty}`).stdout);
    if (dirty === "tracked") writeFileSync(path.join(wt, "README.md"), "changed\n");
    else writeFileSync(path.join(wt, "report.md"), "precious\n");
    const r = remove(f, wt);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /uncommitted changes/);
    assert.ok(existsSync(wt), `${dirty}: kept`);
    assert.equal(lockedReason(f.repo, wt), null, `${dirty}: unlocked for the cleaner`);
    const last = f.records().at(-1);
    assert.equal(last.event, "kept");
    assert.match(last.reason, /uncommitted/);
    assert.equal(last.unlocked, true);
  }
});

test("remove keeps a worktree with unpushed commits of its own, without --force", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = lastLine(create(f).stdout);
  writeFileSync(path.join(wt, "work.txt"), "w\n");
  git(wt, "add", "work.txt");
  execFileSync("git", ["-C", wt, ...GIT_ID, "commit", "-q", "-m", "work"], { stdio: "ignore" });
  const r = remove(f, wt);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /1 commit\(s\) not on main/);
  assert.ok(existsSync(wt));
  assert.equal(f.records().at(-1).event, "kept");
});

test("remove keeps a worktree that has a stash of its own", { tags: ["integration"] }, () => {
  const f = fixture();
  const wt = lastLine(create(f).stdout);
  writeFileSync(path.join(wt, "README.md"), "s\n");
  execFileSync("git", ["-C", wt, ...GIT_ID, "stash", "push", "-q"], { stdio: "ignore" });
  const r = remove(f, wt);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /stash entry on worktree-bold-oak-a3f2/);
  assert.ok(existsSync(wt));
});

test("remove refuses the main checkout and a path that is no worktree, and records each", { tags: ["integration"] }, () => {
  const f = fixture();
  const main = remove(f, f.repo);
  assert.notEqual(main.status, 0);
  assert.match(main.stderr, /main checkout/);
  assert.ok(existsSync(path.join(f.repo, "README.md")));
  const gone = remove(f, path.join(f.dir, "nowhere"));
  assert.equal(gone.status, 0, "an already-gone directory is a finished removal");
  assert.deepEqual(f.records().map((x) => x.event), ["kept", "removed"]);
});

test("--force never appears in any git argv the hooks build, over a full create and every remove outcome", { tags: ["integration"] }, () => {
  const sample = { repo: "/r", wt: "/r/.claude/worktrees/n", branch: "worktree-n", base: "origin/main", reason: "active: x" };
  const built = [
    addArgv({ ...sample, branchExists: true }), addArgv({ ...sample, branchExists: false }),
    lockArgv(sample), unlockArgv(sample), removeArgv(sample), branchDeleteArgv(sample),
  ];
  const banned = (a) => a === "--force" || a === "-f" || a === "-ff" || a === "-D" || /^--force/.test(a);
  for (const argv of built) assert.ok(!argv.some(banned), `builder produced a force flag: ${argv.join(" ")}`);

  // and over the real flows: record every argv that reaches the runner
  const seen = [];
  const run = (cmd, args, o = {}) => {
    seen.push([cmd, ...args]);
    const x = spawnSync(cmd, args, { cwd: o.cwd, encoding: "utf8" });
    return { status: x.status ?? 1, out: x.stdout ?? "", err: x.stderr ?? "" };
  };
  const f = fixture();
  const c = createWorktree({ input: { name: "flow-clean", session_id: SID, cwd: f.repo }, stateDir: f.state, run });
  removeWorktree({ input: { worktree_path: c.path, session_id: SID }, stateDir: f.state, run });
  const d = createWorktree({ input: { name: "flow-dirty", session_id: SID, cwd: f.repo }, stateDir: f.state, run });
  writeFileSync(path.join(d.path, "x.txt"), "x\n");
  removeWorktree({ input: { worktree_path: d.path, session_id: SID }, stateDir: f.state, run });
  assert.ok(seen.some((a) => a.includes("remove")), "the flow reached git worktree remove (the check is not blind)");
  assert.ok(seen.length > 10, `only ${seen.length} argvs recorded: the scan has gone blind`);
  for (const a of seen) assert.ok(!a.some(banned), `a force flag reached git: ${a.join(" ")}`);
});
