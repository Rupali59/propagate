// #556: the gbrain code-tools line reaches a lane at SubagentStart as additionalContext, for general-purpose and Explore only.
// SubagentStart carries agent_id and agent_type but not the prompt, so the line is sent whatever the brief says.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "lane-live.mjs");
const run = (payload) => {
  const state = mkdtempSync(path.join(tmpdir(), "lane-live-gbrain-"));
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state } });
  return { status: r.status, raw: r.stdout, out: r.stdout.trim() ? JSON.parse(r.stdout) : null };
};
const start = (type, id) => ({ hook_event_name: "SubagentStart", session_id: "sess-0001", agent_id: id, agent_type: type });

test("#556: SubagentStart emits the gbrain line as additionalContext for general-purpose and Explore", { tags: ["integration"] }, () => {
  for (const type of ["general-purpose", "Explore"]) {
    const r = run(start(type, `a-${type}`));
    assert.equal(r.status, 0);
    assert.equal(r.raw.trim().split("\n").length, 1, "exactly one JSON object");
    assert.equal(r.out.hookSpecificOutput.hookEventName, "SubagentStart");
    assert.match(r.out.hookSpecificOutput.additionalContext, /^gbrain: load code_def, code_refs and code_blast/);
    assert.match(r.out.hookSpecificOutput.additionalContext, /mcp__gbrain__code_def/);
  }
});

test("#556: no line for Plan, claude-code-guide, a typed plugin agent, or any other event", { tags: ["integration"] }, () => {
  for (const type of ["Plan", "claude-code-guide", "propagate:tester", "statusline-setup"]) {
    const r = run(start(type, `b-${type.replace(/\W/g, "")}`));
    assert.equal(r.status, 0);
    assert.equal(r.raw, "", `${type}: no stdout`);
  }
  assert.equal(run({ ...start("general-purpose", "c1"), hook_event_name: "SubagentStop" }).raw, "", "SubagentStop emits nothing");
});
