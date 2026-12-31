#!/usr/bin/env node
/**
 * PreToolUse (Edit|Write|NotebookEdit) — the coordinator rule (propagate#641): a MAIN session does not write code itself,
 * a dispatched lane does. An edit to a code file in a main session returns `ask`, so the person approves each exception
 * and a misjudged payload costs one prompt, never a stopped lane. A subagent (`agent_id`) returns before anything else.
 *
 * In auto mode a hook's `ask` normally goes to the permission prompt; where nobody can answer a prompt (`-p`), Claude
 * Code denies the call and Claude reads the reason (hooks docs, "PreToolUse decision control").
 *
 * The Bash half (deny, escape `# coordinator-ok: <why>`) runs inside hooks/background-guard.mjs. What is guarded, the
 * exemptions and what is not seen are in lib/guard/coordinator.mjs. Also not seen: MCP file tools.
 *
 * LOG: one row per ask and per opt-out in `$PROPAGATE_STATE_DIR/guard/YYYY-MM.jsonl`, rule `coordinator-edit`:
 *   {ts, session, event, rule, tool, target, agent_type, fields}
 * `target` is repo-relative; `fields` is the payload's KEY names, to measure payload shapes. Never a value of the edit.
 *
 * FAILS OPEN on any error, with one row in `$STATE/broadcast/hook-errors.jsonl`.
 */
import { readFileSync } from "node:fs";

import { isMain } from "../lib/core/is-main.mjs";
import { stateDir } from "../lib/core/paths.mjs";
import { isSubagent } from "../lib/core/subagent.mjs";
import { coordinatorEdit, logCoordinatorError } from "../lib/guard/coordinator.mjs";
import { appendGuardRow } from "./background-guard.mjs";

export function respond(input, { write = (s) => process.stdout.write(s), append = appendGuardRow, stateDirPath = stateDir(), now = () => new Date() } = {}) {
  if (isSubagent(input)) return null;
  let d = null;
  try {
    d = coordinatorEdit(input, { stateDirPath });
  } catch (e) {
    logCoordinatorError(stateDirPath, e);
    return null;
  }
  if (!d) return null;
  if (d.action === "ask") write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: `propagate coordinator-guard: ${d.reason}` } }));
  try {
    append({
      ts: now().toISOString(),
      session: typeof input.session_id === "string" ? input.session_id : null,
      event: d.action,
      rule: "coordinator-edit",
      tool: input.tool_name,
      target: d.rel,
      agent_type: typeof input.agent_type === "string" ? input.agent_type : null,
      fields: Object.keys(input).sort(),
      ...(d.why ? { why: d.why } : {}),
    }, stateDirPath);
  } catch {
    // the log is evidence, never a gate
  }
  return d;
}

if (isMain(import.meta.url)) {
  try {
    respond(JSON.parse(readFileSync(0, "utf8") || "{}"));
  } catch {
    // unreadable payload or a bug here: not ours to judge
  }
  process.exit(0);
}
