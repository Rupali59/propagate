/**
 * lib/guard/log.mjs — the CLI side of the background-guard log (propagate#294).
 *
 * hooks/background-guard.mjs APPENDS rows to `$PROPAGATE_STATE_DIR/guard/YYYY-MM.jsonl` (UTC month of the row's `ts`);
 * it never lists or deletes them, because a hook runs on every Bash call and must stay cheap and fail open. This module
 * owns the other half, pruning, and `propagate day open` calls it. A month file is removed once the month it covers
 * ENDED more than GUARD_RETENTION_DAYS days ago. A name that is not `YYYY-MM.jsonl` with a real month is never touched.
 */
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stateDir } from "../core/paths.mjs";

export const GUARD_RETENTION_DAYS = 90;
// `loaded-` is the optional prefix of the InstructionsLoaded month files under `rules/` (#543).
const MONTH_FILE = /^(?:loaded-)?(\d{4})-(0[1-9]|1[0-2])\.jsonl$/;
const DAY_MS = 86400000;

export const guardDir = (dir = stateDir()) => path.join(dir, "guard");

/**
 * Remove the month files that ended more than 90 days before `now`. An absent `guard/` (an install from before #294,
 * or one that has logged nothing yet) removes nothing and creates nothing.
 * @returns {string[]} the removed file names, sorted
 */
export function pruneGuard(dir = stateDir(), now = Date.now(), sub = "guard") {
  const d = path.join(dir, sub);
  let names;
  try {
    names = readdirSync(d);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const cutoff = now - GUARD_RETENTION_DAYS * DAY_MS;
  const removed = [];
  for (const name of names.sort()) {
    const m = MONTH_FILE.exec(name);
    if (!m) continue;
    // Date.UTC takes a 0-based month, so the 1-based month number IS the first day of the next month: when it ended.
    const ended = Date.UTC(Number(m[1]), Number(m[2]), 1);
    if (ended >= cutoff) continue;
    rmSync(path.join(d, name), { force: true });
    removed.push(name);
  }
  return removed;
}

const LINE_TS = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s/;

/**
 * Drop the lines of a flat append-only log (`<ISO ts> <message>`, as rule-guard and gotcha-guard write) whose timestamp is
 * older than GUARD_RETENTION_DAYS. A line with no leading timestamp is kept. Rewrites through a temp file and a rename, and
 * only when something is due.
 * @returns {number} lines removed (0 for an absent file)
 */
export function pruneLogFile(file, now = Date.now()) {
  if (!existsSync(file)) return 0;
  const cutoff = now - GUARD_RETENTION_DAYS * DAY_MS;
  const lines = readFileSync(file, "utf8").split("\n");
  const kept = lines.filter((l) => {
    const m = LINE_TS.exec(l);
    return !(m !== null && Date.parse(m[1]) < cutoff);
  });
  const removed = lines.length - kept.length;
  if (removed === 0) return 0;
  const tmp = `${file}.prune-${process.pid}`;
  writeFileSync(tmp, kept.join("\n"));
  renameSync(tmp, file);
  return removed;
}

/**
 * The trailing `session_id=… rule_id=…` fields of a rule-guard or gotcha-guard log line (#543). APPENDED after the original
 * `tool=… hits=N` fields, so anything that reads the line by its leading fields keeps working. Each field is present only when
 * known; `rule_id` lists the ids of every hit, comma-separated (a rule id or a gotcha id such as G80).
 */
export function traceFields(payload, hits = []) {
  const sid = typeof payload?.session_id === "string" && payload.session_id ? ` session_id=${payload.session_id}` : "";
  const ids = hits.map((h) => h?.id).filter(Boolean);
  return `${sid}${ids.length ? ` rule_id=${ids.join(",")}` : ""}`;
}
