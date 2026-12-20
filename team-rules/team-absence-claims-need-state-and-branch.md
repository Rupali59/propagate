---
team_rule: absence-claims-need-state-and-branch
team_version: 1
---
**Never report a bare "absent". Say "absent on `<branch>`", read the project's state and decision notes first, and use `git cherry` rather than ancestry, because squash merges lie about ancestry.**

A wrong presence claim is corrected by the next person who opens the file. A wrong absence claim gets acted on: the thing is recreated, the row is deleted as stale.

## How to apply

1. Read the project's current-state and decision notes, where the repo keeps them, before concluding anything is absent. A thing absent on purpose and a thing absent by accident need opposite responses.
2. Name the branch in the claim. "Absent on `main`" is a finding; "absent" is a guess.
3. To ask "did this land", use `git cherry main feature` (`+` not upstream, `-` already there, by patch id) and say which two refs you compared. `git merge-base --is-ancestor` and `git log a..b` reason about ancestry, and a squash merge has none, so landed work reads as missing.
4. A surprising absence gets a second method before it is reported, not a second look with the same tool.
5. When something is gone, give the forwarding address or say there is none. "Moved" and "retired" are different facts.
