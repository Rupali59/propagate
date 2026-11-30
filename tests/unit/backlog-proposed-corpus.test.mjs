/**
 * R4 (plan "i-saw-it-what-starry-sparkle", CRITICAL) — the regression contract
 * for the reader's third state, `proposed`, added to
 * lib/report/backlog.mjs's `parseTodoLikeFile` for R1.
 *
 * Behaviour to preserve, verbatim from the plan's Accepted scope: "one test
 * parses every discovered register file with the old and new classifier, and
 * asserts that each file containing no proposed heading yields an identical
 * {open, closed, items} -- same format election, same ids, same closed
 * flags. Files that DO contain the heading are the intentional change and are
 * asserted separately."
 *
 * WHY THIS RUNS AGAINST THE REAL TREE, not a fixture matrix: D5 (a hermetic
 * fixture per known TODOS.md convention) was the plan's own first answer, and
 * was REVERSED at D6 in favour of this corpus snapshot -- a hand-written
 * fixture list is exactly the kind of curated population G70 was filed about
 * the same day ("a palette guard whose population is a curated list proves
 * nothing about the tokens outside it"). 14 modules import backlog.mjs,
 * across 107 register files (69 STATE.md + 33 TODOS.md + 5 ISSUES.md,
 * measured 2026-09-25) -- the corpus this change puts at risk is the real
 * one, so the proof has to be too.
 *
 * G56: never a bare `node --test` -- it writes the PRODUCTION event ledger.
 * Run scoped:
 *   PROPAGATE_STATE_DIR="${TMPDIR:-/tmp}/propagate-test-state" \
 *     node --test tests/unit/backlog-proposed-corpus.test.mjs
 *
 * THE TRAP THIS FILE MUST NOT FALL INTO (named directly in the task brief):
 * `discoverBacklogFiles()`'s default `searchRoots` comes from
 * `lib/core/config.mjs`'s `SEARCH_ROOTS`, which is resolved from
 * `$PROPAGATE_STATE_DIR/config.yml` (or `~/.propagate/config.yml`) AT MODULE
 * LOAD TIME. Run this file under the stable scoped state dir above -- which
 * has no config.yml -- and that default silently resolves to `hubRoot: null`
 * -> `SEARCH_ROOTS: []`, so `discoverBacklogFiles()` with no arguments walks
 * ZERO roots and finds ZERO files. That is not "the corpus shrank to zero",
 * it is "this test looked nowhere" -- G2/rule:discernment-checks §6, absence
 * must be attributable, never silently reported as a result.
 *
 * So HUB_ROOT below is derived from this file's OWN location (propagate is
 * always a direct child of the hub, on every machine that has this repo
 * checked out) rather than from config.mjs's env/config.yml-dependent
 * resolution, and is passed EXPLICITLY to `discoverBacklogFiles({
 * searchRoots })` -- bypassing the broken default rather than depending on
 * it. Measured against `~/.propagate/config.yml`'s own declared
 * `searchRoots` (hub + the nested `Rupali/Experiments` root, ordered for a
 * DIFFERENT walk's cycle-guard reasons -- see that file's comment): a
 * hub-only walk finds the identical file set, because `discoverBacklogFiles`
 * has no shared "walked" set the way `discoverWorkspacesSync` does, and
 * `Rupali/Experiments` sits well inside MAX_WALK_DEPTH from the hub root.
 * Verified directly (both palm-instrument/TODOS.md and obsidian-vk-publish/
 * TODOS.md -- the two sharpest fixtures in the corpus -- are present in the
 * hub-only walk).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { hubAbsentReason, hubStateDir } from "../../lib/core/hub-state.mjs";
import { discoverBacklogFiles, parseTodoLikeFile as parseTodoLikeFileNew } from "../../lib/report/backlog.mjs";

/**
 * Registers that legitimately carry a proposed/staging heading. Empty today:
 * nothing in this tree uses the convention yet. Adding one here is a deliberate
 * act by someone who checked; a file appearing WITHOUT being added means the
 * regex widened, not that a register adopted the convention.
 */
/**
 * Registers with one or more entries CURRENTLY STAGED.
 *
 * Named for what the assertion actually measures, which is not what the first
 * version of this list assumed. The branch below keys on `after.proposed` -- a
 * COUNT -- so a register that has adopted the convention but has nothing staged
 * yet reports `proposed: 0`, takes the no-heading branch, and is required to
 * parse identically old vs new. It does, so it counts as `unchanged`.
 *
 * That matters because it was measured wrongly first. `claude-usage-widget`
 * gained a register on 2026-09-25 carrying `## From Reminders (unreviewed)`, and
 * it was added here after R4 reported it -- but R4 was reading the file while a
 * test-fixture line was still sitting in its staging section. Once that line was
 * removed the section was empty, `proposed` went back to 0, and the expectation
 * was wrong in the other direction.
 *
 * So: adopting the heading does NOT belong here. Having something staged does,
 * and since staged entries are triaged out by hand this list should normally be
 * empty. Paths are hub-relative; resolved against HUB_ROOT below.
 */
const EXPECTED_PROPOSED_FILES = [];

const HERE = fileURLToPath(import.meta.url);
// tests/unit/<this file> -> tests/unit -> tests -> propagate (repo root) -> hub.
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const HUB_ROOT = path.resolve(REPO_ROOT, "..");
// This test measures the LIVE register corpus of the hub that surrounds the checkout. A clone
// with no hub beside it has no corpus (propagate's own registers moved into the private hub on
// 2026-10-19, propagate #12), and a floor of "more than 10 registers" would then fail for a
// reason that is not a regression. It SKIPS with the reason stated, never passes silently
// (rule:workspace-docs-layout, rule:discernment-checks §2).
const NO_HUB = hubStateDir(REPO_ROOT) === null ? hubAbsentReason("propagation/state/propagate/") : false;

/**
 * The classifier as it existed at HEAD, before this change -- "the old
 * classifier" the plan asks for. `git show HEAD:lib/report/backlog.mjs`
 * rather than a hand-copied snapshot, so this test compares against what
 * actually shipped last, not against a paraphrase of it that could itself
 * drift from HEAD.
 *
 * Its three relative imports (`../core/config.mjs`, `./handovers.mjs`,
 * `../migrate/workspace.mjs`) are resolved to absolute `file://` specifiers
 * before the source is written to a scratch file and imported -- so the
 * scratch file can live anywhere (never inside lib/report/, which stays
 * exclusively the new file) and still resolve correctly. This is the
 * documented precedent's technique (config.mjs's export-split proof),
 * generalised to imports with import rewriting rather than a same-directory
 * copy.
 */
function loadOldClassifier() {
  const source = execFileSync("git", ["show", "HEAD:lib/report/backlog.mjs"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });

  // DERIVED, not a curated list of three: HEAD's backlog.mjs gained `../tasks/tracker-cache.mjs`
  // in 0.15.40 and the old list of three specifiers left it unresolved, so this loader threw
  // ERR_MODULE_NOT_FOUND and both R4 tests were red on a clean HEAD (rule:derive-dont-curate:
  // an inclusion list you must remember to extend fails silently). Every relative specifier is
  // resolved against lib/report/, where the file lives, and the floor below fails loudly if the
  // scan found nothing to rewrite.
  let rewrittenCount = 0;
  const rewritten = source.replace(/(\bfrom\s+|\bimport\s*\(\s*)"(\.{1,2}\/[^"]+)"/g, (_m, lead, spec) => {
    rewrittenCount += 1;
    return lead + JSON.stringify(pathToFileURL(path.resolve(REPO_ROOT, "lib", "report", spec)).href);
  });
  assert.ok(
    rewrittenCount >= 3,
    `rewrote only ${rewrittenCount} relative import(s) in HEAD's backlog.mjs -- the scan has gone blind, it has not found nothing`,
  );
  // Guard against the rewrite silently not landing (rule:discernment-checks §1).
  assert.ok(!/\bfrom\s+"\.{1,2}\//.test(rewritten), "a relative import specifier survived the rewrite");

  const dir = mkdtempSync(path.join(tmpdir(), "backlog-old-classifier-"));
  const scratchFile = path.join(dir, "backlog-old.mjs");
  writeFileSync(scratchFile, rewritten, "utf8");
  return { scratchFile, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * R1 (2026-10-17): the classifier now closes an item whose heading or first
 * body line carries the bold marker `**MOVED**` (HEAD's did not), so a register
 * that holds `### X-1 · **MOVED** → #12` stubs legitimately flips those items
 * open -> closed between HEAD and the working tree.
 *
 * This predicate admits EXACTLY that and nothing wider: same format, every item
 * HEAD counted open that the new parse no longer does carries `**MOVED**` in its
 * heading text or its first non-empty body line, nothing else changed (no item
 * appeared, open fell by exactly the flipped count, closed rose by the same).
 * Any other open -> closed flip is still a regression: that is the silent
 * reclassification this whole test exists to catch.
 */
export function isMovedOnlyFlip(before, after, text) {
  if (before.format !== after.format) return false;
  const key = (i) => JSON.stringify([i.id ?? null, i.line ?? null, i.text]);
  const afterKeys = new Set(after.items.map(key));
  const flipped = before.items.filter((i) => !afterKeys.has(key(i)));
  if (flipped.length === 0) return false;
  const beforeKeys = new Set(before.items.map(key));
  if (after.items.some((i) => !beforeKeys.has(key(i)))) return false; // something appeared or changed
  if (before.open - after.open !== flipped.length || after.closed - before.closed !== flipped.length) return false;
  const lines = String(text).split("\n");
  return flipped.every((i) => {
    if (/\*\*MOVED\*\*/.test(i.text ?? "")) return true;
    const body = lines.slice(i.line ?? 0, (i.line ?? 0) + 3).filter((l) => !/^#{1,6}\s/.test(l)).find((l) => l.trim()) ?? "";
    return /\*\*MOVED\*\*/.test(body);
  });
}

test("R4 corpus regression: every discovered TODOS.md/ISSUES.md with no proposed heading parses identically old vs new", { tags: ["integration"], skip: NO_HUB }, async () => {
  const { scratchFile, cleanup } = loadOldClassifier();
  let parseTodoLikeFileOld;
  try {
    const oldModule = await import(pathToFileURL(scratchFile).href);
    parseTodoLikeFileOld = oldModule.parseTodoLikeFile;
    assert.equal(typeof parseTodoLikeFileOld, "function", "HEAD's backlog.mjs must still export parseTodoLikeFile");
  } finally {
    cleanup();
  }

  // Discovery itself is UNCHANGED by this plan item -- reused as-is, from the
  // NEW module, with explicit searchRoots per the trap documented at the top
  // of this file. Both classifiers below run against the identical file list
  // and identical file contents (read once, per file).
  const discovery = discoverBacklogFiles({ searchRoots: [HUB_ROOT] });
  const registerFiles = [...discovery.todosMd, ...discovery.issuesMd];
  const population = {
    stateMd: discovery.stateMd.length,
    todosMd: discovery.todosMd.length,
    issuesMd: discovery.issuesMd.length,
    registerFilesChecked: registerFiles.length,
  };

  // The population sanity floor. This is what stands between "the corpus is
  // small today" (a real, reportable fact) and "this test discovered zero
  // roots" (an instrument failure masquerading as one) -- see the trap note
  // above. 10 is well under the ~38 TODOS.md+ISSUES.md measured 2026-09-25;
  // it exists to catch total discovery failure, not to pin an exact count
  // the real tree will keep moving under.
  assert.ok(
    registerFiles.length > 10,
    `Discovered only ${registerFiles.length} TODOS.md/ISSUES.md files under HUB_ROOT=${HUB_ROOT}. ` +
      `Expected roughly 38 (33 TODOS.md + 5 ISSUES.md, measured 2026-09-25; the number will drift ` +
      `day to day and that is fine -- but a number this low usually means discovery walked zero ` +
      `roots, not that the corpus shrank. Population discovered: ${JSON.stringify(population)}.`,
  );

  let unchanged = 0;
  const regressed = [];
  const recognised = [];
  const withHeading = [];
  const unreadable = [];

  for (const file of registerFiles) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      // A file discoverBacklogFiles() found but this loop cannot read (race,
      // permissions, deleted mid-run) is its own finding -- reported, not
      // silently dropped from the checked population.
      unreadable.push({ file, error: String(err.message || err) });
      continue;
    }

    const before = parseTodoLikeFileOld(text, file);
    const after = parseTodoLikeFileNew(text, file);

    if (!after.proposed) {
      // No proposed heading matched in this file -- R4's guarantee applies:
      // identical format election, same open/closed counts, same items
      // (same ids, same closed flags, same text).
      const beforeShape = { format: before.format, open: before.open, closed: before.closed, items: before.items };
      const afterShape = { format: after.format, open: after.open, closed: after.closed, items: after.items };
      const beforeJson = JSON.stringify(beforeShape);
      const afterJson = JSON.stringify(afterShape);
      if (beforeJson === afterJson) {
        unchanged++;
      } else if (before.format === "unrecognised" && after.format !== "unrecognised") {
        // A TRANSITION OUT OF `unrecognised` IS EXEMPT, and the exemption is
        // principled rather than a list of files.
        //
        // `unrecognised` makes NO claim — open/closed/proposed are all null by
        // design (G2: no claim is not a zero claim). So a change that recognises a
        // previously unrecognised file cannot have LOST information; there was
        // none to lose. What this loop exists to catch is a silent
        // RE-classification of a file that already parsed, where counts can move
        // under a reader without anyone choosing it.
        //
        // Added 2026-09-28 when `delegated` landed. Without it, this test cannot
        // be green in the same commit that teaches the classifier a new format —
        // HEAD's copy has no such branch, so every newly-recognised file reads as
        // a regression, and the only way to a green suite would be to commit the
        // classifier change and the test update separately. That is a real
        // limitation of comparing against HEAD, not a property of the change.
        recognised.push({ file, to: after.format });
      } else if (isMovedOnlyFlip(before, after, text)) {
        // See isMovedOnlyFlip: only `**MOVED**` stubs, nothing else, may flip.
        recognised.push({ file, to: after.format + " (moved stubs closed)" });
      } else if (
        after.format === "delegated" &&
        before.items.filter((i) => !i.closed).every((i) => /\*\*(MOVED|ACCEPTED)\*\*/.test(i.text))
      ) {
        // A PARSED register that moved its open work to a tracker. Exempt only
        // when NOTHING open is lost: every item HEAD counted as open must be a
        // `**MOVED** → #n` stub, so the work is counted at the tracker instead.
        // One non-work shape HEAD's parser also counts open is admitted, and only
        // it: `**ACCEPTED**` (the register's vocabulary: "the cost was taken
        // deliberately and will not be reverted"). The first run of this
        // exemption also caught the migration itself cutting N61 and N74 at a
        // `## ` line QUOTED inside a fence -- the orphaned tail read as open work.
        // Added 2026-10-12 with propagate's own ISSUES.md move -- and it did NOT
        // pass on first run: nine letter-keyed audit entries (C1..E3, D16) with no
        // disposition were open to HEAD's parser and would have vanished from
        // every count. One open item that is not MOVED and this is a regression.
        recognised.push({ file, to: after.format });
      } else {
        const field = ["format", "open", "closed", "items"].find(
          (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
        );
        regressed.push({ file, field, before: before[field], after: after[field] });
      }
    } else {
      // Files that DO contain the heading are the intentional change,
      // asserted separately below -- not part of the "no proposed heading"
      // regression guarantee.
      withHeading.push({ file, proposed: after.proposed, open: after.open, closed: after.closed, parsed: after.parsed });
    }
  }

  // Property 2 (plan): report the population examined, not a bare pass. A
  // green tick is indistinguishable from a walk that found nothing to look
  // at (rule:enforcement-watches-itself) unless it says what it looked at.
  console.log(
    `R4 corpus check: ${registerFiles.length} TODOS.md/ISSUES.md files examined under ${HUB_ROOT} ` +
      `(discovery also found ${population.stateMd} STATE.md, not covered by this contract). ` +
      `${unchanged} unchanged, ${withHeading.length} have entries STAGED (intentional change), ` +
      `${regressed.length} regressed, ${unreadable.length} unreadable mid-check.`,
  );
  if (withHeading.length > 0) {
    console.log(`Files with staged entries: ${withHeading.map((w) => w.file).join(", ")}`);
  }

  // Reporting `withHeading` is not enough, and this was measured rather than
  // assumed: broadening PROPOSED_SECTION_RE to /\b(active|now|todo)/i moved
  // SEVENTEEN real files into this bucket and the test still exited 0, because
  // files carrying the heading are excluded from the strict comparison above.
  // That is the R4 contract unable to catch the R1 risk it exists for -- an
  // over-broad regex silently reclassifying real open work is exactly the
  // failure, and it would have arrived as console output nobody reads.
  //
  // So: exactly the registers in EXPECTED_PROPOSED_FILES use the convention,
  // and that is the assertion. When one legitimately adopts it, this list is
  // edited on purpose by someone who looked. An allowlist you must edit to
  // exempt something is safe; a silent report is not (G70).
  //
  // The list is hub-relative and resolved here rather than stored absolute: a
  // test carrying `/Users/<someone>/...` passes on one laptop and fails on
  // every other one, which is a machine-specific assertion wearing a path.
  const expectedAbs = EXPECTED_PROPOSED_FILES.map((rel) => path.join(HUB_ROOT, rel)).sort();
  assert.deepEqual(
    withHeading.map((w) => w.file).sort(),
    expectedAbs,
    `the set of registers with STAGED entries changed.\n` +
      `  got:      ${JSON.stringify(withHeading.map((w) => w.file).sort())}\n` +
      `  expected: ${JSON.stringify(expectedAbs)}\n` +
      `  A register with staged-but-untriaged entries belongs here deliberately; ` +
      `normally the list is empty because staging is triaged by hand. Note this keys ` +
      `on the proposed COUNT, not on the heading's presence — adopting the heading ` +
      `alone does not appear here. If you did not expect this, PROPOSED_SECTION_RE ` +
      `is matching headings it should not.`,
  );
  if (recognised.length > 0) {
    // Named, not silent. An exemption nobody sees is indistinguishable from a
    // gap in the corpus loop's coverage.
    console.log(
      `${recognised.length} file(s) newly RECOGNISED by this change (exempt — unrecognised made no claim to lose): ` +
        recognised.map((r) => `${r.file.replace(/.*GitHub\//, "")} -> ${r.to}`).join(", "),
    );
  }
  if (unreadable.length > 0) {
    console.log(`Unreadable mid-check (excluded from the comparison, reported not dropped): ${JSON.stringify(unreadable)}`);
  }

  // Property 1 (plan): the failure message names the file AND the field that
  // moved, and says explicitly this may be an unrelated repo's change --
  // otherwise a corpus-coupled test becomes a flake people learn to ignore,
  // which is worse than no test.
  assert.equal(
    regressed.length,
    0,
    `${regressed.length} file(s) changed parse output with NO proposed heading present. ` +
      `This may mean the proposed-state change in lib/report/backlog.mjs regressed existing ` +
      `behaviour -- OR it may mean an unrelated register file in this tree (not this change) was ` +
      `edited between when this test's "old" baseline (HEAD) and "new" (working tree) were compared. ` +
      `Check the file(s) named below before assuming either cause. Details: ${JSON.stringify(regressed, null, 2)}`,
  );
});

test("R4 sharp case, DISCHARGED: both formerly-unparsed registers now parse, each for a stated reason", { tags: ["integration"], skip: NO_HUB }, async () => {
  // "The two files already fail to parse and must still fail identically" --
  // called out explicitly in the task brief because no hand-written fixture
  // would have included them. Asserted as its own test, not left to the
  // generic corpus loop above, so their disappearance from the tree (a
  // migration, a rename) is itself a loud failure rather than a silent drop
  // in what the corpus loop happens to cover.
  const { scratchFile, cleanup } = loadOldClassifier();
  let parseTodoLikeFileOld;
  try {
    const oldModule = await import(pathToFileURL(scratchFile).href);
    parseTodoLikeFileOld = oldModule.parseTodoLikeFile;
  } finally {
    cleanup();
  }

  const discovery = discoverBacklogFiles({ searchRoots: [HUB_ROOT] });
  // PATH UPDATED 2026-09-28, and the update is this test working as designed.
  // `migrate obsidian-vk-publish --apply` moved that register to the v3 location
  // and left a pointer stub at the old path. This test went red, loudly, naming
  // the file — exactly what its comment above said it existed to do, and the
  // only check in the suite that noticed the corpus had moved under it.
  //
  // FOLLOW THE CONTENT, not the path. The property is about a register that
  // parses as `unrecognised`; the stub left behind is a different artifact with a
  // different correct classification, so asserting against the old path would
  // quietly change what this test measures while still passing.
  const EXPECTED_FORMAT = {
    // palm-instrument moved id-keyed -> delegated 2026-10-18: the R2 pilot exported HR-001 to
    // Rupali59/palm-instrument#1 and rewrote the head (`tasks export --apply`, commit 36a3265 there).
    // Same story as obsidian-vk-publish below: the file changed shape deliberately, and the pin
    // follows the content. A regression to id-keyed or unrecognised still fails here.
    "Rupali/Experiments/palm-instrument/TODOS.md": "delegated",
    "astro-platform/obsidian-vk-publish/propagation/state/workspace/TODOS.md": "delegated",
  };
  const targets = Object.keys(EXPECTED_FORMAT);

  for (const rel of targets) {
    const file = discovery.todosMd.find((f) => f.endsWith(rel));
    assert.ok(
      file,
      `expected ${rel} to be discovered under ${HUB_ROOT} -- if it is genuinely gone (moved, ` +
        `migrated, deleted), this guard needs a replacement sharp case named in the same commit, ` +
        `not silent deletion of the assertion`,
    );
    const text = readFileSync(file, "utf8");
    const after = parseTodoLikeFileNew(text, file);

    // DISCHARGED 2026-09-28, and its own failure message called this outcome in
    // advance: "if this fails, the fixture itself changed shape and became
    // parseable, which is a different (fine) story than the one this test is
    // pinning." Both became parseable that day, for two different and deliberate
    // reasons, so the `unrecognised` assertion is retired rather than loosened —
    // and what replaces it pins the NEW classification so a regression in either
    // is still caught here.
    //
    //   palm-instrument/TODOS.md            its single item gained an ID (`HR-001`).
    //                                  It was the only file in the tree using a
    //                                  bare prose heading, which the reader has
    //                                  no branch for and should not grow one:
    //                                  treating every `##` as an item would count
    //                                  section headings as work. Then
    //                                  `delegated` from 2026-10-18 (R2 pilot).
    //   obsidian-vk-publish TODOS.md   now `delegated` — it declares its open
    //                                  work lives in GitHub issues. See
    //                                  backlog-delegated.test.mjs.
    //
    // The old-vs-new comparison is dropped for these two specifically: HEAD's
    // classifier has no `delegated` branch, so comparing across it would assert
    // that this change did nothing, which is the opposite of true. The generic
    // corpus loop above still runs that comparison over every OTHER register.
    assert.notEqual(
      after.format, "unrecognised",
      `${rel}: this file was made parseable deliberately; if it reads unrecognised again, either ` +
        `the file lost what made it parseable or the classifier lost a branch`,
    );
    assert.notEqual(after.open, null, `${rel}: a recognised register must make a claim about open`);
    assert.ok(
      EXPECTED_FORMAT[rel] === after.format,
      `${rel}: expected format ${EXPECTED_FORMAT[rel]}, got ${after.format}`,
    );
  }
});

/* -- isMovedOnlyFlip: the exemption is as narrow as claimed ------------------ */

test("isMovedOnlyFlip admits an open->closed flip only for **MOVED** items, via the real classifier", { tags: ["integration"] }, () => {
  // > 40 lines, or isPointerStubText reads any `moved` heading as a signpost file.
  const pad = Array.from({ length: 45 }, (_, n) => `\nSome real text about work item number ${n}.\n`).join("");
  const mk = (h1, body1) => `# TODOS\n\n### AB-001 · ${h1}\n\n${body1}\n\n### AB-002 · Beta thing\n\nstill open work.\n${pad}`;
  const moved = mk("Alpha **MOVED** → #12", "Details of the alpha work.");
  const plain = mk("Alpha", "Details of the alpha work.");
  const prose = mk("Alpha", "the file moved to another repo, details follow.");

  // HEAD's classifier would parse `moved` text as two OPEN items, with the
  // heading text intact. Simulate that from the new parse of the same text.
  const afterMoved = parseTodoLikeFileNew(moved, "TODOS.md");
  const plainParse = parseTodoLikeFileNew(plain, "TODOS.md");
  const headText = (t) => t.split("\n").find((l) => l.includes("AB-001")).replace(/^#+\s+/, "");
  const headOpen = { ...plainParse, items: plainParse.items.map((i) => (i.id === "AB-001" ? { ...i, text: headText(moved) } : i)) };
  // control: the classifier really closes the **MOVED** item and keeps AB-002.
  assert.deepEqual(plainParse.items.map((i) => i.id), ["AB-001", "AB-002"]);
  assert.deepEqual(afterMoved.items.map((i) => i.id), ["AB-002"]);
  assert.equal(isMovedOnlyFlip(headOpen, afterMoved, moved), true);

  // Same flip, marker absent from heading and body: still a regression.
  assert.equal(isMovedOnlyFlip(plainParse, afterMoved, plain), false, "a flip without **MOVED** must not be exempt");
  // Prose "moved" in the first body line closes nothing, so there is no flip to admit.
  const proseAfter = parseTodoLikeFileNew(prose, "TODOS.md");
  assert.deepEqual(proseAfter.items.map((i) => i.id), ["AB-001", "AB-002"], "prose 'moved' must not close an item");
  assert.equal(isMovedOnlyFlip(plainParse, proseAfter, prose), false);
  // A lowercase/unbolded marker does not close either.
  const lower = parseTodoLikeFileNew(mk("Alpha **moved** → #12", "x"), "TODOS.md");
  assert.deepEqual(lower.items.map((i) => i.id), ["AB-001", "AB-002"]);
  // A flip plus an unrelated appearance is not exempt.
  const extra = { ...afterMoved, items: [...afterMoved.items, { id: "ZZ-099", line: 99, text: "new" }] };
  assert.equal(isMovedOnlyFlip(headOpen, extra, moved), false);
  // Marker on the first body line (not the heading) is admitted too.
  const bodyMoved = mk("Alpha", "**MOVED** → #12");
  assert.equal(isMovedOnlyFlip(plainParse, parseTodoLikeFileNew(bodyMoved, "TODOS.md"), bodyMoved), true);
});
