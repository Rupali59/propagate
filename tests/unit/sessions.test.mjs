/**
 * sessions.test.mjs — `propagate sessions`, `sessions show`, `sessions assoc` (the read half of propagate#272).
 *
 * NO TEST MAY LAUNCH A REAL CLAUDE SESSION (`claude --bg --help` starts one, measured 2026-11-14). Every call goes
 * through PROPAGATE_CLAUDE_BIN to a stub: a node script that prints a fixture and records its argv.
 * Fixtures use fake paths (/w/acme/repo-a) and fake ids; the public repo carries no account, client or personal path.
 */
// @size small — in-process, stub binary, temp state dir
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sessionsCmd } from "../../cli/sessions.mjs";
import { append, assocPath, fold } from "../../lib/sessions/assoc.mjs";
import { ACT_CODES, CODES, fail } from "../../lib/sessions/errors.mjs";
import { checkShape, readLive, rowKeyOf } from "../../lib/sessions/live.mjs";
import { buildCheckouts, folderOf } from "../../lib/sessions/resolve.mjs";
import { buildView, renderView } from "../../lib/sessions/view.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(ROOT, "cli.mjs");
const NOW = Date.parse("2026-11-14T12:00:00Z");

/** The claude stub: prints `fixture` (or `raw`), exits `code`, sleeps `sleepMs`, and appends its argv to argv.log. */
function makeStub(dir, cfg) {
  const bin = path.join(dir, "claude-stub.mjs");
  writeFileSync(path.join(dir, "stub.json"), JSON.stringify(cfg));
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
appendFileSync(join(here, "argv.log"), JSON.stringify(process.argv.slice(2)) + "\\n");
const cfg = JSON.parse(readFileSync(join(here, "stub.json"), "utf8"));
if (cfg.sleepMs) await new Promise((r) => setTimeout(r, cfg.sleepMs));
if (cfg.stderr) process.stderr.write(cfg.stderr);
process.stdout.write(cfg.raw ?? JSON.stringify(cfg.fixture ?? []));
process.exit(cfg.code ?? 0);
`,
  );
  chmodSync(bin, 0o755);
  return { bin, argv: () => { try { return readFileSync(path.join(dir, "argv.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } } };
}

/** 5 interactive + 1 background, one sessionId on both an interactive and the background row: 5 sessions (#318). */
const SHARED = "aaaaaaaa-1111-4111-8111-111111111111";
const FIXTURE = [
  { id: "aaaaaaaa", cwd: "/w/acme/repo-a", kind: "background", startedAt: NOW - 3 * 86400000, sessionId: SHARED, name: "bg-lane", state: "blocked" },
  { pid: 101, cwd: "/w/acme/repo-a", kind: "interactive", startedAt: NOW - 3600000, sessionId: SHARED, name: "repo-a-work", status: "busy" },
  { pid: 102, cwd: "/w/acme", kind: "interactive", startedAt: NOW - 7200000, sessionId: "bbbbbbbb-2222-4222-8222-222222222222", name: "acme-root", status: "waiting", waitingFor: "permission prompt" },
  { pid: 103, cwd: "/w/acme/repo-b", kind: "interactive", startedAt: NOW - 600000, sessionId: "cccccccc-3333-4333-8333-333333333333", name: "same-name", status: "idle" },
  { pid: 104, cwd: "/x/outside", kind: "interactive", startedAt: NOW - 60000, sessionId: "dddddddd-4444-4444-8444-444444444444", name: "same-name", status: "idle" },
  { pid: 105, cwd: "/hub", kind: "interactive", startedAt: NOW - 300000, sessionId: "eeeeeeee-5555-4555-8555-555555555555", name: "hub-session", status: "busy" },
];

const CTX = {
  workspaces: [{ name: "acme", root: "/w/acme" }, { name: "globex", root: "/w/globex" }],
  checkouts: [
    { path: "/w/acme/repo-a", repo: "o/repo-a" },
    { path: "/w/acme/repo-b", repo: "o/repo-b" },
    { path: "/w/globex", repo: "o/globex" },
    { path: "/hub", repo: "o/hub" },
  ],
  hubRoot: "/hub",
  warnings: [],
};

const scratch = mkdtempSync(path.join(tmpdir(), "sessions-test-"));
let n = 0;
const fresh = () => {
  const dir = path.join(scratch, `t${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const emitted = new Set(); // every failure code a test below actually saw, asserted against CODES at the end
const noNext = [];

/** Run sessionsCmd with captured output and the stub as the claude binary. */
async function run(argv, { cfg = { fixture: FIXTURE }, state = fresh(), snapshot, ctx = CTX, roleIo } = {}) {
  const stubDir = fresh();
  const stub = makeStub(stubDir, cfg);
  const prev = process.env.PROPAGATE_CLAUDE_BIN;
  process.env.PROPAGATE_CLAUDE_BIN = stub.bin;
  const out = [];
  const err = [];
  try {
    const code = await sessionsCmd(argv, { io: { log: (s) => out.push(s), error: (s) => err.push(s) }, ctx, stateDirPath: state, now: () => NOW, snapshot, roleIo });
    const text = out.join("\n");
    let json = null;
    if (argv.includes("--json")) json = JSON.parse(text);
    if (json && json.ok === false) {
      emitted.add(json.code);
      if (!json.next) noNext.push(json.code);
    }
    for (const l of err) {
      const m = /^(SESSION_[A-Z_]+): .* Next: (.+)$/.exec(l);
      if (m) emitted.add(m[1]);
    }
    return { code, out, err, text, json, argv: stub.argv(), state };
  } finally {
    if (prev === undefined) delete process.env.PROPAGATE_CLAUDE_BIN;
    else process.env.PROPAGATE_CLAUDE_BIN = prev;
  }
}

after(() => {
  // every code in the contract was emitted by some test below
  // the act half's codes (ACT_CODES) are reached by sessions-act.test.mjs, which checks them the same way
  const missing = Object.keys(CODES).filter((c) => !Object.hasOwn(ACT_CODES, c) && !emitted.has(c));
  assert.deepEqual(missing, [], `codes no test reached: ${missing.join(", ")}`);
});

// ── the reader ─────────────────────────────────────────────────────────────

test("the reader keeps a duplicated sessionId as two rows: 6 rows, never 5", { tags: ["integration"] }, () => {
  const stub = makeStub(fresh(), { fixture: FIXTURE });
  process.env.PROPAGATE_CLAUDE_BIN = stub.bin;
  try {
    const r = readLive({ now: () => NOW });
    assert.equal(r.ok, true);
    assert.equal(r.rows.length, 6, "6 sessions in, 6 rows out");
    assert.equal(new Set(r.rows.map((x) => x.key)).size, 6, "every row key is distinct");
    assert.equal(r.rows.filter((x) => x.sessionId === SHARED).length, 2, "the shared sessionId is on two rows");
    assert.deepEqual(stub.argv(), [["agents", "--json"]], "the reader's only call is `agents --json`");
    const bg = r.rows.find((x) => x.kind === "background");
    const ia = r.rows.find((x) => x.pid === 101);
    assert.equal(bg.state, "blocked", "background rows carry `state`");
    assert.equal(ia.state, "busy", "interactive rows carry `status`");
    assert.equal(bg.key, `background:aaaaaaaa:`);
    assert.equal(ia.key, `interactive:${SHARED}:101`);
  } finally {
    delete process.env.PROPAGATE_CLAUDE_BIN;
  }
});

test("rowKeyOf is (kind, id || sessionId, pid), and sessionId alone is not a key", { tags: ["integration"] }, () => {
  assert.equal(rowKeyOf({ kind: "interactive", id: "", sessionId: "s", pid: 7 }), "interactive:s:7");
  assert.notEqual(rowKeyOf({ kind: "background", id: "x", sessionId: "s" }), rowKeyOf({ kind: "interactive", sessionId: "s", pid: 1 }));
});

// failure table: each way the reader can fail -> a typed code and exit 2, never an empty list
const FAILURES = [
  { name: "non-zero exit", cfg: { code: 3, stderr: "boom\n", raw: "" }, code: "SESSION_READER_FAILED", what: /exit 3: boom/ },
  { name: "timeout", cfg: { sleepMs: 3000, fixture: FIXTURE }, code: "SESSION_READER_FAILED", what: /timed out/, timeoutMs: 300 },
  { name: "bad JSON", cfg: { raw: "not json" }, code: "SESSION_READER_FAILED", what: /not JSON/ },
  { name: "an object instead of an array", cfg: { raw: '{"sessions":[]}' }, code: "SESSION_SHAPE_UNKNOWN", what: /expected an array/ },
  { name: "a row with no cwd", cfg: { fixture: [{ kind: "interactive", sessionId: "s" }] }, code: "SESSION_SHAPE_UNKNOWN", what: /no string `cwd` \(keys: kind,sessionId\)/ },
  { name: "a row that is not an object", cfg: { fixture: ["x"] }, code: "SESSION_SHAPE_UNKNOWN", what: /row 0 is not an object/ },
  { name: "renamed keys", cfg: { fixture: [{ dir: "/w", type: "interactive", id: "s" }] }, code: "SESSION_SHAPE_UNKNOWN", what: /no string `cwd`/ },
];
for (const f of FAILURES) {
  test(`reader failure, ${f.name}: exit 2 with ${f.code}, text and --json`, async () => {
    if (f.timeoutMs) process.env.PROPAGATE_CLAUDE_TIMEOUT_MS = String(f.timeoutMs);
    try {
      const t = await run([], { cfg: f.cfg });
      assert.equal(t.code, 2);
      assert.equal(t.out.length, 0, "stdout carries no table, no `0 live sessions`");
      assert.match(t.err[0], new RegExp(`^${f.code}: .*${f.what.source}.* Next: \\S`));
      const j = await run(["--json"], { cfg: f.cfg });
      assert.equal(j.code, 2);
      assert.equal(j.json.ok, false);
      assert.equal(j.json.code, f.code);
      assert.match(j.json.what, f.what);
      assert.ok(j.json.next.length > 0);
      assert.deepEqual(j.json.side_effects, []);
    } finally {
      delete process.env.PROPAGATE_CLAUDE_TIMEOUT_MS;
    }
  });
}

test("a missing claude binary is SESSION_READER_FAILED, through the real CLI process, exit 2", { tags: ["integration"] }, () => {
  const r = spawnSync(process.execPath, [CLI, "sessions"], {
    encoding: "utf8",
    env: { ...hermeticEnv(), PROPAGATE_CLAUDE_BIN: path.join(scratch, "does-not-exist"), PROPAGATE_STATE_DIR: fresh() },
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^SESSION_READER_FAILED: could not read claude agents \(.*ENOENT.*\)\. Next: /m);
  assert.equal(r.stdout, "");
  emitted.add("SESSION_READER_FAILED");
});

test("`sessions role` is a registered command: the real CLI process accepts --scope, --release and --apply (propagate#530)", { tags: ["integration"] }, () => {
  // The first smoke of #530 found `unknown flag --scope`: lib/core/commands.mjs declares every command's flags, and an
  // in-process test of sessionsCmd never goes through it. This one spawns the real process.
  const stub = makeStub(fresh(), { fixture: [] });
  const env = { ...hermeticEnv(), PROPAGATE_CLAUDE_BIN: stub.bin, PROPAGATE_STATE_DIR: fresh() };
  for (const args of [["--scope", "propagate,hub"], ["--release"], ["--scope", "x", "--apply", "--json"]]) {
    const r = spawnSync(process.execPath, [CLI, "sessions", "role", "pid:1", "coordinator", ...args], { encoding: "utf8", env });
    assert.doesNotMatch(r.stderr, /unknown flag/, `${args.join(" ")}: ${r.stderr}`);
    assert.equal(r.status, 1, `no such session, a refusal and not a usage error: ${r.stderr}${r.stdout}`);
  }
});

test("an empty array is a valid read: `0 live sessions (claude agents read <ts>)`, exit 0", { tags: ["integration"] }, async () => {
  const t = await run([], { cfg: { fixture: [] } });
  assert.equal(t.code, 0);
  assert.equal(t.out[0], `0 live sessions (claude agents read ${new Date(NOW).toISOString()})`);
});

test("checkShape accepts the measured keys and rejects each missing required key", { tags: ["integration"] }, () => {
  assert.equal(checkShape(FIXTURE).ok, true);
  for (const k of ["cwd", "kind", "sessionId"]) {
    const row = { ...FIXTURE[1] };
    delete row[k];
    assert.equal(checkShape([row]).ok, false, `a row with no ${k}`);
  }
});

// ── resolution ─────────────────────────────────────────────────────────────

test("a cwd at a workspace root covers every repo at or below it; inside a repo, that repo only", { tags: ["integration"] }, () => {
  assert.deepEqual(folderOf("/w/acme", CTX), { workspace: "acme", project: "(workspace root)", repos: ["o/repo-a", "o/repo-b"], workspaceRoot: "/w/acme", cwd: "/w/acme" });
  const inRepo = folderOf("/w/acme/repo-a", CTX);
  assert.equal(inRepo.project, "repo-a");
  assert.deepEqual(inRepo.repos, ["o/repo-a"]);
  const deeper = folderOf("/w/acme/repo-a/src/deep", CTX);
  assert.deepEqual(deeper.repos, ["o/repo-a"], "a subdirectory of a checkout is that repo");
});

test("an unplaced cwd, and the hub root as `hub (all)`", { tags: ["integration"] }, () => {
  assert.deepEqual(folderOf("/x/outside", CTX), { unplaced: true });
  const hub = folderOf("/hub", CTX);
  assert.equal(hub.all, true);
  assert.deepEqual(hub.repos, [], "the hub never lists its repos");
});

test("the hub's own repo is not listed for a workspace root that sits below it", { tags: ["integration"] }, () => {
  const ctx = { ...CTX, workspaces: [{ name: "acme", root: "/hub/acme" }], checkouts: [{ path: "/hub", repo: "o/hub" }, { path: "/hub/acme/repo-a", repo: "o/repo-a" }] };
  assert.deepEqual(folderOf("/hub/acme", ctx).repos, ["o/repo-a"]);
});

test("buildCheckouts maps real git checkouts to their origin, skipping dot-directories", { tags: ["integration"] }, () => {
  const ws = path.join(fresh(), "acme");
  mkdirSync(path.join(ws, "repo-a", ".git"), { recursive: true });
  mkdirSync(path.join(ws, ".claude", "worktrees", "wt", ".git"), { recursive: true });
  const git = (dir, ...a) => assert.equal(spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" }).status, 0);
  git(path.join(ws, "repo-a"), "init", "-q");
  git(path.join(ws, "repo-a"), "remote", "add", "origin", "https://github.com/o/repo-a.git");
  const m = buildCheckouts({ workspaces: [{ name: "acme", root: ws }], now: NOW });
  assert.deepEqual(m.checkouts, [{ path: path.join(ws, "repo-a"), repo: "o/repo-a" }]);
});

// ── the table ──────────────────────────────────────────────────────────────

test("sessions: one row per session id (5), grouped by workspace, the unassociated hint closes the table", { tags: ["integration"] }, async () => {
  const t = await run([]);
  assert.equal(t.code, 0);
  const text = t.out.join("\n");
  assert.match(text, /^acme$/m);
  assert.match(text, /^unplaced$/m);
  assert.match(text, /^hub$/m);
  assert.match(text, /project\s+role\s+goal\s+item\s+state\s+since\s+started\s+last active\s+stalled\?\s+id\s+name/);
  assert.equal((text.match(/unassociated/g) ?? []).length, 5, "5 unassociated rows; the hint says `assoc:`, not `unassociated`");
  assert.equal(t.out.at(-1), "assoc: propagate sessions assoc <id> --from owner/repo#n");
  assert.match(text, /hub \(all\)/);
  assert.match(text, /\(workspace root\)\s+-\s+-\s+unassociated\s+waiting\s+2h/);
});

test("sessions --json carries the same data and the counts: live, unassociated, unplaced, unknown, ended", { tags: ["integration"] }, async () => {
  const t = await run(["--json"]);
  assert.equal(t.json.ok, true);
  assert.equal(t.json.sessions.length, 5);
  assert.deepEqual(t.json.counts, { live: 5, unassociated: 5, unplaced: 1, unknown: 0, stalled: 0, ended: 0 });
});

test("an associated session shows its goal and item, and the hint disappears when none is unassociated", { tags: ["integration"] }, async () => {
  const state = fresh();
  const rows = FIXTURE.map((r) => ({ ...r }));
  const view = buildView({ rows: (await (async () => { const s = makeStub(fresh(), { fixture: rows }); process.env.PROPAGATE_CLAUDE_BIN = s.bin; try { return readLive({ now: () => NOW }).rows; } finally { delete process.env.PROPAGATE_CLAUDE_BIN; } })()), readAt: "t" }, { byKey: new Map(), corrupt: 0 }, CTX);
  for (const s of view.sessions) await append({ event: "associate", rowKey: s.key, goal: "G3", item: "o/repo-a#9", row: { name: s.name } }, { stateDirPath: state, now: () => NOW });
  const t = await run([], { state });
  assert.equal(t.code, 0);
  assert.ok(!t.out.join("\n").includes("assoc: propagate"), "no hint: nothing is unassociated");
  assert.match(t.out.join("\n"), /repo-a\s+-\s+G3\s+o\/repo-a#9\s+busy/);
});

test("an association whose session is absent from claude agents reads `ended (not in claude agents)`, never dropped", { tags: ["integration"] }, async () => {
  const state = fresh();
  await append({ event: "associate", rowKey: "interactive:gone:999", goal: "G3", item: "o/repo-a#5", project: "repo-a", row: { kind: "interactive", sessionId: "gone", pid: 999, name: "old-lane" } }, { stateDirPath: state, now: () => NOW });
  const t = await run([], { state });
  assert.match(t.out.join("\n"), /ended \(not in claude agents\)/);
  assert.match(t.out.join("\n"), /old-lane/);
  const j = await run(["--json"], { state });
  assert.equal(j.json.counts.ended, 1);
  assert.equal(j.json.ended[0].state, "ended (not in claude agents)");
});

test("renderView caps the ended list in text and says how to see the rest", { tags: ["integration"] }, () => {
  const ended = Array.from({ length: 12 }, (_, i) => ({ rowKey: `k${i}`, state: "ended (not in claude agents)", association: { ts: `2026-11-${10 + (i % 5)}`, goal: "G3", item: `o/r#${i}`, row: { name: `n${i}` } }, last: {} }));
  const lines = renderView({ readAt: "t", sessions: [], ended, counts: { unassociated: 0 }, corrupt: 0 }, { now: NOW });
  assert.ok(lines.includes("  +2 older ended: propagate sessions --json"));
});

// ── show ───────────────────────────────────────────────────────────────────

test("show: an unknown id refuses SESSION_NOT_FOUND with a next command", { tags: ["integration"] }, async () => {
  const t = await run(["show", "nope"]);
  assert.equal(t.code, 1);
  assert.match(t.err[0], /^SESSION_NOT_FOUND: no session matches "nope" \(5 live\)\. Next: propagate sessions$/);
});

test("show: the select tiers: pid:, background id before sessionId, then name; a shared name is SESSION_AMBIGUOUS", { tags: ["integration"] }, async () => {
  const byPid = await run(["show", "pid:101", "--json"]);
  assert.equal(byPid.json.live.pid, 101);
  const byId = await run(["show", "aaaaaaaa", "--json"]);
  assert.equal(byId.json.live.pid, 101, "the background id selects the one session its id belongs to, shown as its live row");
  const bySession = await run(["show", SHARED, "--json"]);
  assert.equal(bySession.code, 0, "one session id is one session: not ambiguous (#318)");
  assert.equal(bySession.json.live.pid, 101);
  const dup = await run(["show", "same-name"]);
  assert.equal(dup.code, 1);
  assert.match(dup.err[0], /^SESSION_AMBIGUOUS: "same-name" matches 2 sessions .* Next: propagate sessions show pid:103/);
  const byName = await run(["show", "hub-session", "--json"]);
  assert.equal(byName.json.live.pid, 105);
});

test("show: the live row, repos, association history, guidance and the next command", { tags: ["integration"] }, async () => {
  const state = fresh();
  await append({ event: "associate", rowKey: "interactive:bbbbbbbb-2222-4222-8222-222222222222:102", goal: "G3", item: "o/repo-b#4", row: {} }, { stateDirPath: state, now: () => NOW });
  await append({ event: "stop-requested", rowKey: "interactive:bbbbbbbb-2222-4222-8222-222222222222:102", note: "act-lane event" }, { stateDirPath: state, now: () => NOW });
  const t = await run(["show", "acme-root", "--json"], { state });
  assert.equal(t.code, 0);
  assert.equal(t.json.live.waitingFor, "permission prompt");
  assert.deepEqual(t.json.repos, ["o/repo-a", "o/repo-b"]);
  assert.equal(t.json.association.goal, "G3");
  assert.deepEqual(t.json.history.map((h) => h.event), ["associate", "stop-requested"]);
  assert.ok(Array.isArray(t.json.guidance.claudeMd) && Array.isArray(t.json.guidance.state));
  assert.match(t.json.next, /^propagate sessions show /);
  const text = await run(["show", "repo-a-work"], { state });
  assert.match(text.out.join("\n"), /next:\s+propagate sessions assoc \S+ --from owner\/repo#n/);
});

test("show: an ended association is found by its stored row and says so", { tags: ["integration"] }, async () => {
  const state = fresh();
  await append({ event: "associate", rowKey: "interactive:gone:999", goal: "G3", item: "o/r#5", row: { kind: "interactive", sessionId: "gone-session-id", pid: 999, name: "old-lane" } }, { stateDirPath: state, now: () => NOW });
  const t = await run(["show", "old-lane", "--json"], { state });
  assert.equal(t.code, 0);
  assert.equal(t.json.state, "ended (not in claude agents)");
});

// ── assoc ──────────────────────────────────────────────────────────────────

const SNAP = (goal, generatedAt = new Date(NOW - 3600000).toISOString()) => ({ generatedAt, items: { "o/repo-a#9": { goal } } });

test("assoc --from with a null goal refuses SESSION_GOAL_UNKNOWN and writes nothing", { tags: ["integration"] }, async () => {
  const state = fresh();
  const t = await run(["assoc", "pid:101", "--from", "o/repo-a#9"], { state, snapshot: SNAP(null) });
  assert.equal(t.code, 1);
  assert.match(t.err[0], /^SESSION_GOAL_UNKNOWN: .* Next: pass --goal G<n> \(propagate sessions assoc <id> --from o\/repo-a#9 --goal G<n>\), or run propagate day open$/);
  assert.equal(fold(state).byKey.size, 0, "no association was written");
});

test("assoc --from with an item missing from the snapshot, or no snapshot at all, is SESSION_GOAL_UNKNOWN", { tags: ["integration"] }, async () => {
  const missing = await run(["assoc", "pid:101", "--from", "o/other#1", "--json"], { snapshot: SNAP("G3") });
  assert.equal(missing.json.code, "SESSION_GOAL_UNKNOWN");
  assert.match(missing.json.what, /not in the dispatch snapshot/);
  const none = await run(["assoc", "pid:101", "--from", "o/repo-a#9", "--json"], { snapshot: null });
  assert.equal(none.json.code, "SESSION_GOAL_UNKNOWN");
  assert.match(none.json.what, /no dispatch snapshot/);
});

test("assoc --from derives the goal from the snapshot, records one event, and the table then shows it", { tags: ["integration"] }, async () => {
  const state = fresh();
  const t = await run(["assoc", "pid:101", "--from", "o/repo-a#9"], { state, snapshot: SNAP("G3") });
  assert.equal(t.code, 0, t.err.join("\n"));
  const lines = readFileSync(assocPath(state), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const ev = JSON.parse(lines[0]);
  assert.deepEqual({ event: ev.event, goal: ev.goal, item: ev.item, source: ev.source, rowKey: ev.rowKey, project: ev.project }, { event: "associate", goal: "G3", item: "o/repo-a#9", source: "from", rowKey: `interactive:${SHARED}:101`, project: "repo-a" });
  const after = await run(["--json"], { state });
  const s = after.json.sessions.find((x) => x.pid === 101);
  assert.equal(s.association.item, "o/repo-a#9");
  assert.equal(after.json.counts.unassociated, 4, "5 sessions, one associated");
  assert.equal(after.json.sessions.filter((x) => x.sessionId === SHARED).length, 1, "the background row sharing that sessionId is the same session (#318)");
});

test("assoc: a stale snapshot (over 24 h) warns and does not refuse", { tags: ["integration"] }, async () => {
  const t = await run(["assoc", "pid:101", "--from", "o/repo-a#9", "--json"], { snapshot: SNAP("G3", new Date(NOW - 30 * 3600000).toISOString()) });
  assert.equal(t.code, 0);
  assert.match(t.json.warnings[0], /30 h old/);
});

test("assoc --goal --item takes no snapshot; --from with --goal is a usage error; a later association replaces the earlier", { tags: ["integration"] }, async () => {
  const state = fresh();
  assert.equal((await run(["assoc", "pid:101", "--goal", "G1", "--item", "o/a#1"], { state, snapshot: null })).code, 0);
  assert.equal((await run(["assoc", "pid:101", "--goal", "G3", "--item", "o/b#2"], { state, snapshot: null })).code, 0);
  assert.equal(fold(state).byKey.get(`interactive:${SHARED}:101`).assoc.item, "o/b#2", "latest association wins");
  assert.equal(fold(state).byKey.get(`interactive:${SHARED}:101`).history.length, 2, "both stay in history");
  const both = await run(["assoc", "pid:101", "--from", "o/a#1", "--item", "o/a#1", "--json"], { state });
  assert.equal(both.json.code, "SESSION_USAGE", "--from with --item stays refused");
});

test("assoc --from --goal: the explicit goal wins and no snapshot entry is needed (#277)", { tags: ["integration"] }, async () => {
  const state = fresh();
  const t = await run(["assoc", "pid:101", "--from", "o/nosnap#5", "--goal", "G2", "--json"], { state, snapshot: null });
  assert.equal(t.code, 0, JSON.stringify(t.json));
  const a = fold(state).byKey.get(`interactive:${SHARED}:101`).assoc;
  assert.equal(a.goal, "G2");
  assert.equal(a.item, "o/nosnap#5");
  // the snapshot's own goal does not override an explicit one
  const s2 = await run(["assoc", "pid:102", "--from", "o/repo-a#9", "--goal", "G7", "--json"], { state, snapshot: SNAP("G3") });
  assert.equal(s2.code, 0);
  assert.equal(s2.json.associated.goal, "G7");
});

test("assoc --from with no derivable goal names --from X --goal G<n> in its next (#277)", { tags: ["integration"] }, async () => {
  const t = await run(["assoc", "pid:101", "--from", "o/repo-a#9"], { snapshot: SNAP(null) });
  assert.match(t.err[0], /Next: pass --goal G<n> \(propagate sessions assoc <id> --from o\/repo-a#9 --goal G<n>\)/);
});

test("assoc: an ambiguous <id> names `assoc`, not `show`, in its next (#277)", { tags: ["integration"] }, async () => {
  const dup = await run(["assoc", "same-name", "--goal", "G3", "--item", "o/a#1"]);
  assert.match(dup.err[0], /Next: propagate sessions assoc pid:103/);
});

test("usage errors are SESSION_USAGE, exit 2, with a next command", { tags: ["integration"] }, async () => {
  for (const argv of [["assoc"], ["assoc", "pid:101"], ["assoc", "pid:101", "--from", "bad"], ["assoc", "pid:101", "--goal", "3", "--item", "o/a#1"], ["show"], ["show", "a", "b"], ["frobnicate"], ["--bogus"], ["assoc", "pid:101", "--from"]]) {
    const t = await run(argv);
    assert.equal(t.code, 2, argv.join(" "));
    assert.match(t.err[0], /^SESSION_USAGE: .* Next: /, argv.join(" "));
  }
});

test("assoc on an ended or unknown session refuses SESSION_NOT_FOUND", { tags: ["integration"] }, async () => {
  const t = await run(["assoc", "nope", "--goal", "G3", "--item", "o/a#1"]);
  assert.equal(t.code, 1);
  assert.match(t.err[0], /^SESSION_NOT_FOUND:/);
});

test("an assoc log that cannot be read is SESSION_ASSOC_UNREADABLE (exit 2), never an empty fold", { tags: ["integration"] }, async () => {
  const state = fresh();
  mkdirSync(assocPath(state), { recursive: true }); // a directory where the file should be: EISDIR
  const t = await run([], { state });
  assert.equal(t.code, 2);
  assert.match(t.err[0], /^SESSION_ASSOC_UNREADABLE: .* Next: /);
});

test("an association that cannot be written is SESSION_ASSOC_WRITE_FAILED (exit 1)", { tags: ["integration"], skip: process.getuid?.() === 0 ? "root ignores file modes" : false }, async () => {
  const state = fresh();
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  writeFileSync(assocPath(state), "");
  chmodSync(assocPath(state), 0o444);
  const t = await run(["assoc", "pid:101", "--goal", "G3", "--item", "o/a#1"], { state });
  assert.equal(t.code, 1);
  assert.match(t.err[0], /^SESSION_ASSOC_WRITE_FAILED: .* Next: .*nothing was changed/);
});

// The role codes (propagate#530): the full role tests are tests/unit/session-roles.test.mjs; these three reach each code
// through this file's runner, which the end-of-file contract check (every code in CODES is reached) reads.
test("roles: an unreadable roles.json is SESSION_ROLES_UNREADABLE; a live holder makes a second claim SESSION_ROLE_HELD", { tags: ["integration"] }, async () => {
  const bad = fresh();
  mkdirSync(path.join(bad, "sessions"), { recursive: true });
  writeFileSync(path.join(bad, "sessions", "roles.json"), "{");
  const u = await run([], { state: bad });
  assert.equal(u.code, 2);
  assert.match(u.err[0], /^SESSION_ROLES_UNREADABLE: .* Next: /);

  const state = fresh();
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  writeFileSync(path.join(state, "sessions", "roles.json"), JSON.stringify({ schema_version: 1, claims: [{ role: "coordinator", scope: ["x"], sessionId: SHARED, name: "repo-a-work", pid: 101, socket: "/s/101.sock" }] }));
  const roleIo = { alive: () => true, exists: () => true };
  const held = await run(["role", "pid:102", "coordinator", "--scope", "x", "--apply"], { state, roleIo });
  assert.equal(held.code, 1);
  assert.match(held.err[0], /^SESSION_ROLE_HELD: coordinator is held by repo-a-work.* Next: /);
});

test("roles: a roles.json that cannot be written is SESSION_ROLE_WRITE_FAILED (exit 1)", { tags: ["integration"], skip: process.getuid?.() === 0 ? "root ignores file modes" : false }, async () => {
  const state = fresh();
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  writeFileSync(path.join(state, "sessions", "roles.json"), JSON.stringify({ schema_version: 1, claims: [] }));
  chmodSync(path.join(state, "sessions"), 0o555); // no lock directory, no rename
  try {
    const t = await run(["role", "pid:102", "coordinator", "--scope", "x", "--apply"], { state, roleIo: { alive: () => true, exists: () => true } });
    assert.equal(t.code, 1);
    assert.match(t.err[0], /^SESSION_ROLE_WRITE_FAILED: .* Next: .*nothing was changed/);
  } finally {
    chmodSync(path.join(state, "sessions"), 0o755);
  }
});

// ── the log ────────────────────────────────────────────────────────────────

test("fold: latest association per row key; forgotten clears it; unknown event kinds stay in history and never fail; corrupt lines are counted", { tags: ["integration"] }, async () => {
  const state = fresh();
  await append({ event: "associate", rowKey: "k1", goal: "G1", item: "o/a#1" }, { stateDirPath: state });
  await append({ event: "associate", rowKey: "k1", goal: "G2", item: "o/a#2" }, { stateDirPath: state });
  await append({ event: "associate", rowKey: "k2", goal: "G1", item: "o/a#1" }, { stateDirPath: state });
  await append({ event: "forgotten", rowKey: "k2" }, { stateDirPath: state });
  await append({ event: "some-future-kind", rowKey: "k3", whatever: 1 }, { stateDirPath: state });
  writeFileSync(assocPath(state), readFileSync(assocPath(state), "utf8") + "{not json\n{\"event\":1}\n");
  const f = fold(state);
  assert.equal(f.byKey.get("k1").assoc.item, "o/a#2");
  assert.equal(f.byKey.get("k2").assoc, null);
  assert.equal(f.byKey.get("k3").last.event, "some-future-kind");
  assert.equal(f.byKey.get("k3").assoc, null);
  assert.equal(f.corrupt, 2);
  await assert.rejects(append({ event: "x" }, { stateDirPath: state }), /needs string/);
});

test("the log is append-only: a second append leaves the first line's bytes untouched", { tags: ["integration"] }, async () => {
  const state = fresh();
  await append({ event: "associate", rowKey: "k", goal: "G1", item: "o/a#1" }, { stateDirPath: state, now: () => NOW });
  const first = readFileSync(assocPath(state), "utf8");
  await append({ event: "forgotten", rowKey: "k" }, { stateDirPath: state, now: () => NOW });
  assert.ok(readFileSync(assocPath(state), "utf8").startsWith(first));
});

// ── the error contract ─────────────────────────────────────────────────────

test("every failure names a next step: fail() refuses an empty one, and no code reached a test without it", { tags: ["integration"] }, () => {
  assert.throws(() => fail("SESSION_USAGE", "x", ""), /no next step/);
  assert.throws(() => fail("SESSION_MADE_UP", "x", "y"), /unknown session error code/);
  assert.deepEqual(noNext, []);
});

test("docs/REFERENCE.md §sessions lists exactly the codes in the contract", { tags: ["integration"] }, () => {
  const doc = readFileSync(path.join(ROOT, "docs", "REFERENCE.md"), "utf8");
  const at = doc.indexOf("## `propagate sessions`");
  assert.ok(at >= 0, "REFERENCE.md has no `## \\`propagate sessions\\`` section");
  const next = doc.indexOf("\n## ", at + 5);
  const section = doc.slice(at, next < 0 ? undefined : next);
  const documented = [...new Set(section.match(/SESSION_[A-Z_]+/g) ?? [])].sort();
  assert.ok(documented.length >= 6, `only ${documented.length} codes found in the section: the scan has gone blind`);
  const lane = new Set(documented.filter((c) => !Object.hasOwn(CODES, c)));
  assert.deepEqual([...lane], [], "REFERENCE documents a code the contract does not define");
  assert.deepEqual(Object.keys(CODES).filter((c) => !documented.includes(c)), [], "a code in the contract is missing from REFERENCE");
});

// A launch whose outcome is not a known session is SHOWN, never hidden (CEO review state machine). Built as literals,
// not through a fold helper: the fold must not be what decides whether the hostile case is expressible.
test("buildView shows an unknown launch and an orphaned approval, and drops a launch once its item is associated later", { tags: ["integration"] }, () => {
  const ev = (event, item, ts, extra = {}) => ({ event, rowKey: "x", item, name: "p · G3 · #1", cwd: "/w/acme/repo-a", ts, ...extra });
  const byKey = new Map([
    ["launch:2026-11-14T06:00:00.000Z:aaaaaa", { assoc: null, last: ev("unknown", "o/r#1", "2026-11-14T06:00:01.000Z", { reason: "no live row matched" }), history: [] }],
    ["launch:2026-11-14T06:05:00.000Z:bbbbbb", { assoc: null, last: ev("approved", "o/r#2", "2026-11-14T06:05:00.000Z"), history: [] }],
    ["launch:2026-11-14T06:10:00.000Z:cccccc", { assoc: null, last: ev("unknown", "o/r#3", "2026-11-14T06:10:01.000Z"), history: [] }],
    ["background:found:", { assoc: ev("associate", "o/r#3", "2026-11-14T06:20:00.000Z"), last: ev("associate", "o/r#3", "2026-11-14T06:20:00.000Z"), history: [] }],
  ]);
  const view = buildView({ rows: [], readAt: "t" }, { byKey, corrupt: 0 }, CTX);
  assert.deepEqual(view.unresolved.map((u) => u.item).sort(), ["o/r#1", "o/r#2"], "#3 was associated after its launch, so it is resolved");
  assert.equal(view.counts.unknown, 2);
  const lines = renderView(view, { now: NOW });
  assert.ok(lines.some((l) => /launches with no known session/.test(l)), "the section is printed");
  assert.ok(lines.some((l) => /o\/r#1.*unknown \(no live row matched\)/.test(l)));
  assert.ok(lines.some((l) => /claude agents --json, then propagate sessions assoc/.test(l)), "it names the next command");
});

// ── one row per session id (propagate#318) ─────────────────────────────────

const RENAMED = [
  { id: "d652aba2", cwd: "/w/acme/repo-a", kind: "background", startedAt: NOW - 6 * 86400000, sessionId: "d652aba2-6fb7-4373-ab27-542f2c57ea68", name: "old-name", state: "blocked" },
  { pid: 201, cwd: "/w/acme/repo-a", kind: "interactive", startedAt: NOW - 2 * 86400000, sessionId: "d652aba2-6fb7-4373-ab27-542f2c57ea68", name: "live-name", status: "busy" },
];

test("two entries for one id with different names: one row, the live one, carrying the current name", { tags: ["integration"] }, async () => {
  const t = await run(["--json"], { cfg: { fixture: RENAMED } });
  assert.equal(t.json.sessions.length, 1, "one row per session id");
  assert.equal(t.json.sessions[0].name, "live-name");
  assert.equal(t.json.sessions[0].state, "busy");
  assert.equal(t.json.counts.live, 1);
  const text = (await run([], { cfg: { fixture: RENAMED } })).out.join("\n");
  assert.doesNotMatch(text, /old-name/);
  // the order of the two entries does not decide it
  const flipped = await run(["--json"], { cfg: { fixture: [...RENAMED].reverse() } });
  assert.equal(flipped.json.sessions.length, 1);
  assert.equal(flipped.json.sessions[0].name, "live-name");
});

test("assoc writes to the row `sessions` shows, and the table then shows it associated", { tags: ["integration"] }, async () => {
  const state = fresh();
  const a = await run(["assoc", "d652aba2", "--goal", "G3", "--item", "o/repo-a#9", "--json"], { cfg: { fixture: RENAMED }, state });
  assert.equal(a.code, 0);
  assert.equal(a.json.associated.rowKey, `interactive:d652aba2-6fb7-4373-ab27-542f2c57ea68:201`, "the shown (live) row's key, not the stale background one");
  const t = await run(["--json"], { cfg: { fixture: RENAMED }, state });
  assert.equal(t.json.sessions.length, 1);
  assert.equal(t.json.sessions[0].association.item, "o/repo-a#9");
  assert.equal(t.json.counts.unassociated, 0);
});

test("an association made against the stale row before the merge still shows on the one row", { tags: ["integration"] }, async () => {
  const state = fresh();
  await append({ event: "associate", rowKey: "background:d652aba2:", goal: "G3", item: "o/repo-a#9", row: { sessionId: "d652aba2-6fb7-4373-ab27-542f2c57ea68" } }, { stateDirPath: state, now: () => NOW });
  const t = await run(["--json"], { cfg: { fixture: RENAMED }, state });
  assert.equal(t.json.sessions[0].association.item, "o/repo-a#9");
  assert.equal(t.json.ended.length, 0, "not listed as an ended association either");
});

test("an association the dispatch hook wrote (key session:<id>, no row key) shows on the live session and is not ended", { tags: ["integration"] }, async () => {
  const state = fresh();
  await append({ event: "associate", rowKey: "session:d652aba2-6fb7-4373-ab27-542f2c57ea68", goal: "G3", item: "o/repo-a#9", source: "dispatch", row: { sessionId: "d652aba2-6fb7-4373-ab27-542f2c57ea68" } }, { stateDirPath: state, now: () => NOW });
  const t = await run(["--json"], { cfg: { fixture: RENAMED }, state });
  assert.equal(t.json.sessions[0].association.goal, "G3");
  assert.equal(t.json.ended.length, 0);
});
