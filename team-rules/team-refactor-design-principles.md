---
team_rule: refactor-design-principles
team_version: 1
---
**A refactor follows named software-engineering design principles, and each one is written into the issue as a check that proves it.** A principle with no check is a wish.

## How to apply

1. Before the refactor starts, put the principles that apply in the issue as "Done when", each with its check: single responsibility (no function over an agreed length), cohesion (a module has one job), duplication (a duplicated block is a number, not an impression), global state (count of globals does not rise), dependency direction (no new import cycle).
2. Measure before rating. Function sizes, module size, global count and duplicated logic, with the commands named. "Too big" is a number.
3. Do not refactor and change behaviour in one step. A wanted behaviour change is its own stage after the move.

Cost: a refactor that moves code and calls it design.
