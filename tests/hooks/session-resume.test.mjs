// A role follows a resumed session (propagate#523): after `claude --resume` the SAME session id comes back under a NEW pid,
// and role liveness keyed on the old pid read "No live coordinator". Liveness now resolves the holder by session id
// through the live `<pid>.json` files Claude Code writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { isHeldCopy, resolveLiveSessionCopy, roleLines } from "../../hooks/session-guide.mjs";
import { isHeld, resolveLiveSession } from "../../lib/sessions/roles-read.mjs";

const S = "33333333-cccc-4ccc-8ccc-333333333333";
const OTHER = "22222222-bbbb-4bbb-8bbb-222222222222";
const PID_A = 4001;
const PID_B = 4002;
// Literal claim, recorded under pid A. Pid A is dead and its socket is gone; pid B is alive with a socket.
const claimA = { role: "coordinator", scope: ["propagate"], sessionId: S, name: "c", pid: PID_A, socket: "/tmp/cc-socks/4001.sock", claimedAt: "2026-12-01T00:00:00Z" };

/** io whose process table and socket dir are fixed, and whose ~/.claude/sessions holds `files` ({name: json text}). */
const world = (files, { socketB = true } = {}) => {
  const io = { alive: (p) => p === PID_B, exists: (p) => socketB && p === "/tmp/cc-socks/4002.sock", list: () => Object.keys(files), read: (f) => files[path.basename(f)] };
  return { lib: { ...io, resolve: (id) => resolveLiveSession(id, io) }, hook: { ...io, resolve: (id) => resolveLiveSessionCopy(id, io) } };
};
const fileB = { "4002.json": JSON.stringify({ pid: PID_B, sessionId: S }) };

test("a role recorded under dead pid A stays live when a live session file maps the session id to pid B", { tags: ["unit"] }, () => {
  const w = world(fileB);
  assert.equal(isHeld(claimA, w.lib), true);
  assert.equal(isHeldCopy(claimA, w.hook), true, "the hook's copy agrees");
});

test("NOT live when no live session file carries the id", { tags: ["unit"] }, () => {
  for (const [why, files, opts] of [
    ["no session files", {}, {}],
    ["another session's file", { "4002.json": JSON.stringify({ pid: PID_B, sessionId: OTHER }) }, {}],
    ["the mapped pid is dead", { "4003.json": JSON.stringify({ pid: 4003, sessionId: S }) }, {}],
    ["the new pid has no socket", fileB, { socketB: false }],
    ["an unreadable session file", { "4002.json": "{bad" }, {}],
  ]) {
    const w = world(files, opts);
    assert.equal(isHeld(claimA, w.lib), false, why);
    assert.equal(isHeldCopy(claimA, w.hook), false, `${why} (hook copy)`);
  }
  const bg = { ...claimA, pid: null, socket: "/tmp/cc-socks/bg.sock" };
  assert.equal(isHeld(bg, world(fileB).lib), false, "a background claim has no pid to follow");
});

test("a claim whose own pid and socket are fine is still held with no session files at all", { tags: ["unit"] }, () => {
  const io = { alive: () => true, exists: () => true, resolve: () => null };
  assert.equal(isHeld(claimA, io), true);
});

test("parity: resolveLiveSession and its hook copy answer the same over the same files", { tags: ["unit"] }, () => {
  const cases = [{}, fileB, { "4002.json": "{bad", "x.txt": "" }, { "4002.json": JSON.stringify({ pid: "4002", sessionId: S }) }];
  for (const files of cases) {
    const w = world(files);
    assert.deepEqual(resolveLiveSessionCopy(S, w.hook), resolveLiveSession(S, w.lib), JSON.stringify(files));
  }
  assert.ok(cases.length >= 4);
});

test("the start-up line says the coordinator is the resumed session, not 'No live coordinator'", { tags: ["integration"] }, () => {
  const state = realpathSync(mkdtempSync(path.join(tmpdir(), "resume-")));
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  writeFileSync(path.join(state, "sessions", "roles.json"), JSON.stringify({ schema_version: 1, claims: [claimA] }));
  assert.match(roleLines(state, S, world(fileB).hook), /^You are the coordinator for propagate\./);
  assert.match(roleLines(state, S, world({}).hook), /^No live coordinator for propagate/);
});
