// The lane-end hook cannot outlive its registration (propagate#647): a registered timeout, and git calls bounded inside it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { boundedRun, DEADLINE_MS, GIT_TIMEOUT_MS } from "../../lib/lanes/cleanup.mjs";

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "hooks.json");

test("worktree-lane-end is registered with a timeout above its own deadline", { tags: ["config"] }, () => {
  const regs = JSON.parse(readFileSync(HOOKS, "utf8")).hooks.SubagentStop.flatMap((g) => g.hooks).filter((h) => h.command.includes("worktree-lane-end"));
  assert.equal(regs.length, 1);
  assert.equal(regs[0].timeout, 30);
  assert.ok(DEADLINE_MS < regs[0].timeout * 1000);
});

test("a git call gets at most 5 s and never more than is left; a remove gets what is left; past the deadline nothing runs", { tags: ["unit"] }, () => {
  const seen = [];
  let now = 0;
  const run = boundedRun(20000, (cmd, args, o) => { seen.push(o.timeout); return { status: 0 }; }, () => now);
  run("git", ["status"]);
  run("git", ["-C", "r", "worktree", "remove", "w"]);
  now = 18000;
  run("git", ["status"], { capture: true });
  now = 20000;
  assert.equal(run("git", ["status"]).status, 124);
  assert.deepEqual(seen, [GIT_TIMEOUT_MS, 20000, 2000]);
});
