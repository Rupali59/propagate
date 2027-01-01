// SubagentStart prunes the records of lanes whose session is gone (propagate#647, #634): units first, then the file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { pruneDeadLanes } from "../../lib/lanes/prune.mjs";
import { cleanerRow } from "../../lib/glance/cleaner.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "lane-live.mjs");

function fixture() {
  const state = mkdtempSync(path.join(tmpdir(), "lane-prune-"));
  const dir = path.join(state, "lanes", "live");
  mkdirSync(dir, { recursive: true });
  const put = (id, extra = {}) => writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ agent_id: id, agent_type: "general-purpose", session_id: "s", started: new Date().toISOString(), ...extra }));
  const dead = { parent_pid: 2147483000, parent_socket: path.join(state, "gone.sock") };
  const alive = { parent_pid: process.pid, parent_socket: dir };
  const rows = () => (existsSync(path.join(state, "lanes", "pruned.jsonl")) ? readFileSync(path.join(state, "lanes", "pruned.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { state, dir, put, dead, alive, rows, names: () => readdirSync(dir).sort() };
}

test("dead parent: units are released before the record goes; live and young parentless records stay", { tags: ["integration"] }, () => {
  const f = fixture();
  f.put("gone", { ...f.dead, holder: "lane-h1" });
  f.put("here", f.alive);
  f.put("noparent-young");
  f.put("noparent-old", { started: new Date(Date.now() - 8 * 86400000).toISOString() });
  const seen = [];
  const out = pruneDeadLanes(f.state, { release: ({ holder }) => { seen.push([holder, existsSync(path.join(f.dir, "gone.json"))]); return { ok: true }; } });
  assert.deepEqual(seen, [["lane-h1", true]], "released while the record was still there");
  assert.deepEqual(out.map((o) => o.pruned).sort(), ["gone", "noparent-old"]);
  assert.deepEqual(f.names(), ["here.json", "noparent-young.json"]);
});

test("the verdict says whether the stop fired", { tags: ["integration"] }, () => {
  const f = fixture();
  mkdirSync(path.join(f.state, "costs"));
  writeFileSync(path.join(f.state, "costs", "2027-01.jsonl"), JSON.stringify({ agent_id: "stopped" }) + "\n");
  writeFileSync(path.join(f.state, "lanes", "errors.log"), "2027-01-01 SubagentStop stopped: EACCES\n");
  f.put("stopped", f.dead);
  f.put("silent", f.dead);
  pruneDeadLanes(f.state, {});
  const by = Object.fromEntries(f.rows().map((r) => [r.pruned, r]));
  assert.equal(by.stopped.verdict, "delete-failed");
  assert.match(by.stopped.errors[0], /EACCES/);
  assert.equal(by.silent.verdict, "stop-never-fired");
  assert.equal(by.silent.errors, undefined);
});

test("the SubagentStart hook prunes through the real test-queue release, and registers its own lane", { tags: ["integration"] }, () => {
  const f = fixture();
  const log = path.join(f.state, "queue.log");
  const bin = path.join(f.state, "test-queue");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`);
  chmodSync(bin, 0o755);
  f.put("gone", { ...f.dead, holder: "lane-h2" });
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: "SubagentStart", agent_id: "fresh", agent_type: "x", session_id: "s" }), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: f.state, PROPAGATE_TEST_QUEUE_BIN: bin } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(log, "utf8"), /release --holder lane-h2/);
  assert.deepEqual(f.names(), ["fresh.json"]);
});

test("the glance does not count a lane whose parent is gone", { tags: ["integration"] }, () => {
  const f = fixture();
  f.put("gone", f.dead);
  f.put("here", f.alive);
  const cleanerDir = mkdtempSync(path.join(tmpdir(), "lane-prune-cleaner-"));
  mkdirSync(path.join(cleanerDir, "logs"));
  const now = Date.now();
  writeFileSync(path.join(cleanerDir, "logs", "last-audit.json"), JSON.stringify({ schema_version: 1, free_kb: 1048576, domains: { worktrees: { at: new Date(now).toISOString() } } }));
  assert.match(cleanerRow({ cleanerDir, now, lanesDir: f.dir }).working.what, /lanes 1\/\d+ \(\+1 stale\)/);
});
