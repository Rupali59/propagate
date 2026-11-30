import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTap, renderSummary } from "../../scripts/ci-skip-summary.mjs";

const TAP = [
  "TAP version 13",
  "# Subtest: a",
  "ok 1 - a passes",
  "# Subtest: b",
  "ok 2 - b needs mac # SKIP needs macOS: plutil",
  "    ok 1 - nested # SKIP not top level",
  "not ok 3 - c fails",
  "ok 4 - d | piped # SKIP no tree | here",
].join("\n");

test("parseTap lists every top-level skip with its reason, and ignores nested lines", { tags: ["unit"] }, () => {
  const r = parseTap(TAP);
  assert.equal(r.total, 4);
  assert.deepEqual(r.skipped.map((s) => s.name), ["b needs mac", "d | piped"]);
  assert.equal(r.skipped[0].reason, "needs macOS: plutil");
});

test("renderSummary names the count and escapes pipes; an empty skip list says None", { tags: ["unit"] }, () => {
  const md = renderSummary(parseTap(TAP));
  assert.match(md, /skipped on this runner: 2 of 4/);
  assert.match(md, /d \\\| piped \| no tree \\\| here/);
  assert.match(renderSummary({ total: 3, skipped: [] }), /None\./);
});

test("parseTap on input with no test lines reports total 0, which the CLI treats as a blind scan", { tags: ["unit"] }, () => {
  assert.equal(parseTap("garbage\nnothing here").total, 0);
});
