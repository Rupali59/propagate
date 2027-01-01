/**
 * lib/lanes/cleanup.mjs — what SubagentStop does for the worktrees a lane OWNS (propagate#647). A lane with no ownership
 * record gets nothing done to it: a worktree it merely mentioned is not its own.
 */
import { ownedWorktrees } from "../worktrees/owner.mjs";
import { defaultRun } from "../worktrees/harness.mjs";
import { reportLeftovers } from "./leftovers.mjs";

export function cleanupLane({ input, stateDir, run = defaultRun, now = () => new Date() }) {
  const id = input?.agent_id;
  const worktrees = ownedWorktrees(stateDir, id);
  if (!worktrees.length) return { owned: 0 };
  reportLeftovers({ agentId: id, worktrees, stateDir, run, now });
  return { owned: worktrees.length };
}
