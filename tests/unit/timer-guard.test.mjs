// The timer guard (#668 stage 2) goes red on a real wait in a unit or component file, and only there. Each case is a
// throwaway test file run by a real `node --test --import timer-guard`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const GUARD = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "helpers", "timer-guard.mjs")).href;

/** Run one fixture file of `kind` whose test body is `body` under the guard. */
function guarded(kind, body, { kinds } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "timer-guard-"));
  try {
    const file = path.join(dir, "case.test.mjs");
    writeFileSync(file, `import { test } from "node:test";\nimport { setTimeout as delay } from "node:timers/promises";\ntest("case", { tags: [${JSON.stringify(kind)}] }, async () => {\n${body}\n});\n`);
    const env = hermeticEnv(kinds ? { PROPAGATE_TIMER_GUARD_KINDS: path.join(dir, "kinds.json") } : {});
    // Inside a test run this would make the nested runner report to its parent instead of running.
    delete env.NODE_TEST_CONTEXT;
    if (kinds) writeFileSync(path.join(dir, "kinds.json"), JSON.stringify(kinds));
    const r = spawnSync(process.execPath, ["--import", GUARD, "--test", file], { encoding: "utf8", env, timeout: 60_000 });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SLEEP = "await new Promise((r) => setTimeout(r, 150));";

for (const [what, kind, body] of [
  ["a sleep in a unit file", "unit", SLEEP],
  ["a sleep in a component file", "component", SLEEP],
  ["a node:timers/promises delay", "unit", "await delay(150);"],
  ["a repeating timer", "unit", "await new Promise((r) => { const i = setInterval(() => { clearInterval(i); r(); }, 150); });"],
]) {
  test(`${what} is red, naming the delay`, { tags: ["integration"] }, () => {
    const r = guarded(kind, body);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /timer-guard: case\.test\.mjs \(\w+\) really waits/);
    assert.match(r.out, /150 ms timer fired/);
  });
}

for (const [what, kind, body] of [
  ["a cleared bound", "unit", "clearTimeout(setTimeout(() => {}, 5000));"],
  ["a timer under the limit", "unit", "await new Promise((r) => setTimeout(r, 20));"],
  ["an integration file", "integration", SLEEP],
]) {
  test(`${what} passes`, { tags: ["integration"] }, () => {
    const r = guarded(kind, body);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /timer-guard:/);
  });
}

test("a declared wall ceiling fails a file that runs longer; with none declared there is no ceiling", { tags: ["integration"] }, () => {
  const over = guarded("unit", "", { kinds: { ceilingsMs: { unit: 1 } } });
  assert.equal(over.code, 1, over.out);
  assert.match(over.out, /over the unit ceiling of 1 ms/);
  assert.equal(guarded("unit", "", { kinds: {} }).code, 0);
});
