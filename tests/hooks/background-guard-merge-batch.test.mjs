// propagate#510: `merge batch gate` and `merge batch land` are main-session only, like a test-queue gate run (#428).
// The marker is `gate: true` on the COMMANDS entry; the guard derives the rule from it (rule:derive-dont-curate).
import { test } from "node:test";
import assert from "node:assert/strict";

import { decide } from "../../hooks/background-guard.mjs";
import { COMMANDS } from "../../lib/core/commands.mjs";

const main = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command, ...extra } });
const sub = (command, extra = {}) => ({ tool_name: "Bash", agent_id: "agent-abc123", agent_type: "general-purpose", tool_input: { command, ...extra } });

test("every COMMANDS entry marked gate: true is denied in a subagent in every spelling, and passes backgrounded in the main session", { tags: ["integration"] }, async () => {
  const gated = Object.entries(COMMANDS).filter(([, c]) => c.gate === true).map(([n]) => n);
  assert.ok(gated.includes("merge batch gate") && gated.includes("merge batch land"), `only ${gated.length} gate commands marked: the derivation has gone blind, it has not found nothing`);
  for (const name of gated) {
    for (const spelling of [`propagate ${name} 2026-12-20-1`, `node /x/propagate/cli.mjs ${name} 2026-12-20-1 --apply`, `FOO=1 propagate ${name} x`]) {
      const d = await decide(sub(spelling, { timeout: 600000 }));
      assert.equal(d.deny, true, `"${spelling}" must be denied in a subagent`);
      assert.match(d.reason, /main session/);
      assert.equal((await decide(main(spelling))).deny, true, `"${spelling}" is denied in the foreground of the main session (network)`);
      assert.equal((await decide(main(spelling, { run_in_background: true }))).deny, false, `"${spelling}" passes backgrounded in the main session`);
    }
  }
});

test("the plain dry run `merge batch <prs>` is not a gate: a subagent may run it", { tags: ["integration"] }, async () => {
  assert.equal((await decide(sub("node /x/propagate/cli.mjs merge batch 12 13", { timeout: 600000 }))).deny, false);
  assert.equal((await decide(main("node /x/propagate/cli.mjs merge batch 12 13"))).deny, true, "but in the main session it is network work: background it");
  assert.equal((await decide(sub("git commit -m 'propagate merge batch land x'"))).deny, false, "a quoted mention is not the command");
});

test("a COMMANDS table without gate: true denies nothing (the guard test goes red when the marker is dropped)", { tags: ["integration"] }, async () => {
  const stripped = async () => Object.fromEntries(Object.entries(COMMANDS).map(([n, c]) => [n, { ...c, gate: undefined }]));
  assert.equal((await decide(sub("propagate merge batch land x --apply", { timeout: 600000 }), stripped)).deny, false, "without the marker the subagent is let through, which is the failure the real table prevents");
});
