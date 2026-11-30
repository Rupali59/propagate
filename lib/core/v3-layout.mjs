/**
 * v3-layout.mjs — what a conforming `propagation/` folder contains, and which
 * parts of it a given workspace is missing.
 *
 * The canonical statement of the layout is `docs/REFERENCE.md` §"Propagation
 * layout". This module is that section made executable; it must not restate a
 * path anywhere else, and the section must not describe a tree this file does
 * not check. They are declared as a coupling in `.propagates.yml`.
 *
 * WHY THIS EXISTS AT ALL. Measured 2026-08-22 across seven workspaces: two
 * carried `propagation/state/`, one carried a branch registry, two carried a
 * forked `scripts/hygiene/` stack (5 of 8 shared libs diverged), and four
 * carried nothing but a ledger. Every divergence was individually reasonable.
 * Together they meant no check could be written once — which is the whole
 * argument for a standard, and the reason this predicate is the ratchet for
 * every later phase of docs/plans/2026-08-22-v3-one-propagation-standard.md.
 *
 * THE PREDICATE MUST BE ABLE TO FAIL, AND MUST BE SEEN TO. On the day it was
 * written it was expected to fail on six of seven workspaces. A conformance
 * check that is green before the conforming work has happened is not checking
 * anything (rule:discernment-checks §1), so `tests/unit/v3-layout.test.mjs`
 * asserts the negative cases first and `doctor` prints WHICH items are absent
 * rather than a bare verdict (§2 — absence must be attributable).
 *
 *     <workspace>/propagation/
 *       README.md              generated
 *       INDEX.md               derived
 *       refs/snapshot.json     derived, schema_version'd
 *       refs/lifecycle.jsonl   append-only
 *       state/<project>/       STATE.md  DECISIONS.md  .sidecar.yml
 *       archive/               frozen v1 rows        <- NOT required; see below
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * The items a conforming workspace must have.
 *
 * `archive/` is deliberately NOT here. It only exists once a workspace HAD a v1
 * ledger to freeze (Phase D), and two workspaces — Motherboard and Obsidian —
 * have zero v1 rows and will never grow one. Requiring it would make those two
 * permanently non-conforming for the absence of an artifact they should not
 * have, which is the "check that fails every fresh install forever" shape
 * doctor's own retired-watcher probe was rewritten to avoid.
 *
 * The ledger itself is likewise absent: `doctor` already has dedicated checks
 * for ledger existence and for more-than-one-live-ledger, and duplicating them
 * here would report one fact as two failures (GOTCHAS G20).
 */
export const V3_REQUIRED = Object.freeze([
  "README.md",
  "INDEX.md",
  "refs/snapshot.json",
  "refs/lifecycle.jsonl",
  "state/",
]);

/**
 * True when `dir` holds at least one project directory THAT CONTAINS SOMETHING.
 *
 * ISSUES N82 (S1), and the rename is the fix rather than decoration: this was
 * `hasProjectDir`, documented as "exists and holds at least one subdirectory",
 * and an EMPTY subdirectory satisfied it. The name described what it checked;
 * what it checked was the bug.
 *
 * Measured on the real tree 2026-09-26: `voice-ai` and `social-app` each hold all
 * four other required items plus a 0-entry `state/workspace/`, and both were
 * reported CONFORMING — a workspace whose entire state tree is hollow, graded
 * as fully migrated. N82 predicted exactly these two would flip, and that "is
 * the check starting to work, not a regression".
 *
 * An unreadable project directory counts as empty rather than throwing: this
 * function's job is to report, and a reader that crashes on a permission error
 * tells you less than one that says the directory yielded nothing.
 */
function hasPopulatedProjectDir(dir) {
  try {
    return readdirSync(dir).some((e) => {
      const child = path.join(dir, e);
      try {
        if (!statSync(child).isDirectory()) return false;
        return readdirSync(child).length > 0;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** True when `dir` holds at least one project directory, populated or not. */
function hasAnyProjectDir(dir) {
  try {
    return readdirSync(dir).some((e) => {
      try {
        return statSync(path.join(dir, e)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * True when `rel` (an item under `propagation/`, e.g. `refs/snapshot.json`) is covered by the
 * workspace's own `.gitignore` — i.e. it is machine-local DERIVED state that a fresh clone is
 * expected not to have.
 *
 * Added 2026-10-19 (propagate #12): the public propagate repo stopped tracking
 * `propagation/refs/{snapshot.json,lifecycle.jsonl}` because they enumerate every branch of every
 * workspace on the machine that produced them. A fresh clone therefore has neither, and without
 * this the layout check would report that clone as half-migrated for the absence of a file it
 * was never going to have. The declaration is the evidence: a file the repo's own `.gitignore`
 * names is one the repo says is regenerated, so absence reads "regenerated on first run" and not
 * "missing". A file that is absent and NOT ignored is still missing — the carve-out cannot swallow
 * a real gap (tests/unit/v3-layout.test.mjs asserts both).
 *
 * A literal-line match only (`propagation/refs/snapshot.json`, `propagation/refs/`, with or
 * without a leading slash or a trailing `*`), not a gitignore engine: this runs once per missing
 * item per workspace, and "I could not tell" must fall to missing, never to regenerated.
 */
function gitignoredByWorkspace(workspaceRoot, rel) {
  let text;
  try {
    text = readFileSync(path.join(workspaceRoot, ".gitignore"), "utf8");
  } catch {
    return false;
  }
  const target = `propagation/${rel}`;
  const dirs = [];
  for (let d = path.posix.dirname(target); d && d !== "."; d = path.posix.dirname(d)) dirs.push(d);
  const covers = new Set([target, ...dirs, ...dirs.map((d) => `${d}/*`), ...dirs.map((d) => `${d}/`)]);
  return text.split(/\r?\n/).some((raw) => {
    const line = raw.trim().replace(/^\//, "");
    return line !== "" && !line.startsWith("#") && !line.startsWith("!") && covers.has(line);
  });
}

/**
 * Which v3 items `workspaceRoot` is missing.
 *
 * `state/` is satisfied only by a real project directory inside it, never by
 * the bare folder: an empty `state/` is scaffolding that ran, not state that
 * exists, and treating the two as the same is how a migration reports itself
 * complete halfway through.
 *
 * Never throws — a workspace with no `propagation/` at all reports every item
 * missing, which is the correct and attributable answer rather than an error
 * that stops `doctor` from reporting on the other six workspaces.
 *
 * @param {string} workspaceRoot
 * @returns {{conforms: boolean, missing: string[], empty: string[], regenerated: string[], root: string}}
 */
export function conformance(workspaceRoot) {
  const prop = path.join(workspaceRoot, "propagation");
  const missing = [];
  // N82's root was that the census had NO VOCABULARY FOR ABSENCE — three
  // different silences rendered identically. "the path is not there" and "the
  // path is there and hollow" are different facts, and merging them recreates
  // the issue one level in: a reader told `state/` is MISSING goes to create
  // what already exists. So `empty` is its own list, never folded into
  // `missing`, and `conforms` requires both to be clear.
  const empty = [];
  const regenerated = [];
  for (const item of V3_REQUIRED) {
    const target = path.join(prop, item);
    if (item === "state/") {
      if (hasPopulatedProjectDir(target)) continue;
      // Present with project dirs, all hollow -> empty. No project dirs at
      // all -> missing. The distinction is the point.
      (hasAnyProjectDir(target) ? empty : missing).push(item);
      continue;
    }
    if (!existsSync(target)) {
      // Derived machine-local state the repo itself gitignores: absent on a fresh clone BY DESIGN.
      // Its own list, never folded into `missing`, so the output can say "regenerated on first
      // run" and a reader is not sent to create a file the tool will write.
      if (item.startsWith("refs/") && gitignoredByWorkspace(workspaceRoot, item)) {
        regenerated.push(item);
        continue;
      }
      missing.push(item);
    }
  }
  return { conforms: missing.length === 0 && empty.length === 0, missing, empty, regenerated, root: workspaceRoot };
}

/**
 * True when a workspace holds at least one v3-only item — i.e. someone has
 * begun migrating it.
 *
 * THIS GATE IS WHY THE CHECK CAN BE A `check()` AT ALL. Requiring the full tree
 * of every workspace unconditionally makes `doctor` fail for every workspace
 * and every fresh install until the migration finishes, which is the shape
 * doctor's retired-watcher probe was rewritten to avoid: "a check() here fails
 * every fresh install forever for the absence of a dead component's artifact."
 * `tests/cli/stranger-install.test.mjs` asserts a fresh machine reaches
 * doctor-clean, and it caught this within one run.
 *
 * Same structure as the monitor liveness probe (cli.mjs): gate on evidence that
 * the thing was turned ON, then hold it to the standard. Not started is
 * informational; STARTED AND INCOMPLETE is a failure, because a half-migrated
 * workspace is the state that silently loses data.
 *
 * @param {string} workspaceRoot
 * @returns {boolean}
 */
export function hasStartedV3(workspaceRoot) {
  return conformance(workspaceRoot).missing.length < V3_REQUIRED.length;
}

/**
 * Conformance across many workspaces, for `doctor`'s single check line.
 *
 * One check label, not one per workspace: `tests/cli/doctor-check-coverage.test.mjs`
 * parses literal `check("...")` strings out of cli.mjs, so a label templated
 * with a workspace name would be invisible to the coverage ratchet on every
 * machine — the check would exist and nothing would enforce that it can fail.
 *
 * @param {Array<{root: string, name: string}>} workspaces
 * @returns {{conforming: number, total: number, offenders: Array<{name: string, missing: string[]}>}}
 */
export function conformanceReport(workspaces) {
  const offenders = [];
  const notStarted = [];
  // N82: a workspace that LACKS nothing and yet does not conform is a real,
  // distinct state — every required path present, its state tree hollow. Put
  // into `offenders` it renders as "X lacks " with nothing after "lacks",
  // which is the issue's own failure arriving one level in: a silence wearing
  // the wrong word. Measured before this bucket existed: `voice-ai[missing ]`.
  const hollow = [];
  for (const ws of workspaces) {
    const r = conformance(ws.root);
    if (r.conforms) continue;
    const row = { name: ws.name, missing: r.missing, empty: r.empty };
    // STARTED = holds at least one v3-only item. See `hasStartedV3`.
    if (r.missing.length === V3_REQUIRED.length) notStarted.push(row);
    else if (r.missing.length === 0) hollow.push(row);
    else offenders.push(row);
  }
  return {
    conforming: workspaces.length - offenders.length - notStarted.length - hollow.length,
    total: workspaces.length,
    offenders,
    notStarted,
    hollow,
  };
}


/** The label doctor uses for the never-begun verdict. Exported so the check and
 *  its tests cannot drift apart by a typo. */
export const MIGRATION_BEGUN_LABEL = "v3 migration begun in every workspace";

/**
 * Turn a `conformanceReport` into the never-begun verdict.
 *
 * PURE, AND EXTRACTED ON PURPOSE (2026-09-24). This decision was three inline
 * branches inside `lib/report/doctor/discovery.mjs`, which meant the only way to
 * test it was to build a multi-workspace fixture and run the whole section. The
 * repo's own coverage audit then reported the check as having no failing-case
 * test, correctly.
 *
 * THE RULE, decided by Rupali 2026-09-24 (PR-001): a workspace that never began
 * the migration FAILS the gate. It used to be `info` only, so three never-begun
 * workspaces produced one neutral line between them.
 *
 * THE CARVE-OUT IS LOAD-BEARING. `tests/cli/doctor.test.mjs`'s negative control
 * records that requiring the full v3 tree UNCONDITIONALLY "makes every fresh
 * install fail by definition until the migration completes", and
 * `tests/cli/stranger-install.test.mjs` asserts a stranger reaches doctor-clean —
 * an invariant whose `|| true` escape was deliberately removed. So the predicate
 * is adoption ASYMMETRY, not absence:
 *
 *   some conform, some never began  ->  fail. A gap someone chose not to close.
 *   nothing has begun anywhere      ->  info. A starting point; nothing was
 *                                        promised, and failing it fails someone
 *                                        for work they have just started.
 *
 * @param {{conforming: number, total: number, offenders: Array<{name: string}>, notStarted: Array<{name: string}>}} rep
 * @returns {{kind: "pass"|"fail"|"info"|"none", label: string, detail: string}}
 */
export function migrationVerdict(rep) {
  const label = MIGRATION_BEGUN_LABEL;
  if (!rep || rep.total === 0) {
    // Nothing to say. The empty-census case is reported by its own
    // `inconclusive` entry; a second voice here would double-count it.
    return { kind: "none", label, detail: "" };
  }
  if (rep.notStarted.length === 0) {
    return { kind: "pass", label, detail: `${rep.total}/${rep.total} begun` };
  }
  const names = rep.notStarted.map((o) => o.name).join(", ");
  const counts = `${rep.conforming}/${rep.total} conform; ${rep.notStarted.length} not begun — ${names}`;
  if (rep.notStarted.length === rep.total) {
    return {
      kind: "info",
      label: "v3 migration",
      detail: `${counts}. Nothing has begun anywhere — a starting point, not a gap.`,
    };
  }
  return {
    kind: "fail",
    label,
    detail: `${counts}. Others in this tree have adopted the layout, so this is a gap rather than a starting point.`,
  };
}
