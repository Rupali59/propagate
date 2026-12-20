# Team rules

A small set of working rules for collaborators' repositories, one rule per file, written to stand alone: each
file names nothing outside this set.

## What is in it

`team-<id>.md` files. Each starts with frontmatter inside `---`: `team_rule` (the id), `team_version` (an integer,
raised when the text changes), and, for the two scoped files, `paths:` so they load only when matching files are
touched. The scoped files are optional extras: `team-mutate-behind-the-fixture-builder.md` (tests) and
`team-know-content-before-design.md` (UI files). The rest apply everywhere.

## How a repo adopts them

1. Copy the `team-*.md` files you want into the repo's `.claude/rules/` directory and commit them.
2. Name the repository's maintainers in the repo README: `team-landing-on-main.md` says landing on `main` needs
   their word, and a reader must be able to find out who they are.
3. To update, copy the newer files over the old ones and compare `team_version`.

Claude Code loads `.claude/rules/` files automatically, recursively, and applies `paths:` scoping. No plugin,
marketplace entry or install step is needed.

## Keeping it small

The set has a size budget and a lint test (`tests/unit/team-rules.test.mjs`). Add a rule by adding a file, and
cross-reference only other files in this directory.
