/**
 * commands.mjs — the CLI's subcommands as DATA, so the help text and the flag
 * validator cannot disagree.
 *
 * WHY THIS EXISTS (ISSUES N69, S1). There was no unknown-flag rejection
 * anywhere in this CLI, so `verify --edge X --disposition d --note "<the whole
 * justification>"` was accepted, exited 0, printed a tick and an event id, and
 * dropped the note on the floor. Twenty real verification events landed that
 * way, closing a 15-edge cascade, carrying no record of why. The store is
 * append-only and those edges have since resolved, so the justifications can
 * never be attached later by any supported path — the loss is permanent at the
 * moment the command returns.
 *
 * A dropped argument is an absence that attributes to nothing
 * (`rule:discernment-checks` §2). This table is what makes it attributable.
 *
 * WHY A TABLE RATHER THAN A CHECK. The obvious fix is a per-subcommand
 * allowlist beside the parser. That is a second list, and a second list drifts:
 * add a flag, forget the allowlist, and a working command starts refusing. This
 * repo has paid for that exact shape twice (G70: a curated population that
 * proves nothing about what it omits; G71: an extraction that silently grew).
 *
 * So the table carries BOTH the usage text and the flag kinds, `renderUsage()`
 * builds the help line from it, and `validateFlags()` validates against it.
 * They read the same object, so they cannot disagree — and a test asserts every
 * flag appearing in an `args` string is declared in that command's `flags`,
 * which closes the remaining gap between the two fields.
 *
 * TRANSCRIBED, NOT INVENTED. Every entry below comes from the usage literal
 * that shipped at HEAD, and `tests/unit/cli-commands.test.mjs` asserts
 * `renderUsage()` is BYTE-IDENTICAL to it. That assertion is what makes this a
 * refactor rather than a rewrite of the interface.
 *
 * ON `value` vs `boolean`: it is load-bearing. It is what lets the validator
 * skip a flag's ARGUMENT instead of mistaking `--reason "see --edge for why"`
 * for an unknown flag. A boolean-only allowlist would reject legitimate text.
 */

/**
 * `network: true` marks a command that reaches GitHub (through `gh`, a GraphQL fetcher or lib/broadcast/gh.mjs `readJson`),
 * so it can take minutes. `offline` lists flags that make it skip GitHub. hooks/background-guard.mjs DERIVES its heavy
 * patterns from this (propagate#224, rule:derive-dont-curate); like `args`, it is data, never part of the usage text.
 * @typedef {{args: string, flags: Record<string, "value"|"boolean">, network?: boolean, offline?: string[], gate?: boolean}} Command
 * @type {Record<string, Command>}
 */
export const COMMANDS = {
  "status": { args: "", flags: { "--json": "boolean", "--cross": "boolean", "--all": "boolean" } },
  "doctor": { args: "[--since <span|date>] [--json] [--full]", flags: { "--json": "boolean", "--since": "value", "--full": "boolean" } },
  "migrate-refs": { args: "(<workspace>|--workspace <name>) [--apply] [--json]", flags: { "--apply": "boolean", "--json": "boolean", "--workspace": "value" } },
  "refs record-pruned": { args: "--workspace <dir|name> --branch <name> --head <sha> --evidence <json> --detected-by cleaner [--project <p>] [--apply] [--json]", flags: { "--workspace": "value", "--branch": "value", "--head": "value", "--evidence": "value", "--detected-by": "value", "--project": "value", "--apply": "boolean", "--json": "boolean" } },
  // propagate#274, #446. Calls the cleaner's worktree-gc.sh (C1); `--apply` is passed through only when given.
  "worktrees": { args: "[<repo-or-worktree>...] [--apply] [--release-landed-locks] [--json] [--install]", flags: { "--apply": "boolean", "--json": "boolean", "--release-landed-locks": "boolean", "--install": "boolean" } },
  // propagate#453. Runs the repo's `.lane-checks` (the checks a lane runs before it reports).
  "lane-checks": { args: "[--repo <dir>] [--json]", flags: { "--repo": "value", "--json": "boolean" } },
  // propagate#351. Reports whether a lane's node, python and deploy resolution came from its own worktree; reports only, never refuses.
  "lane-preflight": { args: "[--repo <dir>] [--python <path>] [--deploy] [--json]", flags: { "--repo": "value", "--python": "value", "--deploy": "boolean", "--json": "boolean" } },
  // propagate#463. Lists the live-lane registry that hooks/lane-live.mjs keeps.
  "lanes live": { args: "[--json]", flags: { "--json": "boolean" } },
  // propagate#529. Wraps `test-queue wait`: exits when N core units are free (0), on timeout (124), 1 when N exceeds the budget, 2 when cores cannot be read.
  "lanes wait": { args: "--free N [--timeout S]", flags: { "--free": "value", "--timeout": "value" } },
  // propagate#153. NOT network: it reads local files and runs one `gh issue view` with a 10 s timeout; read-only, brief on stdout.
  "brief": { args: '<owner/repo#N> --repo <dir> --tasks <file> [--agent-type <t>] [--units <n>] [--owner <tag>] [--type <conventional type>] [--slug <words>] [--plan <path>] [--live-smoke "<cmd>" | --live-smoke-reason "<why>"] [--model-reason "<why>"] [--attempt <n>] [--json] | --schema', flags: { "--schema": "boolean", "--repo": "value", "--tasks": "value", "--agent-type": "value", "--units": "value", "--owner": "value", "--type": "value", "--slug": "value", "--plan": "value", "--live-smoke": "value", "--live-smoke-reason": "value", "--model-reason": "value", "--attempt": "value", "--json": "boolean" } },
  // propagate#460. Fills the EMPTY fields of the owner's boards by rule; a dry run unless `--apply`; reads and writes over REST.
  "board fill": { args: "[--board <n>|--all] [--check] [--apply] [--json] [--owner <login>]", flags: { "--board": "value", "--all": "boolean", "--check": "boolean", "--apply": "boolean", "--json": "boolean", "--owner": "value" }, network: true },
  // propagate#485. Export and import of the durable records, and the clipboard helper for the hand-copied secrets.
  "machine export": { args: "<file.tar.gz> [--apply] [--json]", flags: { "--apply": "boolean", "--json": "boolean" } },
  "machine import": { args: "<file.tar.gz> [--apply] [--json]", flags: { "--apply": "boolean", "--json": "boolean" } },
  "machine secrets": { args: "[--copy <name>] [--paste <name> [--apply] [--replace]] [--json]", flags: { "--copy": "value", "--paste": "value", "--apply": "boolean", "--replace": "boolean", "--json": "boolean" } },
  "release": { args: "--check [--json]", flags: { "--check": "value", "--json": "boolean" } },
  "release notes": { args: "[--since <tag>] [--write] [--version <X.Y.Z>]", flags: { "--since": "value", "--write": "boolean", "--version": "value" } },
  "init": { args: "<dir> [--workspace|--edges-only]", flags: { "--edges-only": "boolean", "--workspace": "boolean" } },
  "reload": { args: "", flags: {  } },
  "check": { args: "[--changed|--range <a>..<b>|--staged] [--strict]", flags: { "--changed": "boolean", "--range": "value", "--staged": "boolean", "--strict": "boolean", "--json": "boolean" } },
  "drain": { args: "[--all] [--close <id>[,<id>...] --status <done|wontfix|partial> [--reason ...] [--notes ...] [--closed-by ...]] [--group <correlation_id> ...] [--json]", flags: { "--all": "boolean", "--close": "value", "--closed-by": "value", "--group": "value", "--json": "boolean", "--notes": "value", "--reason": "value", "--status": "value", "--cross": "boolean" } },
  "reconcile": { args: "[--all] [--inbound] [--group-by glob|node|none] [--ref <ref> | --source-ref <ref> --downstream-ref <ref>] [--json]", flags: { "--all": "boolean", "--downstream-ref": "value", "--group-by": "value", "--inbound": "boolean", "--json": "boolean", "--ref": "value", "--source-ref": "value" } },
  "why": { args: "<edge_id> [--all] [--json]", flags: { "--all": "boolean", "--json": "boolean" } },
  "verify": { args: "(--edge <id>|--node <id>|--glob <pattern>) [--state <STATE>] --disposition <d> [--reason ...|--note ...] [--out-of-order] [--ref <ref> | --source-ref <ref> --downstream-ref <ref>] [--apply] [--json]", flags: { "--apply": "boolean", "--disposition": "value", "--downstream-ref": "value", "--edge": "value", "--glob": "value", "--json": "boolean", "--node": "value", "--note": "value", "--out-of-order": "boolean", "--reason": "value", "--ref": "value", "--source-ref": "value", "--state": "value" } },
  "rekey": { args: "--to <new_edge_id> [--from <old_edge_id>] [--reason ...] [--apply] [--json]", flags: { "--apply": "boolean", "--from": "value", "--json": "boolean", "--reason": "value", "--to": "value" } },
  "bootstrap": { args: "[--baseline-from-git|--baseline-all|--none] [--bound <n>] [--apply] [--json]", flags: { "--apply": "boolean", "--baseline-all": "boolean", "--baseline-from-git": "boolean", "--bound": "value", "--json": "boolean", "--none": "boolean" } },
  "inventory": { args: "[--json|--emit-rows]", flags: { "--emit-rows": "boolean", "--json": "boolean" } },
  "skills": { args: "[--json]", flags: { "--json": "boolean" } },
  "skills-create": { args: "<name> <intent>", flags: {  } },
  "skills-promote": { args: "<name>", flags: {  } },
  "skills-demote": { args: "<name>", flags: {  } },
  "skills-reap": { args: "[--apply]", flags: { "--apply": "boolean" } },
  "backlog": { args: "[--json] [--brief] [--verbose] [--affects <scope>] [--trackers] [--offline]", network: true, offline: ["--offline"], flags: { "--json": "boolean", "--brief": "boolean", "--verbose": "boolean", "--affects": "value", "--trackers": "boolean", "--offline": "boolean" } },
  "goals": { args: "[--json]", flags: { "--json": "boolean" } },
  "goals allow": { args: "<GOALS.md> <goal-id> [--force --reason <text>]", flags: { "--force": "boolean", "--reason": "value" } },
  "goals check": { args: "[--json]", network: true, flags: { "--json": "boolean" } },
  "goals check-done": { args: "[--apply] [--timeout <s>] [--json]", flags: { "--apply": "boolean", "--timeout": "value", "--json": "boolean" } },
  "plans": { args: "[--check] [--root <path> ...] [--json]", flags: { "--check": "boolean", "--json": "boolean", "--root": "value" } },
  "ui": { args: "[--port <n>] [--rotate-token]", flags: { "--port": "value", "--rotate-token": "boolean" } },
  "queue": { args: "[--json]", flags: { "--json": "boolean" } },
  "check-curator": { args: "<proposals.json> [--json]", flags: { "--json": "boolean" } },
  "check-review": { args: "<artifact> <report.json> [--allow-undeclared] [--json]", flags: { "--allow-undeclared": "boolean", "--json": "boolean" } },
  "settle": { args: "<file> [--check <proposals.json>] [--json]", flags: { "--json": "boolean", "--check": "value" } },
  "surface": { args: "[--json]", flags: { "--json": "boolean" } },
  "graph-index": { args: "[--emit sqlite|cypher] [--out <path>] [--json]", flags: { "--emit": "value", "--json": "boolean", "--out": "value" } },
  "graph": { args: "[--all] [--node <path>] [--include-unverified] [--html <path>] [--json]", flags: { "--all": "boolean", "--html": "value", "--include-unverified": "boolean", "--json": "boolean", "--node": "value" } },
  "usage": { args: "[--origin <interactive|widget|monitor|hook|backfill|all>] [--backfill [--apply]] [--json]", flags: { "--origin": "value", "--backfill": "boolean", "--apply": "boolean", "--json": "boolean" } },
  "monitor": { args: "[--dry-run] [--json] [--install]", network: true, offline: ["--dry-run", "--install"], flags: { "--dry-run": "boolean", "--json": "boolean", "--install": "boolean" } },
  "spare-quota": { args: "[--apply] [--json] [--config <path>] [--install]", flags: { "--apply": "boolean", "--json": "boolean", "--config": "value", "--install": "boolean" } },
  // propagate#295. NOT network: it reads files others wrote and never runs reconcile, doctor or gh (under 1 s).
  "glance": { args: "[--json] [--no-write] [--no-color]", flags: { "--json": "boolean", "--no-write": "boolean", "--no-color": "boolean" } },
  // propagate#296. Writes only $STATE/glance-acks.json.
  "glance ack": { args: "<id>... [--until <date|date-time|Nh|Nd>] [--json]", flags: { "--until": "value", "--json": "boolean" } },
  "glance unack": { args: "<id>... [--json]", flags: { "--json": "boolean" } },
  "instructions": { args: "[--calibrate [--log <path>]] [--gate] [--json]", flags: { "--calibrate": "boolean", "--gate": "boolean", "--json": "boolean", "--log": "value" } },
  "hooks instructions-gate": { args: "[--apply] [--owned <a,b>] [--json]", flags: { "--apply": "boolean", "--owned": "value", "--json": "boolean" } },
  "context": { args: "--transcript <path.jsonl> [--json]", flags: { "--transcript": "value", "--json": "boolean" } },
  // propagate#255. Read-only: derives external-search use from ~/.claude/projects transcripts; writes only to stdout.
  "search-usage": { args: "[--since <date>] [--until <date>] [--project <substr>] [--json]", flags: { "--since": "value", "--until": "value", "--project": "value", "--json": "boolean" } },
  "waiting": { args: "[--json]", network: true, flags: { "--json": "boolean" } },
  // propagate#428: a pass needs evidence, a test-queue run (--run, checked on a dry run too) or a stated reason.
  "waiting gate-pass": { args: "<full sha> --suite <summary> (--run <id> [--repo-dir <dir>]|--no-run-evidence <why>) [--apply] [--json]", flags: { "--suite": "value", "--run": "value", "--no-run-evidence": "value", "--repo-dir": "value", "--apply": "boolean", "--json": "boolean" } },
  // propagate#528. Reads one PR through gh (read only): the UI-change craft floor. `design deps` (#243) and the plan-approval check (#244) join this group later.
  "design floor": { args: "<owner/repo#pr> [--json]", network: true, flags: { "--json": "boolean" } },
  // propagate#510. `merge batch` without --apply writes nothing. `gate` and `land` are main-session only (gate: true).
  "merge batch": { args: "<pr>... [--apply] [--json] [--repo <owner/name>]", network: true, flags: { "--apply": "boolean", "--json": "boolean", "--repo": "value" } },
  "merge batch gate": { args: "<id> [--profile <p>] [--suite <cmd>] [--json] [--repo <owner/name>]", network: true, gate: true, flags: { "--profile": "value", "--suite": "value", "--json": "boolean", "--repo": "value" } },
  "merge batch land": { args: "<id> [--apply] [--json] [--repo <owner/name>]", network: true, gate: true, flags: { "--apply": "boolean", "--json": "boolean", "--repo": "value" } },
  "day open": { args: "[--json]", network: true, flags: { "--json": "boolean" } },
  "day close": { args: "[--apply] [--json]", network: true, flags: { "--apply": "boolean", "--json": "boolean" } },
  "sprint plan": { args: "[--approvals <n>] [--json]", network: true, flags: { "--approvals": "value", "--json": "boolean" } },
  "sprint review": { args: "[--sprint <title>] [--apply] [--json]", network: true, flags: { "--sprint": "value", "--apply": "boolean", "--json": "boolean" } },
  "costs lanes": { args: "[--since <ts>] [--agent-type <t>] [--json]", flags: { "--since": "value", "--agent-type": "value", "--json": "boolean" } },
  "costs window": { args: "--transcript <path.jsonl> --from <ts|anchor:re> --to <ts|anchor:re> [--since <ts>] [--until <ts>] [--json]", flags: { "--transcript": "value", "--from": "value", "--to": "value", "--since": "value", "--until": "value", "--json": "boolean" } },
  "manifest": { args: "<workspace> [--json]", flags: { "--json": "boolean" } },
  "kb standards": { args: "[--json] [--std <id>] [--project <p>]", flags: { "--json": "boolean", "--std": "value", "--project": "value" } },
  "kb standards versions": { args: "[--refresh] [--json]", flags: { "--refresh": "boolean", "--json": "boolean" } },
  "kb standards adopt": { args: "<std> <project> [--units a,b] [--evidence <text>] [--apply] [--json]", flags: { "--units": "value", "--evidence": "value", "--apply": "boolean", "--json": "boolean" } },
  "kb standards decline": { args: "<std> <project> --reason <r> [--apply] [--json]", flags: { "--reason": "value", "--apply": "boolean", "--json": "boolean" } },
  "kb standards remove": { args: "<std> <project> --reason <r> [--apply] [--json]", flags: { "--reason": "value", "--apply": "boolean", "--json": "boolean" } },
  "kb migrate": { args: "[--apply] [--json]", flags: { "--apply": "boolean", "--json": "boolean" } },
  "kb discover": { network: true, args: '<dir> "<query>" [--sources academic|code|skills|all] [--engine <id>] [--limit n] [--lane <name>] [--json]', flags: { "--engine": "value", "--sources": "value", "--limit": "value", "--lane": "value", "--json": "boolean" } },
  "kb references": { args: "[--json]", flags: { "--json": "boolean" } },
  "kb search": { args: "<terms...> [--kind standard|reference] [--json]", flags: { "--kind": "value", "--json": "boolean" } },
  // propagate#324. Writes <dir>/fetched.json and the page bodies under $STATE/kb/fetched; reaches the network.
  "kb fetch": { args: "<dir> <url...> [--json]", flags: { "--json": "boolean" } },
  // propagate#401. Writes only its own survey folder, `$STATE/kb/fetched` and discover's last-request time; reaches the network.
  "kb survey": { network: true, args: '"<question>" [--sources academic|code|skills|all] [--engine <id>] [--limit n] [--fetch] [--json] [--dir <d>] [--timeout <s>]', flags: { "--sources": "value", "--engine": "value", "--limit": "value", "--fetch": "boolean", "--json": "boolean", "--dir": "value", "--timeout": "value" } },
  "kb survey verify": { args: "<claims.json> [--json]", flags: { "--json": "boolean" } },
  // propagate#402. `check` writes nothing (not even discover's last-request time); add/mark/rm write only `$STATE/kb/watch/<name>.json`.
  "kb watch add": { network: true, args: '<name> (--query "<q>" [--sources academic|code|skills|all] | --repo <owner/repo> | --pypi <name> | --feed <url>)', flags: { "--query": "value", "--sources": "value", "--repo": "value", "--pypi": "value", "--feed": "value" } },
  "kb watch list": { args: "[--json]", flags: { "--json": "boolean" } },
  "kb watch check": { network: true, args: "[<name>] [--json]", flags: { "--json": "boolean" } },
  "kb watch mark": { network: true, args: "<name> (<key...>|--all-new) [--json]", flags: { "--all-new": "boolean", "--json": "boolean" } },
  "kb watch rm": { args: "<name> [--json]", flags: { "--json": "boolean" } },
  // propagate#325, #326. `new` writes a protocol; `check` writes nothing (--refetch reaches the network); `agree` writes
  // only with --apply; `apply` runs the gate again, then writes brief.md, new references and candidates.md.
  "kb review new": { args: "<slug> --decision <text> --decider <name> [--json]", flags: { "--decision": "value", "--decider": "value", "--json": "boolean" } },
  "kb review check": { args: "<dir> [--refetch] [--json]", flags: { "--refetch": "boolean", "--json": "boolean" } },
  "kb review assemble": { args: "<dir> [--json]", flags: { "--json": "boolean" } },
  "kb review agree": { args: "<dir> [--record <file> --rater <name> --rater-kind human|model|model-referenced [--override <decision-id>]|--rater-brief|--disagreements|--adjudicate <file>] [--apply] [--json]", flags: { "--record": "value", "--rater": "value", "--rater-kind": "value", "--override": "value", "--adjudicate": "value", "--rater-brief": "boolean", "--disagreements": "boolean", "--apply": "boolean", "--json": "boolean" } },
  "kb review apply": { args: "<dir> [--json]", flags: { "--json": "boolean" } },
  "standards": { args: "[--json] [--std <id>] [--project <p>]", flags: { "--json": "boolean", "--std": "value", "--project": "value" } },
  "standards versions": { args: "[--refresh] [--json]", flags: { "--refresh": "boolean", "--json": "boolean" } },
  "standards adopt": { args: "<std> <project> [--units a,b] [--evidence <text>] [--apply] [--json]", flags: { "--units": "value", "--evidence": "value", "--apply": "boolean", "--json": "boolean" } },
  "standards decline": { args: "<std> <project> --reason <r> [--apply] [--json]", flags: { "--reason": "value", "--apply": "boolean", "--json": "boolean" } },
  "standards remove": { args: "<std> <project> --reason <r> [--apply] [--json]", flags: { "--reason": "value", "--apply": "boolean", "--json": "boolean" } },
  "services": { args: "[--json] [--service <id>] [--workspace <name>]", flags: { "--json": "boolean", "--service": "value", "--workspace": "value" } },
  "docs": { args: "[<file>...|--all|--kinds|--structure [--tables]|--superseded [<doc>]]", flags: { "--all": "boolean", "--kinds": "boolean", "--structure": "value", "--superseded": "value", "--tables": "boolean", "--check": "boolean", "--dry-run": "boolean", "--force": "boolean", "--json": "boolean", "--doctrine": "boolean", "--reference": "boolean", "--undeclared": "boolean" } },
  "journal": { args: "--since <iso> [--until <iso>] [--json]", flags: { "--json": "boolean", "--since": "value", "--until": "value" } },
  "rollup": { args: "[--check|--dry-run] [--force] [--json]", flags: { "--check": "boolean", "--dry-run": "boolean", "--force": "boolean", "--json": "boolean" } },
  "claims check": { args: "[--json]", flags: { "--json": "boolean", "--run": "boolean", "--outcome": "boolean", "--reason": "boolean", "--apply": "boolean" } },
  "claims judge": { args: "<file> [--json]", flags: { "--json": "boolean", "--run": "boolean", "--outcome": "boolean", "--reason": "boolean", "--apply": "boolean" } },
  "claims render": { args: "<file> [--apply] [--json]", flags: { "--apply": "boolean", "--json": "boolean", "--run": "boolean", "--outcome": "boolean", "--reason": "boolean" } },
  "claims contradict": { args: "<authored-file> [--json]", flags: { "--json": "boolean", "--run": "boolean", "--outcome": "boolean", "--reason": "boolean", "--apply": "boolean" } },
  "claims restate": { args: "[--json]", flags: { "--json": "boolean", "--run": "boolean", "--outcome": "boolean", "--reason": "boolean", "--apply": "boolean" } },
  "claims verdict": { args: "[--apply] [--json] < verdicts.json", flags: { "--apply": "boolean", "--json": "boolean", "--run": "boolean", "--outcome": "boolean", "--reason": "boolean" } },
  "claims answer": { args: "<file> start|end --run <id> --outcome <o> [--json]", flags: { "--json": "boolean", "--outcome": "value", "--run": "value", "--reason": "boolean", "--apply": "boolean" } },
  "reminders": { args: "[--list <name>] [--json]", flags: { "--json": "boolean", "--list": "value", "--apply": "boolean" } },
  "reminders sync": { args: "[--apply] [--json]", flags: { "--apply": "boolean", "--json": "boolean", "--list": "boolean" } },
  // `--apply` is declared AND written in `args` so the command can refuse it by name ("not built yet
  // — R2") instead of the validator calling it unknown, and so it is not an undocumented flag (N70).
  "tasks": { args: "export (--file <path>|--all) [--json] [--apply [--budget <n>]]", network: true, flags: { "--all": "boolean", "--apply": "boolean", "--budget": "value", "--file": "value", "--json": "boolean" } },
  "broadcast new": { args: "--title <t> --goal G<n> (--from goals-check|--to <owner/repo>[,...] --body-file <f>) [--hub <owner/repo>] [--apply] [--json]", network: true, flags: { "--title": "value", "--goal": "value", "--from": "value", "--to": "value", "--body-file": "value", "--hub": "value", "--apply": "boolean", "--json": "boolean" } },
  "broadcast status": { args: "[<hub-issue#>] [--hub <owner/repo>] [--json]", network: true, flags: { "--hub": "value", "--json": "boolean" } },
  "broadcast ack": { args: "<owner/repo#N> (\"<one line>\"|--declined \"<reason>\") [--session <id>]", network: true, flags: { "--declined": "value", "--session": "value" } },
  "attention next": { args: "", flags: {} },
  "attention list": { args: "[--json]", flags: { "--json": "boolean" } },
  "attention clear": { args: "[--apply]", flags: { "--apply": "boolean" } },
  "sessions": { args: "[--stall-min <n>] [--json]", flags: { "--stall-min": "value", "--json": "boolean" } },
  "sessions show": { args: "<id|name> [--json]", flags: { "--json": "boolean" } },
  "sessions assoc": { args: "<id> (--from owner/repo#n [--goal G<n>]|--goal G<n> --item owner/repo#n) [--json]", flags: { "--from": "value", "--goal": "value", "--item": "value", "--json": "boolean" } },
  "sessions new": { args: "(--from owner/repo#n|<folder> --goal G<n> --item owner/repo#n) [--name <n>] [--again] [--apply] [--json]", flags: { "--from": "value", "--goal": "value", "--item": "value", "--name": "value", "--again": "boolean", "--apply": "boolean", "--json": "boolean" } },
  "sessions stop": { args: "<id|name> [--force] [--apply] [--json]", flags: { "--force": "boolean", "--apply": "boolean", "--json": "boolean" } },
  "sessions rm": { args: "<id|name> [--apply] [--json]", flags: { "--apply": "boolean", "--json": "boolean" } },
  "sessions role": { args: "<id|name> <role> (--scope <repos>|--release) [--apply] [--json]", flags: { "--scope": "value", "--release": "boolean", "--apply": "boolean", "--json": "boolean" } },
  "work list": { args: "[--kind k] [--state s] [--json]", flags: { "--kind": "value", "--state": "value", "--json": "boolean" } },
  "work sync": { args: "--kind k [--hub owner/repo] [--json]", network: true, flags: { "--kind": "value", "--hub": "value", "--json": "boolean" } },
  "work claim": { args: "--kind k [--session id] [--json]", flags: { "--kind": "value", "--session": "value", "--json": "boolean" } },
  "work ack": { args: "<id> --token t [--session id] [--json]", flags: { "--token": "value", "--session": "value", "--json": "boolean" } },
  "work release": { args: "<id> --token t [--session id] [--refusal] [--reason r] [--json]", flags: { "--token": "value", "--session": "value", "--refusal": "boolean", "--reason": "value", "--json": "boolean" } },
  "work unpark": { args: "<id> [--json]", flags: { "--json": "boolean" } },
  "work prune": { args: "[--older-than <days>] [--apply] [--json]", flags: { "--older-than": "value", "--apply": "boolean", "--json": "boolean" } },

  // ── handled by cli.mjs, documented by no usage string ──────────────────
  //
  // Measured 2026-09-26: cli.mjs dispatches 41 modes and the usage literal
  // named 33. These eight are the difference. Four of them (`freeze-ledger`,
  // `migrate-ledger`, `relocate-ledger`, `rules`) print their OWN usage line
  // when misused; `caps`, `registers`, `setup` and `migrate` print none.
  //
  // `flags: null` means NOT YET ENUMERATED, and validateFlags() therefore lets
  // them through untouched. That is deliberate and it is the conservative
  // choice: guessing a flag list from a skim of the code risks refusing a flag
  // that works today, which is a worse failure than the one being fixed. Four
  // of these WRITE (`registers`, and the three ledger movers), so a wrong
  // allowlist here breaks a repair tool at the moment it is needed.
  //
  // They are listed rather than omitted so the gap is a NAMED set a test
  // asserts, not an absence nobody can see — `rule:discernment-checks` §2. The
  // set can only shrink, and shrinking it means transcribing a real usage line.
  "caps": { args: null, flags: null },
  "freeze-ledger": { args: null, flags: null },
  "migrate": { args: "(<workspace>|--workspace <name>) [--apply] [--force] [--allow-dirty] [--json]", flags: { "--allow-dirty": "boolean", "--apply": "boolean", "--force": "boolean", "--json": "boolean", "--workspace": "value" } },
  "migrate-ledger": { args: null, flags: null },
  "registers": { args: null, flags: null },
  "relocate-ledger": { args: null, flags: null },
  "rules": { args: null, flags: null },
  "setup": { args: null, flags: null },
};

/** The usage line, rebuilt from the table. Byte-identical to the literal it replaced. */
export function renderUsage() {
  const entries = Object.entries(COMMANDS)
    // `args: null` is "handled but undocumented" and must not appear here; `args: ""`
    // is a real entry that simply takes no arguments (`status`, `doctor`, `reload`).
    .filter(([, c]) => c.args !== null)
    .map(([name, c]) => (c.args ? `${name} ${c.args}` : name));
  return `usage: node cli.mjs [${entries.join("|")}]`;
}

/**
 * Which command an argv belongs to. Longest match first: `claims check` and
 * `reminders sync` are their own entries and must not resolve to `claims` or
 * `reminders`, which mean different things.
 *
 * @returns {{name: string, rest: string[]}|null} null when the mode is unknown,
 *   which is the CALLER's error to report — this module does not own that
 *   message, and inventing a second one would be two truths about one failure.
 */
export function resolveCommand(argv) {
  // Three words first: `kb standards adopt` must not resolve to `kb standards` and refuse adopt's own flags.
  const three = `${argv[0]} ${argv[1]} ${argv[2]}`;
  if (COMMANDS[three]) return { name: three, rest: argv.slice(3) };
  const two = `${argv[0]} ${argv[1]}`;
  if (COMMANDS[two]) return { name: two, rest: argv.slice(2) };
  if (COMMANDS[argv[0]]) return { name: argv[0], rest: argv.slice(1) };
  return null;
}

/** Levenshtein, small and local — a suggestion is worth more than a bare refusal. */
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

/** The closest declared flag, when it is close enough to be worth naming. */
function nearest(flag, known) {
  let best = null, bestD = Infinity;
  for (const k of known) {
    const d = distance(flag, k);
    if (d < bestD) { bestD = d; best = k; }
  }
  return bestD <= 3 ? best : null;
}

/**
 * Reject flags this command does not declare.
 *
 * THE POINT IS THE `value` SKIP. `--reason "see --edge for why"` must not
 * report `--edge` as an unknown flag, so a value-taking flag consumes the token
 * after it. That is why `flags` records a kind rather than a bare list.
 *
 * `--flag=value` is REFUSED rather than accepted, and deliberately: `get()` in
 * cli.mjs reads `args[args.indexOf(flag) + 1]`, so the `=` form has never
 * worked — it silently yields `undefined`. Accepting it here would recreate
 * N69 in a new place: an argument that looks taken and is not.
 *
 * @param {string[]} argv typically `process.argv.slice(2)`
 * @returns {{ok: true, name: string} | {ok: false, name: string|null, code: string, message: string}}
 */
export function validateFlags(argv) {
  const cmd = resolveCommand(argv);
  if (!cmd) return { ok: true, name: null };   // unknown mode — the caller's message, not ours

  const spec = COMMANDS[cmd.name];
  // Not yet enumerated — see the block in the table. Passing through is the
  // conservative behaviour; refusing on an unknown allowlist would break a
  // command that works.
  if (spec.flags === null) return { ok: true, name: cmd.name, unvalidated: true };
  const known = Object.keys(spec.flags);

  for (let i = 0; i < cmd.rest.length; i++) {
    const tok = cmd.rest[i];
    if (typeof tok !== "string" || !tok.startsWith("--")) continue;

    if (tok.includes("=")) {
      const [name] = tok.split("=");
      return {
        ok: false, name: cmd.name, code: "equals-form",
        message: `${cmd.name}: ${tok} — this CLI takes ${name} <value>, not ${name}=<value>. ` +
          "The = form has never worked; it reads as undefined.",
      };
    }

    if (Object.hasOwn(spec.flags, tok)) {
      if (spec.flags[tok] === "value") i++;       // skip the argument, never validate it
      continue;
    }

    const hint = nearest(tok, known);
    return {
      ok: false, name: cmd.name, code: "unknown-flag",
      message: `${cmd.name}: unknown flag ${tok}` + (hint ? ` — did you mean ${hint}?` : "") +
        `\n  known flags: ${known.join(" ") || "(none)"}`,
    };
  }
  return { ok: true, name: cmd.name };
}

// ─────────────────────────────────────────────────────────────────────────────
// HELP, from the same table. `--help` used to fall through to "unknown mode",
// which is a refusal that teaches nothing: the usage line it printed was one
// 3 KB line. Help is derived from COMMANDS (args and flags), so it cannot
// describe a flag the validator would refuse or omit one it accepts. The ONLY
// hand-written part is the one-line summary and the grouping below.
//
// A command with no entry here is listed under "other" with no summary rather
// than omitted -- the opposite default would make a new command invisible in
// help until someone remembered to edit a second list (G70).
// ─────────────────────────────────────────────────────────────────────────────

/** @type {Array<[string, string[]]>} */
const HELP_GROUPS = [
  ["Is anything drifting?", ["status", "check", "reconcile", "why", "queue", "surface", "backlog", "goals", "goals allow", "goals check", "goals check-done", "services", "kb standards", "kb standards versions", "kb standards adopt", "kb standards decline", "kb standards remove", "kb migrate", "kb discover", "kb references", "kb search", "kb fetch", "kb survey", "kb survey verify", "kb watch add", "kb watch list", "kb watch check", "kb watch mark", "kb watch rm", "kb review new", "kb review assemble", "kb review check", "kb review agree", "kb review apply", "standards", "standards versions", "standards adopt", "standards decline", "standards remove", "plans", "docs", "journal"]],
  ["Settle drift", ["settle", "check-curator", "check-review", "verify", "rekey", "drain", "graph", "bootstrap", "ui"]],
  ["Health and release", ["glance", "glance ack", "glance unack", "doctor", "monitor", "spare-quota", "usage", "release", "release notes", "caps", "instructions", "hooks instructions-gate", "context", "search-usage", "costs lanes", "costs window", "day open", "day close", "waiting", "waiting gate-pass", "design floor", "merge batch", "merge batch gate", "merge batch land", "sprint plan", "sprint review", "rules", "inventory"]],
  ["Set up and move things", ["setup", "init", "reload", "manifest", "machine export", "machine import", "machine secrets", "migrate", "migrate-refs", "refs record-pruned", "worktrees", "lane-checks", "lane-preflight", "brief", "lanes live", "lanes wait", "board fill", "migrate-ledger", "relocate-ledger", "freeze-ledger", "registers", "rollup", "graph-index", "tasks", "broadcast new", "broadcast status", "broadcast ack"]],
  ["Who works where", ["sessions", "sessions show", "sessions assoc", "sessions new", "sessions stop", "sessions rm", "sessions role", "attention next", "attention list", "attention clear", "work list", "work sync", "work claim", "work ack", "work release", "work unpark", "work prune"]],
  ["Skills", ["skills", "skills-create", "skills-promote", "skills-demote", "skills-reap"]],
  ["Claims and reminders", ["claims check", "claims judge", "claims render", "claims contradict", "claims restate", "claims verdict", "claims answer", "reminders", "reminders sync"]],
];

const SUMMARIES = {
  "status": "are any declared file couplings drifting",
  "check": "drift check scoped to a change (--changed, --range, --staged)",
  "reconcile": "derive every edge's state from the ledger and the files",
  "why": "explain one edge: what declared it and what happened to it",
  "queue": "the disposition backlog, once, as text or JSON",
  "surface": "edges, registers and machinery health as one payload",
  "backlog": "open work recorded across STATE, TODOS and handovers",
  "goals": "arrival conditions declared across the tree",
  "goals allow": "approve one goal's exact Derived by: command so check-done may run it; refused (exit 3) when the command cannot fail",
  "goals check": "standing check: active-goal limit, appetite and retro, board items carry an active goal and their fields; exit 0 pass, 1 violations, 2 could not check",
  "goals check-done": "run the approved Derived by: commands; exit 0 = met; writes Resolved only with --apply",
  "kb standards": "which standards apply, which rows need re-verifying against the tool version in use (offline; status is derived, never written)",
  "kb standards adopt": "record that a project adopted a standard in its sidecar (dry run unless --apply; detection proposes, adoption stays)",
  "kb standards decline": "record that a detected standard does not apply to a project, with a reason (dry run; --apply needs approvals, slice S4)",
  "kb standards remove": "record the removal of an adopted standard, with a reason (dry run; --apply needs approvals, slice S4)",
  "kb standards versions": "the cached tool versions; --refresh runs each registry probe and writes them (the only command that spawns a tool)",
  "kb migrate": "rename each sidecar's legacy standards: key to kb: (dry run unless --apply; a sidecar with both keys is a conflict and is never rewritten)",
  "kb search": "search the standards rows, references and evaluator's registers in one derived pass (no index); hits are std:/ref:/reg: with path:line and checked date",
  "kb discover": "deterministic search: OpenAlex, Semantic Scholar, arXiv, Crossref by default, or --sources code|skills|all (GitHub, npm, skills.sh, Claude marketplaces, MCP registry); writes discovered.json and appends searches.json in <dir> (keys from OPENALEX_API_KEY / S2_API_KEY, never printed)",
  "kb survey": "find papers, repos, packages, skills or plugins for a question in one call: runs discover across every source group by default (broader than discover's academic default), optionally --fetch reads the pages, and prints JSON {question, dir, sources_run, sources_failed, items, counts}; a failed source is named, never read as 0 items",
  "kb survey verify": "check an agent's quotes against saved page bodies (6-15 words, found verbatim); reports too_short, too_long, not_found or body_missing per quote; exits 1 on any bad quote and writes nothing",
  "kb watch add": "start a watch: a query over the discover engines (--query, --sources), or one repository's releases (--repo owner/repo), a PyPI package (--pypi name) or an RSS/Atom feed (--feed url); writes only $STATE/kb/watch/<name>.json and never overwrites a watch",
  "kb watch list": "the watches, what each follows and how many items it has marked seen; exits 2 if a store is unreadable",
  "kb watch check": "what is new since you last looked, as items whose key is not in the watch's seen set (the source's native since where it has one); PURE, writes nothing; a failed source is named and exits 2, never read as 0 new",
  "kb watch mark": "record items as seen after you have used them: <key...>, or --all-new for everything check returns (which also advances each fully answered source's cursor); the only command that changes seen state",
  "kb watch rm": "delete a watch; refuses a name that does not exist",
  "kb fetch": "read each URL's raw source (Node fetch, a fixed HTML-to-text step, pdftotext, gh api; arXiv, OpenReview, ACL Anthology and DOI resolve to open PDFs) into <dir>/fetched.json, classifying each ok, not_retrieved, stale or hallucinated (robots.txt respected; bodies stay under $STATE/kb/fetched)",
  "kb review new": "start a literature review: write protocol.md from the template into the reviews folder (refuses an existing review)",
  "kb review assemble": "merge lanes/*.json with searches.json and fetched.json into brief.json (the only file it writes; exit 0 written, 1 refused with nothing written, 2 a lane or log could not be understood)",
  "kb review check": "the gate: decide whether a review's brief may reach the knowledge base (offline, writes nothing; exit 0 ok, 1 refused, 2 could not run; --refetch warns on source drift)",
  "kb review agree": "draw the blind screening and support sample, record the second rater's answers with who rated and of what kind (--rater, --rater-kind, --override, --apply), score Cohen's kappa against 0.8, and for a model rater print its brief (--rater-brief), list the lane-vs-rater disagreements with the tolerable count (--disagreements) and record the maintainer's answers (--adjudicate)",
  "kb review apply": "re-run the gate, then write brief.md, new reference entries (verdict evaluate) and candidates.md; refuses and writes nothing on any refusal",
  "kb references": "the knowledge base's outside sources, ids shown as ref:<id> (offline)",
  "standards": "deprecated: which standards apply, which rows need re-verifying against the tool version in use (offline; status is derived, never written)",
  "standards adopt": "deprecated: record that a project adopted a standard in its sidecar (dry run unless --apply; detection proposes, adoption stays)",
  "standards decline": "deprecated: record that a detected standard does not apply to a project, with a reason (dry run; --apply needs approvals, slice S4)",
  "standards remove": "deprecated: record the removal of an adopted standard, with a reason (dry run; --apply needs approvals, slice S4)",
  "standards versions": "deprecated: the cached tool versions; --refresh runs each registry probe and writes them (the only command that spawns a tool)",
  "services": "which units use which external service, and what is wrong with how each is described (offline)",
  "plans": "plan documents and their lifecycle",
  "docs": "document kinds, structure and supersession",
  "journal": "ledger events in a time window",
  "check-curator": "the doc-curator gate: refuse unquoted, misquoted or structural claims; passing claims are inferred (read-only)",
  "check-review": "the adversarial-reviewer gate: coverage of declared edges, real file:line, demos re-run through the agent guard (read-only)",
  "settle": "one file's worklist and the exact verify commands (read-only)",
  "verify": "record a disposition on an edge (dry-run unless --apply)",
  "drain": "list and close open propagation rows",
  "graph": "the fix-order worklist, or one file's neighbourhood (--node)",
  "rekey": "carry an edge's history to its new id after a reworded why or a renamed file (dry-run unless --apply)",
  "bootstrap": "turn NEVER_VERIFIED edges into an honest baseline",
  "ui": "local web UI over the disposition queue",
  "glance ack": "acknowledge glance items, or snooze them with --until: shown as acked, not notified, verdict unchanged",
  "glance unack": "remove an acknowledgement or snooze from glance items",
  "glance": "what is working, what is broken, what needs you, from files already written (never reruns reconcile or doctor; exit 0 working, 1 broken or needs you, 2 nothing to read)",
  "doctor": "health checks over the install, workspaces and ledgers",
  "usage": "which commands are run and how often they fail (--backfill derives history from transcripts)",
  "monitor": "one monitor pass (--dry-run to preview)",
  "spare-quota": "on the weekly reset morning, start the configured background sessions when the week has room (dry run unless --apply; --install writes the launchd plist only)",
  "release": "release gate checks (--check); never publishes",
  "release notes": "Keep a Changelog draft from the commits since the last tag (--write fills CHANGELOG.md; --write --version X releases it)",
  "caps": "context-budget caps derived tree-wide (report only)",
  "instructions": "per-directory session instruction budget (--calibrate against a load log)",
  "hooks instructions-gate": "add the instruction-budget gate to every repo tracking CLAUDE.md/AGENTS.md/GEMINI.md (dry run; --apply)",
  "context": "gotcha-guard injection volume per compaction window, from a session transcript",
  "search-usage": "external-search use per source, failures by kind, ToolSearch loads and repeat rate, from session transcripts (read-only; exit 2 on a blind scan)",
  "sprint review": "done against planned per board for the last ended Sprint, calibration gain, missing cost fields; carry-over moves only with --apply (read-only by default)",
  "sprint plan": "does the Ready work fit the usage left until the sprint ends: budget in week-% points, uncalibrated Sizes counted not summed (read-only)",
  "waiting": "every merge, approval and decision waiting on the maintainer, each with a recommendation and a one-word answer (merge|approve|defer|lane|rater); exit 2 when a source could not be read",
  "waiting gate-pass": "record that the suite passed on a PR's exact head sha, backed by a test-queue run (--run) or a stated reason (--no-run-evidence); the only write; dry run unless --apply; a merge is recommended only against such a record",
  "design floor": "does a UI PR reach the craft floor: critique lines in the body cover every changed UI file at 0.75 or the project's higher floor, nothing untriaged (a missing or malformed critique or untriaged line fails, and so does a malformed below-floor line); after 3 review rounds a score still below is accepted when a below-floor line notes it; exit 0 pass or no UI change, 1 failed, 2 could not read. Limit: app/ and components/ are matched from the repo root, so a monorepo path such as apps/web/components/B.ts is missed unless its extension is a UI one or the project lists it in ui_globs",
  "merge batch": "land several ready PRs as one gated tree (rule:merge-queue-local-gates): the dry run checks the PRs are independent and writes nothing; --apply builds chore/merge-batch-<id> in a locked worktree and records each tree",
  "merge batch gate": "run the suite once on the built batch tree through test-queue and record a gate pass for every PR head; main session only",
  "merge batch land": "squash each PR pinned to its head and check main's tree after every step, or push the batch as a fast-forward when CHANGELOG.md overlaps; dry run unless --apply; needs the maintainer's word; main session only",
  "day open": "is there enough Ready work for today's budget, across every board (read-only)",
  "day close": "groom the boards for tomorrow: promotions, refusals, closed-not-Done, cost gaps, work evidence, candidates to close (writes only with --apply)",
  "costs lanes": "lane cost rows grouped by agent_type, last row per agent, lanes that ran commands in the background flagged (read-only)",
  "costs window": "tokens and minutes for a window of a main-session transcript, between two anchors (read-only)",
  "rules": "canonical-rules lifecycle: list, check, selftest, promote",
  "inventory": "what was built: skills, plugins, repos, standalone artifacts, with status (read-only)",
  "setup": "install and configure propagate",
  "init": "scaffold a sidecar in a directory",
  "reload": "regenerate the v1 watcher plist (obsolete since 2026-08-14)",
  "manifest": "how to stand a workspace up on another machine",
  "machine export": "write the durable records to one tar for a second machine (dry run unless --apply)",
  "machine import": "restore a machine export into an empty events/ (dry run unless --apply)",
  "machine secrets": "list, copy (--copy) or paste (--paste) the hand-copied secret and trust files via the clipboard",
  "migrate": "move a workspace to the v3 layout (dry-run unless --apply)",
  "migrate-refs": "migrate a workspace's ref snapshots (dry-run unless --apply)",
  "worktrees": "run the cleaner over repos (dry run unless --apply) and post the issue comments it routes; --release-landed-locks also unlocks landed lanes; --install writes the daily launchd plist only",
  "board fill": "fill the empty fields of the owner's boards by rule (Status, Goal, Model); lists Size, Priority as gaps (dry run unless --apply)",
  "lane-checks": "run the repo's .lane-checks, the checks a lane runs before it reports",
  "lane-preflight": "report whether a lane's node, python and deploy resolution came from its own worktree, not another checkout (reports only; what it cannot read or decide is could-not-check; a relative --python or PYTHONPATH entry resolves against the process working directory; only this repo's own worktrees are known, so a second clone of the repo reads as outside)",
  "lanes live": "list the lanes the registry says are running, and any past their TTL or whose parent session ended",
  "brief": "print a lane brief for an issue that the dispatch hook accepts: its required lines, the project's standing requirements (its lane preamble, or a stated none; --schema prints the format), the tasks file, the worktree command, the issue quoted as data (read-only)",
  "lanes wait": "wait until N core units are free (wraps test-queue wait); run it in the background after a dispatch was refused for cores",
  "refs record-pruned": "record a branch an outside tool is about to delete (dry-run unless --apply)",
  "migrate-ledger": "copy a ledger to the v3 layout (dry-run by default)",
  "relocate-ledger": "relocate a ledger (dry-run by default)",
  "freeze-ledger": "freeze a v1 ledger (dry-run by default)",
  "registers": "issue and todo registers",
  "rollup": "generate the ecosystem rollup",
  "graph-index": "emit the graph as sqlite or cypher",
  "skills": "skill census",
  "skills-create": "create a skill from an intent",
  "skills-promote": "promote a skill",
  "skills-demote": "demote a skill",
  "skills-reap": "reap dormant skills",
  "claims check": "check claims",
  "claims judge": "judge claims in a file",
  "claims render": "render claims into a file",
  "claims contradict": "find claims contradicting an authored file",
  "claims restate": "find restated claims",
  "claims verdict": "apply verdicts read from stdin",
  "claims answer": "record a run's answer",
  "reminders": "reminders read path",
  "reminders sync": "sync reminders (dry-run unless --apply)",
  "broadcast new": "publish one piece of work to many workspaces: a hub parent issue and one child per repo (dry run unless --apply)",
  "broadcast status": "progress of each open broadcast, folded from GitHub sub-issues; exit 2 when GitHub could not be read",
  "broadcast ack": "acknowledge (or --declined) a broadcast child for this repo: posts one comment on the issue and lifts the edit/commit gate",
  "attention next": "focus the Ghostty tab of the session that has waited longest for you; exit 0 focused, 1 nothing waiting, 2 could not run",
  "attention list": "the sessions waiting for you, oldest first (read-only)",
  "attention clear": "mark every waiting session handled (dry run unless --apply)",
  "sessions": "which Claude Code sessions are live, in which folder, on which goal and item (read-only; reads claude agents --json)",
  "sessions show": "one session: live row, association and history, repos, guidance files, and the next command",
  "sessions assoc": "record which goal and board item a live session serves (the one write; --from derives the goal from the dispatch snapshot)",
  "sessions new": "start a background Claude Code session on a board item: folder, goal and name derived (dry run unless --apply; --apply runs claude --bg, never with a bypass flag)",
  "sessions stop": "stop a background session (claude stop); --force sends SIGTERM to an interactive session by its pid, re-verified first (dry run unless --apply)",
  "sessions rm": "remove a stopped or done background session (claude rm; dry run unless --apply)",
  "sessions role": "record which live session holds a role (the coordinator) for which repos; every session is told at start who to route findings to (dry run unless --apply)",
  "work list": "the work event queue: items by kind and state; never prints a claim token (propagate#150)",
  "work sync": "make the queue match the open labelled issues of the hub repo (reads GitHub; writes only the local queue)",
  "work claim": "take the oldest pending item of a kind for this session; prints the token ack and release need",
  "work ack": "finish a claimed item (needs the claim's --token)",
  "work release": "give a claimed item back; --refusal counts toward parking (needs the claim's --token)",
  "work unpark": "return a parked item to pending",
  "work prune": "delete acked and expired items and their events older than --older-than days (dry run unless --apply)",
  "tasks": "move open TODOS/ISSUES register entries to GitHub issues (read-only plan; --apply creates the issues and delegates the register)",
};

/** Every flag a command declares, one per line, with its kind. */
function flagLines(spec) {
  return Object.entries(spec.flags)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([flag, kind]) => `  ${(kind === "value" ? `${flag} <value>` : flag).padEnd(24)} ${kind === "value" ? "takes a value" : "switch"}`);
}

/** The commands under `prefix` (`broadcast` -> `broadcast new`, …), read from the table so none is left out. */
function subcommands(prefix) {
  return prefix ? Object.keys(COMMANDS).filter((n) => n.startsWith(`${prefix} `)) : [];
}

/** One `  <name> <summary>` line, as the global list and a command's subcommand list both print it. */
const helpRow = (n) => `  ${n.padEnd(18)} ${SUMMARIES[n] ?? ""}`.trimEnd();

/**
 * The help text. `name` null -> the grouped global list; a known command ->
 * its usage, flags and subcommands; a bare group name such as `broadcast`
 * (#657) -> its subcommands; anything else -> null (the caller owns that error).
 *
 * @param {string|null} [name]
 * @returns {string|null}
 */
export function renderHelp(name = null) {
  if (name === null) {
    const placed = new Set();
    const lines = ["propagate — declared file couplings, and what drifted.", "", "usage: propagate <command> [args]    propagate help <command>", ""];
    for (const [title, names] of HELP_GROUPS) {
      const present = names.filter((n) => Object.hasOwn(COMMANDS, n));
      if (!present.length) continue;
      lines.push(`${title}`);
      for (const n of present) { placed.add(n); lines.push(helpRow(n)); }
      lines.push("");
    }
    const other = Object.keys(COMMANDS).filter((n) => !placed.has(n));
    if (other.length) {
      lines.push("Other");
      for (const n of other) lines.push(helpRow(n));
      lines.push("");
    }
    return lines.join("\n").replace(/\n+$/, "\n");
  }

  const subs = subcommands(name);
  const subLines = subs.length ? ["subcommands:", ...subs.map(helpRow), ""] : [];
  if (!Object.hasOwn(COMMANDS, name)) {
    if (!subs.length) return null;
    return [`propagate ${name} — a group of commands`, "", `usage: propagate ${name} <subcommand> …    propagate help ${name} <subcommand>`, "", ...subLines].join("\n");
  }
  const spec = COMMANDS[name];
  const head = SUMMARIES[name] ? `propagate ${name} — ${SUMMARIES[name]}` : `propagate ${name}`;
  if (spec.args === null) {
    // The seven "handled but undocumented" commands. Say so; never print an
    // empty usage that reads as "takes no arguments".
    return [
      head,
      "",
      `usage: propagate ${name} …`,
      "",
      "Its flags are not yet enumerated in the command table, so this help cannot list them and the",
      "CLI does not validate them. Run it with no arguments for its own usage where it prints one.",
      "",
      ...subLines,
    ].join("\n");
  }
  const lines = [head, "", `usage: propagate ${name}${spec.args ? ` ${spec.args}` : ""}`];
  const flags = flagLines(spec);
  lines.push("", flags.length ? "flags:" : "flags: none", ...flags, "", ...subLines);
  return lines.join("\n");
}

/**
 * The README's command section, from the same table and groups as `renderHelp()`.
 * One line per command, grouped as `--help` groups them, with ungrouped commands
 * under "Other" so a new command cannot be left out (#292). The README holds this
 * between `<!-- commands:start -->` and `<!-- commands:end -->`;
 * `npm run readme:commands` rewrites it and tests/unit/readme-commands.test.mjs pins it.
 *
 * @returns {string}
 */
export function renderReadmeCommands() {
  const placed = new Set();
  const out = [];
  const line = (n) => `- \`propagate ${n}\`${SUMMARIES[n] ? ` — ${SUMMARIES[n]}` : ""}`;
  const section = (title, names) => {
    out.push(`**${title}**`, "", ...names.map(line), "");
    for (const n of names) placed.add(n);
  };
  for (const [title, names] of HELP_GROUPS) {
    const present = names.filter((n) => Object.hasOwn(COMMANDS, n));
    if (present.length) section(title, present);
  }
  const other = Object.keys(COMMANDS).filter((n) => !placed.has(n));
  if (other.length) section("Other", other);
  return out.join("\n").replace(/\n+$/, "\n");
}

/** The group titles, in order: the capability areas the README intro must name. */
export function commandGroupTitles() {
  return HELP_GROUPS.map(([title]) => title);
}

/**
 * Is this argv a help request, and for what?
 *
 * `help [cmd...]`, `--help` and `-h` anywhere. A `--help` that is the VALUE of
 * a value-taking flag (`verify --reason --help`) is text, not a request.
 *
 * @param {string[]} argv typically `process.argv.slice(2)`
 * @returns {{name: string|null, unknown?: string}|null} null when not a help request
 */
export function helpRequest(argv) {
  if (argv[0] === "help") {
    const rest = argv.slice(1).filter((t) => t !== "--help" && t !== "-h");
    if (!rest.length) return { name: null };
    const cmd = resolveCommand(rest);
    if (cmd) return { name: cmd.name };
    const words = rest.join(" ");
    return subcommands(words).length ? { name: words } : { name: null, unknown: words };
  }
  const cmd = resolveCommand(argv.filter((t) => t !== "--help" && t !== "-h"));
  const spec = cmd ? COMMANDS[cmd.name] : null;
  const valueFlags = spec?.flags ? new Set(Object.keys(spec.flags).filter((f) => spec.flags[f] === "value")) : new Set();
  const asked = argv.some((t, i) => (t === "--help" || t === "-h") && !valueFlags.has(argv[i - 1]));
  if (!asked) return null;
  if (cmd) return { name: cmd.name };
  const words = argv.filter((t) => t !== "--help" && t !== "-h").join(" ");
  return subcommands(words).length ? { name: words } : { name: null, unknown: words || undefined };
}
