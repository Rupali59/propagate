#!/usr/bin/env node
/**
 * SubagentStop (propagate#563). Releases the worktree the WorktreeCreate hook made for the subagent that just ended: removes it
 * when it is clean, has no stash and its commits are on the default branch, otherwise keeps it LOCKED with the lock reason the
 * create hook wrote ("unlock when merged"). Claude Code never fires WorktreeRemove for a finished subagent's worktree, so
 * this registration is the only place the lock can be released. A lock this hook did not write is never touched.
 *
 * Contract: stdin is the payload; exit 0 ALWAYS with nothing on stdout, like the other SubagentStop hooks (a recorder-style hook
 * must never change how a session ends). Every outcome is a line in `<state>/worktrees.jsonl`; a crash is one line on stderr.
 */
import { readFileSync } from "node:fs";
import { isMain } from "../lib/core/is-main.mjs";

async function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    process.exit(0);
  }
  if (input?.hook_event_name !== "SubagentStop" || input?.stop_hook_active === true) process.exit(0);
  try {
    const { stateDir } = await import("../lib/core/paths.mjs");
    const { endLaneWorktree } = await import("../lib/worktrees/harness.mjs");
    endLaneWorktree({ input, stateDir: stateDir() });
  } catch (e) {
    process.stderr.write(`worktree-lane-end: ${e.message}\n`);
  }
  process.exit(0);
}

if (isMain(import.meta.url)) await main();
