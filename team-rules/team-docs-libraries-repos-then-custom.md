---
team_rule: docs-libraries-repos-then-custom
team_version: 1
---
**Before building anything, go in this order, and stop at the first rung that answers it:**

1. **Documentation** of the framework in use: its standard way (file conventions, hooks, config).
2. **Existing libraries**: one already in the dependencies first, then a maintained package.
3. **Open repositories**: an implementation to adopt or follow.
4. **Custom components or libraries**, last, only for what rungs 1-3 cannot cover.

**How to apply:** name the rung you stopped at in the plan or PR, with the doc page, package or repo, and say why the rungs above it did not fit. A custom build that skips the rungs is the finding. Cost: a hand-written error reporter that the framework already standardises.
