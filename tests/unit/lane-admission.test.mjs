// Lane admission (propagate#529, #517): units declared in a brief, quota from the usage samples, cores from the queue, the wait
// command, and the lane's parent session. Pure decisions and in-process commands only; the hook as a process is
// tests/hooks/lane-admission-hook.test.mjs. Fixtures use fake ids, pids and paths only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseUnits, resolveUnits, quotaOf, quotaGuard, admitCores, releaseCores, coresRefusal, findSessionAncestor, parentAlive, writePending, readPending, claimPending, sweepPending, newHolder, WAIT_HINT } from "../../lib/lanes/admission.mjs";
import { liveLanes, liveDir, registerLane, unregisterLane } from "../../lib/lanes/live.mjs";
import { admitDispatch, releaseExpired, decide } from "../../hooks/dispatch-model.mjs";
import { lanesCmd } from "../../cli/lanes.mjs";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const tmp = () => mkdtempSync(path.join(tmpdir(), "lane-admission-"));
const run = (status, stdout = "", error) => () => ({ status, stdout, stderr: "", error });

// ── units ────────────────────────────────────────────────────────────────────────────────────────────────────────

test("units: parsed from a line of the brief; absent, junk and out-of-range are not a number", { tags: ["unit"] }, () => {
  assert.deepEqual(parseUnits("x\nunits: 4\ny"), { units: 4 });
  assert.deepEqual(parseUnits("  Units:   0  "), { units: 0 });
  assert.equal(parseUnits("no line").units, null);
  assert.match(parseUnits("units: lots").bad, /not a whole number/);
  assert.match(parseUnits("units: 99").bad, /0 to 16/);
  assert.equal(parseUnits("the units: 4 are sentence text").units, null, "the line must start the line");
});

test("units: no line defaults by agent type (read-only 0, others 2) and the warning names the default", { tags: ["unit"] }, () => {
  const code = resolveUnits({ prompt: "do it", readOnly: false, type: "general-purpose" });
  assert.equal(code.units, 2);
  assert.equal(code.declared, false);
  assert.match(code.notes[0], /no `units: N` line.*general-purpose defaults to units: 2/);
  const ro = resolveUnits({ prompt: "look", readOnly: true, type: "Explore" });
  assert.equal(ro.units, 0);
  assert.match(ro.notes[0], /Explore defaults to units: 0/);
});

test("units: a declared count is used silently", { tags: ["unit"] }, () => {
  const r = resolveUnits({ prompt: "go\nunits: 4", readOnly: false, type: "general-purpose" });
  assert.deepEqual([r.units, r.declared, r.notes], [4, true, []]);
});

test("units: 0 beside a test command warns that the claim contradicts the brief, for each command family", { tags: ["unit"] }, () => {
  for (const cmd of ["npm test", "npm run test", "node --test tests/x.mjs", "vitest run", "pytest -q", "test-queue run --profile lane -- ls"]) {
    const r = resolveUnits({ prompt: `units: 0\nrun ${cmd} first`, readOnly: false, type: "general-purpose" });
    assert.equal(r.units, 0);
    assert.ok(r.notes.some((n) => /says `units: 0` but names test commands/.test(n)), `${cmd}: ${r.notes.join("|")}`);
  }
  assert.deepEqual(resolveUnits({ prompt: "units: 0\nedit the docs", readOnly: false, type: "general-purpose" }).notes, []);
  assert.deepEqual(resolveUnits({ prompt: "units: 2\nrun npm test", readOnly: false, type: "general-purpose" }).notes, [], "a lane that declares units may run tests");
});

// ── quota ────────────────────────────────────────────────────────────────────────────────────────────────────────

const widget = (used, cap) => ({ dayUsed: () => ({ status: "ok", usedPct: used, baseline: null }), dailyCap: () => ({ cap, basis: "test" }) });
const sample = (minutesAgo) => ({ t: new Date(NOW - minutesAgo * 60000).toISOString(), ok: true, week_pct: 40, week_resets_at: "2026-12-06T07:00:00Z", cc_cost_week: 900 });

test("quota: the day-open computation decides over / ok; a stale sample and a missing widget are 'unknown' with the reason", { tags: ["unit"] }, () => {
  assert.deepEqual(quotaOf({ rows: [sample(10)], now: NOW, widget: widget(30, 20) }), { state: "over", used: 30, cap: 20 });
  assert.deepEqual(quotaOf({ rows: [sample(10)], now: NOW, widget: widget(10, 20) }), { state: "ok", used: 10, cap: 20 });
  const stale = quotaOf({ rows: [sample(7 * 60)], now: NOW, widget: widget(10, 20) });
  assert.equal(stale.state, "unknown");
  assert.match(stale.reason, /older than 6h/);
  assert.match(quotaOf({ rows: [], now: NOW, widget: widget(1, 2) }).reason, /no ok:true sample/);
  assert.match(quotaOf({ rows: [sample(1)], now: NOW, widget: null, widgetMissing: "import failed (ENOENT)" }).reason, /not configured.*import failed/);
  assert.match(quotaOf({ rows: [], now: NOW, widget: widget(1, 2), samplesNote: "no samples file" }).reason, /no samples file/);
});

test("quota: over the cap denies units 1+, warns for units 0; unknown warns, never passes silently", { tags: ["unit"] }, () => {
  const over = { state: "over", used: 30, cap: 20 };
  const d = quotaGuard({ quota: over, units: 2 });
  assert.match(d.deny, /over today's cap \(30 of 20/);
  assert.match(d.deny, /propagate lanes wait/);
  assert.equal(quotaGuard({ quota: over, units: 0 }).deny, undefined);
  assert.match(quotaGuard({ quota: over, units: 0 }).note, /WARNING.*units: 0, so it runs/);
  assert.match(quotaGuard({ quota: over, units: 2, overridden: "release is blocked" }).note, /overridden.*release is blocked/);
  assert.match(quotaGuard({ quota: { state: "unknown", reason: "latest ok:true sample is older than 6h" }, units: 4 }).note, /could not check quota.*UNCHECKED/);
  assert.deepEqual(quotaGuard({ quota: { state: "ok", used: 1, cap: 20 }, units: 4 }), {});
  assert.match(quotaGuard({ quota: undefined, units: 1 }).note, /quota not checked/);
});

// ── cores ────────────────────────────────────────────────────────────────────────────────────────────────────────

test("cores: exit 0 granted, 1 refused with the numbers, 2 and a missing binary are 'unknown', never granted", { tags: ["unit"] }, () => {
  const args = { units: 4, holder: "lane-ab12-x" };
  assert.equal(admitCores({ ...args, run: run(0, "granted 4 unit(s)") }).state, "granted");
  const refused = admitCores({ ...args, run: run(1, "refused: free 2 of 8, need 4") });
  assert.deepEqual([refused.state, refused.text], ["refused", "refused: free 2 of 8, need 4"]);
  assert.equal(admitCores({ ...args, run: run(2, "could not read cores") }).state, "unknown");
  const missing = admitCores({ ...args, run: run(null, "", Object.assign(new Error("x"), { code: "ENOENT" })) });
  assert.equal(missing.state, "unknown");
  assert.match(missing.text, /not installed/);
});

test("cores: the call is `admit --units N --kind lane --holder <id>`, with --pid only when a parent is known", { tags: ["unit"] }, () => {
  const seen = [];
  const spy = (bin, a) => (seen.push([bin, a]), { status: 0, stdout: "ok" });
  admitCores({ units: 2, holder: "h1", pid: 4242, bin: "tq", run: spy });
  admitCores({ units: 1, holder: "h2", bin: "tq", run: spy });
  assert.deepEqual(seen[0], ["tq", ["admit", "--units", "2", "--kind", "lane", "--holder", "h1", "--pid", "4242"]]);
  assert.deepEqual(seen[1][1], ["admit", "--units", "1", "--kind", "lane", "--holder", "h2"]);
  releaseCores({ holder: "h1", bin: "tq", run: spy });
  assert.deepEqual(seen[2], ["tq", ["release", "--holder", "h1"]]);
});

test("cores: every refusal names the wait command", { tags: ["unit"] }, () => {
  const m = coresRefusal({ units: 4, text: "refused: free 2 of 8, need 4" });
  assert.match(m, /free 2 of 8, need 4/);
  assert.ok(m.includes(WAIT_HINT(4)));
  assert.match(m, /propagate lanes wait --free 4` with run_in_background and you will be woken when units free/);
});

test("admitDispatch: granted writes a pending holder; refused denies with the wait command; unknown warns and holds nothing", { tags: ["unit"] }, () => {
  const state = tmp();
  const input = { session_id: "sess-abcdef12", tool_input: { subagent_type: "general-purpose" } };
  const d = { admit: { units: 2, override: null } };
  const none = () => null;
  const g = admitDispatch({ d, input, state, admit: () => ({ state: "granted", text: "ok" }), find: none, sweep: () => [] });
  assert.match(g.note, /admitted 2 unit\(s\) as lane-sessabcd-/);
  assert.equal(readPending(state).length, 1);
  const r = admitDispatch({ d, input, state, admit: () => ({ state: "refused", text: "free 1 of 8, need 2" }), find: none, sweep: () => [] });
  assert.match(r.deny, /free 1 of 8, need 2/);
  assert.match(r.deny, /propagate lanes wait --free 2/);
  assert.equal(readPending(state).length, 1, "a refusal holds nothing");
  const o = admitDispatch({ d: { admit: { units: 2, override: "emergency fix" } }, input, state, admit: () => ({ state: "refused", text: "x" }), find: none, sweep: () => [] });
  assert.equal(o.deny, undefined);
  assert.match(o.note, /overridden.*emergency fix/);
  const u = admitDispatch({ d, input, state, admit: () => ({ state: "unknown", text: "`test-queue` is not installed" }), find: none, sweep: () => [] });
  assert.equal(u.deny, undefined);
  assert.match(u.note, /could not check cores.*UNADMITTED/);
  assert.doesNotMatch(u.note, /admitted|granted/, "a missing queue never reads as an admission");
  assert.equal(readPending(state).length, 1);
});

test("decide: units 1+ requests admission, units 0 does not, and a deny clears the request", { tags: ["unit"] }, () => {
  const g = { statfs: () => ({ bavail: 100 * 1024 ** 2, bsize: 1024 }), limits: { warnGiB: 40, refuseGiB: 30, maxHeavy: 3 }, quota: { state: "ok", used: 1, cap: 20 } };
  const p = (units, extra = "") => ({ tool_name: "Agent", cwd: "/nowhere", tool_input: { subagent_type: "general-purpose", prompt: `go\nunits: ${units}${extra}` } });
  assert.deepEqual(decide(p(4), null, new Date(), g).admit, { units: 4, override: null });
  assert.equal(decide(p(0), null, new Date(), g).admit, null);
  const over = decide(p(4), null, new Date(), { ...g, quota: { state: "over", used: 30, cap: 20 } });
  assert.ok(over.deny);
  assert.equal(over.admit, null);
});

// ── #517: the parent session of a lane ───────────────────────────────────────────────────────────────────────────

test("session ancestor: the nearest ancestor that owns a socket; none found is null", { tags: ["unit"] }, () => {
  const tree = { 500: 400, 400: 300, 300: 1 };
  const ppidOf = (pid) => tree[pid] ?? null;
  assert.deepEqual(findSessionAncestor(500, { ppidOf, exists: (p) => p.endsWith("/400.sock"), sockDir: "/s" }), { pid: 400, socket: "/s/400.sock" });
  assert.equal(findSessionAncestor(500, { ppidOf, exists: () => false, sockDir: "/s" }), null);
});

test("parentAlive: needs the pid AND the socket; an entry without parent fields is left to the TTL", { tags: ["unit"] }, () => {
  const e = { parent_pid: 4242, parent_socket: "/s/4242.sock" };
  assert.equal(parentAlive(e, { alive: () => true, exists: () => true }), true);
  assert.equal(parentAlive(e, { alive: () => false, exists: () => true }), false, "pid gone");
  assert.equal(parentAlive(e, { alive: () => true, exists: () => false }), false, "socket gone (a reused pid)");
  assert.equal(parentAlive({ agent_id: "old" }, { alive: () => false, exists: () => false }), true);
});

test("#517: a lane whose parent session ended is expired and not counted; a lane of a live parent still is", { tags: ["unit"] }, () => {
  const state = tmp();
  registerLane(state, { agent_id: "gone1", agent_type: "general-purpose", session_id: "s-old", parent_pid: 111, parent_socket: "/s/111.sock", holder: "lane-old-1" }, new Date(NOW - 50 * 60000));
  registerLane(state, { agent_id: "here1", agent_type: "general-purpose", session_id: "s-now", parent_pid: 222, parent_socket: "/s/222.sock" }, new Date(NOW - 50 * 60000));
  registerLane(state, { agent_id: "legacy1", agent_type: "general-purpose" }, new Date(NOW - 50 * 60000));
  const alive = (e) => parentAlive(e, { alive: (pid) => pid === 222, exists: () => true });
  const r = liveLanes(liveDir(state), { now: NOW, parentAlive: alive });
  assert.deepEqual(r.live.map((l) => l.agent_id).sort(), ["here1", "legacy1"]);
  assert.deepEqual(r.expired.map((l) => [l.agent_id, l.expired_reason]), [["gone1", "parent session ended"]]);
  assert.equal(existsSync(path.join(liveDir(state), "gone1.json")), true, "reported, never deleted");
  // the default (no liveness function) counts it, which is the behaviour #517 reports
  assert.equal(liveLanes(liveDir(state), { now: NOW }).live.length, 3);
});

test("#517: the units of an expired lane are released, once per holder, and only holders that exist", { tags: ["unit"] }, () => {
  const released = [];
  const n = releaseExpired({ expired: [{ holder: "lane-old-1" }, { agent_id: "no-holder" }, { holder: "lane-old-2" }] }, ({ holder }) => released.push(holder));
  assert.deepEqual(released, ["lane-old-1", "lane-old-2"]);
  assert.equal(n, 2);
  assert.equal(releaseExpired({ error: "x" }, () => assert.fail("nothing to release")), 0);
});

test("pending holders: claimed once by the same session and agent type, never by another; unclaimed ones are swept and released", { tags: ["unit"] }, () => {
  const state = tmp();
  writePending(state, { holder: "lane-aaaa-1", session_id: "s1", agent_type: "propagate:tester", units: 2 }, NOW);
  writePending(state, { holder: "lane-bbbb-2", session_id: "s2", agent_type: "general-purpose", units: 1 }, NOW);
  assert.equal(claimPending(state, "s1", "general-purpose", NOW), null, "another agent type");
  assert.equal(claimPending(state, "s3", "propagate:tester", NOW), null, "another session");
  assert.equal(claimPending(state, "s1", "propagate:tester", NOW + 1000), "lane-aaaa-1");
  assert.equal(claimPending(state, "s1", "propagate:tester", NOW + 1000), null, "claimed once");
  const rel = [];
  assert.deepEqual(sweepPending(state, { now: NOW + 20 * 60000, release: ({ holder }) => rel.push(holder) }), ["lane-bbbb-2"]);
  assert.deepEqual(rel, ["lane-bbbb-2"]);
  assert.equal(readPending(state).length, 0);
  assert.match(newHolder("sess-1234abcd", NOW), /^lane-sess1234-/);
});

test("unregisterLane hands back the holder the entry carried", { tags: ["unit"] }, () => {
  const state = tmp();
  registerLane(state, { agent_id: "withh", agent_type: "general-purpose", holder: "lane-x-1" });
  assert.deepEqual(unregisterLane(state, { agent_id: "withh" }), { ok: true, holder: "lane-x-1" });
  assert.deepEqual(unregisterLane(state, { agent_id: "withh" }), { ok: true });
});

// ── propagate lanes wait ─────────────────────────────────────────────────────────────────────────────────────────

test("lanes wait: wraps `test-queue wait`; 0, 124, 1 and 2 pass through; a missing binary is 2 and says so", { tags: ["component"] }, async () => {
  const calls = [];
  const mk = (status, stdout = "", stderr = "", error) => (bin, a) => (calls.push([bin, a]), { status, stdout, stderr, error });
  const go = async (args, r) => {
    const out = [];
    const err = [];
    const code = await lanesCmd(["wait", ...args], { run: r, bin: "tq", out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  assert.deepEqual(await go(["--free", "2"], mk(0, "free 8 of 8: 2 available")), { code: 0, out: "free 8 of 8: 2 available", err: "" });
  assert.deepEqual(calls[0], ["tq", ["wait", "--free", "2"]]);
  assert.equal((await go(["--free", "4", "--timeout", "30"], mk(124, "", "timed out"))).code, 124);
  assert.deepEqual(calls[1][1], ["wait", "--free", "4", "--timeout", "30"]);
  assert.equal((await go(["--free", "12"], mk(1, "", "exceeds the whole budget"))).code, 1);
  assert.equal((await go(["--free", "1"], mk(2, "", "could not read cores"))).code, 2);
  const missing = await go(["--free", "1"], mk(null, "", "", Object.assign(new Error("x"), { code: "ENOENT" })));
  assert.equal(missing.code, 2);
  assert.match(missing.err, /could not check cores.*not installed/);
});

test("lanes wait: --free is required and must be a whole number of 1 or more; unknown arguments are exit 2", { tags: ["component"] }, async () => {
  for (const args of [[], ["--free"], ["--free", "0"], ["--free", "x"], ["--free", "1", "--bogus"], ["--timeout", "5"]]) {
    const err = [];
    assert.equal(await lanesCmd(["wait", ...args], { run: () => assert.fail("must not call the queue"), err: (s) => err.push(s) }), 2, args.join(" "));
    assert.match(err.join("\n"), /usage: propagate lanes wait --free N/);
  }
});
