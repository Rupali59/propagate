#!/usr/bin/env node
/**
 * WorktreeRemove (propagate#560). Removes a harness worktree only when it is clean, has no stash of its own and its commits
 * are on the default branch; otherwise it keeps it, unlocks it for the cleaner, and exits 1 with the reason on stderr (the
 * docs: a non-zero exit with the directory still present fails the removal, which keeps a background session pointing at
 * it). Never a force flag. Every outcome is a line in `<state>/worktrees.jsonl`. Output other than stderr is unused.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

async function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch (e) {
    process.stderr.write(`worktree-remove: payload is not JSON: ${e.message}\n`);
    process.exit(1);
  }
  try {
    const { stateDir } = await import("../lib/core/paths.mjs");
    const { removeWorktree } = await import("../lib/worktrees/harness.mjs");
    const r = removeWorktree({ input, stateDir: stateDir() });
    if (r.outcome === "kept") {
      process.stderr.write(`worktree-remove: kept ${input?.worktree_path}: ${r.reason}\n`);
      process.exit(1);
    }
  } catch (e) {
    process.stderr.write(`worktree-remove: ${e.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
