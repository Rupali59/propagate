/**
 * Where a session's transcript is, derived on demand (propagate#538). Claude Code writes it to
 * `<home>/.claude/projects/<slug>/<sessionId>.jsonl`, where `<slug>` is the session's cwd with every non-alphanumeric
 * character replaced by `-`. The file is appended on every tool call and message, so its mtime is the one signal that
 * moves while a session works (`status` and `statusUpdatedAt` change only on a transition).
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Claude Code's project directory name for a cwd: every non-alphanumeric character becomes `-`. */
export const projectSlug = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, "-");

/**
 * The session's transcript: `{path, mtimeMs}`, or null when there is none. Tries the slug of its cwd first, then any
 * project directory holding that file (a session that changed directory keeps the transcript where it started).
 * @param {{home?: string, stat?: (p: string) => {mtimeMs: number}|null, list?: (d: string) => string[]}} [io] tests inject
 */
export function transcriptOf(session, { home = os.homedir(), stat = (p) => (existsSync(p) ? statSync(p) : null), list = (d) => readdirSync(d) } = {}) {
  const root = path.join(home, ".claude", "projects");
  const file = `${session.sessionId}.jsonl`;
  const tryDir = (d) => {
    try {
      const p = path.join(root, d, file);
      const st = stat(p);
      return st && Number.isFinite(st.mtimeMs) ? { path: p, mtimeMs: st.mtimeMs } : null;
    } catch {
      return null;
    }
  };
  const direct = tryDir(projectSlug(session.cwd));
  if (direct) return direct;
  try {
    for (const d of list(root)) {
      const t = tryDir(d);
      if (t) return t;
    }
  } catch {
    // no projects directory: unknown
  }
  return null;
}

/** The transcript's mtime in ms, or null. The caller prints `unknown`, never a blank. */
export function lastActiveOf(session, io) {
  return transcriptOf(session, io)?.mtimeMs ?? null;
}
