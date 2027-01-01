/**
 * lib/lanes/cleanup.mjs — what SubagentStop does for the worktrees a lane OWNS (propagate#647). A lane with no ownership
 * record gets nothing done to it: a worktree it merely mentioned is not its own.
 */
import { ownedWorktrees } from "../worktrees/owner.mjs";
import { defaultRun } from "../worktrees/harness.mjs";
import { reportLeftovers } from "./leftovers.mjs";
import { reapOrphans } from "./orphans.mjs";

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
