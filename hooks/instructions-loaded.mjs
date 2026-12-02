#!/usr/bin/env node
/**
 * InstructionsLoaded — record which instruction files Claude Code loaded (propagate#543, rule-delivery plan stage 1).
 *
 * Appends `{ts, session_id, agent_id, file_path, load_reason, cwd, memory_type}` to `$STATE/rules/loaded-YYYY-MM.jsonl`.
 * Observability only: the event has no decision control and Claude Code runs it asynchronously, so this hook writes in-process
 * with appendFileSync, prints nothing, and exits 0 ALWAYS. A write error is one line in `$STATE/rules/errors.log`, never thrown.
 * Retention: `pruneGuard(dir, now, "rules")`, called by the glance run. Needs /reload-plugins after hooks.json changes.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { stateDir } from "../lib/core/paths.mjs";
import { appendLoaded, buildLoadedRow, loadedDir } from "../lib/rules/loaded-log.mjs";

export function record(text, dir = stateDir()) {
  try {
    const row = buildLoadedRow(JSON.parse(text || "{}"));
    if (row) appendLoaded(dir, row);
  } catch (e) {
    try {
      mkdirSync(loadedDir(dir), { recursive: true });
      appendFileSync(path.join(loadedDir(dir), "errors.log"), `${new Date().toISOString()} instructions-loaded: ${e?.message ?? e}\n`);
    } catch {
      /* nothing more to do */
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    record(readFileSync(0, "utf8"));
  } catch {
    /* an observability hook must never fail a session */
  }
  process.exit(0);
}
