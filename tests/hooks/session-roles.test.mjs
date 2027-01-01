// session roles in the hooks (propagate#530): the SessionStart routing line, the stale-checkout line, the session title and
// the create-guard warning. Real hook processes against temp state dirs; roles are made HELD with the test process's own pid
// and a socket file in a temp dir (the hook sees that pid alive), VACANT by pointing at a socket that does not exist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { decide, roleWarning } from "../../hooks/create-guard.mjs";
import { isHeldCopy, readRolesCopy, roleLines, run as runHook, staleLines } from "../../hooks/session-guide.mjs";
import { folderLabel, titleFor } from "../../hooks/session-title.mjs";
import { isHeld, readRoles } from "../../lib/sessions/roles-read.mjs";
import { assertUnderTmp } from "../helpers/tmp-git.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "session-guide.mjs");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "roles-hook-")));
let n = 0;
const fresh = () => {
  const d = path.join(scratch, `t${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const ME = "11111111-aaaa-4aaa-8aaa-111111111111";
const OTHER = "22222222-bbbb-4bbb-8bbb-222222222222";

/** A state dir whose roles.json holds one coordinator claim; `held` decides whether its socket exists. */
function stateWith({ held, holder = OTHER, scope = ["propagate", "hub"], name = "alpha" }) {
  const state = fresh();
  const sock = path.join(fresh(), "x.sock");
  if (held) writeFileSync(sock, "");
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  writeFileSync(path.join(state, "sessions", "roles.json"), JSON.stringify({ schema_version: 1, claims: [{ role: "coordinator", scope, sessionId: holder, name, pid: process.pid, socket: sock, claimedAt: "2026-12-01T00:00:00Z" }] }));
  return state;
}
const startHook = (state, payload, env = {}) =>
  spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, PROPAGATE_HUB_ROOT: "", PROPAGATE_DAY_CLOSE_AUTO: "0", ...env } });
const ctxOf = (r) => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;

// ── parity: the hook's copy answers exactly what the library answers ───────────────────────────────────

test("parity: isHeldCopy and isHeld agree on every combination of pid, socket and holder", { tags: ["integration"] }, () => {
  let cases = 0;
  for (const sessionId of [ME, null])
    for (const pid of [101, null])
      for (const socket of ["/s/x.sock", null, ""])
        for (const alive of [true, false])
          for (const exists of [true, false]) {
            const claim = { sessionId, pid, socket };
            const io = { alive: () => alive, exists: () => exists };
            assert.equal(isHeldCopy(claim, io), isHeld(claim, io), JSON.stringify({ claim, alive, exists }));
            cases++;
          }
  assert.ok(cases >= 48, `only ${cases} combinations: the matrix has gone blind`);
});

test("parity: readRolesCopy and readRoles agree on absent, valid and malformed files", { tags: ["integration"] }, () => {
  const absent = fresh();
  assert.equal(readRolesCopy(absent), null);
  assert.equal(readRoles(absent), null);
  const ok = stateWith({ held: true });
  assert.deepEqual(readRolesCopy(ok), readRoles(ok));
  for (const body of ["{", "{}", "[]", '{"claims":"x"}']) {
    const bad = fresh();
    mkdirSync(path.join(bad, "sessions"), { recursive: true });
    writeFileSync(path.join(bad, "sessions", "roles.json"), body);
    assert.throws(() => readRoles(bad), undefined, `lib accepts ${body}`);
    assert.throws(() => readRolesCopy(bad), undefined, `hook copy accepts ${body}`);
  }
});

// ── the routing line ────────────────────────────────────────────────────────────────────────────────────

test("a HELD coordinator: a peer session is told who it is and to SendMessage, not to file on the repo", { tags: ["integration"] }, () => {
  const r = startHook(stateWith({ held: true }), { session_id: ME, cwd: fresh(), source: "startup" });
  assert.equal(r.status, 0);
  assert.match(ctxOf(r), /^Coordinator for propagate \+ hub: alpha \(live\)\. Send propagate or hub findings to it with SendMessage \(MSG <id> … EOM, rule:session-handshake\); do not file on propagate or hub yourself\.$/m);
});

test("a VACANT coordinator (its socket is gone): the line says file on the hub board", { tags: ["integration"] }, () => {
  const r = startHook(stateWith({ held: false }), { session_id: ME, cwd: fresh(), source: "startup" });
  assert.match(ctxOf(r), /^No live coordinator for propagate \+ hub: file on the hub board\.$/m);
  assert.doesNotMatch(ctxOf(r), /Coordinator for propagate/);
});

test("the coordinator itself is told so, and not told to message itself", { tags: ["integration"] }, () => {
  const r = startHook(stateWith({ held: true, holder: ME }), { session_id: ME, cwd: fresh(), source: "startup" });
  assert.match(ctxOf(r), /^You are the coordinator for propagate \+ hub\.$/m);
  assert.doesNotMatch(ctxOf(r), /Send propagate/);
});

test("the line repeats on every SessionStart source, a compaction included", { tags: ["integration"] }, () => {
  const state = stateWith({ held: true });
  const sources = ["startup", "resume", "clear", "compact"];
  for (const source of sources) assert.match(ctxOf(startHook(state, { session_id: ME, cwd: fresh(), source })), /Coordinator for propagate \+ hub: alpha \(live\)/, source);
  assert.equal(sources.length, 4);
});

test("no roles.json prints no routing line; an unreadable one says so instead of staying silent", { tags: ["integration"] }, () => {
  const none = fresh();
  assert.doesNotMatch(ctxOf(startHook(none, { session_id: ME, cwd: fresh() })), /oordinator/);
  const bad = fresh();
  mkdirSync(path.join(bad, "sessions"), { recursive: true });
  writeFileSync(path.join(bad, "sessions", "roles.json"), "{");
  assert.match(ctxOf(startHook(bad, { session_id: ME, cwd: fresh() })), /roles unreadable/);
});

test("the role line survives the 2,000 character cap (it is reserved with the glance line)", { tags: ["integration"] }, () => {
  const state = stateWith({ held: true });
  const text = runHook({ session_id: ME, cwd: fresh() }, state, { dayLine: null });
  assert.match(text, /Coordinator for propagate/);
});

test("the claim's holder is not trusted by name: a claim whose pid is dead reads vacant", { tags: ["integration"] }, () => {
  const state = stateWith({ held: true });
  assert.match(roleLines(state, ME, { alive: () => false }), /No live coordinator/);
  assert.match(roleLines(state, ME, { alive: () => true }), /Coordinator for propagate \+ hub: alpha \(live\)/);
});

// ── the stale-checkout line ─────────────────────────────────────────────────────────────────────────────

const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A bare origin, a seed pushed to it, a clone `Acme` (the workspace), and a second clone that can push ahead of it. */
function repos() {
  const root = fresh();
  const origin = path.join(root, "origin.git");
  git(root, "init", "--bare", "-b", "main", assertUnderTmp(origin));
  const seed = path.join(root, "seed");
  git(root, "clone", origin, seed);
  writeFileSync(path.join(seed, ".propagates.yml"), "workspace: true\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "seed");
  git(seed, "push", "origin", "HEAD:main");
  const ws = path.join(root, "Acme");
  git(root, "clone", origin, ws);
  const ahead = (k) => {
    for (let i = 0; i < k; i++) {
      writeFileSync(path.join(seed, `f${i}-${Date.now()}.txt`), String(i));
      git(seed, "add", ".");
      git(seed, "commit", "-m", `c${i}`);
    }
    git(seed, "push", "origin", "HEAD:main");
  };
  return { root, ws, ahead, origin };
}

test("stale line: N commits behind the LAST-FETCHED origin prints one line; 0 behind prints none", { tags: ["integration"] }, () => {
  const { ws, ahead } = repos();
  const f = { workspaceRoot: ws, hub: null };
  assert.deepEqual(staleLines(f), [], "up to date");
  ahead(3);
  assert.deepEqual(staleLines(f), [], "origin moved but nothing was fetched: refs only, so still 0 behind (the hook never fetches)");
  git(ws, "fetch", "origin");
  const [line] = staleLines(f);
  assert.equal(line, "Acme checkout is 3 commits behind origin: read records from origin (git show origin/main:<path>) or pull (hub GOTCHAS G9)");
});

test("stale line: no remote, no .git and a failing git each print nothing", { tags: ["integration"] }, () => {
  const lone = fresh();
  git(lone, "init", "-b", "main");
  assert.deepEqual(staleLines({ workspaceRoot: lone, hub: null }), [], "a repo with no remote");
  assert.deepEqual(staleLines({ workspaceRoot: fresh(), hub: null }), [], "no .git: git is not even run");
  let calls = 0;
  assert.deepEqual(staleLines({ workspaceRoot: lone, hub: null }, { git: () => { calls++; return null; } }), []);
  assert.equal(calls, 2, "origin/HEAD, then the origin/main fallback, then nothing");
});

test("stale line: each git call carries a 500 ms timeout", { tags: ["integration"] }, async () => {
  const { GIT_TIMEOUT_MS } = await import("../../hooks/session-guide.mjs");
  assert.equal(GIT_TIMEOUT_MS, 500);
});

test("stale line: the real hook prints it for a placed session, between the session line and the glance line", { tags: ["integration"] }, () => {
  const { ws, ahead } = repos();
  const state = fresh();
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  writeFileSync(path.join(state, "sessions", "checkouts.json"), JSON.stringify({ generatedAt: "2026-12-01T00:00:00Z", checkouts: [{ path: ws, repo: "acme-org/web" }] }));
  ahead(2);
  git(ws, "fetch", "origin");
  const r = startHook(state, { session_id: ME, cwd: ws, source: "startup" });
  const lines = ctxOf(r).split("\n");
  assert.match(lines[0], /^Session: /);
  assert.match(lines.find((l) => /commits behind origin/.test(l)), /^Acme checkout is 2 commits behind origin: read records from origin/);
  assert.match(lines.at(-1), /^(glance|Glance)/, "the glance line stays last");
});

// ── the session title ───────────────────────────────────────────────────────────────────────────────────

const ASSOC = JSON.stringify({ ts: "2026-12-01T10:00:00.000Z", event: "associate", rowKey: `session:${ME}`, goal: null, item: "o/r#5", source: "derived", row: { sessionId: ME } }) + "\n";
const prompt = (title, extra = {}) => ({ session_id: ME, hook_event_name: "UserPromptSubmit", session_title: title, cwd: "/w/acme/web", ...extra });
const heldRoles = (holder = ME) => ({ claims: [{ role: "coordinator", scope: ["propagate"], sessionId: holder, pid: 101, socket: "/s/101.sock" }] });
const LIVE = { alive: () => true, exists: () => true };

test("title: `<folder> · <item>` by default, `<role> · <item>` when the session holds a role live", { tags: ["integration"] }, () => {
  assert.equal(titleFor(prompt(""), ASSOC), "web · o/r#5");
  assert.equal(titleFor(prompt(""), ASSOC, { roles: heldRoles(), io: LIVE }), "coordinator · o/r#5");
  assert.equal(titleFor(prompt(""), ASSOC, { roles: heldRoles(), io: { alive: () => false, exists: () => true } }), "web · o/r#5", "a dead holder falls back to the folder");
  assert.equal(titleFor(prompt(""), ASSOC, { roles: heldRoles(OTHER), io: LIVE }), "web · o/r#5", "someone else's role is not mine");
});

test("title: a /rename name is kept after the prefix, an older prefix (item-only, or another label) is replaced, a current one is left alone", { tags: ["integration"] }, () => {
  assert.equal(titleFor(prompt("fix login"), ASSOC), "web · o/r#5 · fix login");
  assert.equal(titleFor(prompt("o/r#5 · fix login"), ASSOC), "web · o/r#5 · fix login", "#442's item-only prefix is superseded");
  assert.equal(titleFor(prompt("web · o/r#4 · fix login"), ASSOC), "web · o/r#5 · fix login");
  assert.equal(titleFor(prompt("web · o/r#5 · fix login"), ASSOC), null);
  assert.equal(titleFor(prompt("web · o/r#5"), ASSOC), null);
  assert.equal(titleFor(prompt("web · o/r#5 · fix login"), ASSOC, { roles: heldRoles(), io: LIVE }), "coordinator · o/r#5 · fix login", "claiming a role changes the label");
});

test("title: folderLabel names the project for a plain cwd and the repo for a lane's worktree", { tags: ["integration"] }, () => {
  assert.equal(folderLabel("/w/acme/web"), "web");
  assert.equal(folderLabel("/w/acme/web/.claude/worktrees/feat-1-x"), "web", "the repo the worktree belongs to, not the throwaway branch directory");
  assert.equal(folderLabel(""), "");
});

// ── the create-guard warning ────────────────────────────────────────────────────────────────────────────

const CREATE = "gh issue create -R acme/propagate --title t --body x";
const bash = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command }, cwd: "/fake/cwd", session_id: ME, ...extra });
const api = (boards = []) => ({ linkedBoards: () => ({ boards }), repoFromCwd: () => "acme/propagate", readFile: () => "" });
const rolesIn = (spec) => stateWith(spec);

test("create-guard: a non-coordinator filing on propagate is warned and told whom to message", { tags: ["integration"] }, () => {
  const d = decide(bash(CREATE), { api: api(), stateDirPath: rolesIn({ held: true }), roleIo: LIVE });
  assert.equal(d.deny, false, "warn only");
  assert.match(d.warn, /this session is not the coordinator for propagate \+ hub; alpha is \(live\)\. Send the finding to it with SendMessage/);
});

test("create-guard: silent in the coordinator itself", { tags: ["integration"] }, () => {
  const d = decide(bash(CREATE), { api: api(), stateDirPath: rolesIn({ held: true, holder: ME }), roleIo: LIVE });
  assert.equal(d.warn, undefined);
  assert.equal(d.deny, false);
});

test("create-guard: with the role vacant the warning is the vacant line; a dead holder counts as vacant", { tags: ["integration"] }, () => {
  const d = decide(bash(CREATE), { api: api(), stateDirPath: rolesIn({ held: false }), roleIo: { alive: () => true } });
  assert.match(d.warn, /^No live coordinator for propagate \+ hub: file on the hub board/);
  const dead = decide(bash(CREATE), { api: api(), stateDirPath: rolesIn({ held: true }), roleIo: { alive: () => false, exists: () => true } });
  assert.match(dead.warn, /^No live coordinator/);
});

test("create-guard: another repo, no roles file and a non-create command are not warned about", { tags: ["integration"] }, () => {
  const state = rolesIn({ held: true });
  assert.equal(decide(bash("gh issue create -R acme/other --title t --body x"), { api: api(), stateDirPath: state, roleIo: LIVE }).warn, undefined);
  assert.equal(decide(bash(CREATE), { api: api(), stateDirPath: fresh(), roleIo: LIVE }).warn, undefined);
  assert.equal(decide(bash("gh issue list -R acme/propagate"), { api: api(), stateDirPath: state, roleIo: LIVE }).warn, undefined);
});

test("create-guard: the board-field deny still wins, and carries the role warning with it", { tags: ["integration"] }, () => {
  const d = decide(bash(CREATE), { api: api([{ number: 901, title: "b", owner: "acme" }]), stateDirPath: rolesIn({ held: true }), roleIo: LIVE });
  assert.equal(d.deny, true);
  assert.match(d.reason, /Also: this session is not the coordinator/);
});

test("create-guard: a `# fields-ok` escape skips the board-field check only; the coordinator warning still fires", { tags: ["integration"] }, () => {
  // Literal command, never built through a helper: the escape is the input under test.
  const d = decide(bash(`${CREATE} # fields-ok: tracked elsewhere`), { api: api([{ number: 901, title: "b", owner: "acme" }]), stateDirPath: rolesIn({ held: true }), roleIo: LIVE });
  assert.equal(d.deny, false, "the escape still skips the board-field deny");
  assert.match(d.warn ?? "", /this session is not the coordinator for propagate \+ hub/, "the escape must not silence the role warning");
});

test("create-guard: roleWarning ignores a repo that is not named propagate", { tags: ["integration"] }, () => {
  const roles = readRoles(rolesIn({ held: true }));
  assert.equal(roleWarning("acme/propagate-docs", ME, roles, LIVE), null);
  assert.ok(roleWarning("acme/propagate", ME, roles, LIVE));
});
