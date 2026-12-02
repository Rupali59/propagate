/**
 * session-roles.test.mjs — propagate#530, the role registry, the truthful view and the doctor line.
 *
 * Fixtures are fake ids, fake names and temp directories; no real session, socket or account is read. Liveness is injected
 * (`alive`, `exists`, `sockDir`) so no test depends on a process that happens to be running.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sessionsCmd } from "../../cli/sessions.mjs";
import { Reporter } from "../../lib/report/doctor/reporter.mjs";
import { checkSessionRoles, liveSockets } from "../../lib/report/doctor/session-roles.mjs";
import { normalizeRow } from "../../lib/sessions/live.mjs";
import { claimRole, parseScope, releaseRole, socketOf } from "../../lib/sessions/roles.mjs";
import { claimFor, isHeld, readRoles, roleOfSession } from "../../lib/sessions/roles-read.mjs";
import { ago, buildView, clock, lastActiveOf, projectSlug, renderView } from "../../lib/sessions/view.mjs";

const scratch = mkdtempSync(path.join(tmpdir(), "roles-test-"));
let n = 0;
const fresh = () => {
  const d = path.join(scratch, `t${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const NOW = Date.parse("2026-12-01T12:00:00Z");
const SID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const SID_B = "bbbbbbbb-2222-4222-8222-222222222222";
const live = (...pids) => ({ alive: (p) => pids.includes(p), exists: () => true });
const row = (o) => ({ kind: "interactive", cwd: "/w/acme/repo-a", startedAt: NOW - 3600000, state: "busy", ...o });
const SESSION_A = normalizeRow(row({ pid: 101, sessionId: SID_A, name: "alpha" }));
const SESSION_B = normalizeRow(row({ pid: 102, sessionId: SID_B, name: "beta" }));

// ── liveness: a role is held only while the pid AND the socket are live ─────────────────────────────────────

test("isHeld: pid alive + socket present is held; every other combination is vacant", { tags: ["unit"] }, () => {
  const c = { sessionId: SID_A, pid: 101, socket: "/s/101.sock" };
  assert.equal(isHeld(c, { alive: () => true, exists: () => true }), true);
  assert.equal(isHeld(c, { alive: () => true, exists: () => false }), false, "a reused pid with no socket is not the session");
  assert.equal(isHeld(c, { alive: () => false, exists: () => true }), false, "a dead pid is vacant even if the socket file lingers");
  assert.equal(isHeld({ ...c, socket: null }, { alive: () => true, exists: () => true }), false, "no recorded socket: nothing to confirm it");
  assert.equal(isHeld({ ...c, sessionId: null }, { alive: () => true, exists: () => true }), false, "a released claim holds nothing");
  assert.equal(isHeld(null), false);
});

test("isHeld: a background session without a pid is judged by its socket alone", { tags: ["unit"] }, () => {
  const c = { sessionId: SID_A, pid: null, socket: "/s/abc123.sock" };
  assert.equal(isHeld(c, { alive: () => { throw new Error("must not probe a pid it does not have"); }, exists: () => true }), true);
  assert.equal(isHeld(c, { exists: () => false }), false);
});

test("a stored name is never evidence: a claim naming a live-looking session with dead pid and socket is vacant", { tags: ["unit"] }, () => {
  const roles = { claims: [{ role: "coordinator", scope: ["propagate"], sessionId: SID_A, name: "the live-sounding name", pid: 999999, socket: "/nonexistent/999999.sock" }] };
  assert.equal(roleOfSession(roles, SID_A), null);
});

test("claimFor matches on the bare repo name, owner or not", { tags: ["unit"] }, () => {
  const roles = { claims: [{ role: "coordinator", scope: ["propagate", "hub"], sessionId: SID_A }] };
  assert.equal(claimFor(roles, "coordinator", "acme/propagate")?.sessionId, SID_A);
  assert.equal(claimFor(roles, "coordinator", "hub")?.sessionId, SID_A);
  assert.equal(claimFor(roles, "coordinator", "other"), null);
  assert.equal(claimFor(roles, "reviewer", "hub"), null);
});

test("parseScope takes bare repo names and refuses anything else", { tags: ["unit"] }, () => {
  assert.deepEqual(parseScope("propagate, hub,propagate"), ["propagate", "hub"]);
  assert.equal(parseScope(""), null);
  assert.equal(parseScope("a/b"), null);
  assert.equal(parseScope("a b"), null);
});

// ── the registry ────────────────────────────────────────────────────────────────────────────────────────

test("claimRole records id, name, pid and the socket path found for the pid", { tags: ["integration"] }, async () => {
  const state = fresh();
  const sockDir = fresh();
  writeFileSync(path.join(sockDir, "101.sock"), "");
  const r = await claimRole({ role: "coordinator", scope: ["propagate", "hub"], session: SESSION_A, stateDirPath: state, now: () => NOW, io: { ...live(101), sockDir } });
  assert.equal(r.ok, true);
  const stored = readRoles(state).claims[0];
  assert.deepEqual({ ...stored }, { role: "coordinator", scope: ["propagate", "hub"], sessionId: SID_A, name: "alpha", pid: 101, socket: path.join(sockDir, "101.sock"), claimedAt: "2026-12-01T12:00:00.000Z" });
});

test("claimRole with no socket for the session records null, which reads vacant", { tags: ["integration"] }, async () => {
  const state = fresh();
  await claimRole({ role: "coordinator", scope: ["propagate"], session: SESSION_A, stateDirPath: state, io: { sockDir: fresh() } });
  const c = readRoles(state).claims[0];
  assert.equal(c.socket, null);
  assert.equal(isHeld(c, { alive: () => true, exists: () => true }), false);
});

test("two sessions claiming at once: exactly one wins, the other is refused with the holder named", { tags: ["integration"] }, async () => {
  const state = fresh();
  const sockDir = fresh();
  for (const p of [101, 102]) writeFileSync(path.join(sockDir, `${p}.sock`), "");
  const io = { ...live(101, 102), sockDir };
  const results = await Promise.all([
    claimRole({ role: "coordinator", scope: ["propagate"], session: SESSION_A, stateDirPath: state, io }),
    claimRole({ role: "coordinator", scope: ["propagate"], session: SESSION_B, stateDirPath: state, io }),
  ]);
  assert.equal(results.filter((r) => r.ok).length, 1, "one winner");
  const loser = results.find((r) => !r.ok);
  const winner = results.find((r) => r.ok);
  assert.equal(loser.held.sessionId, winner.claim.sessionId);
  assert.equal(readRoles(state).claims.length, 1);
  assert.equal(readRoles(state).claims[0].sessionId, winner.claim.sessionId);
});

test("a vacant claim is replaced by the next session; the replaced claim is reported", { tags: ["integration"] }, async () => {
  const state = fresh();
  const sockDir = fresh();
  writeFileSync(path.join(sockDir, "101.sock"), "");
  writeFileSync(path.join(sockDir, "102.sock"), "");
  await claimRole({ role: "coordinator", scope: ["propagate"], session: SESSION_A, stateDirPath: state, io: { ...live(101), sockDir } });
  const r = await claimRole({ role: "coordinator", scope: ["propagate"], session: SESSION_B, stateDirPath: state, io: { ...live(102), sockDir } });
  assert.equal(r.ok, true, "101 is dead, so the claim was vacant");
  assert.equal(r.replaced.sessionId, SID_A);
  assert.equal(readRoles(state).claims[0].sessionId, SID_B);
});

test("releaseRole keeps role and scope with no holder, and refuses to release another live holder's claim", { tags: ["integration"] }, async () => {
  const state = fresh();
  const sockDir = fresh();
  writeFileSync(path.join(sockDir, "101.sock"), "");
  const io = { ...live(101, 102), sockDir };
  await claimRole({ role: "coordinator", scope: ["propagate", "hub"], session: SESSION_A, stateDirPath: state, io });
  const refused = await releaseRole({ role: "coordinator", session: SESSION_B, stateDirPath: state, io });
  assert.equal(refused.ok, false);
  assert.equal(refused.held.sessionId, SID_A);
  const ok = await releaseRole({ role: "coordinator", session: SESSION_A, stateDirPath: state, io });
  assert.equal(ok.ok, true);
  const c = readRoles(state).claims[0];
  assert.deepEqual([c.role, c.scope, c.sessionId, c.socket], ["coordinator", ["propagate", "hub"], null, null]);
});

test("a malformed roles.json is refused, never overwritten", { tags: ["integration"] }, async () => {
  const state = fresh();
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  const file = path.join(state, "sessions", "roles.json");
  writeFileSync(file, "{not json");
  await assert.rejects(claimRole({ role: "coordinator", scope: ["propagate"], session: SESSION_A, stateDirPath: state, io: {} }));
  assert.equal(readFileSync(file, "utf8"), "{not json");
});

test("socketOf finds <pid>.sock, then <id>.sock, then <sessionId>.sock, else null", { tags: ["unit"] }, () => {
  const exists = (p) => p.endsWith("/bg1.sock");
  assert.equal(socketOf({ pid: null, id: "bg1", sessionId: SID_A }, { exists, sockDir: "/s" }), "/s/bg1.sock");
  assert.equal(socketOf({ pid: 7, id: "", sessionId: SID_A }, { exists, sockDir: "/s" }), null);
});

// ── the sessions CLI ────────────────────────────────────────────────────────────────────────────────────

const CTX = { workspaces: [{ name: "acme", root: "/w/acme" }], checkouts: [{ path: "/w/acme/repo-a", repo: "o/repo-a" }], hubRoot: "/hub", warnings: [] };
const ROWS = [row({ pid: 101, sessionId: SID_A, name: "alpha" }), row({ pid: 102, sessionId: SID_B, name: "beta" })];

async function cli(argv, { state = fresh(), sockDir = fresh(), alive = [101, 102], rows = ROWS, home = fresh() } = {}) {
  for (const r of rows) if (r.pid) writeFileSync(path.join(sockDir, `${r.pid}.sock`), "");
  const out = [];
  const err = [];
  const code = await sessionsCmd(argv, {
    io: { log: (s) => out.push(s), error: (s) => err.push(s) },
    readLive: () => ({ ok: true, rows: rows.map(normalizeRow), readAt: "t" }),
    ctx: CTX,
    stateDirPath: state,
    now: () => NOW,
    roleIo: { alive: (p) => alive.includes(p), exists: (p) => p.startsWith(sockDir), sockDir },
    activity: { home },
  });
  return { code, out, err, state, sockDir, text: out.join("\n") };
}
const rolesBytes = (state) => { try { return readFileSync(path.join(state, "sessions", "roles.json"), "utf8"); } catch { return "<absent>"; } };

test("sessions role without --apply changes nothing, for claim and for release (the side effect, not the words)", { tags: ["integration"] }, async () => {
  const state = fresh();
  const before = rolesBytes(state);
  const a = await cli(["role", "alpha", "coordinator", "--scope", "propagate,hub"], { state });
  assert.equal(a.code, 0);
  assert.match(a.text, /dry run: would record alpha as coordinator for propagate,hub/);
  assert.equal(rolesBytes(state), before, "a dry-run claim must not touch roles.json");
  await cli(["role", "alpha", "coordinator", "--scope", "propagate", "--apply"], { state });
  const held = rolesBytes(state);
  const b = await cli(["role", "alpha", "coordinator", "--release"], { state });
  assert.equal(b.code, 0);
  assert.equal(rolesBytes(state), held, "a dry-run release must not touch roles.json");
});

test("sessions role --apply claims; the table then shows the role, started and last active", { tags: ["integration"] }, async () => {
  const state = fresh();
  const sockDir = fresh();
  const home = fresh();
  const a = await cli(["role", "alpha", "coordinator", "--scope", "propagate,hub", "--apply"], { state, sockDir, home });
  assert.equal(a.code, 0, a.err.join("\n"));
  assert.match(a.text, /alpha now holds coordinator for propagate,hub/);
  const t = await cli([], { state, sockDir, home });
  assert.match(t.text, /project\s+role\s+goal\s+item\s+state\s+since\s+started\s+last active\s+stalled\?\s+id\s+name/);
  assert.match(t.text, /repo-a\s+coordinator\s+/, "alpha holds it");
  assert.match(t.text, /repo-a\s+-\s+-\s+unassociated/, "beta holds nothing: ROLE is a dash");
});

test("a second claim on a live role is SESSION_ROLE_HELD (exit 1) and names the holder", { tags: ["integration"] }, async () => {
  const state = fresh();
  const sockDir = fresh();
  await cli(["role", "alpha", "coordinator", "--scope", "propagate", "--apply"], { state, sockDir });
  const r = await cli(["role", "beta", "coordinator", "--scope", "propagate", "--apply"], { state, sockDir });
  assert.equal(r.code, 1);
  assert.match(r.err[0], /^SESSION_ROLE_HELD: coordinator is held by alpha, which is live\. Next: /);
});

test("sessions role usage errors: no scope, a bad role name, --release with --scope, an unknown session", { tags: ["integration"] }, async () => {
  assert.equal((await cli(["role", "alpha", "coordinator", "--apply"])).code, 2);
  assert.equal((await cli(["role", "alpha", "Coordinator!", "--scope", "x"])).code, 2);
  assert.equal((await cli(["role", "alpha", "coordinator", "--release", "--scope", "x"])).code, 2);
  const r = await cli(["role", "nobody", "coordinator", "--scope", "x"]);
  assert.equal(r.code, 1);
  assert.match(r.err[0], /^SESSION_NOT_FOUND/);
});

test("an unreadable roles.json is SESSION_ROLES_UNREADABLE (exit 2), never an empty ROLE column", { tags: ["integration"] }, async () => {
  const state = fresh();
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  writeFileSync(path.join(state, "sessions", "roles.json"), "nope");
  const r = await cli([], { state });
  assert.equal(r.code, 2);
  assert.match(r.err[0], /^SESSION_ROLES_UNREADABLE: /);
});

// ── the truthful view ───────────────────────────────────────────────────────────────────────────────────

test("lastActiveOf reads the transcript mtime from the cwd's project directory", { tags: ["integration"] }, () => {
  const home = fresh();
  const dir = path.join(home, ".claude", "projects", projectSlug("/w/acme/repo-a"));
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${SID_A}.jsonl`);
  writeFileSync(f, "{}\n");
  const t = new Date("2026-12-01T10:30:00Z");
  utimesSync(f, t, t);
  assert.equal(lastActiveOf({ cwd: "/w/acme/repo-a", sessionId: SID_A }, { home }), t.getTime());
});

test("lastActiveOf finds the transcript in another project directory, and says null (printed unknown) when there is none", { tags: ["integration"] }, () => {
  const home = fresh();
  const dir = path.join(home, ".claude", "projects", "-some-other-launch-dir");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${SID_B}.jsonl`), "{}\n");
  assert.ok(Number.isFinite(lastActiveOf({ cwd: "/elsewhere", sessionId: SID_B }, { home })));
  assert.equal(lastActiveOf({ cwd: "/elsewhere", sessionId: SID_A }, { home }), null);
  assert.equal(lastActiveOf({ cwd: "/elsewhere", sessionId: SID_A }, { home: path.join(home, "no-such-home") }), null);
});

test("started and last active are never blank: a missing transcript or start time prints `unknown`", { tags: ["unit"] }, () => {
  assert.equal(clock(undefined), "unknown");
  assert.equal(clock(null), "unknown");
  assert.equal(ago(null, NOW), "unknown");
  assert.equal(ago(NOW - 5 * 60000, NOW), "5m ago");
  assert.match(clock(NOW), /^\d\d-\d\d \d\d:\d\d$/);
});

test("the text table prints `unknown` for a session with no transcript", { tags: ["integration"] }, async () => {
  const t = await cli([]);
  assert.match(t.text, /unknown\s+activity unknown \(no transcript\)\s+\S+\s+alpha/, "last active unknown, then the stalled? reading, precede the id and name");
});

test("buildView: ROLE is the role the session HOLDS live, and a dead holder shows none", { tags: ["unit"] }, () => {
  const roles = { claims: [{ role: "coordinator", scope: ["propagate"], sessionId: SID_A, name: "alpha", pid: 101, socket: "/s/101.sock" }] };
  const liveView = { rows: ROWS.map(normalizeRow), readAt: "t" };
  const fold = { byKey: new Map(), corrupt: 0 };
  const held = buildView(liveView, fold, CTX, { roles, io: { alive: () => true, exists: () => true }, activity: { stat: () => null, list: () => [] } });
  assert.equal(held.sessions.find((s) => s.sessionId === SID_A).role, "coordinator");
  assert.equal(held.sessions.find((s) => s.sessionId === SID_B).role, null);
  const dead = buildView(liveView, fold, CTX, { roles, io: { alive: () => false, exists: () => true }, activity: { stat: () => null, list: () => [] } });
  assert.equal(dead.sessions.find((s) => s.sessionId === SID_A).role, null);
  assert.ok(renderView(held, { now: NOW }).join("\n").includes("coordinator"));
});

// ── doctor ──────────────────────────────────────────────────────────────────────────────────────────────

function doctor({ claims, live: liveCount = 0, alive = () => false, exists = () => false, sockOk = true }) {
  const state = fresh();
  if (claims) {
    mkdirSync(path.join(state, "sessions"), { recursive: true });
    writeFileSync(path.join(state, "sessions", "roles.json"), JSON.stringify({ schema_version: 1, claims }));
  }
  const reporter = new Reporter();
  checkSessionRoles({ reporter, stateDirPath: state, io: { alive, exists }, sockets: () => (sockOk ? { ok: true, live: liveCount, sockets: liveCount } : { ok: false, why: "no dir" }) });
  return { entries: reporter.drain(), problems: reporter.problems };
}
const COORD = (extra = {}) => ({ role: "coordinator", scope: ["propagate", "hub"], sessionId: SID_A, name: "alpha", pid: 101, socket: "/s/101.sock", ...extra });

test("doctor: a vacant coordinator role while another session is live is a warn that names the repair", { tags: ["integration"] }, () => {
  const d = doctor({ claims: [COORD()], live: 2 });
  const w = d.entries.find((e) => e.kind === "warn");
  assert.ok(w, JSON.stringify(d.entries));
  assert.match(w.label, /coordinator role vacant/);
  assert.match(w.detail, /vacant for propagate \+ hub while 2 Claude session\(s\) are live/);
  assert.match(w.detail, /propagate sessions role <id> coordinator --scope propagate,hub --apply/);
});

test("doctor: a vacant role with no live session, a held role and no roles file each stay quiet but say why", { tags: ["integration"] }, () => {
  assert.equal(doctor({ claims: [COORD()], live: 0 }).entries.some((e) => e.kind === "warn"), false);
  assert.match(doctor({ claims: [COORD()], live: 0 }).entries.find((e) => e.label === "coordinator role").detail, /no live Claude session/);
  const held = doctor({ claims: [COORD()], live: 3, alive: () => true, exists: () => true });
  assert.equal(held.entries.some((e) => e.kind === "warn"), false, "live holder: not vacant, whatever else is live");
  assert.match(held.entries.find((e) => e.label === "coordinator role").detail, /held for propagate \+ hub by alpha/);
  assert.match(doctor({ claims: null }).entries.find((e) => e.label === "session roles").detail, /none recorded/);
});

test("doctor: sessions that cannot be counted is inconclusive, never a pass", { tags: ["integration"] }, () => {
  const d = doctor({ claims: [COORD()], sockOk: false });
  assert.equal(d.entries.some((e) => e.kind === "inconclusive"), true);
  assert.ok(d.problems > 0);
});

test("liveSockets counts only <pid>.sock files whose pid answers", { tags: ["unit"] }, () => {
  const r = liveSockets({ sockDir: "/s", list: () => ["11.sock", "12.sock", "bg-abc.sock", "x.txt"], alive: (p) => p === 11 });
  assert.deepEqual([r.ok, r.live, r.sockets], [true, 1, 2]);
  assert.equal(liveSockets({ sockDir: "/s", list: () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); } }).ok, false);
});
