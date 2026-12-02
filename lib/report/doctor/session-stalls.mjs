/**
 * session-stalls.mjs — doctor's stalled-sessions section (propagate#538).
 *
 * Lists live sessions that are `busy` but have written nothing to their transcript for N minutes (default 15, or
 * PROPAGATE_STALL_MIN). A WARN, never a check: a stall is a thing to look at, not a defect in the tree, and the transcript
 * cannot tell a hung session from a very long think, so it never fails the run.
 *
 * Sessions are read from `~/.claude/sessions/<pid>.json` (Claude Code's own per-process file: pid, sessionId, cwd,
 * status), not from `claude agents --json`, so doctor never spawns `claude`. Everything is derived on demand; nothing is
 * stored. A session with no transcript is counted as `activity unknown`, never as ok and never as stalled; a session
 * waiting on a background task it started is counted as waiting, not stalled (lib/sessions/stall.mjs says how it tells).
 * With no sessions directory the section says so rather than reading as a clean "none stalled".
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { CLAUDE_HOME } from "../../core/paths.mjs";
import { stallMinutes, stallOf } from "../../sessions/stall.mjs";

export const SEVERITY = "S3";

/** `[{pid, sessionId, cwd, state, name}]` from the per-process session files; unreadable files are counted, not skipped silently. */
export function readSessionFiles(dir, { list = readdirSync, read = (p) => readFileSync(p, "utf8") } = {}) {
  const names = list(dir).filter((n) => /^\d+\.json$/.test(n));
  const sessions = [];
  let unreadable = 0;
  for (const n of names) {
    try {
      const j = JSON.parse(read(path.join(dir, n)));
      if (typeof j.sessionId !== "string" || typeof j.cwd !== "string") throw new Error("no sessionId/cwd");
      sessions.push({ pid: typeof j.pid === "number" ? j.pid : null, sessionId: j.sessionId, cwd: j.cwd, state: String(j.status ?? "unknown"), name: typeof j.name === "string" ? j.name : "" });
    } catch {
      unreadable++;
    }
  }
  return { sessions, unreadable, files: names.length };
}

export function checkSessionStalls({ reporter, dir = path.join(CLAUDE_HOME, "sessions"), now = Date.now(), stallMin = stallMinutes(), alive, readText, activity, list, read } = {}) {
  reporter.header("# Stalled sessions");
  let got;
  try {
    got = readSessionFiles(dir, { ...(list ? { list } : {}), ...(read ? { read } : {}) });
  } catch (e) {
    reporter.info("session stall check", `no session files to read (${path.basename(dir)}: ${e.code ?? e.message})`);
    return { stalled: null };
  }
  const readings = got.sessions.map((s) => ({ s, r: stallOf(s, { now, stallMin, ...(alive ? { alive } : {}), ...(readText ? { readText } : {}), ...(activity ? { activity } : {}) }) }));
  const stalled = readings.filter((x) => x.r.status === "stalled");
  for (const { s, r } of stalled) reporter.warn("session busy but silent", `${s.name || s.sessionId.slice(0, 8)} (pid ${s.pid}): transcript unwritten for ${r.quietMin}m (threshold ${stallMin}m), no background task pending. Look at it: it may be hung`);
  const count = (st) => readings.filter((x) => x.r.status === st).length;
  const busy = readings.filter((x) => x.s.state === "busy").length;
  const notes = [];
  if (count("waiting")) notes.push(`${count("waiting")} waiting on a background task`);
  if (count("unknown")) notes.push(`${count("unknown")} activity unknown (no transcript, or no pid)`);
  if (got.unreadable) notes.push(`${got.unreadable} session file(s) unreadable`);
  if (!stalled.length) reporter.info("session stall check", `${got.sessions.length} session(s), ${busy} busy, none stalled past ${stallMin}m${notes.length ? `; ${notes.join("; ")}` : ""}`);
  else if (notes.length) reporter.info("session stall check", notes.join("; "));
  return { stalled: stalled.length };
}
