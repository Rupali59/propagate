/**
 * lib/lanes/leftovers.mjs — what a finished lane left lying in the worktrees it owns (propagate#647). REPORT ONLY:
 * nothing here deletes. One `lane-leftovers` row per owned worktree in `<state>/worktrees.jsonl`, with up to 20
 * repo-relative untracked paths, the untracked count and the ignored count. `node_modules` and the `.env*` files the
 * worktree helper copies are not the lane's.
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { defaultRun, recordWorktreeEvent } from "../worktrees/harness.mjs";

export const MAX_PATHS = 20;
const theirs = (p) => {
  const parts = p.replace(/\/$/, "").split("/");
  return parts.includes("node_modules") || parts[parts.length - 1].startsWith(".env");
};

const list = (run, wt, extra) => {
  const r = run("git", ["-C", wt, "ls-files", "-z", "-o", "--exclude-standard", ...extra, "--", ".", ":(exclude,glob)**/node_modules/**"], { capture: true });
  return r.status === 0 ? r.out.split("\0").filter(Boolean).filter((p) => !theirs(p)) : null;
};

export function reportLeftovers({ agentId, worktrees, stateDir, run = defaultRun, now = () => new Date() }) {
  const rows = [];
  for (const { worktree: wt } of worktrees) {
    if (!existsSync(path.join(wt, ".git"))) continue;
    const untracked = list(run, wt, []);
    const ignored = list(run, wt, ["--ignored", "--directory"]);
    const row = { event: "lane-leftovers", agent_id: agentId, worktree: wt };
    if (untracked === null || ignored === null) Object.assign(row, { error: "git could not list the files" });
    else Object.assign(row, { untracked: untracked.slice(0, MAX_PATHS), untracked_count: untracked.length, ignored_count: ignored.length });
    recordWorktreeEvent(stateDir, row, now);
    rows.push(row);
  }
  return rows;
}
