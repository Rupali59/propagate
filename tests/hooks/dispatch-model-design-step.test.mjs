// dispatch-model design step (propagate#528 step 1): a code lane whose prompt names a UI path must carry `design-step:` or
// `design_step_reason:`. Warn only, logged. The hook reads the prompt and nothing else.
// The warn case is the one a mutation must turn red: drop the UI-path match in lib/design/ui-paths.mjs and it fails.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { decide, DESIGN_STEP_RE, DESIGN_STEP_REASON_RE } from "../../hooks/dispatch-model.mjs";
import { designStepGuard } from "../../lib/lanes/guards.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "dispatch-model.mjs");
const dispatch = (prompt, type = "general-purpose") => ({ tool_name: "Agent", tool_input: { description: "x", subagent_type: type, prompt } });
const designNotes = (d) => d.notes.filter((n) => /design step/.test(n));

test("a UI brief with no design line warns, naming the path and both ways out", { tags: ["integration"] }, () => {
  const d = decide(dispatch("Rebuild the nav in components/Nav.tsx and verify it."), null);
  assert.equal(d.deny, undefined, "warn only: nothing is denied");
  const n = designNotes(d);
  assert.equal(n.length, 1, d.notes.join(" | "));
  assert.match(n[0], /^WARNING: the brief names UI paths \(components\/Nav\.tsx\) but no design step \(#528\)/);
  assert.match(n[0], /design-step:/);
  assert.match(n[0], /design_step_reason:/);
  assert.deepEqual(d.designEvents.map((e) => e.event), ["design_step_missing"]);
});

test("either key silences it: a design-step line, or a design_step_reason line", { tags: ["integration"] }, () => {
  const ui = "Rebuild the nav in components/Nav.tsx.";
  const withStep = decide(dispatch(`${ui}\ndesign-step: impeccable context first; critique and detect after; the score in the report`), null);
  assert.deepEqual(designNotes(withStep), []);
  assert.deepEqual(withStep.designEvents, []);
  const withReason = decide(dispatch(`${ui}\ndesign_step_reason: copy change only, no visual change`), null);
  assert.deepEqual(designNotes(withReason), []);
  assert.deepEqual(withReason.designEvents.map((e) => [e.event, e.reason]), [["design_step_reason", "copy change only, no visual change"]]);
});

test("an empty key is not an escape: `design-step:` with nothing after it still warns", { tags: ["integration"] }, () => {
  assert.equal(designNotes(decide(dispatch("edit components/a.tsx\ndesign-step:   "), null)).length, 1);
  assert.equal(designNotes(decide(dispatch("edit components/a.tsx\ndesign_step_reason:"), null)).length, 1);
});

test("a non-UI brief is silent", { tags: ["integration"] }, () => {
  const d = decide(dispatch("Fix the retry in lib/queue.ts and update docs/guide.md."), null);
  assert.deepEqual(designNotes(d), []);
  assert.deepEqual(d.designEvents, []);
});

test("a read-only agent type is silent even on a UI brief", { tags: ["integration"] }, () => {
  for (const type of ["Explore", "Plan"]) {
    const d = decide(dispatch("Read components/Nav.tsx and tell me what it does.", type), null);
    assert.deepEqual(designNotes(d), [], type);
    assert.deepEqual(d.designEvents, [], type);
  }
});

test("`app/api/x/route.ts` alone is silent: an API route is not a rendered surface", { tags: ["integration"] }, () => {
  assert.deepEqual(designNotes(decide(dispatch("Add the handler in app/api/x/route.ts."), null)), []);
  assert.equal(designNotes(decide(dispatch("Add the handler in app/api/x/route.ts and the page app/x/page.tsx."), null)).length, 1);
});

test("the warning never changes a verdict: other warnings stay, and it runs before an early return", { tags: ["integration"] }, () => {
  const two = decide(dispatch("run `npm test` for components/a.tsx"), null);
  assert.ok(two.notes.some((n) => /timeout guidance/.test(n)), "the #533 warning is still there");
  assert.equal(designNotes(two).length, 1);
  const multi = decide(dispatch("edit components/a.tsx\nissue: o/r#1\nissue: o/r#2"), null);
  assert.equal(designNotes(multi).length, 1, "it runs before the marker problem returns");
});

test("the hook's line patterns are line-anchored and capture the reason", { tags: ["integration"] }, () => {
  assert.equal(DESIGN_STEP_RE.test("design-step: x"), true);
  assert.equal(DESIGN_STEP_RE.test("a design-step: x"), false);
  assert.equal(DESIGN_STEP_REASON_RE.exec("design_step_reason: why")?.[1], "why");
});

test("designStepGuard shows at most three paths and counts the rest", { tags: ["integration"] }, () => {
  const g = designStepGuard({ prompt: "a/b.tsx c/d.tsx e/f.tsx g/h.tsx i/j.tsx", readOnly: false, uiPathsIn: (t) => t.split(" "), type: "general-purpose" });
  assert.match(g.note, /\(a\/b\.tsx, c\/d\.tsx, e\/f\.tsx, and 2 more\)/);
});

test("the spawned hook logs the warning and a stated reason to overrides.jsonl, and says so", { tags: ["integration"] }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "dispatch-design-"));
  const state = path.join(root, "state");
  mkdirSync(path.join(state, "day"), { recursive: true });
  mkdirSync(path.join(state, "lanes", "live"), { recursive: true });
  const run = (prompt) => {
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(dispatch(prompt)),
      encoding: "utf8",
      env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, PROPAGATE_GH_BIN: path.join(root, "no-such-gh"), PROPAGATE_TEST_QUEUE_BIN: path.join(root, "no-such-test-queue"), PROPAGATE_SAMPLES_PATH: path.join(root, "no-samples.jsonl") },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : {};
  };
  const log = path.join(state, "day", "overrides.jsonl");
  const rows = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const warned = run("Rebuild components/Nav.tsx.");
  assert.notEqual(warned.permissionDecision, "deny");
  assert.match(warned.additionalContext, /no design step \(#528\)/);
  assert.deepEqual(rows().map((r) => r.event), ["design_step_missing"]);
  const reasoned = run("Rebuild components/Nav.tsx.\ndesign_step_reason: wording only");
  assert.match(reasoned.additionalContext, /design_step_reason recorded/);
  assert.deepEqual(rows().map((r) => r.event), ["design_step_missing", "design_step_reason"]);
  const silent = run("Fix lib/queue.ts.");
  assert.doesNotMatch(silent.additionalContext ?? "", /design step|design_step/);
  assert.equal(rows().length, 2, "a non-UI brief logs nothing");
});
