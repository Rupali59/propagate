/** propagate-panel/panel-core.mjs (propagate#571): install resolution, command forms, surface output, cache, fill fallback. */
import { test } from "node:test";
import assert from "node:assert/strict";

import * as core from "../../propagate-panel/panel-core.mjs";

const entry = (version, root) => ({ scope: "user", installPath: root, version });
// The shape of the real records: one install from the panel's own marketplace and one from another.
const installed = {
  version: 2,
  plugins: {
    "propagate@alpha": [entry("0.15.28", "/c/alpha/propagate/0.15.28")],
    "propagate@beta": [entry("0.21.0", "/c/beta/propagate/0.21.0")],
    "propagate-panel@alpha": [entry("0.22.0", "/c/alpha/propagate-panel/0.22.0")],
    "other@beta": [entry("9.9.9", "/c/other")],
  },
};

test("install resolution: only enabled entries; the panel's own marketplace first; else the highest version", { tags: ["unit"] }, () => {
  const own = core.ownKeyOf(installed, "/c/alpha/propagate-panel/0.22.0/");
  assert.equal(own, "propagate-panel@alpha");
  const disabled = core.propagateInstalls(installed, { "propagate@alpha": false, "propagate@beta": true }, own);
  assert.deepEqual(disabled.map((c) => c.key), ["propagate@beta"]);
  assert.equal(disabled[0].root, "/c/beta/propagate/0.21.0");
  const both = core.propagateInstalls(installed, {}, own);
  assert.deepEqual(both.map((c) => c.key), ["propagate@alpha", "propagate@beta"], "own marketplace beats a higher version");
  assert.deepEqual(core.propagateInstalls(installed, {}, null).map((c) => c.key), ["propagate@beta", "propagate@alpha"], "no own marketplace: highest version");
  assert.ok(!both.some((c) => c.key.startsWith("propagate-panel")), "the panel is not propagate");
});

test("install resolution considers every entry of a record, never the first", { tags: ["unit"] }, () => {
  const two = { "propagate@m": [entry("0.1.0", "/c/old"), entry("0.9.0", "/c/new")] };
  assert.deepEqual(core.propagateInstalls(two, {}, null).map((c) => c.root), ["/c/new", "/c/old"]);
  assert.deepEqual(core.propagateInstalls(null, {}, null), []);
  assert.deepEqual(core.propagateInstalls({ "propagate@m": [{ installPath: "relative", version: "1" }] }, {}, null), []);
});

test("commands are node <cli> ...; with no cli they are bare text, and a shell command is filled with a leading !", { tags: ["unit"] }, () => {
  assert.equal(core.cmdFor("/c/a b/cli.mjs")("glance"), "node '/c/a b/cli.mjs' glance");
  assert.equal(core.cmdFor("/c/cli.mjs")("glance"), "node /c/cli.mjs glance");
  assert.equal(core.cmdFor(null)("glance"), "propagate glance");
  assert.equal(core.shellFill("x y"), "!x y");
  assert.equal(core.shq("it's"), `'it'\\''s'`);
  assert.equal(core.ackCommand(core.cmdFor("/c/cli.mjs"), "doctor:a b"), "node /c/cli.mjs glance ack 'doctor:a b'");
});

test("Mark seen is hidden until help lists the flag, and uses the payload's own time", { tags: ["unit"] }, () => {
  assert.equal(core.supportsMarkSeen("usage: propagate surface [--json]\n\nflags:\n  --json  switch"), false);
  assert.equal(core.supportsMarkSeen("flags:\n  --mark-seen <value>  takes a value"), true);
  assert.equal(core.supportsMarkSeen("--mark-seenx"), false);
  assert.equal(core.supportsMarkSeen(undefined), false);
  const cmd = core.cmdFor("/c/cli.mjs");
  assert.equal(core.markSeenCommand(cmd, "2026-12-22T07:57:39.423Z"), "node /c/cli.mjs surface --mark-seen 2026-12-22T07:57:39.423Z");
  for (const bad of ["now; rm -rf x", "", null, "2026-12-22"]) assert.equal(core.markSeenCommand(cmd, bad), null);
});

test("surface output: a failure always says why, and nothing parses to blank", { tags: ["unit"] }, () => {
  const ok = core.parseSurface({ exitCode: 0, stdout: '{"generatedAt":"x"}', stderr: "", isStdoutTruncated: false });
  assert.deepEqual(ok, { ok: true, payload: { generatedAt: "x" } });
  assert.match(core.parseSurface({ exitCode: 1, stdout: "", stderr: "\nboom\nmore" }).reason, /exited 1: boom/);
  assert.match(core.parseSurface({ exitCode: 0, stdout: "{}", isStdoutTruncated: true }).reason, /cut off/);
  assert.match(core.parseSurface({ exitCode: 0, stdout: "not json" }).reason, /not JSON/);
  assert.match(core.parseSurface({ exitCode: 0, stdout: "[]" }).reason, /not an object/);
  assert.match(core.parseSurface(undefined).reason, /could not be started/);
  assert.match(core.surfaceFailure(new Error("timed out\nat x")).reason, /^surface did not run: timed out$/);
});

test("cache: keyed by state directory, shared when fresh, skipped when over 1 MiB, malformed means refresh", { tags: ["unit"] }, () => {
  assert.notEqual(core.cacheKey("/a"), core.cacheKey("/b"));
  const e = core.cacheEntry({ a: 1 }, 1000);
  assert.deepEqual(e, { v: 1, at: 1000, payload: { a: 1 } });
  assert.equal(core.cacheVerdict(e, 1000 + 299999), "fresh");
  assert.equal(core.cacheVerdict(e, 1000 + 300000), "refresh");
  assert.equal(core.cacheVerdict(e, 500), "refresh", "a time in the future is not fresh");
  for (const bad of [undefined, null, {}, { v: 0, at: 1, payload: {} }, { v: 1, at: "x", payload: {} }, { v: 1, at: 1 }]) assert.equal(core.cacheVerdict(bad, 2), "refresh");
  assert.equal(core.cacheEntry({ big: "x".repeat(core.CACHE_MAX_BYTES) }, 1), null);
  assert.ok(core.cacheEntry({ ok: "x".repeat(1000) }, 1));
});

test("a fill that did not land gives the text and the reason; one that did gives nothing", { tags: ["unit"] }, () => {
  assert.equal(core.fillFallback({ isFilled: true }, "t"), null);
  assert.deepEqual(core.fillFallback({ isFilled: false, refusal: "dialog" }, "t"), { why: "a dialog has the keys", text: "t" });
  assert.match(core.fillFallback({ isFilled: false, refusal: "no_composer" }, "t").why, /no prompt box/);
  assert.match(core.fillFallback(undefined, "t").why, /did not take it/);
});
