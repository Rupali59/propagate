---
team_rule: no-secrets-in-git
team_version: 1
---
**No secrets, tokens, keys or `.env` files go into git. Ever.**

A committed secret is public to everyone with read access, forever, because history is copied into every clone and fork.

## How to apply

1. Keep real values in the project's secret store or the host's environment settings; keep only placeholders in the repo (`.env.example`).
2. Before committing any env file, run `git check-ignore -v <file>` and read the pattern it prints. A negation pattern also exits 0, so read the output, not the exit code.
3. Never print a secret value into a transcript, commit message, doc or log. Refer to it by name.
4. If one is committed or pushed, **rotate it**. Deleting it from history is not enough: assume it was copied. Then remove it from the tree.
5. Scan the staged diff for keys and tokens before every commit to a shared repo.
