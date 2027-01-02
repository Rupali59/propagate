// The shared guard result contract (propagate#659): merge precedence, and stdout in the shapes the guards write today.
import { test } from "node:test";
import assert from "node:assert/strict";

import { merge, serialize, writeAll } from "../../lib/guard/result.mjs";

const deny = (reason, hook = "broadcast-gate") => ({ hook, decision: "deny", reason });
const ask = { hook: "background-guard", decision: "ask", reason: "propagate land-gate: needs the word." };
const branch = { hook: "background-guard", context: "propagate: branch `Bad` does not follow the convention" };
const rule = { hook: "rule-guard", context: "rule · r1\n  text", systemMessage: "rule · r1\n  text" };
const gotcha = { hook: "gotcha-guard", context: "gotcha · G1\n  text", systemMessage: "gotcha · G1\n  text" };

test("serialize writes each guard's shape, key order included", { tags: ["unit"] }, () => {
  assert.equal(serialize(deny("propagate broadcast-gate: x")), '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"propagate broadcast-gate: x"}}');
  assert.equal(serialize({ ...ask, reason: "r", context: "c" }), '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"r","additionalContext":"c"}}');
  assert.equal(serialize({ hook: "background-guard", context: "c" }), '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"c"}}');
  assert.equal(serialize({ hook: "gotcha-guard", context: "t", systemMessage: "t" }), '{"systemMessage":"t","hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"t"}}');
  assert.equal(serialize({ hook: "bash-pre", systemMessage: "s" }), '{"systemMessage":"s"}');
});

test("nothing to say is an empty string, not an empty object", { tags: ["unit"] }, () => {
  assert.equal(serialize({ hook: "agent-guard" }), "");
  assert.equal(serialize({ hook: "agent-guard", decision: null, appends: [() => {}] }), "");
  assert.equal(serialize(merge([])), "");
  assert.equal(serialize(merge([null, { hook: "rule-guard" }])), "");
});

test("any deny beats an ask, and reasons join in table order", { tags: ["unit"] }, () => {
  const m = merge([ask, deny("first", "agent-guard"), deny("second")]);
  assert.equal(m.decision, "deny");
  assert.equal(m.reason, "first\n\nsecond");
});

test("under a deny, gate context and every systemMessage are dropped", { tags: ["unit"] }, () => {
  const out = JSON.parse(serialize(merge([branch, deny("no"), rule, gotcha])));
  assert.deepEqual(out, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } });
});

test("an ask keeps the context and systemMessage beside it", { tags: ["unit"] }, () => {
  const out = JSON.parse(serialize(merge([ask, gotcha])));
  assert.equal(out.hookSpecificOutput.permissionDecision, "ask");
  assert.equal(out.hookSpecificOutput.permissionDecisionReason, ask.reason);
  assert.equal(out.hookSpecificOutput.additionalContext, gotcha.context);
  assert.equal(out.systemMessage, gotcha.systemMessage);
});

test("contexts join as #646, rule, gotcha whatever order they arrive in, and the gotcha header starts a line", { tags: ["unit"] }, () => {
  const m = merge([gotcha, rule, branch]);
  assert.equal(m.context, `${branch.context}\n${rule.context}\n${gotcha.context}`);
  assert.equal(m.systemMessage, `${rule.systemMessage}\n${gotcha.systemMessage}`);
  assert.match(m.context, /^gotcha · /m);
  assert.equal(merge([gotcha, { hook: "bash-pre", systemMessage: "load failure" }]).systemMessage, `load failure\n${gotcha.systemMessage}`);
});

test("allow, defer and continue:false cannot be expressed", { tags: ["unit"] }, () => {
  for (const bad of [{ hook: "x", decision: "allow" }, { hook: "x", decision: "defer" }, { hook: "x", continue: false }]) {
    assert.throws(() => serialize(bad), /cannot be expressed/);
    assert.throws(() => merge([deny("no"), bad]), /cannot be expressed/);
  }
});

test("no cap: a 30,000-character context passes through whole", { tags: ["unit"] }, () => {
  const long = "x".repeat(30000);
  assert.equal(JSON.parse(serialize(merge([{ hook: "rule-guard", context: long }]))).hookSpecificOutput.additionalContext, long);
});

test("merge keeps every append, on a deny too, and runs none", { tags: ["unit"] }, () => {
  let ran = 0;
  const a = () => { ran++; };
  assert.equal(merge([{ ...branch, appends: [a, a] }, { ...deny("no"), appends: [a] }]).appends.length, 3);
  assert.equal(ran, 0);
});

test("writeAll continues after a partial write and retries EAGAIN", { tags: ["unit"] }, () => {
  const got = [];
  let calls = 0;
  const write = (fd, buf, at, len) => {
    if (++calls % 2 === 0) throw Object.assign(new Error("again"), { code: "EAGAIN" });
    const n = Math.min(len, 3);
    got.push(Buffer.from(buf.subarray(at, at + n)));
    return n;
  };
  writeAll(1, "gotcha · ten bytes and more", write);
  assert.equal(Buffer.concat(got).toString(), "gotcha · ten bytes and more");
  assert.throws(() => writeAll(1, "x", () => { throw Object.assign(new Error("pipe"), { code: "EPIPE" }); }), { code: "EPIPE" });
});
