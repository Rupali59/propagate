/**
 * The third copy of readGlance (propagate-panel/glance-view.mjs) against the other two: lib/glance/store.mjs readGlance
 * and hooks/session-guide.mjs readGlanceCopy, on the valid, absent, malformed, newer and stale fixtures (propagate#571).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { readGlance, glancePath } from "../../lib/glance/store.mjs";
import { readGlanceCopy, glanceLine } from "../../hooks/session-guide.mjs";
import { glanceView, parseGlance, readOutcome } from "../../propagate-panel/glance-view.mjs";
import { NOW, item, glanceDoc } from "./panel-helpers.mjs";

const stateWith = (content) => {
  const dir = mkdtempSync(path.join(tmpdir(), "panel-parity-"));
  if (content !== null) writeFileSync(glancePath(dir), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
};
/** What each reader says about one fixture, reduced to the five facts they must agree on. */
function threeWays(content) {
  const dir = stateWith(content);
  let lib, hook;
  try { lib = readGlance(dir); } catch (e) { lib = e; }
  try { hook = readGlanceCopy(dir); } catch (e) { hook = e; }
  let panelRead;
  try { panelRead = { kind: "text", text: JSON.parse(JSON.stringify(readFileText(dir))) }; } catch (e) { panelRead = readOutcome(e); }
  return { lib, hook, panelRead };
}
import { readFileSync } from "node:fs";
const readFileText = (dir) => readFileSync(glancePath(dir), "utf8");

const FIXTURES = {
  valid: glanceDoc([item("jobs", "broken")]),
  malformed: "{not json",
  noSchema: { generatedAt: "x" },
  newer: glanceDoc([], { schema_version: 2 }),
  stale: glanceDoc([item("jobs", "broken")], { generatedAt: new Date(NOW - 8 * 3600000).toISOString() }),
};

test("absent: all three readers say absent", { tags: ["component"] }, () => {
  const dir = stateWith(null);
  assert.equal(readGlance(dir), null);
  assert.equal(readGlanceCopy(dir), null);
  let err;
  try { readFileText(dir); } catch (e) { err = e; }
  assert.equal(readOutcome(err).kind, "absent");
  assert.equal(glanceView({ kind: "absent" }, NOW).state, "notset");
});

test("valid: the same value from all three", { tags: ["component"] }, () => {
  const { lib, hook } = threeWays(FIXTURES.valid);
  assert.deepEqual(hook, lib);
  assert.deepEqual(parseGlance(JSON.stringify(FIXTURES.valid)), lib);
});

test("malformed and missing fields: all three refuse, and the panel says could-not-check", { tags: ["component"] }, () => {
  for (const f of [FIXTURES.malformed, FIXTURES.noSchema]) {
    const { lib, hook } = threeWays(f);
    assert.ok(lib instanceof Error && hook instanceof Error, String(f));
    assert.equal(lib.message, hook.message === lib.message ? lib.message : hook.message);
    assert.throws(() => parseGlance(typeof f === "string" ? f : JSON.stringify(f)));
    assert.equal(glanceView({ kind: "text", text: typeof f === "string" ? f : JSON.stringify(f) }, NOW).state, "unavailable");
  }
});

test("newer: all three refuse with the same words, and the panel says update", { tags: ["component"] }, () => {
  const { lib, hook } = threeWays(FIXTURES.newer);
  assert.match(lib.message, /glance format newer than this reader/);
  assert.equal(hook.message, lib.message);
  assert.throws(() => parseGlance(JSON.stringify(FIXTURES.newer)), /glance format newer than this reader/);
  assert.equal(glanceView({ kind: "text", text: JSON.stringify(FIXTURES.newer) }, NOW).state, "newer");
});

test("stale: the session line and the panel both call a file past its stale_after_s stale, and a fresh one not", { tags: ["component"] }, () => {
  for (const [doc, stale] of [[FIXTURES.stale, true], [FIXTURES.valid, false]]) {
    const dir = stateWith(doc);
    assert.equal(/\(stale\)/.test(glanceLine(dir, NOW)), stale);
    assert.equal(glanceView({ kind: "text", text: JSON.stringify(doc) }, NOW).state === "stale", stale);
  }
});
