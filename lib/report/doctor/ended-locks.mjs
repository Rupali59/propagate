/**
 * ended-locks.mjs — doctor's ended-owner worktree locks section (propagate#523, D1.6).
 *
 * Lists worktrees whose lock reason names a session that has ENDED (an end record in `$STATE/sessions/ends.jsonl`, and no
 * live session file naming the same id: a resumed session is not ended). REPORT ONLY: it never unlocks, never removes.
 * The lock is the owner's claim on the worktree (rule:branch-and-worktree-names); only a person or the cleaner's
 * `apply` dry run decides to release one.
 *
 * A lock names its owner by session id or by session name in the reason text. A lock whose reason names neither cannot be
 * attributed, and is counted as such rather than skipped silently. With no end records the section says so: a clean line
 * here would otherwise read as "nothing is stuck" when nothing was ever recorded.
 */
import { execFileSync } from "node:child_process";

import { stateDir } from "../../core/paths.mjs";
import { isEnded, readEnds } from "../../sessions/ends.mjs";

export const SEVERITY = "S3";

/** `git worktree list --porcelain` -> [{path, branch, locked: reason|""}] for locked worktrees only. */
export function parseLocked(porcelain) {
  const out = [];
  for (const block of String(porcelain).split(/\n\n+/)) {
    let wt = null;
    let branch = "";
    let locked = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) wt = line.slice(9);
      else if (line.startsWith("branch ")) branch = line.slice(7).replace(/^refs\/heads\//, "");
      else if (line === "locked") locked = "";
      else if (line.startsWith("locked ")) locked = line.slice(7);
    }
    if (wt && locked !== null) out.push({ path: wt, branch, locked });
  }
  return out;
}

const defaultList = (cwd) => execFileSync("git", ["-C", cwd, "worktree", "list", "--porcelain"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] });

/** The ended end-record naming this lock, or null: matched by full session id or by a non-empty session name in the reason. */
export function endedOwner(reason, ends, io = {}) {
  for (const r of ends.records) {
    const named = reason.includes(r.session_id) || (r.name && reason.includes(r.name));
    if (named && isEnded(r.session_id, ends, io)) return r;
  }
  return null;
}

export function checkEndedLocks({ reporter, stateDirPath = stateDir(), cwd = process.cwd(), list = defaultList, io = {} } = {}) {
  reporter.header("# Worktree locks of ended sessions");
  let ends;
  try {
    ends = readEnds(stateDirPath);
  } catch (e) {
    reporter.warn("session end records unreadable", `ends.jsonl: ${e.message}`);
    return { ended: null };
  }
  if (!ends) {
    reporter.info("session end records", "none recorded yet (the SessionEnd hook writes them; needs /reload-plugins)");
    return { ended: null };
  }
  let locked;
  try {
    locked = parseLocked(list(cwd));
  } catch (e) {
    reporter.inconclusive("worktree locks", `could not list worktrees in this checkout: ${e.message.split("\n")[0]}`);
    return { ended: null };
  }
  const ended = [];
  let unattributed = 0;
  for (const wt of locked) {
    const owner = endedOwner(wt.locked, ends, io);
    if (owner) ended.push({ ...wt, owner });
    else if (!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(wt.locked) && !ends.records.some((r) => r.name && wt.locked.includes(r.name))) unattributed++;
  }
  for (const e of ended) reporter.warn("worktree locked by an ended session", `${e.path} (${e.branch || "detached"}): owner ${e.owner.name || e.owner.session_id} ended ${e.owner.ended_at}. Report only: unlock it yourself with \`git worktree unlock\` once its branch has landed`);
  if (!ended.length) reporter.info("worktree locks", `${locked.length} locked worktree(s) in this checkout, none owned by an ended session${unattributed ? ` (${unattributed} name no session, so cannot be attributed)` : ""}`);
  return { ended: ended.length };
}
