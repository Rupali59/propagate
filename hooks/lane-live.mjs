#!/usr/bin/env node
/**
 * SubagentStart and SubagentStop — keep the live-lane registry (propagate#463).
 *
 * START writes `<state>/lanes/live/<agent_id>.json` = {agent_id, agent_type, session_id, started}; STOP deletes it. The
 * count of running lanes is derived from these records (lib/lanes/live.mjs), and dispatch-model refuses a code lane past
 * the units a dispatch declared (#529). SubagentStart cannot block, so this only records, and claims the test-queue holder the
 * dispatch admitted; SubagentStop releases it. Every agent is recorded; "heavy" is decided when counting, by
 * the one no-write list in lib/lanes/agent-types.mjs.
 *
 * Contract: stdin is the payload; exit 0 ALWAYS with nothing on stdout (garbage stdin included): a recorder must never
 * change how a session runs. A failed write is one line in `<state>/lanes/errors.log`, so "no entry" is attributable.
 * The event comes from the payload's `hook_event_name`.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    process.exit(0);
  }
  const event = input?.hook_event_name;
  if (event !== "SubagentStart" && event !== "SubagentStop") process.exit(0);
  let state = null;
  try {
    const { stateDir } = await import("../lib/core/paths.mjs");
    state = stateDir();
    const { registerLane, unregisterLane } = await import("../lib/lanes/live.mjs");
    const adm = await import("../lib/lanes/admission.mjs");
    let r;
    if (event === "SubagentStart") {
      // #529: take the units this session's dispatch admitted, and record the parent Claude process (#517).
      const parent = adm.findSessionAncestor();
      const holder = adm.claimPending(state, input.session_id, input.agent_type);
      r = registerLane(state, { ...input, ...(parent ? { parent_pid: parent.pid, parent_socket: parent.socket } : {}), ...(holder ? { holder } : {}) });
    } else {
      r = unregisterLane(state, input);
      if (r.ok && r.holder) adm.releaseCores({ holder: r.holder });
    }
    if (!r.ok) throw new Error(r.why);
  } catch (e) {
    try {
      if (state) {
        mkdirSync(path.join(state, "lanes"), { recursive: true });
        appendFileSync(path.join(state, "lanes", "errors.log"), `${new Date().toISOString()} ${event} ${String(input?.agent_id ?? "").slice(0, 40)}: ${e?.message ?? e}\n`);
      }
    } catch {
      /* nothing more to do */
    }
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
