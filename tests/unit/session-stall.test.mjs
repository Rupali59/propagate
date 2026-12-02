/**
 * session-stall.test.mjs — propagate#538, the stall check: busy + alive + transcript silent for N minutes.
 *
 * Fixtures are fake ids and temp directories. Liveness and the transcript's age are injected or set with utimes on a temp
 * file, so no real session or process is read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sessionsCmd } from "../../cli/sessions.mjs";
import { Reporter } from "../../lib/report/doctor/reporter.mjs";
import { checkSessionStalls } from "../../lib/report/doctor/session-stalls.mjs";
import { normalizeRow } from "../../lib/sessions/live.mjs";
import { DEFAULT_STALL_MIN, pendingBackgroundTasks, stallCell, stallMinutes, stallOf } from "../../lib/sessions/stall.mjs";
import { projectSlug } from "../../lib/sessions/transcript.mjs";

const scratch = mkdtempSync(path.join(tmpdir(), "stall-test-"));
let n = 0;
const fresh = () => {
  const d = path.join(scratch, `t${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const NOW = Date.parse("2026-12-02T12:00:00Z");
const CWD = "/w/acme/repo-a";
const SID = "cccccccc-3333-4333-8333-333333333333";
const min = (m) => NOW - m * 60000;

/** A home whose transcript for SID was last written `ageMin` minutes before NOW, holding `body`. null ageMin: no transcript. */
function homeWith(ageMin, body = "{}\n") {
  const home = fresh();
  if (ageMin === null) return { home, file: null };
  const dir = path.join(home, ".claude", "projects", projectSlug(CWD));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SID}.jsonl`);
  writeFileSync(file, body);
  const t = new Date(min(ageMin));
  utimesSync(file, t, t);
  return { home, file };
}
const session = (o = {}) => ({ sessionId: SID, cwd: CWD, state: "busy", pid: 4242, ...o });
const read = (home, o = {}) => stallOf(session(o.session), { now: NOW, alive: () => true, activity: { home }, ...o });

test("a busy session with an old transcript is flagged stalled", { tags: ["integration"] }, () => {
  const { home } = homeWith(40);
  const r = read(home);
  assert.equal(r.status, "stalled");
  assert.equal(r.quietMin, 40);
  assert.equal(stallCell(r), "STALLED 40m");
});

test("a busy session with a fresh transcript is not flagged", { tags: ["integration"] }, () => {
  const { home } = homeWith(2);
  assert.equal(read(home).status, "ok");
});

test("idle or shell with an old transcript is not flagged, for any length of silence", { tags: ["integration"] }, () => {
  const { home } = homeWith(60 * 24 * 3);
  for (const state of ["idle", "shell"]) assert.equal(read(home, { session: { state } }).status, "n/a", state);
});

test("a missing transcript reads unknown (no transcript): never stalled, never ok", { tags: ["integration"] }, () => {
  const { home } = homeWith(null);
  const r = read(home);
  assert.equal(r.status, "unknown");
  assert.equal(stallCell(r), "activity unknown (no transcript)");
});

test("a busy session whose process is gone is not a stall, and one with no pid is unknown", { tags: ["integration"] }, () => {
  const { home } = homeWith(40);
  assert.equal(read(home, { alive: () => false }).status, "dead");
  assert.equal(read(home, { session: { pid: null } }).status, "unknown");
});

test("the threshold is the argument: 40m quiet is ok at 60, stalled at 15; env and the default apply in that order", { tags: ["integration"] }, () => {
  const { home } = homeWith(40);
  assert.equal(read(home, { stallMin: 60 }).status, "ok");
  assert.equal(read(home, { stallMin: 15 }).status, "stalled");
  assert.equal(stallMinutes(undefined, {}), DEFAULT_STALL_MIN);
  assert.equal(stallMinutes(undefined, { PROPAGATE_STALL_MIN: "30" }), 30);
  assert.equal(stallMinutes("5", { PROPAGATE_STALL_MIN: "30" }), 5);
  assert.equal(stallMinutes("nope", { PROPAGATE_STALL_MIN: "0" }), DEFAULT_STALL_MIN);
});

// ── the busy-waiting-on-a-background-task case ──────────────────────────────────────────────────────────────

const started = (id) => `{"type":"user","toolUseResult":{"stdout":"","backgroundTaskId":"${id}"}}\n`;
const finished = (id) => `{"type":"queue-operation","content":"<task-notification>\\n<task-id>${id}</task-id>\\n<status>completed</status>\\n</task-notification>"}\n`;

test("pendingBackgroundTasks: started and not notified is pending; a notification closes it; an async subagent launch counts", { tags: ["unit"] }, () => {
  assert.deepEqual(pendingBackgroundTasks(started("b1") + started("b2") + finished("b1")), ["b2"]);
  assert.deepEqual(pendingBackgroundTasks(started("b1") + finished("b1")), []);
  assert.deepEqual(pendingBackgroundTasks('{"toolUseResult":{"isAsync":true,"status":"async_launched","agentId":"a9f"}}\n'), ["a9f"]);
  assert.deepEqual(pendingBackgroundTasks("{}\n"), []);
});

test("busy and quiet with a pending background task reads waiting, not stalled; once it finishes it is stalled", { tags: ["integration"] }, () => {
  const waiting = homeWith(40, started("b1"));
  const w = read(waiting.home);
  assert.equal(w.status, "waiting");
  assert.deepEqual(w.pending, ["b1"]);
  const done = homeWith(40, started("b1") + finished("b1"));
  assert.equal(read(done.home).status, "stalled");
});

// ── the sessions view and doctor ────────────────────────────────────────────────────────────────────────────

const CTX = { workspaces: [{ name: "acme", root: "/w/acme" }], checkouts: [{ path: "/w/acme/repo-a", repo: "o/repo-a" }], hubRoot: "/hub", warnings: [] };
async function cli(argv, { home, rows }) {
  const out = [];
  const err = [];
  const code = await sessionsCmd(argv, {
    io: { log: (s) => out.push(s), error: (s) => err.push(s) },
    readLive: () => ({ ok: true, rows: rows.map(normalizeRow), readAt: "t" }),
    ctx: CTX,
    stateDirPath: fresh(),
    now: () => NOW,
    roleIo: { alive: () => false, exists: () => false, sockDir: fresh() },
    activity: { home },
    alive: () => true,
  });
  return { code, err, text: out.join("\n") };
}
const ROW = { kind: "interactive", cwd: CWD, startedAt: min(300), state: "busy", pid: 4242, sessionId: SID, name: "alpha" };

test("sessions shows the stalled? column, counts stalled, and --stall-min moves the line", { tags: ["integration"] }, async () => {
  const { home } = homeWith(40);
  const a = await cli([], { home, rows: [ROW] });
  assert.equal(a.code, 0, a.err.join("\n"));
  assert.match(a.text, /last active\s+stalled\?\s+id\s+name/);
  assert.match(a.text, /40m ago\s+STALLED 40m\s+cccccccc\s+alpha/);
  const b = await cli(["--stall-min", "60"], { home, rows: [ROW] });
  assert.match(b.text, /40m ago\s+ok\s+cccccccc/);
  const j = JSON.parse((await cli(["--json", "--stall-min", "15"], { home, rows: [ROW] })).text);
  assert.equal(j.counts.stalled, 1);
  assert.equal(j.stallMin, 15);
  assert.equal(j.sessions[0].stall.status, "stalled");
  assert.equal((await cli(["--stall-min", "0"], { home, rows: [ROW] })).code, 2);
});

test("sessions: an idle session with an old transcript is `-`, and a busy one with none says activity unknown", { tags: ["integration"] }, async () => {
  const old = homeWith(60 * 24);
  assert.match((await cli([], { home: old.home, rows: [{ ...ROW, state: "idle" }] })).text, /24h ago\s+-\s+cccccccc/);
  const none = homeWith(null);
  assert.match((await cli([], { home: none.home, rows: [ROW] })).text, /unknown\s+activity unknown \(no transcript\)\s+cccccccc/);
});

function doctorWith(sessionJson, { home, dir = fresh() }) {
  writeFileSync(path.join(dir, `${sessionJson.pid}.json`), JSON.stringify(sessionJson));
  const reporter = new Reporter();
  const r = checkSessionStalls({ reporter, dir, now: NOW, stallMin: 15, alive: () => true, activity: { home } });
  return { r, entries: reporter.drain(), problems: reporter.problems };
}
const FILE = { pid: 4242, sessionId: SID, cwd: CWD, status: "busy", name: "alpha" };

test("doctor warns on a stalled session, stays green for a fresh one, and never votes", { tags: ["integration"] }, () => {
  const bad = doctorWith(FILE, { home: homeWith(40).home });
  assert.equal(bad.r.stalled, 1);
  assert.ok(bad.entries.some((e) => e.kind === "warn" && /busy but silent/.test(e.label) && /40m/.test(e.detail)));
  assert.equal(bad.problems, 0, "a warning, never a failure");
  const ok = doctorWith(FILE, { home: homeWith(1).home });
  assert.equal(ok.r.stalled, 0);
  assert.ok(ok.entries.some((e) => /none stalled/.test(e.detail)));
});

test("doctor: no transcript counts as activity unknown; no sessions directory says so rather than reading clean", { tags: ["integration"] }, () => {
  const u = doctorWith(FILE, { home: homeWith(null).home });
  assert.equal(u.r.stalled, 0);
  assert.ok(u.entries.some((e) => /1 activity unknown/.test(e.detail)));
  const reporter = new Reporter();
  const r = checkSessionStalls({ reporter, dir: path.join(fresh(), "absent"), now: NOW });
  assert.equal(r.stalled, null);
  assert.ok(reporter.drain().some((e) => /no session files to read/.test(e.detail)));
});
