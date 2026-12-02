/**
 * Session roles, the read half (propagate#530): who holds which role, and whether that holder is LIVE.
 *
 * DEPENDENCY-FREE ON PURPOSE (node builtins only): hooks/session-title.mjs and hooks/create-guard.mjs read it on every
 * prompt or Bash call, and hooks/session-guide.mjs keeps its own copy of these reads for start-up speed, pinned to this
 * file by tests/hooks/session-roles.test.mjs. Change one, change both.
 *
 * LIVENESS IS DERIVED, NEVER STORED. A claim records the holder's pid and socket path at claim time. It is HELD only if
 * `process.kill(pid, 0)` succeeds AND the socket file exists; a background session with no pid is judged by its socket
 * alone. Anything else is VACANT. The pid alone is not enough (a pid is reused after a reboot), and a stored name is no
 * evidence at all.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { CLAUDE_HOME } from "../core/paths.mjs";

export const SOCK_DIR = "/tmp/cc-socks";
/** Claude Code writes `<pid>.json` ({pid, sessionId, ...}) here for every running session. */
export const SESSIONS_DIR = path.join(CLAUDE_HOME, "sessions");

export const rolesPath = (dir) => path.join(dir, "sessions", "roles.json");

/**
 * `{schema_version, claims: [{role, scope: string[], sessionId, name, pid, socket, claimedAt}]}`. A claim with
 * `sessionId: null` is a released one: it keeps the role and scope so a vacant role can still say what it covered.
 * null when the file is absent; THROWS when unreadable or malformed (never an empty answer for a broken file).
 */
export function readRoles(dir) {
  let text;
  try {
    text = readFileSync(rolesPath(dir), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const m = JSON.parse(text);
  if (!m || typeof m !== "object" || !Array.isArray(m.claims)) throw new Error("roles.json has no claims array");
  return m;
}

const defaultAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM"; // the process exists, it is just not ours
  }
};

/**
 * The pid a RESUMED session now runs under. `claude --resume` keeps the session id and mints a new pid (measured
 * 2026-12-02), so a claim's recorded pid goes dead while its holder is alive. Claude Code writes `<pid>.json` with
 * `sessionId` for every running session; the live one naming this id is the holder.
 * @returns {{pid: number, socket: string}|null} null when no live session file names the id (or the dir is unreadable)
 */
export function resolveLiveSession(sessionId, { alive = defaultAlive, exists = existsSync, sessionsDir = SESSIONS_DIR, sockDir = SOCK_DIR, list = readdirSync, read = (f) => readFileSync(f, "utf8") } = {}) {
  let names;
  try {
    names = list(sessionsDir);
  } catch {
    return null;
  }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    let m;
    try {
      m = JSON.parse(read(path.join(sessionsDir, n)));
    } catch {
      continue;
    }
    if (m?.sessionId !== sessionId || typeof m.pid !== "number" || !alive(m.pid)) continue;
    const socket = path.join(sockDir, `${m.pid}.sock`);
    if (exists(socket)) return { pid: m.pid, socket };
  }
  return null;
}

/**
 * Is this claim's holder live right now?
 * @param {{pid?: number|null, socket?: string|null, sessionId?: string|null}} claim
 * @param {{alive?: (pid: number) => boolean, exists?: (p: string) => boolean, resolve?: (sessionId: string) => object|null}} [io] tests inject
 */
export function isHeld(claim, io = {}) {
  const { alive = defaultAlive, exists = existsSync } = io;
  if (!claim || !claim.sessionId) return false;
  const recorded = typeof claim.socket === "string" && claim.socket && exists(claim.socket) && (typeof claim.pid !== "number" || alive(claim.pid));
  if (recorded) return true; // a background session has no pid: the socket is all there is to check
  // The recorded pid or socket is gone. An interactive session may have been resumed under a new pid: look its session
  // id up among the live session files. A background claim (no pid) has no other identity, so it stays vacant.
  if (typeof claim.pid !== "number") return false;
  return (io.resolve ?? ((id) => resolveLiveSession(id, { alive, exists })))(claim.sessionId) !== null;
}

/** The claim for `role` whose scope covers `repo` (a bare name or owner/name), or null. Scope entries are bare names. */
export function claimFor(roles, role, repo) {
  const name = String(repo).split("/").pop();
  return roles?.claims?.find((c) => c.role === role && Array.isArray(c.scope) && c.scope.includes(name)) ?? null;
}

/** The label a session shows in its title and view: the first role it HOLDS live, else null. */
export function roleOfSession(roles, sessionId, io) {
  if (!roles || !sessionId) return null;
  return roles.claims.find((c) => c.sessionId === sessionId && isHeld(c, io))?.role ?? null;
}
