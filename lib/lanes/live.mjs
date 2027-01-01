/**
 * lib/lanes/live.mjs — the live-lane registry (propagate#463).
 *
 * `hooks/lane-live.mjs` writes `<state>/lanes/live/<agent_id>.json` on SubagentStart and deletes it on SubagentStop, so
 * "how many lanes are running" is DERIVED from start and stop records, never remembered. A stop event can be missed (a
 * lane that is killed), so an entry older than the TTL is EXPIRED: reported and never counted as live. Reading never deletes;
 * SubagentStart prunes the records whose parent session is gone (lib/lanes/prune.mjs, #647).
 *
 * THREE ABSENCES, THREE ANSWERS (rule:discernment-checks §2). `{error}` means the registry could not be read, and callers
 * must say so rather than treat it as zero; a missing directory is an error too, because "the hook never ran" and "no lane
 * is running" must not read the same. Individual unparseable files are listed as `unreadable`, never counted either way.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const DEFAULT_TTL_HOURS = 4;
export const liveDir = (stateDir) => path.join(stateDir, "lanes", "live");

/** An agent id is a file name: only a plain token is accepted, so a hostile id cannot leave the directory. */
export const safeId = (id) => (typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null);

/** SubagentStart: write one entry atomically. @returns {{ok: true, file: string}|{ok: false, why: string}} */
export function registerLane(stateDir, p, now = new Date()) {
  const id = safeId(p?.agent_id);
  if (!id) return { ok: false, why: "payload has no usable agent_id" };
  const dir = liveDir(stateDir);
  const file = path.join(dir, `${id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    const entry = { agent_id: id, agent_type: String(p.agent_type ?? ""), session_id: String(p.session_id ?? ""), started: now.toISOString() };
    // #529/#517: the parent Claude process (pid + socket) and the test-queue holder, written only when known.
    if (Number.isInteger(p.parent_pid)) Object.assign(entry, { parent_pid: p.parent_pid, parent_socket: String(p.parent_socket ?? "") });
    if (typeof p.holder === "string" && p.holder) entry.holder = p.holder;
    writeFileSync(tmp, JSON.stringify(entry));
    renameSync(tmp, file);
    return { ok: true, file };
  } catch (e) {
    rmSync(tmp, { force: true });
    return { ok: false, why: e.message };
  }
}

/** SubagentStop: delete the entry. A missing one is not an error (a stop with no start). @returns {{ok: true, holder?: string}|{ok: false, why: string}} the holder the entry carried */
export function unregisterLane(stateDir, p) {
  const id = safeId(p?.agent_id);
  if (!id) return { ok: false, why: "payload has no usable agent_id" };
  const file = path.join(liveDir(stateDir), `${id}.json`);
  try {
    let holder;
    try {
      const h = JSON.parse(readFileSync(file, "utf8"))?.holder;
      if (typeof h === "string" && h) holder = h;
    } catch {
      /* no entry, or an unreadable one: nothing to release by name */
    }
    rmSync(file, { force: true });
    return holder ? { ok: true, holder } : { ok: true };
  } catch (e) {
    return { ok: false, why: e.message };
  }
}

const aliveDefault = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/** Is the lane's parent session still there? Entries with no parent record are judged by age alone (true here). */
export function parentAlive(entry, { alive = aliveDefault, exists = existsSync } = {}) {
  if (typeof entry?.parent_pid !== "number") return true;
  if (typeof entry.parent_socket === "string" && entry.parent_socket && !exists(entry.parent_socket)) return false;
  return alive(entry.parent_pid);
}

/**
 * An entry is EXPIRED (never deleted by this reader) when it is older than the TTL, or when `parentAlive(entry)` says its parent session has
 * ended (#517): the entry then carries `expired_reason`. The default treats every parent as alive, so callers that decide
 * liveness pass lib/lanes/admission.mjs parentAlive.
 * @param {string} dir the registry directory (liveDir(state))
 * @returns {{live: object[], expired: object[], unreadable: string[]} | {error: string}}
 */
export function liveLanes(dir, { now = Date.now(), ttlHours = DEFAULT_TTL_HOURS, parentAlive = () => true } = {}) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (e) {
    return { error: e.code === "ENOENT" ? `registry directory missing (${dir}): no lane has started since the hook was loaded` : `registry unreadable (${e.code ?? e.message})` };
  }
  const ttlMs = ttlHours * 3600000;
  const live = [];
  const expired = [];
  const unreadable = [];
  for (const n of names.filter((f) => f.endsWith(".json"))) {
    try {
      const e = JSON.parse(readFileSync(path.join(dir, n), "utf8"));
      const t = Date.parse(e?.started);
      if (!e || typeof e !== "object" || typeof e.agent_id !== "string" || Number.isNaN(t)) throw new Error("not an entry");
      const entry = { ...e, ageMs: Math.max(0, now - t) };
      if (now - t > ttlMs) expired.push({ ...entry, expired_reason: `older than ${ttlHours} h` });
      else if (!parentAlive(e)) expired.push({ ...entry, expired_reason: "parent session ended" });
      else live.push(entry);
    } catch {
      unreadable.push(n);
    }
  }
  const byAge = (a, b) => b.ageMs - a.ageMs;
  return { live: live.sort(byAge), expired: expired.sort(byAge), unreadable };
}

export const ageText = (ms) => (ms < 3600000 ? `${Math.max(1, Math.round(ms / 60000))}m` : `${(ms / 3600000).toFixed(1)}h`);
