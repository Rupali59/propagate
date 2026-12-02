/**
 * The stall check (propagate#538): a live session whose status is `busy` but which has written nothing to its
 * transcript for N minutes. Claude Code keeps no heartbeat, and `status` / `statusUpdatedAt` move only on a transition,
 * so a hung session looks healthy to every other signal. Derived on demand from the transcript mtime; nothing is stored.
 *
 * A reading is one of (never a bare null, rule:discernment-checks §2):
 *   n/a        not busy (`idle`, `shell`, anything else): any length of silence is normal
 *   ok         busy, transcript written within N minutes
 *   stalled    busy, process alive, transcript unwritten for N minutes or more, no pending background task
 *   waiting    busy and quiet, but the transcript shows a background task started and not yet reported finished
 *   dead       busy on paper, but its process does not answer: that is an ended session, not a stall
 *   unknown    cannot tell, with `why` (no transcript, no pid)
 */
import { readFileSync } from "node:fs";

import { transcriptOf } from "./transcript.mjs";

export const DEFAULT_STALL_MIN = 15;

/** The minutes threshold: an explicit value, else PROPAGATE_STALL_MIN, else the default. Non-positive or non-numeric falls back. */
export function stallMinutes(explicit, env = process.env) {
  for (const v of [explicit, env.PROPAGATE_STALL_MIN]) {
    const n = Number(v);
    if (v !== undefined && v !== null && v !== "" && Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_STALL_MIN;
}

export const defaultAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/**
 * Background tasks the transcript shows started and not finished. Started: a tool result carrying `backgroundTaskId`
 * (a `run_in_background` Bash, or a command Claude Code moved to the background after about 180 s) or an async subagent
 * launch (`"status":"async_launched","agentId":...`). Finished: any `<task-id>X</task-id>` task notification, which
 * Claude Code writes for completed, failed, stopped and killed tasks alike.
 * Limits, stated: a task killed with no notification stays pending, and a pending task that is itself hung reads as
 * `waiting`, because the transcript cannot tell a long command from a stuck one.
 * @returns {string[]} the pending task ids
 */
export function pendingBackgroundTasks(text) {
  const started = new Set();
  for (const m of text.matchAll(/"backgroundTaskId":"([A-Za-z0-9_-]+)"/g)) started.add(m[1]);
  for (const m of text.matchAll(/"status":"async_launched","agentId":"([A-Za-z0-9_-]+)"/g)) started.add(m[1]);
  for (const m of text.matchAll(/<task-id>([A-Za-z0-9_-]+)<\/task-id>/g)) started.delete(m[1]);
  return [...started];
}

/**
 * @param {{sessionId: string, cwd: string, state: string, pid: number|null}} session
 * @param {{now?: number, stallMin?: number, alive?: (pid: number) => boolean, activity?: object, readText?: (p: string) => string, transcript?: {path: string, mtimeMs: number}|null}} [o]
 * @returns {{status: string, why?: string, quietMin?: number, pending?: string[]}}
 */
export function stallOf(session, { now = Date.now(), stallMin = DEFAULT_STALL_MIN, alive = defaultAlive, activity = {}, readText = (p) => readFileSync(p, "utf8"), transcript } = {}) {
  if (session.state !== "busy") return { status: "n/a" };
  const tr = transcript === undefined ? transcriptOf(session, activity) : transcript;
  if (!tr) return { status: "unknown", why: "no transcript" };
  const quietMin = Math.max(0, Math.floor((now - tr.mtimeMs) / 60000));
  if (session.pid === null || session.pid === undefined) return { status: "unknown", why: "no pid to confirm the process is alive", quietMin };
  if (!alive(session.pid)) return { status: "dead", quietMin };
  if (now - tr.mtimeMs < stallMin * 60000) return { status: "ok", quietMin };
  let pending;
  try {
    pending = pendingBackgroundTasks(readText(tr.path));
  } catch (e) {
    return { status: "unknown", why: `transcript unreadable (${e.code ?? e.message})`, quietMin };
  }
  if (pending.length) return { status: "waiting", quietMin, pending };
  return { status: "stalled", quietMin };
}

/** The `stalled?` cell of the text table. Never blank. */
export function stallCell(s) {
  switch (s?.status) {
    case "stalled": return `STALLED ${s.quietMin}m`;
    case "waiting": return `waiting (${s.pending.length} bg task)`;
    case "unknown": return `activity unknown (${s.why})`;
    case "dead": return "process gone";
    case "ok": return "ok";
    default: return "-";
  }
}
