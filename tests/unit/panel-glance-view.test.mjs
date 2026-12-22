/**
 * propagate-panel/glance-view.mjs (propagate#571): the six states, the group order, the state directory, the status
 * entry at 80 columns, the toast dedupe, and two mutations that must turn the checks red.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import * as real from "../../propagate-panel/glance-view.mjs";
import { NOW, item, glanceDoc, text, mutated } from "./panel-helpers.mjs";

const view = (read, mod = real, opts) => mod.glanceView(read, NOW, opts);

// The two properties the mutations break, written once and run against any copy of the module.
function checkNeedsYouFirst(mod) {
  const v = mod.glanceView(text(glanceDoc([item("jobs", "broken"), item("doctor", "needs_you", { n: 2 })])), NOW);
  assert.equal(v.state, "ok");
  assert.equal(v.groups[0].key, "needs_you", "the needs-you group is listed first");
  assert.equal(v.needsYou, 1);
  assert.deepEqual(v.needsYouIds, ["doctor:2"]);
}
function checkUnparseableNotOk(mod) {
  for (const bad of ["{not json", "{}", JSON.stringify({ schema_version: 1 })]) {
    const v = mod.glanceView({ kind: "text", text: bad }, NOW);
    assert.equal(v.state, "unavailable", `unparseable ${bad} must be could-not-check`);
    assert.notEqual(mod.statusLine(v), "propagate: all clear");
    assert.match(mod.statusLine(v), /could not check/);
  }
}

test("six states: absent is not set up, a refusal and a bad file are could-not-check, never all clear", { tags: ["unit"] }, () => {
  assert.equal(view({ kind: "absent" }).state, "notset");
  assert.equal(view({ kind: "refused", reason: "EACCES" }).state, "unavailable");
  assert.equal(view({ kind: "refused", reason: "EACCES" }).detail, "EACCES");
  checkUnparseableNotOk(real);
  assert.equal(view(text(glanceDoc([], { schema_version: 2 }))).state, "newer");
  assert.match(view(text(glanceDoc([], { schema_version: 2 }))).headline, /Update propagate/);
  assert.equal(view(text(glanceDoc([item("jobs", "broken")], { generatedAt: new Date(NOW - 7 * 3600000).toISOString() }))).state, "stale");
  assert.equal(view(text(glanceDoc([], { verdict: "blind" }))).state, "blind");
  const ok = view(text(glanceDoc([item("monitor", "working", { verdict: "working" })], { verdict: "working" })));
  assert.equal(ok.state, "ok");
  assert.equal(ok.headline, "Nothing is broken");
  assert.equal(ok.working, 1);
});

test("stale uses the file's own stale_after_s, not a constant of ours; stale items are demoted, not listed", { tags: ["unit"] }, () => {
  const old = new Date(NOW - 40 * 60000).toISOString();
  assert.equal(view(text(glanceDoc([item("jobs", "broken")], { generatedAt: old, stale_after_s: 600 }))).state, "stale");
  assert.equal(view(text(glanceDoc([item("jobs", "broken")], { generatedAt: old, stale_after_s: 7200 }))).state, "ok");
  const s = view(text(glanceDoc([item("jobs", "broken")], { generatedAt: old, stale_after_s: 600 })));
  assert.deepEqual(s.groups, []);
  assert.match(s.headline, /unknown/);
});

test("an unreadable file is a refusal; only ENOENT is absent", { tags: ["unit"] }, () => {
  assert.deepEqual(real.readOutcome(new Error("fs.read failed: ENOENT")), { kind: "absent" });
  assert.equal(real.readOutcome(new Error("fs.read: refused by a rule")).kind, "refused");
  assert.equal(real.readOutcome(undefined).kind, "refused");
});

test("group order: needs-you, then jobs, checks, links, other, then the ones that cannot be told", { tags: ["unit"] }, () => {
  const v = view(text(glanceDoc([
    item("hooks", "broken", { n: 1 }), item("edges", "broken", { what: "95 broken of 1236" }), item("doctor", "broken"), item("jobs", "broken"),
    item("guard", "broken", { flag: "unknown", n: 2 }), item("work", "needs_you"), item("metrics", "working", { n: 3 }),
  ])));
  assert.deepEqual(v.groups.map((g) => g.key), ["needs_you", "jobs", "checks", "links", "other", "unknown"]);
  assert.match(v.groups.find((g) => g.key === "links").title, /^95 links could not be checked/);
  checkNeedsYouFirst(real);
});

test("an acknowledged item is counted and not listed; working items are a count only; details are capped at 12", { tags: ["unit"] }, () => {
  const many = Array.from({ length: 15 }, (_, n) => item("jobs", "broken", { n }));
  const v = view(text(glanceDoc([...many, item("doctor", "broken", { ack: { until: "x" } }), item("monitor", "working", { n: 9 })])));
  assert.equal(v.acked, 1);
  assert.equal(v.groups.length, 1);
  assert.equal(v.groups[0].shown.length, 12);
  assert.equal(v.groups[0].more, 3);
  assert.equal(v.working, 1);
});

test("prompts name the command through the caller's command builder (no propagate on PATH)", { tags: ["unit"] }, () => {
  const v = view(text(glanceDoc([item("jobs", "broken")])), real, { cmd: (a) => `node /x/cli.mjs ${a}` });
  assert.match(v.groups[0].prompt, /node \/x\/cli\.mjs doctor --full/);
  assert.match(v.groups[0].prompt, /Change nothing before I approve/);
  assert.match(view(text(glanceDoc([item("jobs", "broken")]))).groups[0].prompt, /`propagate doctor --full`/);
});

test("the state directory is resolved the way propagate resolves it, and an unknown one is null, not a guess", { tags: ["unit"] }, () => {
  assert.equal(real.resolveStateDir(undefined, "/home/u"), "/home/u/.propagate");
  assert.equal(real.resolveStateDir("", "/home/u"), "/home/u/.propagate");
  assert.equal(real.resolveStateDir("/tmp/s", "/home/u"), "/tmp/s");
  assert.equal(real.resolveStateDir("/tmp//s/./x/../y/", "/home/u"), "/tmp/s/y");
  assert.equal(real.resolveStateDir("rel/dir", "/home/u", "/work"), "/work/rel/dir");
  assert.equal(real.resolveStateDir("rel/dir", "/home/u"), null);
  assert.equal(real.resolveStateDir(undefined, undefined), null);
});

test("status entry: at most 80 columns for every state, and long text is cut with an ellipsis", { tags: ["unit"] }, () => {
  const states = [
    view({ kind: "absent" }), view({ kind: "refused", reason: "x" }), view({ kind: "text", text: "{" }),
    view(text(glanceDoc([], { schema_version: 9 }))), view(text(glanceDoc([], { verdict: "blind" }))),
    view(text(glanceDoc([item("jobs", "broken")], { generatedAt: new Date(NOW - 9 * 3600000).toISOString() }))),
    view(text(glanceDoc([]))),
    view(text(glanceDoc([...Array.from({ length: 900 }, (_, n) => item("jobs", "broken", { n })), ...Array.from({ length: 900 }, (_, n) => item("work", "needs_you", { n }))]))),
  ];
  assert.equal(states.length, 8);
  for (const v of states) assert.ok(real.statusLine(v).length <= 80, real.statusLine(v));
  assert.equal(real.statusLine(states[6]), "propagate: all clear");
  assert.equal(real.statusLine(states[7]), "propagate: 900 need you · 900 broken");
  assert.equal(real.statusLine({ state: "ok", needsYou: 3, broken: 4 }, 12).length, 12);
  assert.match(real.statusLine({ state: "ok", needsYou: 3, broken: 4 }, 12), /…$/);
});

test("toast plan: one toast per needs-you id; remembered ids are the current ones only", { tags: ["unit"] }, () => {
  assert.deepEqual(real.toastPlan(["a", "b"], undefined), { fresh: ["a", "b"], next: ["a", "b"] });
  assert.deepEqual(real.toastPlan(["a", "b"], ["a"]), { fresh: ["b"], next: ["a", "b"] });
  assert.deepEqual(real.toastPlan(["a"], ["a", "gone"]), { fresh: [], next: ["a"] });
  assert.deepEqual(real.toastPlan([], ["a"]), { fresh: [], next: [] });
  assert.deepEqual(real.toastPlan(["a"], "garbage"), { fresh: ["a"], next: ["a"] });
});

test("mutation: dropping the needs-you group turns the group-order check red", { tags: ["unit"] }, async () => {
  const m = await mutated("glance-view.mjs", "if (needs.length) {", "if (false && needs.length) {");
  assert.throws(() => checkNeedsYouFirst(m), assert.AssertionError);
});

test("mutation: treating an unparseable file as ok turns the could-not-check check red", { tags: ["unit"] }, async () => {
  const m = await mutated("glance-view.mjs", `{ state: "unavailable", headline: HEADLINES.unavailable, detail: String(e && e.message`, `{ state: "ok", headline: "Nothing is broken", detail: String(e && e.message`);
  assert.throws(() => checkUnparseableNotOk(m), assert.AssertionError);
});
