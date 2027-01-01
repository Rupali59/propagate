/**
 * lib/worktrees/owner.mjs — which worktrees a lane owns (propagate#647). The ONLY source: a lane's worktree is named by a
 * record, never derived from what its transcript mentions. Everything that acts on "the lane's worktree" reads this.
 *
 * Two records in `<state>/worktrees.jsonl` name an owner:
 *   `lane-owns`  written by the PostToolUse hook when a lane's worktree-new.sh call printed `worktree ready: <path>`
 *   `created`    the WorktreeCreate hook's own row, whose name is `agent-<agent_id>` (#560)
 * The newest owner of a path wins (a path can be removed and made again), and a `removed` row closes it.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { recordWorktreeEvent } from "./harness.mjs";

const HELPER = /\bworktree-new(\.sh)?\b/;
const READY = /^✅ worktree ready: (\/.+?)\s*$/gm;
const agentName = (id) => (id.startsWith("agent-") ? id : `agent-${id}`);

const outputOf = (r) => {
  if (typeof r === "string") return r;
  if (typeof r?.persistedOutputPath === "string") {
    try { return readFileSync(r.persistedOutputPath, "utf8"); } catch { /* the truncated stdout is the fallback */ }
  }
  return typeof r?.stdout === "string" ? r.stdout : "";
};

/** The real path of a linked worktree under a `.claude/worktrees/` root, or null. `.git` is a FILE only in a linked worktree. */
function ownable(p, notBefore) {
  try {
    const wt = realpathSync(p);
    if (!wt.includes(`${path.sep}.claude${path.sep}worktrees${path.sep}`)) return null;
    const dot = path.join(wt, ".git");
    if (!lstatSync(dot).isFile()) return null;
    // Made while this lane ran: a path the command merely printed (an older worktree) is not the lane's.
    if (notBefore !== null && statSync(dot).mtimeMs < notBefore - 2000) return null;
    return wt;
  } catch {
    return null;
  }
}

/** When the lane started, from the live-lane record SubagentStart wrote; null when there is none. */
function laneStarted(stateDir, agentId) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(agentId)) return null;
  try {
    const s = JSON.parse(readFileSync(path.join(stateDir, "lanes", "live", `${agentId}.json`), "utf8")).started;
    return Number.isNaN(Date.parse(s)) ? null : s;
  } catch {
    return null;
  }
}

/** PostToolUse (Bash) inside a lane. @returns {string[]} the worktrees recorded as this lane's */
export function recordOwnership({ input, stateDir, now = () => new Date() }) {
  const id = input?.agent_id;
  if (typeof id !== "string" || !id || input?.tool_name !== "Bash") return [];
  if (!HELPER.test(String(input.tool_input?.command ?? ""))) return [];
  const started = laneStarted(stateDir, id);
  const owned = [];
  for (const m of outputOf(input.tool_response).matchAll(READY)) {
    const wt = ownable(m[1], started === null ? null : Date.parse(started));
    if (!wt) continue;
    const entry = { event: "lane-owns", agent_id: id, session_id: input.session_id ?? null, worktree: wt, at: now().toISOString(), ...(started ? { lane_started: started } : {}) };
    if (recordWorktreeEvent(stateDir, entry, now)) owned.push(wt);
  }
  return owned;
}

/** Every open ownership, newest owner per path. A missing ledger is empty; an unreadable one throws (never read as "none"). */
function openOwners(stateDir) {
  let text;
  try {
    text = readFileSync(path.join(stateDir, "worktrees.jsonl"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return new Map();
    throw e;
  }
  const owners = new Map();
  for (const line of text.split("\n")) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (r.event === "lane-owns" && typeof r.worktree === "string") {
      owners.set(r.worktree, { worktree: r.worktree, agent: agentName(String(r.agent_id)), session_id: r.session_id ?? null, since: r.lane_started ?? r.at });
    } else if (r.event === "created" && typeof r.path === "string" && typeof r.name === "string") {
      let wt = r.path;
      try { wt = realpathSync(wt); } catch { /* gone: keep the recorded path */ }
      owners.set(wt, { worktree: wt, agent: agentName(r.name), session_id: r.session_id ?? null, since: r.ts });
    } else if (r.event === "removed" && typeof r.path === "string") {
      owners.delete(r.path);
    }
  }
  return owners;
}

/** @returns {{worktree: string, since: string}[]} the worktrees this lane owns; `since` is when the lane (or the worktree) began */
export function ownedWorktrees(stateDir, agentId) {
  if (typeof agentId !== "string" || !agentId) return [];
  const me = agentName(agentId);
  return [...openOwners(stateDir).values()].filter((o) => o.agent === me).map((o) => ({ worktree: o.worktree, since: o.since }));
}

/** @returns {string[]} the worktrees the lanes of one session own */
export function sessionWorktrees(stateDir, sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return [];
  return [...openOwners(stateDir).values()].filter((o) => o.session_id === sessionId).map((o) => o.worktree);
}
