// session-end (propagate#523, D1.6): one end record per ended session, written detached so the hook returns well under 1.5 s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { buildEndRecord, endsPath, isEnded, readEnds } from "../../lib/sessions/ends.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "session-end.mjs");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "session-end-")));
let n = 0;
const fresh = () => {
  const d = path.join(scratch, `t${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const SID = "d652aba2-6fb7-4373-ab27-542f2c57ea68";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 5000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (pred()) return true;
    await sleep(25);
  }
  return false;
}

test("buildEndRecord carries id, pid, cwd, name, ended_at, reason and the roles held", { tags: ["integration"] }, () => {
  const dir = fresh();
  mkdirSync(path.join(dir, "sessions"));
  writeFileSync(path.join(dir, "sessions", "roles.json"), JSON.stringify({ claims: [{ role: "coordinator", scope: ["x"], sessionId: SID }, { role: "other", scope: ["x"], sessionId: "zzz" }] }));
  const files = { list: () => ["77.json", "notes.txt"], read: () => JSON.stringify({ pid: 77, sessionId: SID, name: "alpha", cwd: "/w" }) };
  const rec = buildEndRecord({ session_id: SID, cwd: "/w2", reason: "prompt_input_exit" }, { dir, now: () => Date.parse("2026-12-02T10:00:00Z"), io: { files } });
  assert.deepEqual(rec, { session_id: SID, pid: 77, cwd: "/w2", name: "alpha", ended_at: "2026-12-02T10:00:00.000Z", roles: ["coordinator"], reason: "prompt_input_exit" });
  const bare = buildEndRecord({ session_id: SID }, { dir: fresh(), io: { files: { list: () => { throw new Error("none"); } } } });
  assert.equal(bare.pid, null);
  assert.equal(bare.reason, undefined, "no reason in the payload, none in the record");
  assert.deepEqual(bare.roles, []);
});

test("the hook returns in under 1.5 s and the record lands afterwards (detached write)", { tags: ["integration"] }, async () => {
  const state = fresh();
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: SID, cwd: "/w", reason: "clear" }), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state } });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.ok(ms < 1500, `hook took ${ms.toFixed(0)} ms, over the 1.5 s SessionEnd cancel`);
  assert.ok(await until(() => existsSync(endsPath(state))), "the detached child never wrote the record");
  const ends = readEnds(state);
  assert.equal(ends.records.length, 1);
  assert.equal(ends.records[0].session_id, SID);
  assert.equal(ends.records[0].reason, "clear");
  console.log(`session-end hook wall time: ${ms.toFixed(0)} ms`);
});

test("garbage stdin exits 0 silently and writes nothing; a payload with no id logs to errors.log", { tags: ["integration"] }, async () => {
  const state = fresh();
  const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: state };
  const g = spawnSync(process.execPath, [HOOK], { input: "{nope", encoding: "utf8", env });
  assert.equal(g.status, 0);
  assert.equal(g.stdout, "");
  spawnSync(process.execPath, [HOOK], { input: "{}", encoding: "utf8", env });
  assert.ok(await until(() => existsSync(path.join(state, "sessions", "errors.log"))), "an unrecordable payload must leave a trace");
  assert.equal(existsSync(endsPath(state)), false);
});

test("isEnded: an end record plus no live session file is ended; a resumed session (live file, same id) is not", { tags: ["integration"] }, () => {
  const ends = { records: [{ session_id: SID }], malformed: 0 };
  const none = { list: () => [] };
  const resumed = { list: () => ["88.json"], read: () => JSON.stringify({ pid: 88, sessionId: SID }), alive: () => true, exists: () => true };
  assert.equal(isEnded(SID, ends, none), true);
  assert.equal(isEnded(SID, ends, resumed), false);
  assert.equal(isEnded("other", ends, none), false, "no end record: not ended");
});
