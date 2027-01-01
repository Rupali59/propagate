// The dispatch hook and the lane-live hook as processes, for lane admission (propagate#529, #517). The test-queue is a stub script
// named by PROPAGATE_TEST_QUEUE_BIN that logs every call; the usage samples and the widget are temp files, so nothing reads or
// admits against the real machine. Tested by EFFECT: the stub's call log and the pending / registry files, not the hook's own words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DISPATCH = path.join(ROOT, "hooks", "dispatch-model.mjs");
const LANE_LIVE = path.join(ROOT, "hooks", "lane-live.mjs");
const DAY = 24 * 3600 * 1000;

/** One sandbox: state dir, a stub test-queue (exit code and text from files, calls logged), a widget dir and a samples file. */
function sandbox({ queue = { exit: 0, text: "granted" }, samples = "fresh", over = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "lane-admission-hook-"));
  const state = path.join(root, "state");
  mkdirSync(path.join(state, "day"), { recursive: true });
  mkdirSync(path.join(state, "lanes", "live"), { recursive: true });
  const log = path.join(root, "queue.log");
  let bin = path.join(root, "no-such-queue");
  if (queue) {
    bin = path.join(root, "test-queue");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\necho "${queue.text}"\nexit ${queue.exit}\n`);
    chmodSync(bin, 0o755);
  }
  const widget = path.join(root, "widget");
  mkdirSync(path.join(widget, "src", "collect"), { recursive: true });
  writeFileSync(path.join(widget, "src", "collect", "daily-cap.mjs"), `export const dailyCap = () => ({ cap: 20, basis: "test" });\n`);
  writeFileSync(path.join(widget, "src", "collect", "day-used.mjs"), `export const dayUsed = () => ({ status: "ok", usedPct: ${over ? 30 : 5}, baseline: null });\n`);
  const sampleFile = path.join(root, "samples.jsonl");
  if (samples !== "missing") {
    const age = samples === "stale" ? 7 * 3600 * 1000 : 60 * 1000;
    const row = { t: new Date(Date.now() - age).toISOString(), ok: true, week_pct: 40, week_resets_at: new Date(Date.now() + 4 * DAY).toISOString(), cc_cost_week: 900 };
    writeFileSync(sampleFile, JSON.stringify(row) + "\n");
  }
  const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, PROPAGATE_TEST_QUEUE_BIN: bin, PROPAGATE_USAGE_WIDGET_DIR: widget, PROPAGATE_SAMPLES_PATH: sampleFile };
  const dispatch = (prompt, type = "general-purpose") => {
    const r = spawnSync(process.execPath, [DISPATCH], { input: JSON.stringify({ tool_name: "Agent", session_id: "sess-aaaa1111", cwd: root, tool_input: { description: "x", subagent_type: type, prompt } }), encoding: "utf8", env });
    const out = r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : {};
    return { status: r.status, deny: out.permissionDecision === "deny", reason: out.permissionDecisionReason ?? "", ctx: out.additionalContext ?? "" };
  };
  const laneLive = (payload) => spawnSync(process.execPath, [LANE_LIVE], { input: JSON.stringify(payload), encoding: "utf8", env });
  return {
    root, state, dispatch, laneLive,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    pending: () => (existsSync(path.join(state, "lanes", "pending")) ? readdirSync(path.join(state, "lanes", "pending")) : []),
    overrides: () => (existsSync(path.join(state, "day", "overrides.jsonl")) ? readFileSync(path.join(state, "day", "overrides.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

test("units: 0 asks the queue for nothing and is allowed (read-only or docs lane)", { tags: ["integration"] }, () => {
  const sb = sandbox();
  const r = sb.dispatch("edit the docs\nunits: 0");
  assert.equal(r.status, 0);
  assert.equal(r.deny, false);
  assert.deepEqual(sb.calls(), [], "no admit call for units: 0");
  assert.equal(sb.pending().length, 0);
});

test("units: 4 with fewer than 4 free is denied with the numbers and the wait command; nothing is held", { tags: ["integration"] }, () => {
  const sb = sandbox({ queue: { exit: 1, text: "refused: free 2 of 8, need 4" } });
  const r = sb.dispatch("run the full suite\nunits: 4");
  assert.equal(r.deny, true);
  assert.match(r.reason, /free 2 of 8, need 4/);
  assert.match(r.reason, /propagate lanes wait --free 4` with run_in_background and you will be woken when units free/);
  assert.equal(sb.calls().length, 1);
  assert.match(sb.calls()[0], /^admit --units 4 --kind lane --holder lane-sessaaaa-/);
  assert.equal(sb.pending().length, 0);
});

test("a granted admission writes a pending holder; lane start claims it and lane stop releases it", { tags: ["integration"] }, () => {
  const sb = sandbox();
  const r = sb.dispatch("targeted tests\nunits: 2");
  assert.equal(r.deny, false);
  assert.match(r.ctx, /admitted 2 unit\(s\) as lane-sessaaaa-/);
  assert.equal(sb.pending().length, 1);
  const holder = sb.pending()[0].replace(/\.json$/, "");
  sb.laneLive({ hook_event_name: "SubagentStart", session_id: "sess-aaaa1111", agent_id: "agent-1", agent_type: "general-purpose" });
  assert.equal(sb.pending().length, 0, "claimed");
  const entry = JSON.parse(readFileSync(path.join(sb.state, "lanes", "live", "agent-1.json"), "utf8"));
  assert.equal(entry.holder, holder);
  sb.laneLive({ hook_event_name: "SubagentStop", session_id: "sess-aaaa1111", agent_id: "agent-1" });
  assert.deepEqual(sb.calls().at(-1), `release --holder ${holder}`);
  assert.equal(existsSync(path.join(sb.state, "lanes", "live", "agent-1.json")), false);
});

test("a missing test-queue warns 'could not check cores', allows, and holds nothing", { tags: ["integration"] }, () => {
  const sb = sandbox({ queue: null });
  const r = sb.dispatch("work\nunits: 2");
  assert.equal(r.deny, false);
  assert.match(r.ctx, /WARNING: could not check cores/);
  assert.equal(sb.pending().length, 0);
});

test("no units line: the default is named in a warning, and a code lane is admitted at 2", { tags: ["integration"] }, () => {
  const sb = sandbox();
  const r = sb.dispatch("work with no declaration");
  assert.match(r.ctx, /no `units: N` line, so general-purpose defaults to units: 2/);
  assert.match(sb.calls()[0], /^admit --units 2 /);
  const ro = sandbox();
  assert.match(ro.dispatch("look around", "Explore").ctx, /Explore defaults to units: 0/);
  assert.deepEqual(ro.calls(), []);
});

test("units: 0 with test commands in the brief warns that the claim contradicts it, and still asks for no cores", { tags: ["integration"] }, () => {
  const sb = sandbox();
  const r = sb.dispatch("units: 0\nthen run npm test and report");
  assert.equal(r.deny, false);
  assert.match(r.ctx, /says `units: 0` but names test commands/);
  assert.deepEqual(sb.calls(), []);
});

test("quota over today's cap: denies units 1+, warns for units 0; the queue is never asked once quota refused", { tags: ["integration"] }, () => {
  const sb = sandbox({ over: true });
  const d = sb.dispatch("work\nunits: 2");
  assert.equal(d.deny, true);
  assert.match(d.reason, /over today's cap \(30 of 20/);
  assert.deepEqual(sb.calls(), []);
  const w = sb.dispatch("docs\nunits: 0");
  assert.equal(w.deny, false);
  assert.match(w.ctx, /WARNING: quota is over today's cap/);
});

test("quota: a sample older than 6 h and a missing samples file warn 'could not check quota', never read as fine", { tags: ["integration"] }, () => {
  for (const samples of ["stale", "missing"]) {
    const sb = sandbox({ samples });
    const r = sb.dispatch("work\nunits: 2");
    assert.equal(r.deny, false, samples);
    assert.match(r.ctx, /could not check quota/, samples);
  }
  assert.match(sandbox({ samples: "stale" }).dispatch("work\nunits: 2").ctx, /older than 6h/);
});

test("lane_cap_reason overrides a quota or cores refusal, and the use is logged as an event with its reason", { tags: ["integration"] }, () => {
  const sb = sandbox({ over: true, queue: { exit: 1, text: "refused: free 0 of 8, need 2" } });
  assert.equal(sb.dispatch("work\nunits: 2").deny, true);
  const r = sb.dispatch("work\nunits: 2\nlane_cap_reason: the release is blocked on this");
  assert.equal(r.deny, false);
  assert.deepEqual(sb.overrides().map((o) => [o.event, o.reason, o.units]), [["lane_cap_reason", "the release is blocked on this", 2]]);
});

test("a refusal by the model check holds no units: the admission call comes last", { tags: ["integration"] }, () => {
  const sb = sandbox();
  const r = sb.dispatch("fix o/r#1 and o/r#2\nunits: 2");
  assert.equal(r.deny, true, "two issues and no marker is refused");
  assert.deepEqual(sb.calls(), [], "no admit call for a dispatch refused for another reason");
});

test("a lane whose parent session ended is expired by the dispatch hook and its units are released", { tags: ["integration"] }, () => {
  const sb = sandbox();
  // a pid that does not exist and a socket that does not exist: the parent is gone
  const old = { agent_id: "gone-1", agent_type: "general-purpose", session_id: "s-old", started: new Date(Date.now() - 40 * 60000).toISOString(), parent_pid: 2147483000, parent_socket: path.join(sb.root, "no.sock"), holder: "lane-old-9" };
  writeFileSync(path.join(sb.state, "lanes", "live", "gone-1.json"), JSON.stringify(old));
  sb.dispatch("docs\nunits: 0");
  assert.ok(sb.calls().includes("release --holder lane-old-9"), sb.calls().join("|"));
  assert.equal(existsSync(path.join(sb.state, "lanes", "live", "gone-1.json")), true, "reported, never deleted");
});
