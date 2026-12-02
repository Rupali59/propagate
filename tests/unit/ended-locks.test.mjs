// doctor's ended-owner worktree locks (propagate#523, D1.6): report only, never unlock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { checkEndedLocks, parseLocked } from "../../lib/report/doctor/ended-locks.mjs";
import { Reporter } from "../../lib/report/doctor/reporter.mjs";

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "ended-locks-")));
let n = 0;
const ENDED = "d652aba2-6fb7-4373-ab27-542f2c57ea68";
const LIVE = "04905f6e-a1ef-4d88-8470-f7d4ef542723";
function stateWith(records) {
  const dir = path.join(scratch, `s${n++}`);
  mkdirSync(path.join(dir, "sessions"), { recursive: true });
  if (records) writeFileSync(path.join(dir, "sessions", "ends.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return dir;
}
const porcelain = [
  `worktree /w/a\nHEAD aaa\nbranch refs/heads/feat/1-a\nlocked active: lane, session ${ENDED}; unlock when merged`,
  `worktree /w/b\nHEAD bbb\nbranch refs/heads/feat/2-b\nlocked active: lane, session ${LIVE}; unlock when merged`,
  `worktree /w/c\nHEAD ccc\nbranch refs/heads/feat/3-c\nlocked`,
  `worktree /w/d\nHEAD ddd\nbranch refs/heads/main`,
].join("\n\n") + "\n";
const run = (state, io = {}, list = () => porcelain) => {
  const reporter = new Reporter();
  const r = checkEndedLocks({ reporter, stateDirPath: state, list, io });
  return { r, entries: reporter.drain() };
};
const none = { list: () => [] };

test("parseLocked reads locked worktrees with and without a reason, and skips unlocked ones", { tags: ["unit"] }, () => {
  const l = parseLocked(porcelain);
  assert.equal(l.length, 3);
  assert.deepEqual(l.map((x) => x.path), ["/w/a", "/w/b", "/w/c"]);
  assert.equal(l[2].locked, "");
});

test("a lock owned by an ended session is listed; a lock owned by a live (resumed) one is not", { tags: ["unit"] }, () => {
  const state = stateWith([{ session_id: ENDED, name: "gone", ended_at: "2026-12-01T00:00:00Z" }, { session_id: LIVE, ended_at: "2026-12-01T00:00:00Z" }]);
  const io = { list: () => ["9.json"], read: () => JSON.stringify({ pid: 9, sessionId: LIVE }), alive: () => true, exists: () => true };
  const { r, entries } = run(state, io);
  assert.equal(r.ended, 1);
  const warns = entries.filter((e) => e.kind === "warn");
  assert.equal(warns.length, 1);
  assert.match(warns[0].detail, /\/w\/a/);
  assert.doesNotMatch(warns[0].detail, /\/w\/b/);
});

test("no end record means an explicit 'none recorded', never a clean line", { tags: ["unit"] }, () => {
  const { r, entries } = run(stateWith(null), none);
  assert.equal(r.ended, null);
  assert.ok(entries.some((e) => /none recorded yet/.test(e.detail)));
  assert.ok(!entries.some((e) => e.kind === "warn"));
});

test("a failed worktree listing is inconclusive, not a pass", { tags: ["unit"] }, () => {
  const { entries } = run(stateWith([{ session_id: ENDED }]), none, () => { throw new Error("not a repo"); });
  assert.ok(entries.some((e) => e.kind === "inconclusive"));
});

test("the check's only git call is the injected listing (report only: no unlock, no remove)", { tags: ["unit"] }, () => {
  const calls = [];
  run(stateWith([{ session_id: ENDED }]), none, (cwd) => { calls.push(cwd); return porcelain; });
  assert.equal(calls.length, 1);
});
