#!/usr/bin/env node
/**
 * WorktreeCreate (propagate#560). Replaces Claude Code's plain `git worktree add`: creates `<repo>/.claude/worktrees/<name>` on
 * branch `worktree-<name>`, clones node_modules copy-on-write, locks it with the session id, appends a record to
 * `<state>/worktrees.jsonl`, and prints the path.
 *
 * Contract (docs: WorktreeCreate): stdin is the payload (`name`, `session_id`, `cwd`, `hook_event_name`); the path is the LAST
 * non-empty stdout line, and stdout carries nothing else; everything else goes to stderr; a non-zero exit fails creation.
 * So: exit 1 with the reason only when no worktree could be made; any failure after `git worktree add` is a stderr warning.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

async function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch (e) {
    process.stderr.write(`worktree-create: payload is not JSON: ${e.message}\n`);
    process.exit(1);
  }
  try {
    const { stateDir } = await import("../lib/core/paths.mjs");
    const { createWorktree } = await import("../lib/worktrees/harness.mjs");
    const r = createWorktree({ input, stateDir: stateDir() });
    process.stdout.write(`${r.path}\n`);
  } catch (e) {
    process.stderr.write(`worktree-create: ${e.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
