/**
 * Session roles, the write half (propagate#530): `propagate sessions role <id> <role> --scope <repos>`.
 *
 * One claim per role in `$STATE/sessions/roles.json`, in the state directory only (the public boundary: machine-local
 * ids, pids and socket paths never go on GitHub or in a repo). The file is replaced whole, under the same lockfile
 * discipline as assoc.jsonl (proper-lockfile on the file), so two sessions claiming at once leave exactly one winner.
 * The reads and the liveness rule live in roles-read.mjs.
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { acquireLock } from "../core/lock.mjs";
import { stateDir } from "../core/paths.mjs";
import { isHeld, readRoles, rolesPath, SOCK_DIR } from "./roles-read.mjs";

export { claimFor, isHeld, readRoles, roleOfSession, rolesPath } from "./roles-read.mjs";

export const ROLE_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const SCOPE_ITEM_RE = /^[A-Za-z0-9_.-]+$/;

/** `a,b` -> ["a","b"]; null when empty or any entry is not a bare repo name. */
export function parseScope(text) {
  const parts = String(text ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return parts.length && parts.every((p) => SCOPE_ITEM_RE.test(p)) ? [...new Set(parts)] : null;
}

/** The socket a session's claim records: `<pid>.sock` for an interactive session, `<id>.sock` for a background one, else null. */
export function socketOf(session, { exists = existsSync, sockDir = SOCK_DIR } = {}) {
  for (const k of [session.pid, session.id, session.sessionId]) {
    if (k === null || k === undefined || k === "") continue;
    const p = path.join(sockDir, `${k}.sock`);
    if (exists(p)) return p;
  }
  return null;
}

function write(file, roles) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(roles, null, 2) + "\n");
  renameSync(tmp, file); // never a half-written file under a reader
}

async function locked(stateDirPath, fn) {
  const file = rolesPath(stateDirPath);
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    writeFileSync(file, JSON.stringify({ schema_version: 1, claims: [] }) + "\n", { flag: "wx" }); // lock target must exist; "wx" never clobbers
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const release = await acquireLock(file);
  if (!release) throw new Error(`could not lock ${file}: another writer holds it`);
  try {
    return await fn(readRoles(stateDirPath), file); // a malformed file throws: refuse rather than overwrite what we cannot read
  } finally {
    await release();
  }
}

/**
 * Claim `role` for the session. Refused (`held`) when a DIFFERENT session holds it live; a vacant or own claim is replaced.
 * @returns {Promise<{ok: true, claim: object, replaced: object|null} | {ok: false, held: object}>}
 */
export async function claimRole({ role, scope, session, stateDirPath = stateDir(), now = Date.now, io = {} }) {
  return locked(stateDirPath, (roles, file) => {
    const have = roles.claims.find((c) => c.role === role) ?? null;
    if (have && have.sessionId !== session.sessionId && isHeld(have, io)) return { ok: false, held: have };
    const claim = {
      role,
      scope,
      sessionId: session.sessionId,
      name: session.name || "",
      pid: typeof session.pid === "number" ? session.pid : null,
      socket: socketOf(session, io),
      claimedAt: new Date(now()).toISOString(),
    };
    roles.schema_version = 1;
    roles.claims = [...roles.claims.filter((c) => c.role !== role), claim];
    write(file, roles);
    return { ok: true, claim, replaced: have };
  });
}

/**
 * Release `role`: the claim keeps its role and scope but loses its holder, so a vacant role can still say what it covered.
 * Refused when a different session holds it live.
 * @returns {Promise<{ok: true, released: object|null} | {ok: false, held: object}>}
 */
export async function releaseRole({ role, session, stateDirPath = stateDir(), io = {} }) {
  return locked(stateDirPath, (roles, file) => {
    const have = roles.claims.find((c) => c.role === role) ?? null;
    if (!have || !have.sessionId) return { ok: true, released: null };
    if (have.sessionId !== session.sessionId && isHeld(have, io)) return { ok: false, held: have };
    roles.claims = roles.claims.map((c) => (c.role === role ? { role, scope: c.scope, sessionId: null, name: "", pid: null, socket: null, claimedAt: c.claimedAt } : c));
    write(file, roles);
    return { ok: true, released: have };
  });
}
