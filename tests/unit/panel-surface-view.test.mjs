/**
 * propagate-panel/surface-view.mjs (propagate#571): the Swift queue panel's sections as panel blocks, the gaps as
 * "can't tell", and the parity test that a dropped block turns red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import * as real from "../../propagate-panel/surface-view.mjs";
import { REPO, mutated } from "./panel-helpers.mjs";

const swift = JSON.parse(fs.readFileSync(path.join(REPO, "tests/fixtures/swift-queue-sections.json"), "utf8"));
const payload = () => JSON.parse(fs.readFileSync(path.join(REPO, "tests/fixtures/panel-surface-payload.json"), "utf8"));
const NOW = Date.parse("2026-12-22T08:03:00Z");

/** The parity property, over any copy of the module: every Swift section has a drawn, non-empty panel block. */
function checkParity(mod) {
  assert.ok(swift.sections.length >= 6, `only ${swift.sections.length} Swift sections recorded: the fixture has gone blind`);
  const drawn = new Map(mod.blockLines(mod.surfaceView(payload(), NOW)).map((b) => [b.key, b]));
  for (const s of swift.sections) {
    assert.ok(mod.BLOCKS.includes(s.panel), `Swift section ${s.swift} has no panel block ${s.panel}`);
    const b = drawn.get(s.panel);
    assert.ok(b && b.lines.length > 0, `Swift section ${s.swift}: the panel draws no block ${s.panel}`);
  }
}

test("parity: each Swift section has a panel block, drawn from the same payload", { tags: ["contract"] }, () => {
  checkParity(real);
  assert.deepEqual(real.BLOCKS, swift.sections.map((s) => s.panel));
});

test("parity: the eight health pills are the Swift panel's, in its order", { tags: ["contract"] }, () => {
  const h = real.surfaceView(payload(), NOW).blocks.health;
  assert.deepEqual(h.pills.map((p) => p.label), swift.healthPills);
  assert.equal(swift.healthPills.length, 8);
});

test("parity: the queue block carries each Swift part", { tags: ["contract"] }, () => {
  const q = real.surfaceView(payload(), NOW).blocks.queue;
  for (const part of swift.queueParts) assert.ok(part in q, `queue part ${part} missing`);
});

test("mutation: dropping a block from the view turns the parity test red", { tags: ["contract"] }, async () => {
  const m = await mutated("surface-view.mjs", `start: startBlock(payload.leverage), health: healthBlock(payload.health),`, `start: startBlock(payload.leverage),`);
  assert.throws(() => checkParity(m), assert.AssertionError);
});

test("mutation: dropping a name from BLOCKS turns it red too", { tags: ["contract"] }, async () => {
  const m = await mutated("surface-view.mjs", `"keeping", "start"`, `"start"`);
  assert.throws(() => checkParity(m), assert.AssertionError);
});

test("the fixture's numbers come through as words", { tags: ["unit"] }, () => {
  const lines = Object.fromEntries(real.blockLines(real.surfaceView(payload(), NOW)).map((b) => [b.key, b.lines.map((l) => l.text)]));
  assert.equal(lines.queue[0], "118 to judge of 278 in queue");
  assert.equal(lines.queue[1], "118 to judge · 76 pick a side · 84 blocked");
  assert.match(lines.queue[2], /10 parked · 40 broken/);
  assert.match(lines.queue[3], /246 over 15d/);
  assert.match(lines.queue[4], /71 drifted · 78 reversed · 129 both sides · 1 unmatched/);
  assert.equal(lines.keeping[0], "179 judged in 14 days");
  assert.equal(lines.keeping[1].length, 3);
  assert.match(lines.start[0], /REGISTRY\.md → MEASURE\.md {2}settling it frees 15 blocked/);
  assert.match(lines.start[2], /never verified · settling it frees 8 blocked/);
  assert.equal(lines.start.length, 4, "an edge that frees nothing is not offered");
  assert.ok(lines.health.includes("Discovery 1 fail") && lines.health.includes("Workspaces 2 fail") && lines.health.includes("Something else failing"));
  assert.ok(lines.foot.includes("core: 18959 chars OVER the instruction budget"));
  assert.ok(lines.foot.includes("updated 3 min ago") && lines.foot.includes("doctor 5 min ago"));
  assert.equal(real.surfaceView(payload(), NOW).blocks.changed.text, "145 changed in 7 days");
});

test("every gap says can't tell and why, never a zero", { tags: ["unit"] }, () => {
  const v = real.surfaceView({ generatedAt: "2026-12-22T08:00:00Z" }, NOW);
  const all = real.blockLines(v);
  assert.equal(all.length, 6);
  const text = all.flatMap((b) => b.lines.map((l) => l.text)).join("\n");
  assert.match(text, /can’t tell — missing from the payload/);
  assert.match(text, /can’t tell — verdict history: missing from the payload/);
  assert.match(text, /can’t tell — health: missing from the payload/);
  assert.match(text, /can’t tell — instruction headroom: missing from the payload/);
  assert.match(text, /changes: can’t tell/);
  assert.doesNotMatch(text, /\b0 (to judge|judged)/);
  const p = payload();
  p.worklist.toJudge = null; p.worklist.toJudgeReason = "no graph";
  p.velocity = { status: "unknown", reason: "no events" };
  p.health = { ok: false, reason: "no snapshot" };
  const t = real.blockLines(real.surfaceView(p, NOW)).flatMap((b) => b.lines.map((l) => l.text)).join("\n");
  assert.match(t, /how many to judge: no graph/);
  assert.match(t, /verdict history: no events/);
  assert.match(t, /health: no snapshot/);
});

test("a payload that is not an object, or carries an error, is one can't-tell and no blocks", { tags: ["unit"] }, () => {
  for (const bad of [null, [], "x", { error: "boom" }]) {
    const v = real.surfaceView(bad, NOW);
    assert.equal(v.state, "unavailable");
    assert.equal(real.blockLines(v)[0].key, "unavailable");
  }
});

test("idle history is a warning line, and bars scale to the busiest day", { tags: ["unit"] }, () => {
  const k = real.keepingBlock({ status: "ok", idleDays: 4, windowDays: 14, events: 3, days: [{ total: 0 }, { total: 2 }] });
  assert.deepEqual([k.text, k.idle], ["nothing judged in 4 days", true]);
  assert.equal(real.bars([0, 0]), "▁▁");
  assert.equal(real.bars([1, 8]), "▂█");
});
