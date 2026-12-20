---
team_rule: audit-branch-before-commit
team_version: 1
---
**Check `git branch --show-current` at the start of a session, before reading code. The active branch is often not the one the task assumes.**

The branch is the context every other fact depends on: which files exist, what the docs say, whether a downstream is present. Reading the wrong branch produces no error, only a consistent, plausible, wrong picture.

## How to apply

1. At session start, before reading code, run `git branch --show-current`.
2. Say it out loud in the first response when it is surprising.
3. Re-check after anything that can move HEAD: a checkout, a rebase someone else pushed, a worktree switch.
4. On an unexpected branch, ask before switching; the line usually exists for a reason that is not written down.
5. Name the branch in any absence claim (`team-absence-claims-need-state-and-branch.md`).
