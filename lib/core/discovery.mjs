/**
 * Workspace discovery — finds dirs containing `.propagates.yml` markers
 * under configured search roots. Synchronous (called at module-load time
 * from config.mjs to keep the public WORKSPACES export shape).
 *
 * A `.propagates.yml` marker means "edge declarations live here" by default.
 * It is ALSO a ledger-owning workspace root only when it opts in with
 * `workspace: true` (see propagates.schema.json). The walk always descends
 * past a marker regardless of that flag — nested workspaces are real (e.g.
 * astro-practice/astro-practice-mb nested under astro-practice) and a
 * non-workspace marker (e.g. a `docs/` sidecar) must not swallow anything
 * beneath it.
 *
 * Searched at depth ≤ DEFAULT_MAX_DEPTH below each search root, so both:
 *   - ~/Documents/GitHub/astro-platform/          (depth 1)
 *   - ~/Documents/GitHub/astro-practice/astro-practice-mb/  (depth 2)
 * are reachable.
 *
 * Ledger path resolution per workspace (see makeWorkspaceRecord):
 *   - `<root>/propagation/ledger.jsonl` is checked FIRST, but only a FILE
 *     there wins — an empty `propagation/` directory alone is not enough.
 *     This is the third, current layout (docs/DECISIONS.md, "a propagation/
 *     folder in every workspace"): the legacy basenames, un-hidden, chosen
 *     deliberately rather than accidentally.
 *   - Otherwise, if a ledger file ALREADY EXISTS at either of the two older
 *     candidate paths, pin to that one — never relocate a live ledger
 *     because a `docs/` dir later appears.
 *   - Otherwise, `<root>/docs/` existing selects the legacy
 *     `docs/PROPAGATION_LEDGER.{jsonl,md}` convention; its absence selects
 *     `.propagation/ledger.{jsonl,md}`.
 *
 * scanDirs (relative to workspace root) — directories the watcher walks:
 *   - Always includes "." (root itself)
 *   - Includes "docs" when docs/ exists
 *
 * `discoverWorkspacesSync` never throws — a malformed marker, an unreadable
 * dir, or an empty result all resolve gracefully. It returns
 * `{ workspaces, markersSeen, degraded, suspiciousMarkers }`; `degraded` is
 * true when markers were found on disk but none opted into `workspace: true`
 * (a signal that something upstream — like the schema not yet declaring the
 * field — is silently swallowing every workspace, i.e. TOTAL collapse).
 *
 * `degraded` only catches n=0-workspaces collapse. If a single workspace
 * silently drops out (corrupted marker, typo'd `workspace: "true"`, an
 * exception while building its record) while the rest stay valid,
 * `degraded` stays false. `suspiciousMarkers` is the partial-loss signal:
 * an array of `{path, reason}` for every marker that is (a) unparseable
 * YAML, (b) has a `workspace` key present but not a strict boolean, or (c)
 * parsed fine but threw while building its workspace record. Callers
 * (doctor, status --json) must surface this list as a real problem, not a
 * log line — that's the whole point of Part A.
 */

import {
  readdirSync,
  existsSync,
  statSync,
  readFileSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

/**
 * Exported so callers can REPORT the depth actually used. config.mjs MAX_DEPTH is
 * `undefined` when unconfigured — the right sentinel for 'let the callee decide',
 * and the wrong thing to print at a human, who then learns nothing about how deep
 * the walk went. One default, named once, readable by whoever has to explain it.
 */
export const DEFAULT_MAX_DEPTH = 2;

/** The sidecar filename. One spelling, used by both the walk and listDirs. */
const MARKER = ".propagates.yml";

// NOTE (2026-08-19): the walker's guard is
//   `if (e.name.startsWith(".") || SKIP_DIR_NAMES.has(e.name)) continue;`
// so every DOTTED entry below is dead code — already skipped by the first clause.
// Only node_modules, dist, build, Library and Trash are load-bearing. They are
// kept because the guard could change, but do not add dotted names here expecting
// them to do anything. Two timestamped `.gstack-backup-<epoch>` literals from this
// author's machine were removed the same day: machine-specific AND unreachable.
const SKIP_DIR_NAMES = new Set([
  "node_modules",
  ".next",
  ".git",
  "dist",
  "build",
  ".turbo",
  ".vercel",
  "Library",
  "Trash",
]);

/**
 * Backup directories, matched by PREFIX rather than by exact name.
 *
 * Exported because lib/refs.mjs kept its own copy of this list and the two had
 * already diverged: refs carried `.gstack-backup-1779072805` and
 * `.gstack-backup-20260515135620` — two timestamped directories from one machine,
 * pinned as exact names — while discovery had dropped them. Two copies of one list,
 * silently disagreeing, inside the tool whose entire purpose is detecting exactly
 * that. Declared once here; refs re-exports this binding.
 *
 * Prefix rather than exact also fixes the reason those literals existed at all: a
 * timestamped backup dir has a different name on every machine and on every run, so
 * no list of exact names can ever be complete. `.gstack-backup-<anything>` is skipped
 * everywhere now, which is what the three literals were reaching for.
 */
export const BACKUP_DIR_PREFIXES = Object.freeze([".gstack-backup", ".gstack.bak"]);

/** True when a directory name should never be descended into. */
export function isSkippedDir(name) {
  return SKIP_DIR_NAMES.has(name) || BACKUP_DIR_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * Directories to descend into from `parent`.
 *
 * SYMLINKS ARE FOLLOWED ONLY WHEN THEY CARRY A MARKER (N29, 2026-08-17).
 *
 * `dirent.isDirectory()` is **false** for a symlink, so before this the walk
 * silently skipped every linked directory. That is correct for the general case
 * — following links by default invites cycles and duplicate workspaces — but it
 * meant an out-of-tree artifact could never be reached at all. propagate's own
 * skill directory is the worked example: it lives at `~/.claude/skills/propagate`,
 * outside SEARCH_ROOTS, and the only path to it is the `propagate-skill` symlink
 * in the hub. Five edges declared there moved the expanded edge count 711 -> 711.
 * The skill that exists to catch undeclared couplings could not declare its own.
 *
 * The marker is the opt-in. A link without a `.propagates.yml` is skipped exactly
 * as before, so this changes nothing for the ~dozen incidental symlinks in the
 * tree; a link that declares one is asking to be walked.
 *
 * Cycle safety is the CALLER's, not this function's — `walk()` holds the
 * realpath-keyed `seen` set, because a cycle is a property of the traversal and
 * not of any single directory listing. Same split `lib/journal.mjs` uses.
 */
function listDirs(parent) {
  let entries;
  try {
    entries = readdirSync(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith(".") || isSkippedDir(e.name)) continue;
    const p = path.join(parent, e.name);

    if (e.isDirectory()) {
      out.push(p);
      continue;
    }
    if (!e.isSymbolicLink()) continue;

    // Resolve, confirm it is a directory, and require the marker. Any failure
    // (dangling link, permission, not a directory) means "not walkable" — never
    // a throw, since discovery must degrade rather than die.
    try {
      if (!statSync(p).isDirectory()) continue;
      if (!existsSync(path.join(p, MARKER))) continue;
      out.push(p);
    } catch {
      /* dangling or unreadable link — skip, same as before */
    }
  }
  return out;
}

/**
 * Classify a `.propagates.yml` marker's `workspace` field into one of three
 * outcomes, never throwing:
 *   - flagged true            -> { isWorkspace: true,  suspicious: null }
 *   - absent or explicit false -> { isWorkspace: false, suspicious: null }
 *   - PRESENT BUT MALFORMED   -> { isWorkspace: false, suspicious: {path, reason} }
 *     (unparseable YAML, or `workspace` present with a non-boolean value,
 *     e.g. a typo'd `workspace: "true"` string or `workspace: yes` parsed
 *     as a plain scalar rather than a boolean)
 *
 * Deliberately does NOT coerce a truthy-looking non-boolean to `true` —
 * that would silently promote a typo'd marker instead of surfacing it.
 * Strict boolean semantics are kept for promotion; the malformed case is
 * routed into `suspicious` so `discoverWorkspacesSync` can report it instead
 * of dropping it on the floor.
 *
 * Sync + dependency-light on purpose: it CANNOT import lib/frontmatter.mjs,
 * which has a top-level await on the ajv schema compile — importing it here
 * would deadlock module load (config.mjs calls discoverWorkspacesSync at
 * module-load time, synchronously).
 */
export function classifyMarker(markerPath) {
  let parsed;
  try {
    parsed = parseYaml(readFileSync(markerPath, "utf8"));
  } catch (err) {
    return {
      isWorkspace: false,
      suspicious: { path: markerPath, reason: `unparseable YAML: ${err.message}` },
    };
  }
  const value = parsed?.workspace;
  if (value === true) return { isWorkspace: true, suspicious: null };
  if (value === undefined || value === false) return { isWorkspace: false, suspicious: null };
  return {
    isWorkspace: false,
    suspicious: {
      path: markerPath,
      reason: `workspace key present but not a strict boolean (got ${JSON.stringify(value)})`,
    },
  };
}

/**
 * Returns true iff the given `.propagates.yml` parses and has `workspace: true`
 * at its top level. Must never throw — a bad marker (malformed YAML, unreadable
 * file, non-object body) is treated as "not a workspace", never bubbled up.
 * Thin wrapper over `classifyMarker` kept for callers that only care about
 * the boolean (e.g. cli.mjs's unreachable-marker sweep).
 */
export function isWorkspaceMarker(markerPath) {
  return classifyMarker(markerPath).isWorkspace;
}

/**
 * The scaffolded `ledger.md` body.
 *
 * REWRITTEN 2026-08-25 (v3 Phase D, N42). This used to be "byte-for-byte what
 * `renderMarkdown` produces for a JSONL with zero rows", so that the first real
 * render would be a no-op overwrite. `renderMarkdown` was removed in Phase D —
 * the v1 `.md` files are frozen into `propagation/archive/` and nothing renders
 * a live one any more — so that justification is void, and the old body's claim
 * "This file is rendered" became false the moment the renderer left.
 *
 * The file itself STAYS: `init` asserts the ledger pair (N24), and a workspace
 * with a `.jsonl` and no `.md` reads as a half-finished install. It now says
 * what it is — a placeholder nobody regenerates — and points at the readers
 * that actually derive the view.
 */
export const EMPTY_LEDGER_MD = [
  "# Propagation Ledger",
  "",
  "**Last entry: never** — nothing has been recorded yet. Run `/propagate status`.",
  "",
  "Append-only. `/propagate reconcile` derives drift; `/propagate drain` marks rows done.",
  "The JSONL beside this file is authoritative. **This file is NOT regenerated** —",
  "nothing renders it (v3 Phase D removed the renderer). For the live view run",
  "`/propagate status` or `/propagate graph`; frozen v1 history is in `archive/`.",
  "",
  "| ID | Date | Source | Change | Downstream | Status |",
  "|----|------|--------|--------|------------|--------|",
  "| — | — | — | _no drift events yet_ | — | — |",
  "",
  "---",
  "",
].join("\n");

/**
 * Which CLI verbs are allowed to scaffold a missing ledger pair as a side
 * effect of discovery. Deliberately NARROW — "setup", "init" and "bootstrap"
 * are the commands that scaffold a workspace at all; every read-only verb
 * (`check`, `status`, `doctor`, `reconcile`, `drain`, `verify`, ...) must
 * stay pure, because `WORKSPACES` is computed once at config.mjs's
 * MODULE-LOAD time regardless of which command is running — an unscoped
 * side effect there fires on every single invocation, not just the ones
 * that mean to scaffold something.
 *
 * FOUND VIA A REAL TEST FAILURE, not reasoned in advance: an earlier version
 * of this fix created the pair unconditionally, and
 * tests/docs/audit-conversions.test.mjs's G43 case ("a clean tree says
 * nothing about untracked files") started failing — running plain
 * `check --changed` against a freshly-committed fixture silently wrote two
 * untracked ledger files into it, which the G43 detector then (correctly)
 * reported, breaking the test's premise. That is real behavior a stranger
 * would also hit: `propagate check` in an ordinary repo must never write to
 * it. `doctor` is excluded on the same reasoning — the CI/`release --check`
 * gate 4 sequence is `setup -> bootstrap --apply -> doctor`, and "doctor is
 * red before bootstrap has run" is documented as CORRECT (see the CI step's
 * prior comment, SKILL.md step 3); scaffolding from `doctor` itself would
 * quietly launder that signal.
 *
 * Each CLI verb is a separate `node cli.mjs <verb>` process (see
 * lib/core/release.mjs's gate 4 and .github/workflows/test.yml), so
 * `process.argv[2]` reliably names the verb for THIS process — it is not a
 * guess, it is the same value cli.mjs's own dispatch switches on.
 */
const LEDGER_SCAFFOLDING_VERBS = new Set(["setup", "init", "bootstrap"]);

/** Exported for direct testing without spawning a subprocess. */
export function ledgerScaffoldingAllowed(argv = process.argv) {
  return LEDGER_SCAFFOLDING_VERBS.has(argv[2]);
}

/**
 * Create an empty ledger JSONL + MD pair at the given paths, iff NEITHER
 * already exists AND the current process is running one of
 * `LEDGER_SCAFFOLDING_VERBS`. Best-effort and silent otherwise: a permission
 * error or read-only filesystem must not make discovery throw (same
 * contract as the rest of this module — "discovery must never throw"), and
 * doctor's existing `ledger JSONL/MD exists` checks already report the gap
 * to a human if creation didn't happen (either because no scaffolding verb
 * ever ran, or because it ran and failed).
 *
 * Exported for direct testing (N38/G1 — a check that cannot fail is worse
 * than no check; this is the side effect a test must be able to assert on
 * its own, independent of the full discovery walk).
 */
export function ensureLedgerPair(ledgerDir, ledgerJsonl, ledgerMd) {
  if (!ledgerScaffoldingAllowed()) return;
  try {
    mkdirSync(ledgerDir, { recursive: true });
    if (!existsSync(ledgerJsonl)) writeFileSync(ledgerJsonl, "");
    if (!existsSync(ledgerMd)) writeFileSync(ledgerMd, EMPTY_LEDGER_MD);
  } catch {
    /* best-effort; doctor's existence checks surface the gap instead */
  }
}

/**
 * Resolve the ledger location for a workspace root.
 *
 * Pinning rule: if a ledger file ALREADY EXISTS at either candidate path, use
 * that one — never relocate a live ledger just because a `docs/` dir showed up
 * later. Only fall back to the `docs/`-exists heuristic when NEITHER ledger
 * file exists yet (i.e. this is a brand-new workspace).
 *
 * GATE-4 FIX (2026-08-20, docs/ISSUES.md N38-adjacent stranger-install gap):
 * a workspace whose marker just gained `workspace: true` has neither
 * candidate ledger file yet. Nothing else in the install path (`init`
 * scaffolds the sidecar; `bootstrap --apply` writes only the v2 event
 * store) ever created the v1 ledger pair a fresh workspace needs, so
 * `doctor`'s `ledger JSONL/MD exists` checks failed forever on a stranger
 * machine. Creating the pair here, exactly once ("on first use" — the
 * first time this workspace is discovered with no ledger at either
 * candidate path), closes that gap without touching the pinning rule
 * above: the existence checks that decide `docsExistsForLedger` run BEFORE
 * this creation, so a real pre-existing ledger is always pinned first and
 * this is a pure no-op for every already-ledgered workspace.
 *
 * PROPAGATION-FOLDER LAYOUT (docs/DECISIONS.md, "a propagation/ folder in
 * every workspace"): `<root>/propagation/ledger.jsonl` is checked before
 * either older candidate, but ONLY when a ledger FILE already exists there
 * — never on the directory alone existing. Checking on the directory would
 * relocate every docs-pinned workspace the instant an empty `propagation/`
 * folder showed up (e.g. someone starts a `git mv` and hasn't finished),
 * which is exactly what the older pinning rule already forbids for `docs/`.
 * A file at that path is a deliberate, completed move; a bare directory is
 * not. With no `propagation/ledger.jsonl` anywhere, this branch never
 * matches and every workspace resolves exactly as it did before this layout
 * existed — the whole point being that landing this code is inert until
 * something is actually relocated there (see `relocate-ledger`).
 */
function makeWorkspaceRecord(wsRoot) {
  const name = path.basename(wsRoot);
  const docsDir = path.join(wsRoot, "docs");
  const docsExists = existsSync(docsDir);

  const propagationDir = path.join(wsRoot, "propagation");
  const propagationJsonl = path.join(propagationDir, "ledger.jsonl");
  const propagationMd = path.join(propagationDir, "ledger.md");

  const docsJsonl = path.join(docsDir, "PROPAGATION_LEDGER.jsonl");
  const legacyJsonl = path.join(wsRoot, ".propagation", "ledger.jsonl");

  let ledgerDir, ledgerJsonl, ledgerMd, ledgerHadNoPriorFile;

  if (existsSync(propagationJsonl)) {
    // Deliberate move already completed — pin here, file existence only.
    ledgerDir = propagationDir;
    ledgerJsonl = propagationJsonl;
    ledgerMd = propagationMd;
    ledgerHadNoPriorFile = false;
  } else if (!existsSync(docsJsonl) && !existsSync(legacyJsonl)) {
    // BRAND-NEW workspace: no ledger at ANY candidate. Pin the CANONICAL
    // layout (docs/REFERENCE.md §"Ledger layout" -- every workspace keeps
    // its propagation items in `<workspace>/propagation/`).
    //
    // Until 2026-08-22 this case fell through to the `docs/`-exists
    // heuristic below and produced a SUPERSEDED layout every time:
    // `docs/PROPAGATION_LEDGER.*` when that directory happened to exist,
    // `.propagation/ledger.*` otherwise. So `init` could not create the
    // canonical layout at all, and a new workspace's home was decided by
    // whether someone had run `mkdir docs` first.
    //
    // That is the cause docs/DECISIONS.md recorded as contained but not
    // removed -- "the location remains an accident of directory layout at
    // first-write time; the guard contains the damage but does not remove
    // the cause" -- and it is where three simultaneous layouts across eight
    // ledgers came from.
    //
    // Safe precisely because it is the no-ledger-anywhere branch: the
    // pinning rule above still wins for `propagation/`, and the heuristic
    // below still wins whenever a live ledger exists at either superseded
    // path. Nothing that has data moves.
    ledgerDir = propagationDir;
    ledgerJsonl = propagationJsonl;
    ledgerMd = propagationMd;
    ledgerHadNoPriorFile = true;
  } else {
    // A live ledger exists at one of the SUPERSEDED paths. Pin it there and
    // never relocate it implicitly -- moving a live ledger is
    // `relocate-ledger`'s job, and a `git mv` alone makes discovery fall
    // through and mint a fresh empty ledger while the real one goes unowned.
    const docsExistsForLedger = existsSync(docsJsonl);

    ledgerHadNoPriorFile = false;

    ledgerDir = docsExistsForLedger ? docsDir : path.join(wsRoot, ".propagation");
    ledgerJsonl = docsExistsForLedger ? docsJsonl : legacyJsonl;
    ledgerMd = docsExistsForLedger
      ? path.join(ledgerDir, "PROPAGATION_LEDGER.md")
      : path.join(ledgerDir, "ledger.md");
  }

  if (ledgerHadNoPriorFile) {
    ensureLedgerPair(ledgerDir, ledgerJsonl, ledgerMd);
  }

  const scanDirs = docsExists ? ["docs", "."] : ["."];

  return {
    name,
    root: wsRoot,
    ledgerJsonl,
    ledgerMd,
    scanDirs,
  };
}

/**
 * All ledger CANDIDATE file paths that currently exist under a workspace
 * root, regardless of which one `makeWorkspaceRecord` pins to. Used by
 * `doctor` to catch a half-finished `propagation/` migration — more than one
 * live candidate means one location is stale and undiscoverable by anything
 * that reads `ws.ledgerJsonl` alone.
 * @param {string} wsRoot
 * @returns {string[]} absolute paths of existing candidate .jsonl files
 */
export function liveLedgerCandidates(wsRoot) {
  const candidates = [
    path.join(wsRoot, "propagation", "ledger.jsonl"),
    path.join(wsRoot, "docs", "PROPAGATION_LEDGER.jsonl"),
    path.join(wsRoot, ".propagation", "ledger.jsonl"),
  ];
  return candidates.filter((p) => existsSync(p));
}

/**
 * The deepest workspace whose root contains `absPath`, or `null` if none does.
 *
 * `docs/ISSUES.md` §A4's stated fix, verbatim: "extract the nearest-owner
 * assignment into a shared helper (`lib/discovery.mjs` is the natural home)".
 * Before this function existed the same reduce-by-longest-root logic was
 * copied three times — `cli.mjs`'s `assignSidecarsToWorkspaces`,
 * `cli/status.mjs`'s `nestedUnderOf`, and `lib/core/config.mjs`'s
 * `currentWorkspace` — and F7 in the rollup plan found a FOURTH, wrong,
 * version already in the wild: `groupForBrief`'s `workspaceOf` used
 * `String(f).split("/")[0]`, a bare string-prefix split that attributes
 * `design-studio/design-studio-portfolio/…` to `design-studio` and makes the nested workspace
 * disappear. This function exists so that mistake has nowhere left to recur.
 *
 * Containment is a PATH-COMPONENT test, not a string-prefix test — always via
 * `path.sep`, never a hardcoded `/`. `ws.root === "/hub/design-studio"` must not
 * match `/hub/design-studio-other/x.md`; only `path.sep`-anchored containment (or
 * exact equality) tells those apart. Ties resolve to the LONGEST root string
 * — the deepest, most-nested workspace among every candidate that contains
 * the path — matching all three existing copies' `.length >` reduce.
 *
 * `absPath` is resolved through `realpathSync` first, inside a try/catch that
 * falls back to the raw path on failure — the same reasoning
 * `assignSidecarsToWorkspaces` already documents: "symlinks and worktree
 * checkouts make the same file reachable via more than one path", so
 * ownership must be decided on the real location, not whichever of several
 * equivalent strings happened to be passed in. A file that vanished between
 * being found and being resolved (or a path that was never real to begin
 * with) falls back to the raw string rather than throwing — this function
 * must never throw for a bad or missing path, only return `null`.
 *
 * Unlike `nestedUnderOf` (`cli/status.mjs`), this INCLUDES the workspace
 * itself as a candidate owner — `nestedUnderOf` answers "nearest ANCESTOR"
 * (`o.root !== ws.root`) because it is asking whether one known workspace
 * nests under another; this answers "nearest OWNER, self included" for an
 * arbitrary file path, which is what a caller wants when it does not already
 * know which workspace it started in. They are deliberately not the same
 * function — do not repoint `nestedUnderOf` at this one.
 *
 * @param {string} absPath
 * @param {Array<{root: string, name?: string}>} workspaces
 * @returns {{root: string, name?: string}|null}
 */
export function nearestOwner(absPath, workspaces) {
  if (!absPath || !Array.isArray(workspaces) || workspaces.length === 0) return null;

  let real;
  try {
    real = realpathSync(absPath);
  } catch {
    real = absPath; // vanished, or never existed — fall back to the raw path
  }

  const owners = workspaces.filter(
    (ws) => real === ws.root || real.startsWith(ws.root + path.sep),
  );
  if (owners.length === 0) return null;

  return owners.reduce((best, ws) => (ws.root.length > best.root.length ? ws : best));
}

/**
 * Walk searchRoots looking for dirs with `.propagates.yml`.
 * @param {string[]} searchRoots
 * @param {number} maxDepth - depth below each root to search
 * @returns {Array<{name,root,ledgerJsonl,ledgerMd,scanDirs}>}
 */
export function discoverWorkspacesSync(searchRoots, maxDepth = DEFAULT_MAX_DEPTH) {
  const found = [];
  const seen = new Set();
  const suspiciousMarkers = [];
  let markersSeen = 0;

  const walked = new Set();

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    // Cycle guard, keyed on the RESOLVED path: a -> b -> a via symlinks would
    // otherwise be walked twice (and unboundedly, if maxDepth were ever raised).
    // Only the traversal can know this; listDirs sees one directory at a time.
    let real;
    try { real = realpathSync(dir); } catch { real = dir; }
    if (walked.has(real)) return;
    walked.add(real);
    // If this dir has a marker, count it. It's only a workspace when the
    // marker explicitly opts in with `workspace: true`. Either way, we
    // ALWAYS keep descending — a marker is an edge declaration by default,
    // not a ledger boundary, and nested workspaces are real (e.g.
    // astro-practice/astro-practice-mb under astro-practice).
    const markerPath = path.join(dir, MARKER);
    if (existsSync(markerPath)) {
      try {
        const stat = statSync(markerPath);
        if (stat.isFile()) {
          markersSeen += 1;
          const { isWorkspace, suspicious } = classifyMarker(markerPath);
          if (suspicious) suspiciousMarkers.push(suspicious);
          if (isWorkspace && !seen.has(dir)) {
            seen.add(dir);
            try {
              found.push(makeWorkspaceRecord(dir));
            } catch (err) {
              suspiciousMarkers.push({
                path: markerPath,
                reason: `workspace record construction threw: ${err.message}`,
              });
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
    // Descend regardless of marker status.
    if (depth === maxDepth) return;
    for (const sub of listDirs(dir)) {
      walk(sub, depth + 1);
    }
  }

  try {
    for (const root of searchRoots) {
      if (existsSync(root)) walk(root, 0);
    }
  } catch {
    /* discovery must never throw */
  }

  const degraded = markersSeen > 0 && found.length === 0;
  return { workspaces: found, markersSeen, degraded, suspiciousMarkers };
}

// ─── moved from cli.mjs 2026-08-25 (#31 T2) — see the git log for why ───

/**
 * Sweep for `.propagates.yml` markers to `maxDepth`, deeper than discovery's
 * default (2), so a workspace marker discovery silently dropped is caught.
 * Skips dot-directories (e.g. `.claude/worktrees/`) at every level.
 */
export async function sweepMarkers(roots, maxDepth) {
  const found = [];
  async function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === ".propagates.yml")) {
      found.push(path.join(dir, ".propagates.yml"));
    }
    if (depth === maxDepth) return;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith(".")) continue; // skip dot-directories (worktree copies etc.)
      if (e.name === "node_modules") continue;
      await walk(path.join(dir, e.name), depth + 1);
    }
  }
  for (const root of roots) {
    if (existsSync(root)) await walk(root, 0);
  }
  return found;
}


// lib/core/discovery.mjs -> propagate/ (two levels up). Same depth as
// lib/report/rollup.mjs, where this lived until 2026-09-23, so the "../.."
// is unchanged by the move — checked rather than assumed, because G60 is a
// relative specifier that moved between directories and resolved silently wrong.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(HERE, "../..");

/** realpath, never throwing: a directory can vanish between discovery and use. */
function resolveOwnerRoot(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * The census BOTH `rollup` and `doctor` answer conformance from.
 *
 * MOVED HERE 2026-09-23 (N87 slice 1). It was private to `rollup.mjs` while
 * `doctor` used `WORKSPACES` from `lib/core/config.mjs` instead, and the two
 * disagreed: `WORKSPACES` is MARKER-based, and a marker is something a
 * workspace only carries once it has ADOPTED the v3 layout. So the check for
 * "did you adopt the layout" was gated on having adopted it — a workspace that
 * never began was not reported as failing, it was not reported at all.
 * Measured that day: 20 marker-based entries, containing neither `propagate`
 * nor `Motion-Graphics`, which are exactly the two `rollup` calls
 * NON-CONFORMANT.
 *
 * The predicate here is VERSION CONTROL, not a marker: every depth-1 directory
 * under a search root carrying a `.git`. That is the honest answer to "is this
 * a distinct, attributable thing", and it cannot be gated on the property being
 * measured.
 *
 * Self-inclusion is unconditional and deliberate — `rule:enforcement-watches-itself`
 * in mechanical form, not dependent on the depth-1 scan happening to reach this
 * directory.
 *
 * @param {string[]} roots search roots
 * @param {Array<{root: string, name?: string}>} discoveredWorkspaces marker-based set, never dropped
 * @returns {Array<{root: string, name: string}>} superset of the input
 */
/**
 * The GitHub owner in a repo's `origin`, or null when there is no remote, it is
 * unreadable, or it is not a recognised host form.
 *
 * String-only and subprocess-free on purpose: this file is dependency-light
 * because `config.mjs` calls into it at module load (see `classifyMarker`), and a
 * census must not spawn one `git config` per repo.
 */
function originOwner(repoRoot) {
  try {
    const cfg = readFileSync(path.join(repoRoot, ".git", "config"), "utf8");
    const m = /url\s*=\s*(\S+)/.exec(cfg);
    if (!m) return null;
    const g = /github\.com[:/]+([^/]+)\//.exec(m[1]);
    return g ? g[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

export function ownerCandidates(roots, discoveredWorkspaces) {
  const byRoot = new Map();
  const add = (w) => {
    const real = resolveOwnerRoot(w.root);
    if (!byRoot.has(real)) byRoot.set(real, { ...w, root: real });
  };

  for (const w of discoveredWorkspaces) add(w);

  // WHOSE TREE IS THIS? Derived from the first search root that has an origin —
  // the hub — so "ours" comes from the install rather than a hardcoded name. When
  // it cannot be determined, the ownership filter below is skipped entirely: a
  // census that shrinks because it could not read a git config is worse than one
  // that includes a stranger's repo.
  const ours = (() => {
    for (const r of roots) {
      const o = originOwner(resolveOwnerRoot(r));
      if (o) return o;
    }
    return null;
  })();

  for (const root of roots) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const full = path.join(root, e.name);
      if (!existsSync(path.join(full, ".git"))) continue;
      // A THIRD PARTY'S REPO IS NOT A CANDIDATE. A different kind of exclusion
      // from the one the note above forbids: not "has it adopted the layout"
      // (which must never gate this census) but "is it ours to migrate at all".
      //
      // Measured 2026-09-28: doctor reported `2 not begun — Motion-Graphics,
      // firstmate`, thereby advising that propagate's layout be adopted inside
      // `github.com/kunchenguid/firstmate` — someone else's repository, 597
      // commits, cloned into this tree. Motion-Graphics is ours and stays in the
      // population, correctly; firstmate never belonged in it.
      //
      // DERIVED rather than an exemption list: a list must be remembered for every
      // future third-party clone, and the ones nobody remembers read as gaps (G70).
      // A repo with NO remote is INCLUDED — unknown ownership must not silently
      // shrink the census, which is the failure this census exists to prevent.
      if (ours !== null) {
        const owner = originOwner(full);
        if (owner !== null && owner !== ours) continue;
      }
      add({ root: full, name: e.name });
    }
  }

  // SELF-INCLUSION, and why it is CONTAINMENT-based rather than unconditional.
  // rule:enforcement-watches-itself requires propagate to appear in its own
  // census — but "unconditional" (how this read while it was private to
  // rollup.mjs) drags the developer's real repo into any caller whose roots are
  // a fixture tmpdir. Measured 2026-09-23: wiring doctor to this census with
  // unconditional self-inclusion turned 5 hermetic doctor tests red, because a
  // fixture workspace's population suddenly contained this non-conformant repo.
  //
  // Containment is not the depth-dependence rollup warned against: propagate is
  // included whenever it lies anywhere beneath a search root, at any depth. It
  // is excluded only when the caller is looking somewhere else entirely, which
  // is exactly when including it would be wrong.
  const selfReal = resolveOwnerRoot(MODULE_ROOT);
  const within = roots.some((r) => {
    const rr = resolveOwnerRoot(r);
    return selfReal === rr || selfReal.startsWith(rr.endsWith(path.sep) ? rr : rr + path.sep);
  });
  if (within) add({ root: MODULE_ROOT, name: path.basename(MODULE_ROOT) });

  return [...byRoot.values()];
}

/**
 * Turn a workspace ARGUMENT — a name, or a root path — into a workspace record.
 *
 * ISSUES N55's blocking defect. `migrate-refs <workspace>` passed its argument
 * straight to `refsDir(workspaceRoot)`, which joins `propagation/refs` onto it.
 * So a bare NAME — the form its usage string documents, and the form `doctor`
 * told people to type — resolved against the working directory, found nothing,
 * and exited 0 reporting `0 projects`. Under `--apply` it would have created a
 * stray `./<name>/propagation/refs/` tree and left the real registry untouched.
 *
 * `cli/manifest.mjs` had already solved this correctly, the same three
 * ways. This is that logic moved rather than copied: two forks of one traversal
 * is a defect this repo has already paid for inside `lib/report/backlog.mjs`.
 *
 * THE REFUSAL IS THE POINT, as much as the match. "no workspace named X" and
 * "discovery found no workspaces at all" are different facts — one is a typo,
 * the other is a broken install — and a caller handed an empty result cannot
 * tell them apart (`rule:discernment-checks` §2).
 *
 * @param {string} target a workspace name, or an absolute root path
 * @param {Array<{name: string, root: string}>} workspaces typically `WORKSPACES`
 * @returns {{ok: true, workspace: {name: string, root: string}}
 *          |{ok: false, reason: string}}
 */
export function resolveWorkspace(target, workspaces = []) {
  if (typeof target !== "string" || target.trim() === "") {
    return { ok: false, reason: "a workspace is required — pass its name or its root path" };
  }
  const t = target.trim();
  const ws = workspaces.find(
    (w) => w.name === t || w.root === t || w.root.endsWith(`/${t}`),
  );
  if (ws) return { ok: true, workspace: ws };

  // AN EXPLICIT PATH THAT EXISTS IS TAKEN AT FACE VALUE, and the distinction
  // from a name is deliberate. "the-consultancy" means *the workspace called the-consultancy* —
  // if there is no such workspace that is a typo, and guessing would resurrect
  // the very defect this function fixes. "/tmp/fixture-xyz" means *this
  // directory*, and the caller does not need discovery to have heard of it:
  // that is how every test fixture and every one-off tree is addressed.
  //
  // Caught by breaking two existing tests in tests/unit/refs-migrate.test.mjs,
  // which pass a temp-fixture root that discovery has never seen.
  if ((path.isAbsolute(t) || t.includes(path.sep)) && existsSync(t)) {
    return { ok: true, workspace: { name: path.basename(t), root: t } };
  }

  return {
    ok: false,
    reason: workspaces.length
      ? `no workspace named ${JSON.stringify(t)} — ${workspaces.length} known: ` +
        workspaces.map((w) => w.name).join(", ")
      : `no workspace named ${JSON.stringify(t)}, and discovery found no workspaces at all ` +
        "— check `searchRoots`/`hubRoot` in the resolved config before reading this as a typo",
  };
}
