---
team_rule: name-what-no-test-executes
team_version: 1
---
**Shipping a feature is not the end of testing it. When work lands, and whenever it is revisited, name the code paths no test executes**, starting with the production-construction path that every injection seam bypasses.

A passing suite proves the code you handed it and says nothing about the code you did not. Cost: a backfill script never successfully ran in its whole life, because the injection ternary that made it testable excluded the production constructor from every test. A typechecker would not have caught it either.

## How to apply

1. At ship time and at every revisit, ask which functions in this change no test calls. Grep the identifier; do not reason about it.
2. Treat every injection seam as a declared blind spot: `opts.client ?? build()`, `env ? real : fake`, a container's production binding. One arm is tested and the other ships; name the untested arm in review.
3. Run the thing once, for real, in its safest mode. A smoke test that imports the module and invokes its entrypoint in dry-run is usually free and would have failed loudly.
4. A feature is done when it has run, not when its tests pass. This matters most for emergency tools (a backup never restored, a failover never failed over): their composition layer rots until the one day it is needed.
