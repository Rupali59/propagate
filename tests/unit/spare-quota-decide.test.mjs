/**
 * spare-quota decision (propagate#551): 84 starts, 86 skips, a stale, missing or empty sampler reads as
 * `usage unknown` and never as room, and any day but the reset morning starts nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { decide, latestOkSample } from "../../lib/spare-quota/decide.mjs";

// A Sunday 08:05 local, four and a half hours before the reset at 12:30 the same local day.
const RESET = new Date(2026, 11, 13, 12, 30, 0);
const NOW = new Date(2026, 11, 13, 8, 5, 0);
const sampleAt = (when, week_pct, extra = {}) => ({ ok: true, t: when.toISOString(), week_pct, week_resets_at: RESET.toISOString(), ...extra });
const minutesBefore = (d, m) => new Date(d.getTime() - m * 60000);

test("84 percent on the reset morning starts", { tags: ["unit"] }, () => {
  const r = decide({ sample: sampleAt(minutesBefore(NOW, 5), 84), now: NOW });
  assert.equal(r.decision, "start");
  assert.equal(r.why, "start");
});

test("exactly the threshold (85) still starts: the comparison is at or below", { tags: ["unit"] }, () => {
  assert.equal(decide({ sample: sampleAt(minutesBefore(NOW, 5), 85), now: NOW }).decision, "start");
});

test("86 percent skips as no bandwidth, naming the reading", { tags: ["unit"] }, () => {
  const r = decide({ sample: sampleAt(minutesBefore(NOW, 5), 86), now: NOW });
  assert.equal(r.decision, "skipped");
  assert.equal(r.why, "no-bandwidth");
  assert.equal(r.reason, "skipped: no bandwidth (week 86%)");
});

test("a sample 3 hours old skips as usage unknown, even when the week has room", { tags: ["unit"] }, () => {
  const r = decide({ sample: sampleAt(minutesBefore(NOW, 180), 10), now: NOW });
  assert.equal(r.why, "usage-unknown");
  assert.match(r.reason, /usage unknown.*180 min old, over 120 min/);
});

test("a missing sampler file skips as usage unknown with the reason", { tags: ["unit"] }, () => {
  const r = decide({ sample: null, unreadable: "no sampler file at /x", now: NOW });
  assert.equal(r.why, "usage-unknown");
  assert.match(r.reason, /no sampler file at \/x/);
});

test("a sampler with no ok sample skips as usage unknown", { tags: ["unit"] }, () => {
  const { sample } = latestOkSample('{"ok":false,"t":"2026-12-13T08:00:00Z"}\nnot json\n');
  assert.equal(sample, null);
  assert.equal(decide({ sample, now: NOW }).why, "usage-unknown");
});

test("a sample with no week_pct is unknown, never room", { tags: ["unit"] }, () => {
  const r = decide({ sample: sampleAt(minutesBefore(NOW, 5), null), now: NOW });
  assert.equal(r.why, "usage-unknown");
});

test("a non-reset day skips as not the reset morning, whatever the usage", { tags: ["unit"] }, () => {
  const tuesday = new Date(2026, 11, 8, 8, 5, 0);
  const r = decide({ sample: sampleAt(minutesBefore(tuesday, 5), 10), now: tuesday });
  assert.equal(r.decision, "skipped");
  assert.equal(r.why, "not-reset-morning");
  assert.equal(r.reason, "skipped: not the reset morning");
});

test("after the reset on the reset day also skips", { tags: ["unit"] }, () => {
  const after = new Date(2026, 11, 13, 13, 0, 0);
  assert.equal(decide({ sample: sampleAt(minutesBefore(after, 5), 10), now: after }).why, "not-reset-morning");
});

test("latestOkSample takes the newest ok line and counts malformed ones", { tags: ["unit"] }, () => {
  const text = [
    JSON.stringify({ ok: true, t: "2026-12-13T07:00:00+05:30", week_pct: 1 }),
    JSON.stringify({ ok: true, t: "2026-12-13T08:00:00+05:30", week_pct: 2 }),
    JSON.stringify({ ok: false, t: "2026-12-13T09:00:00+05:30", week_pct: 3 }),
    "{broken",
  ].join("\n");
  const r = latestOkSample(text);
  assert.equal(r.sample.week_pct, 2);
  assert.equal(r.malformed, 1);
});
