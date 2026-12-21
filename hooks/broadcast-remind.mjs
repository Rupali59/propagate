#!/usr/bin/env node
/**
 * UserPromptSubmit — reminds a session, on every prompt, of the open broadcast children in its repo that nobody has
 * acknowledged, with the exact ack command (propagate#267, ack gate). The enforcement is hooks/broadcast-gate.mjs; this is
 * the half that tells the session why it will be refused.
 *
 * Target is the cwd. Unacknowledged -> `additionalContext` listing each child. A list past the 30-day ceiling -> one line
 * naming `propagate broadcast status`. Silent for `none`, in the coordinator's scope, and on any error (recorded in
 * `$STATE/broadcast/hook-errors.jsonl`).
 */
import { readFileSync } from "node:fs";

import { isMain } from "../lib/core/is-main.mjs";
import { stateDir } from "../lib/core/paths.mjs";
import { hubRootOf, listChildren, logHookError, readAcks, readCheckoutsCache, staleLine, unacked } from "../lib/broadcast/deliver.mjs";
import { readIndex } from "../lib/broadcast/index.mjs";
import { readRoles } from "../lib/sessions/roles-read.mjs";

/** @returns {{text: string|null}} */
export function remind(input, o = {}) {
  const dir = o.stateDirPath ?? stateDir();
  try {
    const index = readIndex(dir);
    if (!index) return { text: null };
    const res = unacked({ target: input.cwd || process.cwd(), index, acks: readAcks(dir), roles: readRoles(dir), cache: readCheckoutsCache(dir), hubRoot: hubRootOf(dir), now: o.now ?? Date.now(), git: o.git });
    if (res.state === "stale") return { text: `propagate broadcast: ${staleLine(res)}.` };
    if (res.state !== "ok" || !res.children.length) return { text: null };
    return { text: `propagate broadcast: ${res.repo} has ${res.children.length} unacknowledged broadcast item${res.children.length === 1 ? "" : "s"}. Edits, commits, pushes and PR create/merge here are refused until each is acknowledged:\n${listChildren(res)}` };
  } catch (e) {
    logHookError(dir, "broadcast-remind", e);
    return { text: null };
  }
}

if (isMain(import.meta.url)) {
  try {
    const r = remind(JSON.parse(readFileSync(0, "utf8") || "{}"));
    if (r.text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: r.text } }));
  } catch {
    // unreadable payload or a bug here: not ours to judge
  }
  process.exit(0);
}
