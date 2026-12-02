/**
 * lib/rules/loaded-log.mjs — the InstructionsLoaded log (propagate#543, stage 1 of the rule-delivery plan).
 *
 * hooks/instructions-loaded.mjs APPENDS one row per instruction file Claude Code reports loading, to
 * `$STATE/rules/loaded-YYYY-MM.jsonl` (UTC month of the row's `ts`). Retention is `pruneGuard(dir, now, "rules")`: the same
 * month-file rule as the guard log. `cwd` and `memory_type` ride along because `instructions --calibrate` compares a session's
 * load set against a prediction made from its cwd.
 *
 * `agent_id` is null for the main session and set when the hook fires inside a subagent. Whether Claude Code fires this event
 * for subagents at all is NOT established; an absent agent_id means "main session or not reported", never "no subagent loads".
 */
import { appendFileSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";

export const loadedDir = (dir) => path.join(dir, "rules");
export const loadedPath = (dir, ts) => path.join(loadedDir(dir), `loaded-${ts.slice(0, 7)}.jsonl`);

/** The row for one payload, or null when the payload names no file (nothing to record). */
export function buildLoadedRow(input, now = Date.now()) {
  if (!input || typeof input.file_path !== "string" || !input.file_path) return null;
  return {
    ts: new Date(now).toISOString(),
    session_id: input.session_id ?? null,
    agent_id: input.agent_id ?? null,
    file_path: input.file_path,
    load_reason: input.load_reason ?? null,
    cwd: input.cwd ?? null,
    memory_type: input.memory_type ?? null,
  };
}

/** Append one row. Throws on a write error: the caller (the hook) logs it and never lets it escape. */
export function appendLoaded(dir, row) {
  mkdirSync(loadedDir(dir), { recursive: true });
  appendFileSync(loadedPath(dir, row.ts), `${JSON.stringify(row)}\n`);
}

/** Absolute paths of the monthly files, oldest first; [] when the directory is absent. */
export function loadedLogFiles(dir) {
  try {
    return readdirSync(loadedDir(dir))
      .filter((n) => /^loaded-\d{4}-(0[1-9]|1[0-2])\.jsonl$/.test(n))
      .sort()
      .map((n) => path.join(loadedDir(dir), n));
  } catch {
    return [];
  }
}
