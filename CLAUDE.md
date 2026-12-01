# propagate

Public repository. Read this, then follow the pointers; nothing here restates a rule.

- Before committing: run the checks in `.lane-checks` with `node cli.mjs lane-checks`. The pre-commit hook (`.githooks/pre-commit`) runs it too, plus `scripts/commit-standards.mjs` on staged files.
- Tests: every `tests/**/*.test.mjs` carries a kind tag from `tests/kinds.json` (`rule:test-kinds-and-real-paths`; enforced by `tests/unit/test-kinds.test.mjs` and the hook).
- Public repo: no client or workspace names, and no machine paths, in code, comments, commits or issues. Enforced by `tests/unit/no-identity-names.test.mjs` and `scripts/commit-standards.mjs`; fix a hit with `node scripts/scrub-identity.mjs <file> --apply`.
- Merging: a PR lands only with a gate-pass record on its head sha (`node cli.mjs waiting gate-pass`, `rule:merge-queue-local-gates`). Do not merge from a lane.
- Lane reports: `rule:session-handshake`.
- Which rules apply and what enforces each: `propagate rules check --enforcement`.
