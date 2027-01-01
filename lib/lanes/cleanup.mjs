/**
 * lib/lanes/cleanup.mjs — what SubagentStop does for the worktrees a lane OWNS (propagate#647). A lane with no ownership
 * record gets nothing done to it: a worktree it merely mentioned is not its own.
 */
import { ownedWorktrees } from "../worktrees/owner.mjs";
import { defaultRun } from "../worktrees/harness.mjs";
import { reportLeftovers } from "./leftovers.mjs";
import { reapOrphans } from "./orphans.mjs";

/** The hook's `timeout` in hooks.json is 30 s; its work stops at 25 s. */
export const DEADLINE_MS = 25000;
export const GIT_TIMEOUT_MS = 5000;

/**
 * A git runner that can never outlive the hook: each call gets at most 5 s and never more than what is left.
 * `worktree remove` gets all that is left, because one cut off midway leaves half a directory.
 */
export function boundedRun(deadline, run = defaultRun, clock = Date.now) {
  return (cmd, args, o = {}) => {
    const left = deadline - clock();
    if (left <= 0) return { status: 124, out: "", err: "the hook's deadline has passed" };
    const removing = args.includes("worktree") && args.includes("remove");
    return run(cmd, args, { ...o, timeout: removing ? left : Math.min(GIT_TIMEOUT_MS, left) });
  };
}

export async function cleanupLane({ input, stateDir, run = defaultRun, now = () => new Date(), deadline }) {
  const id = input?.agent_id;
  const worktrees = ownedWorktrees(stateDir, id);
  if (!worktrees.length) return { owned: 0 };
  // config.mjs walks the workspaces on import, so it is loaded only for a lane that owns a worktree.
  const { INTEGRATIONS } = await import("../core/config.mjs");
  // Processes first: one still running may write into the files reported next.
  reapOrphans({ agentId: id, worktrees, stateDir, portsFile: INTEGRATIONS.portsFile ?? null, deadline, now });
  reportLeftovers({ agentId: id, worktrees, stateDir, run, now });
  return { owned: worktrees.length };
}
