/**
 * Session end records (propagate#523, D1.6 of the eng review 2026-12-01): one JSON line per ended session in
 * `$STATE/sessions/ends.jsonl`, written by hooks/session-end.mjs and read by doctor to find worktrees locked by an owner
 * that has ended. State directory only (the public boundary: ids, pids and cwds never go in a repo).
 *
 * Append-only. An end record says a session ended AT THAT TIME; it is not proof the session is gone, because
 * `claude --resume` brings the same id back under a new pid. Whoever reads it checks liveness too (isEnded).
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { readRoles, resolveLiveSession, SESSIONS_DIR } from "./roles-read.mjs";

export const endsPath = (dir) => path.join(dir, "sessions", "ends.jsonl");

/** What the session file for `sessionId` says (pid, name, cwd), live or not: the hook runs as the session exits. */
export function sessionFileFor(sessionId, { sessionsDir = SESSIONS_DIR, list = readdirSync, read = (f) => readFileSync(f, "utf8") } = {}) {
  let names;
  try {
    names = list(sessionsDir);
  } catch {
    return null;
  }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const m = JSON.parse(read(path.join(sessionsDir, n)));
      if (m?.sessionId === sessionId) return m;
    } catch {
      /* an unreadable file is not this session */
    }
  }
  return null;
}

/** The record for a SessionEnd payload. `reason` only when the payload has one; `roles` are the roles the session held on file. */
export function buildEndRecord(input, { dir, now = Date.now, io = {} } = {}) {
  const sid = String(input?.session_id ?? "");
  const file = sid ? sessionFileFor(sid, io.files) : null;
  let roles = [];
  try {
    roles = (readRoles(dir)?.claims ?? []).filter((c) => c.sessionId === sid).map((c) => c.role);
  } catch {
    /* an unreadable roles.json: the record says no roles rather than failing */
  }
  const rec = {
    session_id: sid,
    pid: typeof file?.pid === "number" ? file.pid : null,
    cwd: String(input?.cwd ?? file?.cwd ?? ""),
    name: typeof file?.name === "string" ? file.name : "",
    ended_at: new Date(now()).toISOString(),
    roles,
  };
  if (typeof input?.reason === "string" && input.reason) rec.reason = input.reason;
  return rec;
}

export function appendEnd(dir, rec) {
  const file = endsPath(dir);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(rec) + "\n");
}

/** null when absent; malformed lines are skipped and counted. */
export function readEnds(dir) {
  let text;
  try {
    text = readFileSync(endsPath(dir), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const records = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.session_id === "string") records.push(r);
      else malformed++;
    } catch {
      malformed++;
    }
  }
  return { records, malformed };
}

/** Ended = an end record exists AND no live session file names the id (a resumed session is not ended). */
export function isEnded(sessionId, ends, io = {}) {
  if (!ends?.records.some((r) => r.session_id === sessionId)) return false;
  return resolveLiveSession(sessionId, io) === null;
}
