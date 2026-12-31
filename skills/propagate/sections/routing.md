# routing — which command answers which question

*Section of the parent skill — Read this file when the situation below applies. It is deliberately NOT a discoverable skill: as one it declared the bare name `routing`, which squats a generic global name.*

**When this applies:** Use when you need to run a propagate `cli.mjs` command and aren't sure which one answers your question — checking status, health, rule conformance, install state, or what depends on what.

Parent skill: `propagate` (premise, Contract, Important Rules). Full flags for
every command below: `docs/REFERENCE.md`.

## Command table

| Command | Answers | Notes |
|---|---|---|
| `status` | What drift is open? | Scoped to the workspace at cwd; `--all` for every workspace, `--cross` for the cross-repo ledger. |
| `doctor` | Is the install healthy? | Event store readable + non-empty, `reconcile` completes, sidecar schema valid, ledger parseable. |
| `check --changed` | Did I forget to update something? | Commit-time gate: for changed files, warns when a declared coupling didn't also change. `--changed` (working tree + staged vs HEAD) is the default. |
| `graph` | What depends on what, and in what order should I fix it? | See Worklist semantics below. `--all`, `--node <path>`, `--html out.html`. |
| `day open` / `day close` | Is there enough Ready work for today's budget? Groom the boards for tomorrow. | `day open` is **read-only**: budget, Ready supply across every board, verdict (`enough` / `short` / `over`), carry-over, and one block per active goal (counts, Ready by Order). `day close` is a **dry run unless `--apply`**: promotions (only items under an active goal; with no active goal read, promotions are skipped with a warning and the rest still runs), refusals, closed-not-Done, cost gaps, In progress items with their local-git evidence, candidates to close (printed only) and no-Status items. `--apply` writes promotions, Done and no-Status -> Backlog only, then reads them back. |
| `settle <file>` | What drifted on this file, and what do I run to record my decision? | **Read-only.** The file's edges into and out of it, in fix order: diff since the last pinning verify (both sides), prior reasons, allowed dispositions, what blocks it, and the exact `verify --edge … --reason '<what you checked, as file:line>' --apply` command. `--json` for the walkthrough (`sections/settle.md`). `--check <proposals.json>` gates an `edge-settler` agent's proposals (coverage, allowed dispositions, SHA evidence, then a `verify` dry run); exit 0 only when all pass. Never prompts and never writes. |
| `verify` | Record my decision on an edge. | `--edge <id> --disposition <d> --reason '<why>'`; **dry-run unless `--apply`**. Refuses out-of-order (exit 3, prints the upstream's own command) and DIVERGED (prints the `both-reconciled` command). Always select with `--edge`, never `--glob` (G74). `<cmd> --help` / `help <cmd>` lists every flag. |
| `drain` | What's open, grouped for closing? | Bare = read-only list of **v1 ledger rows** grouped by `correlation_id`. Closing them is `sections/reconcile.md`'s legacy `drain` walkthrough; v2 edges are settled with `settle` + `verify`. |
| `rules <list\|check\|selftest\|promote>` | Does a `CLAUDE.md` restate a canonical rule instead of referencing it? | See Rules check below. |
| `claims check` | Which declared claims look rotten? | Five DETERMINISTIC checks — expired dates, literals vs downstreams, footer-vs-inline dates, rotted citations, dead `concepts:` tokens. Reports candidates; it does not judge. |
| `claims judge <file>` | Which blocks of this document has anyone ruled on? | Partitions into judged / unjudged / unanswerable / structure / orphaned. `unanswerable` means a recorded attempt failed — not that nobody tried. |
| `claims restate` | Does a `CLAUDE.md` that CITES a rule still match it? | The excused set: cites AND restates. Poses questions; records nothing. The silent set (restates without citing) is not covered yet. |
| `claims verdict [--apply]` | Record the answers. | **The only claims subcommand that writes.** Dry-run by default; reads a JSON array on stdin; one bad row refuses the whole batch. Append-only, so a later human verdict supersedes an earlier agent one rather than overwriting it. |
| `claims answer <file> start\|end` | Record that an answering attempt happened. | Separate from what it concluded. A `start` with no `end` reads as crashed, which is how `unanswerable` is distinguished from never-attempted. |
| `claims contradict <file>` | Does this authored doc disagree with a derived fact? | |
| `claims render <file> [--apply]` | Write each block's verdict beside it in the document. | |
| `registers` | Has a register grown past the point anyone opens it? | Read-only. Reports which `ISSUES.md` / `TODOS.md` / handover / `GOTCHAS.md` files are hot, which carry finished work that could rotate out, and which could not be read at all. **Gotchas never rotate** — a hazard does not expire. There is deliberately no writer: rotation is `git mv` into `archive/` plus an index line. `--json`, `--all`. |
| `setup [--roots …]` | Install-time bootstrap, once per machine. | Writes `~/.propagate/config.yml`; exits non-zero unless discovery then finds ≥1 workspace. Safe to re-run. |
| `init <dir>` | Scaffold an empty `.propagates.yml`. | Configures one directory, not the machine — `setup` is for that. |
| `reload` | (No live purpose.) | Regenerates the v1 watcher's plist; the watcher is retired. |

```bash
node ${CLAUDE_PLUGIN_ROOT}/cli.mjs status
node ${CLAUDE_PLUGIN_ROOT}/cli.mjs doctor
node ${CLAUDE_PLUGIN_ROOT}/cli.mjs check --changed
node ${CLAUDE_PLUGIN_ROOT}/cli.mjs settle <file> --json
node ${CLAUDE_PLUGIN_ROOT}/cli.mjs help [command]
node ${CLAUDE_PLUGIN_ROOT}/cli.mjs graph --all --node <path>
node ${CLAUDE_PLUGIN_ROOT}/cli.mjs rules check
```

## Worklist semantics (`graph`)

`graph` derives the DAG from `reconcile` and leads with the **fix order**:
every actionable edge sorted by its source's layer (longest path from root),
so working top to bottom never pins a downstream against a source that is
itself unsettled. **Within a layer, ties break by SEVERITY, worst first** —
the order in `STATE_SEVERITY` (`lib/graph/graph.mjs`), which `graph-html`
imports rather than copies. So `DIVERGED, REVERSED, DRIFTED, UNMATCHED`, not
the alphabetical `DIVERGED, DRIFTED, REVERSED, UNMATCHED` — the two disagree
on REVERSED vs DRIFTED, and both states are routinely live at once. This is
stated because the worklist is meant to be worked strictly top-down and
nothing on screen reveals how a tie was broken: a mis-ranked row is
indistinguishable from a correctly-ranked one (N89). `NEVER_VERIFIED` edges are excluded from the worklist by
default (`--include-unverified` to show them) — they're a baseline gap, not
movement — but they still count as unsettled when deciding what blocks what,
and the excluded count is always printed. `DEFERRED` edges (examined and parked; counted as
`excludedParked`) are excluded the same way and **never block**: they are not in `UNSETTLED`.
Broken edges (`UNMATCHED`, `NOT_PRESENT_ON_REF`, `UNRESOLVABLE`) are shown under "broken", not in
the judge/pick-a-side/blocked split. `UNMATCHED` and `NOT_PRESENT_ON_REF` never block; `UNRESOLVABLE`
still blocks, because its content exists but cannot be read safely. The state definitions are
`lib/edges/states.mjs`; `graph` imports them. `graph` also names structural
defects a per-edge view can't see: cycles (condensed, not dropped), the same
pair declared twice, globs matching nothing.

## Rules check

`rules check` finds `CLAUDE.md` files that restate a canonical rule instead of
referencing it as `rule:<id>`. A declared `overrides: <id>` is printed but
never failed — the escape hatch exists precisely so divergence stays visible.
**It exits non-zero when it scanned NOTHING**, not only when it found
something — "no files scanned" is not a clean result.

**A file that references a rule AND restates it is counted, not excused.** It
still does not fail the run, because flipping every such file to a failure at
once is how a gate gets bypassed rather than fixed — but the count is printed
per rule, because a pointer sitting beside a stale copy is what a half-finished
conversion looks like, and it used to be invisible (19 files, measured
2026-08-24, while the summary line read "0 restatement(s) across 0 file(s)").

`selftest` proves two different things, and the second one used to be missing.
First, that every rule's fingerprint can fire against that rule's own body —
necessary, and on its own a tautology, because a fingerprint built from a
document's own sentences can only find copies of that document. Second, since
2026-09-16, that it fires on the claim **as someone else would phrase it**:
`rules/_probes.yml` carries two paraphrases per rule that must fire and four
near-misses that must not, and all 18 active rules are covered (N76).

**UNPROBED is its own state, not a pass.** A rule with no probe has not been
shown to detect restatement at all, so `selftest` names it rather than folding
it into the count — `18 of 18 rules probed` on a clean run, `17 of 18 rules
probed, 1 UNPROBED` when one is missing.

Use `rules list` for the per-rule restated / referenced / status table and the
unexercised count; a rule nothing restates and nothing references is an UNKNOWN,
not a pass. That reading is now stronger than it was: `restated 0` means the
detector was shown to fire on paraphrase and found nothing, where before it
meant only that nobody had copy-pasted.

## Lane briefs: live smoke

A brief for a lane that writes code on propagate carries `live-smoke: <real-data command>` (or `live_smoke_reason: <why not>`); `hooks/dispatch-model.mjs` refuses the dispatch without one (#409). The lane's report pastes that command's output. The coordinator re-runs only the live smoke, plus any test the next story touches, rather than the whole suite. Read-only agent types are exempt.

A repo with a `.lane-checks` file at its git root (propagate's own has one) also needs `lane-checks: <command>` (or `lane_checks_reason: <why not>`) in the brief, and the lane's report pastes the output of `propagate lane-checks`; the same hook refuses the dispatch without it (#453). The file is the lane's own check: gates never read it.

Lanes run their suite with `npm run test:queued` (profile lane, foreground, timeout at most 590000), which goes through `test-queue` when it is installed and says `lock: unavailable` when not. Coordinator merge gates run `npm run test:queued -- --profile gate`, then `waiting gate-pass --run <id>`. The queue tool's location is found with `test-queue where`, never written into a brief.

A lane ends with **push + report**, never a merge. The coordinator opens the PR, merges on the maintainer's word, and unlocks the lane's worktree in the same step as the merge. After a merge the coordinator runs `propagate worktrees --apply <repo>` so the cleaner removes the landed worktree and its comments are routed (#274).

## Out of scope here

Building or changing UI, tokens, motion or a DESIGN.md is the `design-workflow` skill, not a command here.

`declare` and the legacy `drain` walkthrough are agent workflows, not routing —
see `sections/reconcile.md`; settling v2 edges is `sections/settle.md`. The `skills-*` command
family (skill lifecycle: create/promote/demote/reap) is a separate manager
riding the same CLI; see `docs/DECISIONS.md`.
