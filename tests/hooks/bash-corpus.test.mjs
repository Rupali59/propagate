// The byte oracle (propagate#659): each Bash guard, run alone, prints exactly what it printed at the captured commit.
// A deliberate text change re-captures with scripts/bench/capture-bash-corpus.mjs --update and reviews the JSON diff.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { serialize } from "../../lib/guard/result.mjs";
import { FIXTURE, captureCorpus } from "../../scripts/bench/capture-bash-corpus.mjs";
import { GUARDS, PAYLOADS } from "../helpers/bash-corpus-env.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const frozen = JSON.parse(readFileSync(FIXTURE, "utf8"));
const MIN_FIRING = 20;

const firstDiff = (a, b) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  const near = (buf) => JSON.stringify(buf.subarray(Math.max(0, i - 20), i + 30).toString());
  return x.equals(y) ? null : `first differing byte ${i} (${x.length} bytes then, ${y.length} now): then ${near(x)}, now ${near(y)}`;
};

test("the fixture covers the corpus as written, with enough rows that print something", { tags: ["integration"] }, () => {
  assert.deepEqual(frozen.rows.map(({ outputs, skipped, ...p }) => p), PAYLOADS, "payloads changed: re-capture with --update");
  const firing = frozen.rows.filter((r) => r.outputs && GUARDS.some((g) => r.outputs[g].stdout !== ""));
  assert.ok(firing.length >= MIN_FIRING, `only ${firing.length} captured payloads print anything: the oracle has gone blind`);
  assert.equal(frozen.registrations.filter((r) => r.guard === "broadcast-gate").length, 6);
  assert.deepEqual([...new Set(frozen.registrations.map((r) => r.guard))].sort(), [...GUARDS].sort());
});

test("every guard prints the captured bytes on every payload", { tags: ["integration"] }, async (t) => {
  const { rows, problems } = await captureCorpus(REPO);
  const differences = [];
  let firing = 0;
  rows.forEach((now, i) => {
    const then = frozen.rows[i];
    const skipped = then.skipped ?? now.skipped;
    if (skipped) {
      console.log(`bash-corpus: skipped ${now.name}: ${skipped}`);
      t.diagnostic(`skipped ${now.name}: ${skipped}`);
      return;
    }
    if (now.expect === "fires") firing++;
    for (const guard of GUARDS) {
      const diff = firstDiff(then.outputs[guard].stdout, now.outputs[guard].stdout);
      if (diff) differences.push(`${guard} × ${now.name}: ${diff}`);
      else if (then.outputs[guard].exit !== now.outputs[guard].exit) differences.push(`${guard} × ${now.name}: exit ${then.outputs[guard].exit} then, ${now.outputs[guard].exit} now`);
    }
  });
  assert.deepEqual(differences, [], differences.join("\n"));
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.ok(firing >= MIN_FIRING, `only ${firing} firing payloads compared`);
});

test("serialize rebuilds every captured output byte for byte", { tags: ["integration"] }, () => {
  let n = 0;
  for (const r of frozen.rows) {
    for (const [guard, { stdout }] of Object.entries(r.outputs ?? {})) {
      if (!stdout) continue;
      n++;
      const { systemMessage, hookSpecificOutput: h = {} } = JSON.parse(stdout);
      assert.equal(serialize({ hook: guard, decision: h.permissionDecision, reason: h.permissionDecisionReason, context: h.additionalContext, systemMessage }), stdout, `${guard} × ${r.name}`);
    }
  }
  assert.ok(n >= MIN_FIRING, `only ${n} outputs rebuilt`);
});
