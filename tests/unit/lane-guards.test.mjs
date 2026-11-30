// Lane-start guards (propagate#463): the disk guard, the live-lane registry, the cap, and the `lanes live` command.
// Fixtures use fake ids only. statfs is injected; the registry is a temp dir written through the real hook script.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { decide } from "../../hooks/dispatch-model.mjs";
import { laneLimits, diskGuard, capGuard } from "../../lib/lanes/guards.mjs";
import { liveLanes, liveDir, registerLane } from "../../lib/lanes/live.mjs";
import { noWriteAgentTypes } from "../../lib/lanes/agent-types.mjs";
import { lanesCmd } from "../../cli/lanes.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOK = path.join(ROOT, "hooks", "lane-live.mjs");
const GIB = 1024 ** 3;
const NOW = Date.parse("2026-11-29T12:00:00Z");
const LIMITS = { warnGiB: 40, refuseGiB: 30, maxHeavy: 3 };
const statfsOf = (gib) => () => ({ bavail: gib * 1024, bsize: GIB / 1024 });
const tmp = () => mkdtempSync(path.join(tmpdir(), "lane-guards-"));

const dispatch = (prompt = "do the work", type = "general-purpose") => ({
  tool_name: "Agent",
  cwd: "/nowhere",
  tool_input: { description: "x", subagent_type: type, prompt },
});
const lane = (id, type, minutesAgo) => ({ agent_id: id, agent_type: type, ageMs: minutesAgo * 60000 });
const guards = (gib, lanes) => ({ statfs: gib === "fail" ? () => { throw new Error("EIO"); } : statfsOf(gib), limits: LIMITS, lanes });
const none = { live: [], expired: [], unreadable: [] };

// ── the disk guard ───────────────────────────────────────────────────────────────────────────────────────────────

test("disk: 25 GiB refuses naming the free space and the fix", { tags: ["integration"] }, () => {
  const d = decide(dispatch(), null, new Date(), guards(25, none));
  assert.match(d.deny, /only 25\.0 GiB free/);
  assert.match(d.deny, /\/clean/);
  assert.match(d.deny, /propagate worktrees --apply/);
  assert.match(d.deny, /disk_reason/);
});

test("disk: 35 GiB warns and allows; 50 GiB passes silently", { tags: ["integration"] }, () => {
  const warn = decide(dispatch(), null, new Date(), guards(35, none));
  assert.equal(warn.deny, undefined);
  assert.ok(warn.notes.some((n) => /WARNING: 35\.0 GiB free/.test(n)), warn.notes.join("|"));
  const ok = decide(dispatch(), null, new Date(), guards(50, none));
  assert.equal(ok.deny, undefined);
  assert.deepEqual(ok.notes, []);
});

test("disk: the disk_reason escape allows below the floor and says so", { tags: ["integration"] }, () => {
  const d = decide(dispatch("go\ndisk_reason: the lane is a one-line doc fix"), null, new Date(), guards(25, none));
  assert.equal(d.deny, undefined);
  assert.ok(d.notes.some((n) => /overridden.*one-line doc fix/.test(n)));
  assert.match(decide(dispatch("disk_reason:   "), null, new Date(), guards(25, none)).deny, /only 25/, "an empty reason is not an escape");
});

test("disk: a read-only agent type is exempt, even at 5 GiB with 3 heavy lanes live", { tags: ["integration"] }, () => {
  const full = { live: [lane("a1", "general-purpose", 5), lane("a2", "general-purpose", 6), lane("a3", "general-purpose", 7)], expired: [], unreadable: [] };
  for (const t of ["Explore", "Plan", "propagate:edge-settler"]) {
    const d = decide(dispatch("x", t), null, new Date(), guards(5, full));
    assert.equal(d.deny, undefined, `${t} must be exempt`);
    assert.deepEqual(d.notes, []);
  }
});

test("disk: a failed statfs warns and allows, never reads as plenty of space", { tags: ["integration"] }, () => {
  const d = decide(dispatch(), null, new Date(), guards("fail", none));
  assert.equal(d.deny, undefined);
  assert.ok(d.notes.some((n) => /disk not checked: statfs failed \(EIO\)/.test(n)), d.notes.join("|"));
  // and a statfs that returns nonsense is the same failure, not 0 GiB and not infinite
  const g = diskGuard({ dir: "/x", statfs: () => ({ bavail: "x", bsize: 1 }), limits: LIMITS, prompt: "" });
  assert.match(g.note, /statfs failed/);
});

test("limits: defaults 40/30/3, config overrides, env beats config, junk falls back", { tags: ["integration"] }, () => {
  assert.deepEqual(laneLimits({ env: {}, config: {} }), LIMITS);
  assert.deepEqual(laneLimits({ env: {}, config: { lanes: { disk: { warnGiB: 50, refuseGiB: 20 }, maxHeavy: 5 } } }), { warnGiB: 50, refuseGiB: 20, maxHeavy: 5 });
  assert.equal(laneLimits({ env: { PROPAGATE_LANE_REFUSE_GIB: "10", PROPAGATE_LANE_WARN_GIB: "15" }, config: { lanes: { disk: { refuseGiB: 20 } } } }).refuseGiB, 10);
  assert.deepEqual(laneLimits({ env: { PROPAGATE_LANE_WARN_GIB: "lots", PROPAGATE_LANE_MAX_HEAVY: "-2" }, config: { lanes: { disk: { warnGiB: -1 } } } }), LIMITS);
});

// ── the cap ──────────────────────────────────────────────────────────────────────────────────────────────────────

const three = { live: [lane("aaaaaaaa11", "general-purpose", 90), lane("bbbbbbbb22", "propagate:tester", 30), lane("cccccccc33", "general-purpose", 5)], expired: [], unreadable: [] };

test("cap: 3 live heavy lanes and a 4th dispatch is denied, naming all 3", { tags: ["integration"] }, () => {
  const d = decide(dispatch(), null, new Date(), guards(50, three));
  assert.match(d.deny, /3 heavy lanes are already running \(cap 3/);
  for (const id of ["aaaaaaaa", "bbbbbbbb", "cccccccc"]) assert.match(d.deny, new RegExp(id));
  assert.match(d.deny, /lane_cap_reason/);
});

test("cap: 2 live allows; expired entries are not counted; light lanes are not counted", { tags: ["integration"] }, () => {
  const two = { ...three, live: three.live.slice(0, 2) };
  assert.equal(decide(dispatch(), null, new Date(), guards(50, two)).deny, undefined);
  const withExpired = { ...two, expired: [lane("dddddddd44", "general-purpose", 600)] };
  assert.equal(decide(dispatch(), null, new Date(), guards(50, withExpired)).deny, undefined);
  const light = { live: [...two.live, lane("eeeeeeee55", "Explore", 3), lane("ffffffff66", "Plan", 3)], expired: [], unreadable: [] };
  assert.equal(decide(dispatch(), null, new Date(), guards(50, light)).deny, undefined, "Explore and Plan are not heavy");
});

test("cap: a read-only dispatch with 3 live allows; the escape allows a code lane and says so", { tags: ["integration"] }, () => {
  assert.equal(decide(dispatch("x", "Explore"), null, new Date(), guards(50, three)).deny, undefined);
  const d = decide(dispatch("lane_cap_reason: reviewer needs a fourth"), null, new Date(), guards(50, three));
  assert.equal(d.deny, undefined);
  assert.ok(d.notes.some((n) => /lane cap overridden.*reviewer needs a fourth/.test(n)));
});

test("cap: a registry error allows with a warning naming it, and unreadable files are mentioned", { tags: ["integration"] }, () => {
  const d = decide(dispatch(), null, new Date(), guards(50, { error: "registry directory missing (x)" }));
  assert.equal(d.deny, undefined);
  assert.ok(d.notes.some((n) => /lane cap not checked: registry directory missing/.test(n)));
  const u = capGuard({ lanes: { live: [], expired: [], unreadable: ["junk.json"] }, limits: LIMITS, prompt: "", noWrite: noWriteAgentTypes() });
  assert.match(u.note, /1 unreadable/);
});

test("guards are opt-in: decide without them is the pre-#463 behaviour", { tags: ["integration"] }, () => {
  const d = decide(dispatch(), null, new Date());
  assert.equal(d.deny, undefined);
  assert.deepEqual(d.notes, []);
});

// ── the registry and its hook ────────────────────────────────────────────────────────────────────────────────────

const runHook = (state, payload, raw) => spawnSync(process.execPath, [HOOK], { input: raw ?? JSON.stringify(payload), encoding: "utf8", env: { ...process.env, PROPAGATE_STATE_DIR: state } });
const start = (id, type = "general-purpose") => ({ hook_event_name: "SubagentStart", session_id: "sess-0001", agent_id: id, agent_type: type });

test("registry: SubagentStart writes the entry, SubagentStop deletes it, leaving the directory empty", { tags: ["integration"] }, () => {
  const state = tmp();
  const r = runHook(state, start("lane-abc123", "propagate:tester"));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  const file = path.join(liveDir(state), "lane-abc123.json");
  const e = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(e).sort(), ["agent_id", "agent_type", "session_id", "started"]);
  assert.equal(e.agent_type, "propagate:tester");
  assert.equal(liveLanes(liveDir(state)).live.length, 1);
  runHook(state, { ...start("lane-abc123"), hook_event_name: "SubagentStop" });
  assert.deepEqual(readdirSync(liveDir(state)), []);
});

test("registry: garbage stdin, an unknown event and a hostile agent_id exit 0 and write nothing", { tags: ["integration"] }, () => {
  const state = tmp();
  for (const raw of ["not json", "", "[]", JSON.stringify({ hook_event_name: "Stop" })]) {
    const r = runHook(state, null, raw);
    assert.equal(r.status, 0, raw);
    assert.equal(r.stdout, "");
  }
  const evil = runHook(state, start("../../escape"));
  assert.equal(evil.status, 0);
  assert.equal(existsSync(path.join(state, "escape.json")), false);
  assert.equal(existsSync(liveDir(state)) ? readdirSync(liveDir(state)).length : 0, 0);
  assert.match(readFileSync(path.join(state, "lanes", "errors.log"), "utf8"), /no usable agent_id/, "the refusal is attributable");
});

test("registry: an entry past the TTL is expired, not live, and is not deleted; a fresh one is live", { tags: ["integration"] }, () => {
  const dir = tmp();
  registerLane(dir, { agent_id: "old1", agent_type: "general-purpose" }, new Date(NOW - 5 * 3600000));
  registerLane(dir, { agent_id: "new1", agent_type: "general-purpose" }, new Date(NOW - 10 * 60000));
  const r = liveLanes(liveDir(dir), { now: NOW });
  assert.deepEqual(r.live.map((l) => l.agent_id), ["new1"]);
  assert.deepEqual(r.expired.map((l) => l.agent_id), ["old1"]);
  assert.equal(existsSync(path.join(liveDir(dir), "old1.json")), true, "expired entries are reported, never deleted");
  assert.equal(liveLanes(liveDir(dir), { now: NOW, ttlHours: 6 }).expired.length, 0);
});

test("registry: a missing or unreadable directory is {error}, a corrupt file is listed unreadable and counted nowhere", { tags: ["integration"] }, () => {
  const dir = tmp();
  assert.match(liveLanes(path.join(dir, "nope")).error, /registry directory missing/);
  const live = liveDir(dir);
  mkdirSync(live, { recursive: true });
  writeFileSync(path.join(live, "junk.json"), "{nope");
  writeFileSync(path.join(live, "noage.json"), JSON.stringify({ agent_id: "x" }));
  const r = liveLanes(live, { now: NOW });
  assert.deepEqual([r.live.length, r.expired.length], [0, 0]);
  assert.deepEqual(r.unreadable.sort(), ["junk.json", "noage.json"]);
});

// ── propagate lanes live ─────────────────────────────────────────────────────────────────────────────────────────

test("lanes live: lists live and expired with heavy/light, --json is structured, a missing registry is exit 2", { tags: ["integration"] }, async () => {
  const state = tmp();
  registerLane(state, { agent_id: "heavy1", agent_type: "general-purpose" }, new Date(NOW - 20 * 60000));
  registerLane(state, { agent_id: "light1", agent_type: "Explore" }, new Date(NOW - 5 * 60000));
  registerLane(state, { agent_id: "stale1", agent_type: "general-purpose" }, new Date(NOW - 9 * 3600000));
  const lines = [];
  assert.equal(await lanesCmd(["live"], { dir: liveDir(state), now: NOW, out: (s) => lines.push(s) }), 0);
  assert.match(lines.join("\n"), /live    heavy  general-purpose  heavy1  20m/);
  assert.match(lines.join("\n"), /live    light  Explore  light1/);
  assert.match(lines.join("\n"), /expired heavy  general-purpose  stale1/);
  assert.match(lines.at(-1), /2 live \(1 heavy\), 1 expired/);
  const j = [];
  await lanesCmd(["live", "--json"], { dir: liveDir(state), now: NOW, out: (s) => j.push(s) });
  const o = JSON.parse(j.join(""));
  assert.deepEqual([o.live.length, o.expired.length], [2, 1]);
  const e = [];
  assert.equal(await lanesCmd(["live"], { dir: path.join(state, "none"), err: (s) => e.push(s) }), 2);
  assert.match(e[0], /registry directory missing/);
  assert.equal(await lanesCmd(["bogus"], { err: () => {} }), 2);
});
