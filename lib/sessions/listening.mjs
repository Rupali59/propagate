/**
 * lib/sessions/listening.mjs — the servers still listening when a session ends (propagate#647). REPORT ONLY: nothing is
 * stopped. A listener is the session's when its pid descends from the session process (in a `ps` snapshot the hook took
 * before the session went away), or its cwd is under the session's cwd or a worktree one of its lanes owns. Each entry
 * says which (`via`). An unreadable table is `listening: null` with why, never an empty list.
 */
import os from "node:os";
import path from "node:path";

import * as procsDefault from "../lanes/procs.mjs";

export const MAX_LISTENERS = 50;

const under = (cwd, dir) => cwd === dir || cwd.startsWith(`${dir}/`);

/**
 * @param {{ps: {hook: number, rows: [number, number, string][]}|null, sessionPid: number|null, cwd: string, worktrees?: string[], io?: object}} o
 * @returns {{listening: {pid: number, comm: string, port: number, via: "descendant"|"cwd"}[]} | {listening: null, listening_unknown: string}}
 */
export function sessionListeners({ ps, sessionPid, cwd, worktrees = [], io = procsDefault }) {
  if (!ps?.rows?.length) return { listening: null, listening_unknown: "no process snapshot" };
  const ports = io.listeners({ timeout: 3000 });
  const where = io.cwds({ timeout: 3000 });
  if (!ports || !where) return { listening: null, listening_unknown: "lsof unavailable" };

  const table = new Map(ps.rows.map(([pid, ppid, comm]) => [pid, { ppid, comm: path.basename(String(comm)) }]));
  const up = (pid) => {
    const seen = [];
    for (let p = pid; p > 1 && table.has(p) && !seen.includes(p); p = table.get(p).ppid) seen.push(p);
    return seen;
  };
  const hook = new Set(up(ps.hook));
  const session = sessionPid ?? up(ps.hook).find((p) => /^claude([ -]|$)/i.test(table.get(p).comm)) ?? null;
  // A session started in the home directory or at the root would claim every server on the machine.
  const dirs = [cwd, ...worktrees].filter((d) => d && d !== "/" && d !== os.homedir());

  const listening = [];
  for (const [pid, list] of ports) {
    if (pid === session || hook.has(pid)) continue;
    const at = where.get(pid);
    const via = session !== null && up(pid).includes(session) ? "descendant" : at && dirs.some((d) => under(at, d)) ? "cwd" : null;
    if (!via) continue;
    for (const port of list) listening.push({ pid, comm: table.get(pid)?.comm ?? "?", port, via });
  }
  return { listening: listening.slice(0, MAX_LISTENERS) };
}
