---
team_rule: mutate-behind-the-fixture-builder
team_version: 1
paths:
  - "**/*.test.*"
  - "**/*.spec.*"
  - "**/*_test.go"
  - "**/test_*.py"
  - "**/__tests__/**"
  - "**/tests/**"
---
**When you choose which guards to mutate, aim first at the ones whose test input comes from a shared fixture builder.** That is where unreachable guards concentrate: the builder cannot construct the hostile case, so the guard never fires in any test.

This is a targeting heuristic. Mutating a guard and confirming it goes red already applies (`team-discernment-checks.md` section 1, `team-safety-flag-needs-a-test.md`); nobody mutates every guard, and this says where to point.

## How to apply

1. Grep for guard tests whose input comes from a helper, factory or another layer's constructor, and mutate those guards first. The grep yields candidates only: message matching is not coverage.
2. Build the hostile case as a literal, written out by hand, never through the layer you are guarding or a production validator. Comment that it must not be refactored onto the shared builder.
3. When a guard sits downstream of another, the obvious mutation trips the upstream one and the red looks like success. Move a value rather than remove it, and read the failure message, not the exit status.
4. Assert the effect, not the throw: a guard that threw after writing satisfies every message assertion.
5. A comment saying "tested elsewhere" is a claim about another file. Grep the named file before believing it.
