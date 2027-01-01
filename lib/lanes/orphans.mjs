/**
 * lib/lanes/orphans.mjs — stop the processes a finished lane orphaned in a worktree it owns (propagate#647).
 *
 * A false kill is the worst failure here, so a process is stopped only when EVERY test passes, and anything else is
 * reported and left alone:
 *   - its cwd is the owned worktree or under it;
 *   - it is orphaned: its parent chain reaches pid 1 through processes that are themselves in that worktree, so a child of
 *     a live shell, editor, session or another lane is not one;
 *   - no `claude` process is above it or below it, and nothing below it holds a terminal;
 *   - it has no controlling terminal and is not an installed application;
 *   - it started at or after the lane;
 *   - neither it nor anything below it listens on the project's registered port (unknown registry counts as listening).
 * Each stop writes an intent row before the signal and an outcome row after. The pid and start time are re-read before
 * every signal, so a reused pid is never hit.
 */
import path from "node:path";

import { recordWorktreeEvent } from "../worktrees/harness.mjs";
import { registeredPorts } from "./ports.mjs";
import * as procsDefault from "./procs.mjs";

export const GRACE_MS = 3000;
export const MAX_REPORTED = 20;

const name = (p) => path.basename(p.comm).slice(0, 64) || "?";
const under = (cwd, wt) => cwd === wt || cwd.startsWith(`${wt}/`);
export const isClaude = (p) => /^claude([ -]|$)/i.test(path.basename(p.comm)) || /^(\S*\/)?claude(\s|$)/.test(p.args) || /claude-code\/(cli|bin)|\/claude\/versions\//.test(p.args);
const hasTty = (p) => Boolean(p.tty) && !/^(\?+|-)$/.test(p.tty);
const isApp = (p) => /^\/(Applications|System)\//.test(p.comm) || /^\/(Applications|System)\//.test(p.args);

/** `pid` and every process above it. */
function ancestry(procs, pid) {
  const seen = [];
  for (let p = pid; p > 1 && procs.has(p) && !seen.includes(p); p = procs.get(p).ppid) seen.push(p);
  return seen;
}

/** `pid` and every process below it. */
function subtree(children, pid) {
  const seen = new Set([pid]);
  for (const p of seen) for (const c of children.get(p) ?? []) seen.add(c);
  return [...seen];
}

/**
 * Pure: which processes in `worktree` may be stopped, and why each other one is only reported.
 * @returns {{kill: object[], report: {pid: number, comm: string, reason: string}[]}}
 */
export function judge({ procs, cwds, listeners, worktree, since, ports, self = process.pid }) {
  const mine = new Set(ancestry(procs, self));
  const inside = new Set([...cwds].filter(([pid, cwd]) => procs.has(pid) && !mine.has(pid) && under(cwd, worktree)).map(([pid]) => pid));
  const children = new Map();
  for (const p of procs.values()) (children.get(p.ppid) ?? children.set(p.ppid, []).get(p.ppid)).push(p.pid);

  const why = (pid) => {
    const p = procs.get(pid);
    const below = subtree(children, pid).map((x) => procs.get(x)).filter(Boolean);
    if (ancestry(procs, pid).some((x) => isClaude(procs.get(x))) || below.some(isClaude)) return "a claude process is above or below it";
    if (below.some(hasTty)) return "it, or a process below it, has a terminal";
    if (isApp(p)) return "an installed application";
    if (!(p.start >= since)) return "started before the lane";
    const listening = below.flatMap((x) => listeners.get(x.pid) ?? []);
    if (listening.length) {
      if (!ports.ports) return `it listens and the registered port is unknown (${ports.unknown})`;
      const hit = listening.find((port) => ports.ports.has(port));
      if (hit !== undefined) return `it listens on the registered port ${hit}`;
    }
    for (let x = p, hops = 0; x.ppid !== 1; x = procs.get(x.ppid), hops++) {
      if (!inside.has(x.ppid) || hops > inside.size) return "not orphaned: its parent is alive outside the worktree";
    }
    return null;
  };

  const kill = [];
  const report = [];
  for (const pid of inside) {
    const reason = why(pid);
    const p = procs.get(pid);
    if (reason) report.push({ pid, comm: name(p), reason });
    else kill.push(p);
  }
  return { kill, report };
}

const realIo = {
  snapshot: procsDefault.processSnapshot,
  cwds: procsDefault.cwds,
  listeners: procsDefault.listeners,
  signal: (pid, sig) => process.kill(pid, sig),
  alive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } },
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
};

const same = (a, b) => Boolean(b) && a.pid === b.pid && a.lstart === b.lstart && a.comm === b.comm;

/**
 * @param {{agentId: string, worktrees: {worktree: string, since: string}[], stateDir: string, portsFile: string|null,
 *   io?: object, deadline?: number, now?: () => Date}} o
 */
export function reapOrphans({ agentId, worktrees, stateDir, portsFile = null, io = realIo, deadline = Date.now() + 25000, now = () => new Date() }) {
  const row = (wt, extra) => recordWorktreeEvent(stateDir, { event: "lane-cleanup", kind: "process", agent_id: agentId, worktree: wt, ...extra }, now);
  const left = () => Math.max(1, deadline - Date.now());
  const unavailable = (what) => { for (const { worktree } of worktrees) row(worktree, { phase: "reported", verdict: `${what} unavailable, nothing stopped` }); };

  const procs = io.snapshot({ timeout: Math.min(5000, left()) });
  if (!procs) return unavailable("ps");
  const where = io.cwds({ timeout: Math.min(10000, left()) });
  if (!where) return unavailable("lsof");
  const listening = io.listeners({ timeout: Math.min(10000, left()) });
  if (!listening) return unavailable("lsof");

  for (const { worktree, since } of worktrees) {
    const began = Date.parse(since);
    const { kill, report } = judge({ procs, cwds: where, listeners: listening, worktree, since: Number.isNaN(began) ? Infinity : began, ports: registeredPorts(worktree, portsFile) });
    for (const r of report.slice(0, MAX_REPORTED)) row(worktree, { phase: "reported", pid: r.pid, comm: r.comm, verdict: r.reason });
    if (report.length > MAX_REPORTED) row(worktree, { phase: "reported", verdict: `${report.length - MAX_REPORTED} more left alone, not listed` });
    if (!kill.length || Date.now() >= deadline) continue;

    const done = (p, verdict) => row(worktree, { phase: "outcome", pid: p.pid, comm: name(p), verdict });
    const meant = kill.filter((p) => row(worktree, { phase: "intent", pid: p.pid, comm: name(p), verdict: "orphaned in the owned worktree" }));
    const signalled = [];
    const again = io.snapshot({ timeout: Math.min(5000, left()) });
    if (!again) { for (const p of meant) done(p, "not signalled: ps unavailable"); continue; }
    for (const p of meant) {
      if (!same(p, again.get(p.pid))) { done(p, "not signalled: already gone or the pid was reused"); continue; }
      try { io.signal(p.pid, "SIGTERM"); signalled.push(p); } catch (e) { done(p, `not signalled: ${e.code ?? e.message}`); }
    }
    const until = Math.min(Date.now() + GRACE_MS, deadline);
    while (Date.now() < until && signalled.some((p) => io.alive(p.pid))) io.sleep(100);
    const after = signalled.some((p) => io.alive(p.pid)) ? io.snapshot({ timeout: Math.min(5000, left()) }) : new Map();
    for (const p of signalled) {
      if (!io.alive(p.pid)) { done(p, "stopped by TERM"); continue; }
      if (!after) { done(p, "still running, not killed: ps unavailable"); continue; }
      if (!same(p, after.get(p.pid))) { done(p, "stopped by TERM; the pid was reused, not killed"); continue; }
      try {
        io.signal(p.pid, "SIGKILL");
        io.sleep(100);
        done(p, io.alive(p.pid) ? "still running after KILL" : "killed");
      } catch (e) {
        done(p, `KILL failed: ${e.code ?? e.message}`);
      }
    }
  }
}
