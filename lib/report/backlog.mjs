/**
 * The backlog aggregate view (task brief Component 2). READ-ONLY: no
 * migration, no edits to any source file, ever.
 *
 * WHAT IT READS, across SEARCH_ROOTS: every `STATE.md`'s live sections
 * (`Now` / `Active` / `Pending` / `Next`), every `TODOS.md`, and every
 * `docs/ISSUES.md`.
 *
 * THE HAZARD (measured, task brief): of ~16 TODO files, 6 are checkbox-style
 * (`- [ ]` / `- [x]`), 7 are ID-keyed prose (`TM-###`, `YV-###`, `MI-###`
 * headings), 3 are stubs ("nothing open, see STATE.md"). A parser that
 * silently returns 0 for a shape it does not recognise reports "nothing
 * open" for a file full of real work -- indistinguishable, from the
 * output, from a genuinely empty file (G2: absence is ambiguous unless it
 * is attributable).
 *
 * So every file this module reads produces one of exactly three outcomes,
 * never conflated:
 *   - `parsed: N`       -- recognised a format, extracted N items (N may be 0
 *                          for a genuine stub, which is a DIFFERENT outcome
 *                          from "unparsed", see below).
 *   - `stub: true`       -- recognised, explicitly, as intentionally empty
 *                          (an explicit "nothing open" marker, or the file
 *                          is too short to hold real content).
 *   - `unparsed: reason` -- the file has real content but matched neither
 *                          recognised format; NEVER reported as `parsed: 0`.
 *
 * Deduplication only merges items whose normalized text is an EXACT match.
 * No fuzzy matching, no substring containment -- per the task brief, "if
 * dedup is uncertain, keep both and say so rather than guessing" (mirrors
 * G15: grep finds candidates, it does not get to stand in for a match).
 *
 * A SEPARATE axis, per-ITEM rather than per-FILE: within a checkbox or
 * id-keyed file, each item is `open`, `closed`, or `proposed` -- an entry
 * staged under an unreviewed heading (`PROPOSED_SECTION_RE`), not yet
 * triaged. `proposed` is excluded from BOTH `open` and `closed`; three
 * different facts, never conflated (rule:discernment-checks §2). See
 * `proposedSectionLines` and its call sites in `parseTodoLikeFile` below.
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { SEARCH_ROOTS } from "../core/config.mjs";
import { isHandoverFile, foldHandovers } from "./handovers.mjs";
import { isPointerStubText } from "../migrate/workspace.mjs";
import { readTrackerCache } from "../tasks/tracker-cache.mjs";
import { unread } from "../core/unread.mjs";

const SKIP_DIR_NAMES = new Set([
  "node_modules", ".git", ".next", "dist", "build", ".turbo", ".vercel",
  "Library", "Trash", ".cache", ".worktrees", "vendor", ".venv", "__pycache__",
  // ARCHIVES ARE NOT BACKLOG. Added 2026-08-22 when the handover source
  // surfaced `_archive/2026-08-22/HANDOVER-doppler-import-2026-08-20.md` --
  // a file archived that same day BECAUSE it was finished, immediately
  // reported back as outstanding work.
  //
  // Latent for the other three sources rather than new: measured the same day,
  // 0 of 35 STATE.md, 0 of 13 TODOS.md and 0 of 1 ISSUES.md happened to sit
  // under an archive directory, so the walk had been descending into archives
  // all along and simply had not found anything there yet.
  "_archive", "archive",
]);

const MAX_WALK_DEPTH = 6;
const WALK_BUDGET_MS = 20_000;

// ─────────────────────────────────────────────────────────────────────────────
// Discovery
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Walk SEARCH_ROOTS looking for STATE.md, TODOS.md, ISSUES.md (both the
 * legacy `docs/ISSUES.md` and the v3 sibling `<dir>/ISSUES.md`), and
 * handovers.
 * Bounded by depth and a wall-clock budget, same shape as
 * lib/inventory.mjs's repo walk -- any subtree not reached before the
 * budget expires is recorded in `dropped`, never silently omitted (G3).
 */
export function discoverBacklogFiles({ searchRoots = SEARCH_ROOTS, maxDepth = MAX_WALK_DEPTH, budgetMs = WALK_BUDGET_MS } = {}) {
  // claudeMd / gotchasMd / memoryMd added 2026-08-28 for `propagate caps`.
  // ADDITIVE: existing callers read only the keys they know, so widening the
  // result cannot change backlog's behaviour. Adding kinds here rather than
  // writing a second walk is deliberate -- two forks of one traversal is the
  // defect the size-caps review was about (`astro-platform` and
  // `astro-practice` each held an improvement the other lacked, 80 lines
  // apart, and the union ran nowhere).
  // goalsMd added 2026-09-14 for `propagate goals`. Added HERE rather than in a
  // second walk, for the reason stated above: two forks of one traversal is the
  // defect the size-caps review was about.
  const found = { stateMd: [], todosMd: [], issuesMd: [], handoverMd: [], claudeMd: [], gotchasMd: [], memoryMd: [], goalsMd: [] };
  const dropped = [];
  const start = Date.now();
  let budgetExceeded = false;

  function listDirs(parent) {
    let entries;
    try {
      entries = readdirSync(parent, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIR_NAMES.has(e.name));
  }

  /** File names in `parent`. Same never-throw contract as listDirs. */
  function listFiles(parent) {
    try {
      return readdirSync(parent, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name);
    } catch {
      return [];
    }
  }

  function walk(dir, depth) {
    if (budgetExceeded) return;
    if (Date.now() - start > budgetMs) {
      budgetExceeded = true;
      dropped.push({ path: dir, reason: "time budget exceeded" });
      return;
    }
    if (existsSync(path.join(dir, "STATE.md"))) found.stateMd.push(path.join(dir, "STATE.md"));
    if (existsSync(path.join(dir, "TODOS.md"))) found.todosMd.push(path.join(dir, "TODOS.md"));
    // GOALS.md — arrival conditions, the fourth file beside STATE / DECISIONS /
    // GOTCHAS. Single path only, unlike ISSUES.md and GOTCHAS.md above: this
    // file is new as of 2026-09-14, so there is no pre-v3 location for it to
    // have been left behind in. If that ever stops being true, add the second
    // path rather than swapping this one.
    if (existsSync(path.join(dir, "GOALS.md"))) found.goalsMd.push(path.join(dir, "GOALS.md"));
    // TWO paths, because the v3 layout move (2026-08-22/23) relocated ISSUES.md
    // and this reader was not repointed. `docs/ISSUES.md` is the pre-move
    // location; `<dir>/ISSUES.md` is where it lives now, as a SIBLING of
    // STATE.md under propagation/state/<project>/.
    //
    // Measured 2026-08-25, before the fix: the tree held exactly ONE ISSUES.md
    // -- propagate's own, 43 open entries -- and `backlog` printed
    // "0 docs/ISSUES.md discovered". The walk was already reaching that exact
    // directory (it picked up STATE.md beside it), so this was never the
    // traversal, only the path pattern.
    //
    // The failure mode is why both are kept rather than swapped: a reader that
    // emits ZERO reads as "no issues exist" rather than "I looked where they
    // are not" (rule:discernment-checks §6). Keeping the legacy path means an
    // unmigrated workspace does not lose its issues the day this lands.
    for (const rel of [["docs", "ISSUES.md"], ["ISSUES.md"]]) {
      const abs = path.join(dir, ...rel);
      if (existsSync(abs)) found.issuesMd.push(abs);
    }
    // HANDOVERS.md and dated HANDOVER-*.md. A fourth source rather than a
    // fourth reader: this walk, the depth bound and the time budget already
    // exist, and lib/report/handovers.mjs inherits the parsed/stub/unparsed
    // discipline the other three use.
    //
    // Matched by NAME rather than by a fixed filename, because handovers come
    // in two shapes -- one long append-only file plus dated single-topic ones
    // beside it -- and a check for only `HANDOVERS.md` would silently miss the
    // five dated ones the tree currently holds.
    for (const e of listFiles(dir)) {
      if (isHandoverFile(e)) found.handoverMd.push(path.join(dir, e));
    }
    // Capped context files that are not backlog registers. GOTCHAS.md carries
    // BOTH layouts for the same reason ISSUES.md does above: the v3 move is
    // partial, so dropping the pre-move path would silently unwatch every
    // project that has not migrated.
    if (existsSync(path.join(dir, "CLAUDE.md"))) found.claudeMd.push(path.join(dir, "CLAUDE.md"));
    if (existsSync(path.join(dir, "MEMORY.md"))) found.memoryMd.push(path.join(dir, "MEMORY.md"));
    for (const rel of [["docs", "GOTCHAS.md"], ["GOTCHAS.md"]]) {
      const abs = path.join(dir, ...rel);
      if (existsSync(abs)) found.gotchasMd.push(abs);
    }

    if (depth >= maxDepth) {
      if (listDirs(dir).length > 0) {
        dropped.push({ path: dir, reason: `max depth ${maxDepth} reached -- not walked further` });
      }
      return;
    }
    for (const entry of listDirs(dir)) walk(path.join(dir, entry.name), depth + 1);
  }

  for (const root of searchRoots) {
    if (!existsSync(root)) continue;
    walk(root, 0);
  }

  // De-dup paths (a root nested inside another root would otherwise double-walk).
  for (const key of Object.keys(found)) found[key] = [...new Set(found[key])];

  return { ...found, dropped, budgetExceeded };
}

// ─────────────────────────────────────────────────────────────────────────────
// STATE.md — live sections only (Now / Active / Pending / Next)
// ─────────────────────────────────────────────────────────────────────────────

const LIVE_SECTION_RE = /^(now|active|pending|next)\b/i;

/**
 * Extract items from a STATE.md's live sections. A "section" is any heading
 * (any level) whose text starts with Now/Active/Pending/Next (case
 * insensitive, so "## Now (in flight)" and "### Pending (by priority)" both
 * match). The section runs until the next heading at the same or shallower
 * level.
 *
 * Within a section: if it contains any deeper subheadings, each subheading
 * is one item (its title). If it has no subheadings, each unindented `- `
 * bullet directly in the section is one item. This avoids double-counting a
 * subsection's own bullets as separate items on top of the subsection itself.
 */
export function parseStateLiveSections(text, filePath) {
  // #408: text that is not a document with headings is not "a STATE.md with no live work"; say so.
  if (typeof text !== "string") return { items: [], ...unread(`${filePath ?? "input"} is not text`) };
  if (text.trim() !== "" && !/^#{1,6}\s/m.test(text)) {
    return { items: [], ...unread(`${filePath ?? "input"} has no markdown headings, so no live section could be found`) };
  }
  const lines = text.split("\n");
  const items = [];
  const headingRe = /^(#{1,6})\s+(.*)$/;

  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(headingRe);
    if (!m || !LIVE_SECTION_RE.test(m[2].trim())) {
      i++;
      continue;
    }
    const sectionLevel = m[1].length;
    const sectionName = m[2].trim();
    const sectionStartLine = i + 1; // 1-indexed
    let j = i + 1;
    const bodyLines = [];
    while (j < lines.length) {
      const mm = lines[j].match(headingRe);
      if (mm && mm[1].length <= sectionLevel) break;
      bodyLines.push({ text: lines[j], lineNumber: j + 1 });
      j++;
    }

    const subheadings = bodyLines.filter((l) => {
      const hm = l.text.match(headingRe);
      return hm && hm[1].length > sectionLevel;
    });

    if (subheadings.length > 0) {
      // DEEPEST NODE WINS. A subheading with bullets under it is a GROUP and its
      // bullets are the items; a subheading with only prose IS the item.
      //
      // Until 2026-08-26 this branch took EVERY subheading as an item and never
      // descended, so `## Pending (by priority)` -> `### P1 — Rebuild` reported
      // the bucket LABEL as work and the tasks beneath it were unreachable.
      // Measured across 48 STATE.md: 192 items reported, 353 actually present —
      // roughly 46% of the real backlog had never appeared in the tool, while
      // 29 priority labels appeared as if they were work. Wrong in both
      // directions at once, which is why no consumer of this list could be
      // trusted (and why `doctor`/`monitor` delivery waits on this landing).
      //
      // ONE RULE, NO NAMED SECTIONS. A `BUCKET_RE` matching P0-P3 was rejected:
      // a fixed list is the thing that rots, and `### High` / `### Later` /
      // `### Blocked` would break it silently. Structure is the signal — has
      // this heading children, or not.
      for (let s = 0; s < subheadings.length; s++) {
        const hm = subheadings[s].text.match(headingRe);
        const startIdx = bodyLines.findIndex((b) => b.lineNumber === subheadings[s].lineNumber);
        // Bounded by the NEXT subheading at any level: a deeper heading owns its
        // own bullets, so they must not leak up into this one.
        const endLine = s + 1 < subheadings.length ? subheadings[s + 1].lineNumber : Infinity;
        const kids = bodyLines
          .slice(startIdx + 1)
          .filter((b) => b.lineNumber < endLine && /^-\s+(.+)$/.test(b.text));
        if (kids.length > 0) {
          for (const k of kids) {
            items.push({
              file: filePath,
              line: k.lineNumber,
              section: sectionName,
              group: hm[2].trim(), // "P1 — Rebuild" as CONTEXT, never as an item
              text: k.text.match(/^-\s+(.+)$/)[1].trim(),
              format: "state-bullet",
            });
          }
        } else {
          items.push({
            file: filePath,
            line: subheadings[s].lineNumber,
            section: sectionName,
            text: hm[2].trim(),
            format: "state-subheading",
          });
        }
      }
    } else {
      for (const l of bodyLines) {
        const bm = l.text.match(/^-\s+(.+)$/); // unindented bullet only
        if (bm) {
          items.push({
            file: filePath,
            line: l.lineNumber,
            section: sectionName,
            text: bm[1].trim(),
            format: "state-bullet",
          });
        }
      }
    }

    i = j; // continue scanning after this section (handles multiple matching sections)
  }

  return { items };
}

// ─────────────────────────────────────────────────────────────────────────────
// TODOS.md / docs/ISSUES.md — checkbox / id-keyed / stub / unrecognised
// ─────────────────────────────────────────────────────────────────────────────

const CHECKBOX_RE = /^\s*-\s*\[([ xX])\]\s*(.+)$/;
const ID_HEADING_RE = /^(#{2,6})\s+.*\b([A-Z]{2,6}-\d{2,4})\b.*$/;
// The DASHLESS leading-id form: `### N1 · ...`, `### G12 · ...`. propagate's own
// ISSUES.md numbers 43 entries this way and every one was invisible, because
// ID_HEADING_RE above requires 2-6 letters, a dash, then 2-4 digits (TM-010,
// YV-004). Combined with the stub bug this file reported as an empty stub.
//
// ANCHORED at the start of the heading text, unlike ID_HEADING_RE which matches
// an id anywhere in the line. That is deliberate and it is the whole safety
// margin: `N1` is a far weaker fingerprint than `TM-010`, so an unanchored
// version would promote ordinary headings ("## V2 roadmap", "### Fix S1 first")
// into backlog items. Requiring the id to BE the start of the heading matches
// the convention every register in this tree actually uses.
const ID_HEADING_LEADING_RE = /^(#{2,6})\s+([A-Z]{1,3}\d{1,4})\s*[·:—–-]\s+(.*)$/;
// The separator is REQUIRED, and it is what makes the weak fingerprint safe.
// Anchoring alone was not enough: "## V2 roadmap and beyond" leads with a
// matching id and is a section heading, not an item. Every real register in
// this tree writes `### N1 · Title` / `### YV-004 · Title`, so demanding the
// separator keeps all 63 of propagate's entries and rejects prose headings.
// The bullet variant of ID-keyed prose (e.g. astro-platform/TODOS.md:
// `- **TM-010** — Public read-only API...`, no heading marker at all).
// Distinct file from the heading variant (publishing/TODOS.md's `### YV-004 ·`)
// -- same ID vocabulary, different container. Both are "ID-keyed prose" per
// the task brief's measurement; treating only the heading shape as
// recognised would misreport this file's real, well-formed content as
// unparsed (verified directly against the file before adding this).
const ID_BULLET_RE = /^\s*-\s*(~~)?\s*\*\*([A-Z]{2,6}-\d{2,4})\*\*\s*(~~)?\s*[—-]?\s*(.*)$/;
const CLOSED_WORDS_RE =
  /~~.*~~|✅|\bdone\b|\bcompleted\b|\bsuperseded\b|\bmoot\b|\bclosed\b|\bcancelled\b|\bcanceled\b|\bresolved\b|\bshipped\b|\barchived\b/i;
// MOVED closes an item here ONLY as the bold uppercase marker `**MOVED**` (the
// register vocabulary in registers.mjs's REGISTER_FINISHED_RE, which matches the
// bare word because it only ever sees HEADINGS). This classifier also reads the
// first BODY line and bullet text, where "the file moved" is ordinary prose, so
// the bare word (and the /i flag) would close live items. The marker is
// case-sensitive on purpose: `**moved**` in prose stays open.
const CLOSED_MOVED_RE = /\*\*MOVED\*\*/;
const CLOSED_MARKERS_RE = {
  test: (t) => CLOSED_WORDS_RE.test(t) || CLOSED_MOVED_RE.test(t),
};

/**
 * Headings that declare their whole section closed. Structural, and therefore
 * stronger than word-matching each item: `astro-platform/TODOS.md:56` is
 * "## Archived directly (resolved / done / cancelled — no cherry-pick needed)"
 * and its own body says "These were already closed ... but stayed in TODOS.md as
 * historical rows." Nine items under it were being reported as OPEN backlog,
 * because item-level matching missed "CANCELLED" and "resolved" (both absent
 * from the marker list until 2026-08-14).
 *
 * An over-reporting backlog is not harmless: it is the same failure as a
 * never-firing check, inverted -- closed work read as outstanding.
 */
const CLOSED_SECTION_RE =
  /\b(archiv|resolved|done|cancelled|canceled|closed|complete|finish|shipped|superseded|landed)/i;

// The reader's THIRD state (plan: "i-saw-it-what-starry-sparkle", Part 1 / R1,
// approved 2026-09-25). The register inserter (`lib/registers/insert.mjs`,
// a separate lane) stages a reminder-derived entry under an unreviewed
// heading rather than into open work — Rupali's own call, recorded
// `propagation/state/workspace/DECISIONS.md:1187-1219`: "insert into a
// staging section ... rather than into open work." Before this, that heading
// was cosmetic: `parseTodoLikeFile` had no third bucket, so a staged entry
// either vanished (no id — invisible) or counted OPEN (id-keyed — inflating
// backlog before a human ever looked at it). `## From Reminders (unreviewed)`
// is the worked example from the plan.
//
// Deliberately unscoped, per R1's accepted answer (D3, against the C
// recommendation to opt in per file): this fires WHEREVER it matches across
// the corpus, not only in files a register inserter has touched. The
// accepted risk — a heading elsewhere in the 107-file corpus matching for an
// unrelated reason and silently reclassifying real open work — is exactly
// what the R4 corpus-regression test (`tests/unit/backlog-proposed-corpus.test.mjs`)
// exists to catch and name, not to prevent by construction.
const PROPOSED_SECTION_RE = /\b(unreview|staging|staged|propos)/i;

/** Line numbers (1-indexed) that sit under a closed-declaring heading. */
export function closedSectionLines(lines) {
  const out = new Set();
  let closedDepth = null;
  lines.forEach((line, idx) => {
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const depth = h[1].length;
      if (closedDepth !== null && depth <= closedDepth) closedDepth = null;
      if (closedDepth === null && CLOSED_SECTION_RE.test(h[2])) {
        closedDepth = depth;
        return; // the declaring heading itself is not an item
      }
      // A NESTED HEADING INSIDE A CLOSED SECTION IS A CLOSED ITEM. Added
      // 2026-09-24: this branch used to `return` unconditionally, so headings
      // were never added to the set — which meant the "closed section wholesale"
      // mechanism worked for checkbox items and NEVER for ID-keyed ones, whose
      // items ARE headings. Both propagate's and design-studio's TODOS.md headers tell
      // the reader that moving an entry under `## Finished` closes it; for an
      // id-keyed file that was false, and moving PR-001 there left it counted
      // open. N51's family: prose about the format is not the format.
      if (closedDepth !== null && depth > closedDepth) out.add(idx + 1);
      return;
    }
    if (closedDepth !== null) out.add(idx + 1);
  });
  return out;
}

/**
 * Line numbers (1-indexed) that sit under a heading declaring its section
 * PROPOSED — an unreviewed staging area, not yet triaged into open work.
 *
 * Deliberate MIRROR of `closedSectionLines` above, structure for structure,
 * including its 2026-09-24 branch: a heading nested inside a proposed section
 * is itself a proposed ITEM (`depth > proposedDepth` is added to the set, not
 * skipped), because an id-keyed register's items ARE headings — the same
 * fact that made `closedSectionLines` wrong for id-keyed files until that
 * branch existed (N51's family: prose about the format is not the format).
 *
 * A separate walk and a separate depth tracker from `closedSectionLines`,
 * not a shared one: a file can carry both a `## Closed` and a
 * `## From Reminders (unreviewed)` section, at different heading levels,
 * open at the same time, and each must close on its own next same-or-shallower
 * heading — not on the other section's.
 */
export function proposedSectionLines(lines) {
  const out = new Set();
  let proposedDepth = null;
  lines.forEach((line, idx) => {
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const depth = h[1].length;
      if (proposedDepth !== null && depth <= proposedDepth) proposedDepth = null;
      if (proposedDepth === null && PROPOSED_SECTION_RE.test(h[2])) {
        proposedDepth = depth;
        return; // the declaring heading itself is not an item
      }
      if (proposedDepth !== null && depth > proposedDepth) out.add(idx + 1);
      return;
    }
    if (proposedDepth !== null) out.add(idx + 1);
  });
  return out;
}

const STUB_EXPLICIT_RE = /none open|nothing open|no open|no items/i;

// How a pointer stub names its target. Ordered: an explicit declaration beats
// prose. Measured 2026-08-28 across 57 real stubs (classified by
// isPointerStubText, not by grepping for the words "pointer stub" — doing that
// wrongly counts real files that merely MENTION stubs, which is how this
// measurement was first taken and why it was wrong).
//
// The single `now lives at \`path\`` pattern this replaced found 47 and missed
// **10**, every one of which named its target perfectly well in different words.
// The stubs were not the defect; the reader was. "(target not named)" was
// printed about files whose third line is the path — the same shape as N56 one
// level down: a reader that cannot read its input reports ABSENCE, and absence
// is the reading people act on (rule:discernment-checks §6).
//
// The five phrasings actually in the tree, each with a live example:
//   | target | `path` |            Motherboard/STATE.md          (a table row)
//   now lives at [`path`](path)    the hub's own STATE.md         (markdown link)
//   The file lives at\n`path`      the-consultancy/STATE.md                (no "now", newline)
//   The file is at\n`path`         the-consultancy/WorkTracker/STATE.md    ("is", not "lives")
//   moved to **`path`**            astro-platform/TODOS.md          (bold-wrapped)
const STUB_TARGET_PATTERNS = [
  // An explicit `| target | `path` |` row is a declaration, not prose. First,
  // so a file carrying both cannot have the prose win.
  // `[>\s]*` because the row is often inside a blockquote — Motherboard/STATE.md
  // renders its whole stub as one `>` block, and anchoring on `^\s*` missed it.
  /^[>\s]*\|\s*target\s*\|\s*`([^`]+)`\s*\|/im,
  // Prose. The path may be a bare code span, a [`code`](link), or bold-wrapped.
  /(?:lives?|is|moved)\s+(?:at|to)\s+\*{0,2}\[?`([^`]+)`/i,
];

/**
 * The path a pointer stub names, for the reader who wants to follow it.
 *
 * Only ever called on text isPointerStubText() has already accepted, which
 * bounds the input to a short signpost — that is what makes a pattern as loose
 * as `is at` safe here. It is still guarded: a capture is only returned if it
 * LOOKS like a path to a state file. Naming the wrong path would be worse than
 * naming none, because a reader would follow it.
 */
function pointerStubTarget(text) {
  for (const re of STUB_TARGET_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const candidate = m[1].trim();
    if (!/\.md$/i.test(candidate)) continue; // not a target; keep looking
    return candidate;
  }
  return null;
}
// Below this, with no recognised item shape, call it a stub rather than "unparsed".
const STUB_MAX_CHARS = 220;
// How far into a file an explicit "none open" marker is still read as a
// DECLARATION rather than a passing mention. Generous enough for a title, a
// blockquote and a sentence; far short of the :906 prose that caused the bug.
const STUB_MARKER_WINDOW = 400;

/**
 * A register that has DELEGATED its open work to an external tracker.
 *
 * A fourth thing, distinct from the three already here, and the distinction is
 * the point:
 *
 *   `stub`         — says nothing is open
 *   `pointer-stub` — says the file MOVED, and names the new path
 *   `unrecognised` — the parser could not read it; makes no claim at all
 *   `delegated`    — the work EXISTS and is deliberately not here
 *
 * Added 2026-09-28 because two registers were rendering RED as "format not
 * recognised" while being perfectly clear to a human, and the count they were
 * blocking is doctor's `every register can be read`. One of them opens:
 *
 *     **Open work lives in [GitHub issues](…), not in this file.**
 *     This file was the ledger until 2026-09-18. It went stale silently.
 *
 * Calling that a parser gap is wrong in the expensive direction: it reports the
 * tool as broken when the file is doing something deliberate. Calling it `stub`
 * would be wrong in the other direction — a stub asserts nothing is open, and
 * here plenty is, just not countable from this file.
 *
 * THIS WILL RECUR, which is why it is a format and not a special case. The hub
 * moved its own rules backlog to an issue tracker the same day, by the same
 * reasoning, and any register that survives a migration to GitHub issues ends up
 * shaped exactly like this.
 *
 * BOTH halves are required, deliberately. A file saying "tracked in issues"
 * somewhere in prose is not delegating; one that says so AND says the work is not
 * here is. Requiring only the first would let any register mentioning its issue
 * tracker report `open: 0`, which is the `STUB_EXPLICIT_RE` mistake this file
 * already paid for once — the phrase "no open" at any depth once declared
 * propagate's own 43-entry ISSUES.md empty.
 */
const DELEGATED_DEST_RE = /\b(?:lives?|tracked|live|moved|migrated)\b[^\n]{0,80}\b(?:issues?|tracker|board|project)\b/i;
const DELEGATED_HERE_RE = /\bnot in this file\b|\bno longer (?:the |a )?(?:ledger|register|tracked here)\b/i;

/**
 * Classify and parse one TODOS.md / docs/ISSUES.md-shaped file.
 * Tries checkbox format first (most files), then ID-keyed heading format,
 * then falls back to stub/unparsed depending on content length + an
 * explicit "none open" marker.
 */
export function parseTodoLikeFile(text, filePath) {
  // DELEGATED is tested BEFORE every entry parser, not only before stub.
  // Until 2026-10-12 it sat after the checkbox and ID-keyed parsers, which was
  // right for the first two instances (bare delegating stubs) and wrong for the
  // third: propagate's own ISSUES.md moved its 40 live entries to GitHub and
  // KEPT its resolved history, so the ID-keyed parser claimed it first and
  // reported 47 "open" — the moved stubs plus history — while `--trackers`
  // never looked at the tracker the head names. A file whose head says its
  // open work lives elsewhere is delegated, whatever history it keeps.
  // (It still precedes stub for the original reason: a delegating file is
  // often long enough to pass the stub length test.)
  const head = text.trim().slice(0, STUB_MARKER_WINDOW);
  if (DELEGATED_DEST_RE.test(head) && DELEGATED_HERE_RE.test(head)) {
    const link = /\[[^\]]*\]\(([^)]+)\)/.exec(head);
    return {
      file: filePath,
      format: "delegated",
      parsed: 0,
      // ZERO, not null. `null` means "could not look"; this file was read and
      // understood, and it holds no open items — it says so. What it does NOT
      // claim is that no work exists, which is why the destination is reported.
      open: 0,
      closed: 0,
      proposed: 0,
      unparsed: null,
      stub: false,
      delegatedTo: link ? link[1] : "an external tracker named in the file",
      items: [],
    };
  }

  // POINTER STUBS come after DELEGATED, not before (changed in 0.15.36). `isPointerStubText` matches
  // any heading containing "moved" in a file of 40 lines or fewer, and `tasks export --apply`
  // writes a `### Moved to GitHub <date>` heading: a short register it had just delegated read back
  // as a pointer stub and counted nothing. A genuine stub does not satisfy BOTH delegated
  // regexes, so the order costs it nothing (tests/unit/backlog-pointer-stub-order.test.mjs).
  // POINTER STUBS next, before any entry parser. The v3 migration
  // leaves one at every moved artifact's old path, and 14 of the tree's 23
  // TODOS.md are stubs. They carried no checkbox and no ID heading, so they fell
  // through to `unparsed` and rendered RED as "format not recognised" —
  // 14 of 23 files reported broken while working exactly as designed.
  //
  // That is not a cosmetic complaint. An unparsed file is a REAL defect signal
  // ("something here I could not read"), and drowning it in 14 false positives
  // trains the reader to skip the whole list, which is how the one genuinely
  // unreadable file goes unnoticed.
  //
  // A distinct format rather than reusing `stub`, because they assert different
  // things: `stub` says nothing is open HERE, a pointer stub says the state is
  // somewhere ELSE and is counted there. The target is discovered separately by
  // the same walk — Motherboard's real TODOS.md parses with 39 open — so
  // counting the stub as 0 open is correct and NOT a silent loss.
  //
  // The predicate is imported, never restated: lib/migrate/workspace.mjs owns it
  // and its writer deliberately emits the phrase this matches.
  if (isPointerStubText(text)) {
    return {
      file: filePath,
      format: "pointer-stub",
      parsed: 0,
      open: 0,
      closed: 0,
      proposed: 0,
      unparsed: null,
      stub: true,
      stubReason: pointerStubTarget(text)
        ? `pointer stub — state lives at ${pointerStubTarget(text)}`
        : "pointer stub — state lives elsewhere (target not named)",
      items: [],
    };
  }



  const lines = text.split("\n");
  const inClosedSection = closedSectionLines(lines);
  const inProposedSection = proposedSectionLines(lines);

  // 1. Checkbox style.
  const checkboxMatches = [];
  lines.forEach((line, idx) => {
    const m = line.match(CHECKBOX_RE);
    if (m) {
      // PROPOSED wins over closed: an item under an unreviewed heading has
      // not been triaged, whatever its checkbox mark says. `proposed`,
      // `open` and `closed` are three different facts (rule:discernment-
      // checks §2) — a proposed entry must be none of the other two, so
      // `closed` is gated on `!proposed` rather than computed independently.
      const proposed = inProposedSection.has(idx + 1);
      checkboxMatches.push({
        lineNumber: idx + 1,
        proposed,
        closed: !proposed && (m[1].toLowerCase() === "x" || inClosedSection.has(idx + 1)),
        text: m[2].trim(),
      });
    }
  });
  if (checkboxMatches.length > 0) {
    const proposedCount = checkboxMatches.filter((c) => c.proposed).length;
    const items = checkboxMatches
      .filter((c) => !c.closed && !c.proposed)
      .map((c) => ({ file: filePath, line: c.lineNumber, text: c.text, format: "checkbox" }));
    return {
      file: filePath,
      format: "checkbox",
      parsed: checkboxMatches.length,
      open: items.length,
      closed: checkboxMatches.length - items.length - proposedCount,
      proposed: proposedCount,
      unparsed: null,
      stub: false,
      items,
    };
  }

  // 2. ID-keyed prose — either heading style (TM-###, YV-###, MI-### as a
  //    `### ID · Title` heading) or bullet style (`- **ID** — Title`).
  const idMatches = [];
  lines.forEach((line, idx) => {
    // Dashed form first (stronger fingerprint), then the dashless leading form.
    const hm = line.match(ID_HEADING_RE) || line.match(ID_HEADING_LEADING_RE);
    if (hm) {
      const headingText = line.replace(/^#{2,6}\s+/, "").trim();
      // Look ahead for a closed marker in this entry's BODY, stopping at the
      // next heading. Crossing it attributes the FOLLOWING entry's status to
      // this one: with `### A2 · open` immediately above
      // `### B3 · **RESOLVED**`, A2 was reported closed. Pre-existing, and it
      // only bites where entries are adjacent headings with no body — which
      // is exactly how a terse register is written.
      const nextNonEmpty =
        lines
          .slice(idx + 1, idx + 4)
          .filter((l) => !/^#{1,6}\s/.test(l))
          .find((l) => l.trim().length > 0) || "";
      // Same precedence as the checkbox branch: proposed excludes closed,
      // never the reverse.
      const proposed = inProposedSection.has(idx + 1);
      const closed =
        !proposed &&
        (CLOSED_MARKERS_RE.test(headingText) || CLOSED_MARKERS_RE.test(nextNonEmpty) || inClosedSection.has(idx + 1));
      idMatches.push({ lineNumber: idx + 1, id: hm[2], closed, proposed, text: headingText });
      return;
    }
    const bm = line.match(ID_BULLET_RE);
    if (bm) {
      const struckThrough = Boolean(bm[1] || bm[3]);
      const bulletText = line.replace(/^\s*-\s*/, "").trim();
      const proposed = inProposedSection.has(idx + 1);
      const closed = !proposed && (struckThrough || CLOSED_MARKERS_RE.test(bulletText) || inClosedSection.has(idx + 1));
      idMatches.push({ lineNumber: idx + 1, id: bm[2], closed, proposed, text: bulletText });
    }
  });
  if (idMatches.length > 0) {
    const proposedCount = idMatches.filter((c) => c.proposed).length;
    const items = idMatches
      .filter((c) => !c.closed && !c.proposed)
      .map((c) => ({ file: filePath, line: c.lineNumber, text: c.text, id: c.id, format: "id-keyed" }));
    return {
      file: filePath,
      format: "id-keyed",
      parsed: idMatches.length,
      open: items.length,
      closed: idMatches.length - items.length - proposedCount,
      proposed: proposedCount,
      unparsed: null,
      stub: false,
      items,
    };
  }

  // 3. Stub: explicit "none open" marker, or short enough to plausibly hold
  //    no real content.
  const trimmed = text.trim();
  // AND on length, not OR. Until 2026-08-25 this was
  // `STUB_EXPLICIT_RE.test(text) || trimmed.length < STUB_MAX_CHARS`, so the
  // phrase "no open" ANYWHERE, at ANY size, declared the whole file a stub with
  // open:0. propagate's own ISSUES.md -- 43 entries, ~900 lines -- says "no
  // open" twice in prose at :906 and :933 and was reported as an empty stub.
  //
  // A stub is a SHORT file that says nothing is open. A long file that happens
  // to contain the phrase is the opposite: it is a register with content the
  // classifier failed to recognise, and calling that "stub" converts a parser
  // gap into a confident, false "0 open".
  // The marker still counts, but only where a DECLARATION can live: the head of
  // the file. A file that opens with "none open" is a stub; a file that mentions
  // the phrase 900 lines into prose is not.
  const looksLikeStub =
    trimmed.length < STUB_MAX_CHARS || STUB_EXPLICIT_RE.test(trimmed.slice(0, STUB_MARKER_WINDOW));
  if (looksLikeStub) {
    return {
      file: filePath,
      format: "stub",
      parsed: 0,
      open: 0,
      closed: 0,
      proposed: 0,
      unparsed: null,
      stub: true,
      stubReason: STUB_EXPLICIT_RE.test(text) ? "explicit 'none open' marker" : `file has only ${trimmed.length} chars of content`,
      items: [],
    };
  }

  // 4. Unrecognised format, real content -- MUST NOT report parsed: 0 (G2).
  // `proposed: null` for the same reason `open`/`closed` are null here: an
  // unrecognised file makes no claim about any of the three states, and 0
  // would read as a claim ("nothing proposed here") rather than "could not
  // look".
  return {
    file: filePath,
    format: "unrecognised",
    parsed: null,
    open: null,
    closed: null,
    proposed: null,
    unparsed: `format not recognised (${trimmed.length} chars, no checkbox lines, no ID-keyed headings, not a stub)`,
    stub: false,
    items: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Priority extraction (best-effort, for ranking only -- never invented)
// ─────────────────────────────────────────────────────────────────────────────

const PRIORITY_RE = /\bP([0-3])\b/;

export function extractPriority(text) {
  const m = text.match(PRIORITY_RE);
  return m ? Number(m[1]) : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Dedup — exact normalized-text match only, never fuzzy.
// ─────────────────────────────────────────────────────────────────────────────

function normalizeForDedup(text) {
  return text
    .toLowerCase()
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Merge items whose normalized text is byte-identical. Returns
 * `{ items, mergedCount }` where each returned item carries a `sources`
 * array (length 1 if never merged). Never merges on similarity/substring —
 * per the task brief, uncertain dedup keeps both and says so; this function
 * has exactly one certainty tier (exact match) and does not pretend to a
 * second.
 */
/**
 * The identity of a work item.
 *
 * An item that carries an `id` (the ID-keyed formats parse one — TM-010, N1,
 * YV-004) is identified BY that id, scoped to its file: project registers number
 * independently, so `publishing`'s `YV-004` and a hypothetical `YV-004` elsewhere are
 * different work. An item with no id has only its prose.
 *
 * WHY THIS IS NOT JUST `normalizeForDedup(text)`, which it was until 2026-08-26:
 *
 *   - it DISCARDED an id the parser had already extracted, so rewording an entry
 *     minted a new item and dropped its history — the `edge_id` churn hazard
 *     `docs/LIFECYCLE.md` names, one layer up;
 *   - and it COLLIDED on prose, so five unrelated files whose live sections each
 *     contained a bare `P2` line merged into a single "item". Measured before the
 *     fix: `mergedCount` 18, of which the merges included bare `P1`/`P2`/`P3`.
 *
 * Those are opposite errors from one line: the same work counted twice, and
 * different work counted once.
 */
function identityOf(item) {
  return item.id ? `id:${item.file}#${item.id}` : `text:${normalizeForDedup(item.text)}`;
}

export function dedupeItems(items) {
  const byKey = new Map();
  for (const item of items) {
    const key = identityOf(item);
    if (!byKey.has(key)) {
      byKey.set(key, { ...item, sources: [{ file: item.file, line: item.line }] });
    } else {
      byKey.get(key).sources.push({ file: item.file, line: item.line });
    }
  }
  const merged = [...byKey.values()];
  const mergedCount = items.length - merged.length;
  return { items: merged, mergedCount };
}

// ─────────────────────────────────────────────────────────────────────────────
// Top-level
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Exported 2026-08-31 for the rollup module (`lib/report/rollup.mjs`), which
 * needs to check an EXPECTED register path that this walk may or may not have
 * reached (bounded by MAX_WALK_DEPTH/WALK_BUDGET_MS) without duplicating this
 * function's error-shape contract. Behaviour is unchanged for every existing
 * caller inside this file.
 */
export function readTextSafe(filePath) {
  try {
    return { text: readFileSync(filePath, "utf8"), error: null };
  } catch (err) {
    return { text: null, error: String(err.message || err) };
  }
}

/**
 * Hash the TEXT `readTextSafe` already read -- zero additional IO, per the
 * rollup plan (`docs/plans/…rollup…md`, task brief Task 1). Hashing the
 * decoded UTF-8 string (re-encoded to UTF-8 bytes) rather than reading the
 * file's raw bytes a second time is a deliberate, bounded approximation:
 * for any file that IS valid UTF-8 -- every real register in this tree --
 * `Buffer.from(text, "utf8")` reproduces the exact bytes on disk, so nothing
 * is lost. Re-reading the file to hash its raw buffer would double the IO
 * this field exists to avoid.
 *
 * DELIBERATELY NOT `lib/edges/content-id.mjs`'s `contentId()`: that function
 * resolves a git repo FIRST (`findRepoRoot`) and returns
 * `{ unresolvable: "no-repo" }` for anything outside one. The rollup this
 * feeds hashes registers across workspaces that are not git repos at all
 * (doc-only husks like `voice-ai/`, `social-app/`) -- a hasher that refuses
 * outside a repo would silently blank every one of them. Do not "unify"
 * these two hashing paths later; they answer different questions
 * (content-addressing FOR a commit vs. drift-detection independent of one).
 */
function sha256OfText(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Build the full backlog view. Read-only: opens files, never writes.
 *
 * Returns:
 *   - `stateFiles`  -- one entry per STATE.md, each with its live-section items
 *   - `todoFiles`   -- one entry per TODOS.md, parsed/stub/unparsed per file
 *   - `issueFiles`  -- one entry per docs/ISSUES.md, same shape as todoFiles
 *   - `dropped`     -- walk-budget/depth drops from discovery (G3)
 *   - `totals`      -- { parsedFiles, unparsedFiles, stubFiles, parsedItems, proposedItems, unparsedFileList }
 *   - `ranked`      -- deduped, priority-then-file-order ranked item list
 *   - `mergedCount` -- how many duplicate items were folded during ranking
 */
/**
 * The DEFECTS in a backlog result — the things that mean the tool cannot see
 * some of the work, as distinct from the work itself.
 *
 * ONE DEFINITION, TWO READERS. `doctor` and `monitor` both consume this rather
 * than each deciding what counts. `lib/report/monitor.mjs` records why:
 * `isActionable` lives in `lib/graph.mjs` so the monitor, `graph`'s worklist and
 * `drain`'s hint "can never disagree about what counts as work — two commands
 * reporting different totals for 'what needs doing' is worse than either being
 * slightly wrong, and that already happened once (23 vs 21)."
 *
 * WHAT IS DELIBERATELY NOT A DEFECT: the open items. There were 500 of them on
 * 2026-08-26 and that is the normal state of a working tree, not a fault.
 * Notifying on it is how a channel gets muted, and a muted channel is worth less
 * than no channel — the reader stops looking at the one line that matters.
 *
 * A defect here is always the same shape: **work exists that no count can see.**
 *
 * @param {ReturnType<typeof backlog>} result
 * @returns {Array<{kind: string, file: string, detail: string, key: string}>}
 */
export function backlogDefects(result) {
  const out = [];

  for (const f of result.totals?.unparsedFileList ?? []) {
    // `unreadable` and `unrecognised` are both here but they are different
    // facts, and the `kind` keeps them apart: one is a permissions/IO problem,
    // the other is a format nothing can parse. Collapsing them would send
    // someone to fix the wrong thing.
    const unreadable = /^unreadable:/.test(f.reason || "");
    out.push({
      kind: unreadable ? "unreadable" : "unparsed",
      file: f.file,
      detail: f.reason || "format not recognised",
      key: `backlog:${unreadable ? "unreadable" : "unparsed"}:${f.file}`,
    });
  }

  // A handover file where NOTHING is scoped cannot be closed and cannot report
  // anything as still open — every section reads `unknown`, which is the honest
  // third state and also a dead end. Per FILE, not per section: 16 separate
  // notifications for one file is the noise this function exists to avoid.
  for (const f of result.handovers?.files ?? []) {
    if (f.error) {
      out.push({ kind: "unreadable", file: f.file, detail: f.error, key: `backlog:unreadable:${f.file}` });
      continue;
    }
    const secs = f.sections ?? [];
    if (secs.length === 0) continue;
    const unscoped = secs.filter((s) => s.status === "unknown").length;
    if (unscoped === secs.length) {
      out.push({
        kind: "handover-unscoped",
        file: f.file,
        detail: `${secs.length} section(s), none carrying **Done when:** or **Resolved:** — none can be closed, or reported as still open`,
        key: `backlog:handover-unscoped:${f.file}`,
      });
    }
  }

  return out;
}

// ── PR-034: reading the tracker a register delegates to ────────────────────

/** The cap passed to `gh issue list`. Hitting it is reported as a floor, never a count. */
export const TRACKER_LIMIT = 1000;

/**
 * A GitHub issues-list URL (https://github.com/OWNER/REPO/issues, optional
 * trailing slash or query) -> { repo: "OWNER/REPO" }, plus `labels: [...]` when
 * the query carries `label:` terms. Anything else -> null: a project board, a
 * single issue, another host. Null is not "0 open"; the caller reports it as
 * unsupported, naming the URL.
 *
 * `?q=label:project:propagate` (also `label:"a b"`, `+` / `%20` / `%3A`
 * encodings, several `label:` terms = AND, as gh's repeated --label) is how
 * several registers share one repo without double-counting it. Other `q` terms
 * (is:open, sort:) are ignored, as before; `is:closed` would be a lie, but is
 * not a form any register here writes, and the count is always `--state open`.
 */
export function parseGithubIssuesUrl(url) {
  const m = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/?(?:[?#](.*))?$/.exec(String(url ?? "").trim());
  if (!m) return null;
  const out = { repo: m[1] + "/" + m[2] };
  const query = (m[3] ?? "").split("#")[0];
  if (query) {
    let q = null;
    for (const part of query.split("&")) {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq) === "q") {
        try { q = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, " ")); } catch { q = null; }
      }
    }
    const labels = [];
    if (q) for (const t of q.matchAll(/(?:^|\s)-?label:(?:"([^"]+)"|(\S+))/g)) {
      if (t[0].trim().startsWith("-")) continue; // a negated label is not a --label
      labels.push(t[1] ?? t[2]);
    }
    if (labels.length) out.labels = labels;
  }
  return out;
}

/** Identity of one count: repo plus the sorted label filter. */
export function trackerKey(t) {
  return t.repo + "|" + [...(t.labels ?? [])].sort().join(",");
}

/**
 * Count the open items in each delegated register's tracker, via gh.
 *
 * SUPERSEDED as the CLI's path by `refreshTrackers` (lib/tasks/tracker.mjs, #104): that one is async,
 * bounded, reads through REST and leaves a cache. This synchronous GraphQL reader remains only as the
 * reference the older tests pin; nothing in the CLI calls it any more.
 *
 * (Was: opt-in because it is the only network call backlog makes -- DECISIONS 2026-10-04, superseded.)
 * Every entry ends in exactly ONE of three states, and "could not read the
 * tracker" is never rendered as "0 open" (rule:discernment-checks §2, §6):
 *
 *   counted      { open, capped }  capped true means open >= TRACKER_LIMIT: a floor
 *   unreadable   { reason }        gh missing / unauthenticated / offline / not a JSON array
 *   unsupported  { reason }        the destination is not a GitHub issues URL
 *
 * COUNTED ONCE PER (repo, filter). Registers sharing a repo and a label filter
 * (or a bare repo) run gh once; the later entries carry the same numbers with
 * `sharedWith` (the first file) and `inSum: false`, so a sum over `inSum !== false`
 * counts that tracker once. Different filters on one repo each count. An
 * unfiltered link on a repo that also has filtered links includes them: the
 * filtered entries get `inSum: false` and `includedIn` (the unfiltered file), and
 * the unfiltered one lists `includes`. Both are still reported.
 *
 * INJECTION SEAM: gh defaults to $PROPAGATE_GH_BIN, else "gh". Tests pass a fake,
 * so the REAL gh path is untested by construction (rule:name-what-no-test-executes);
 * PR-034's closure records the one real run that exercised it.
 *
 * @param {Array<{file: string, delegatedTo: string}>} delegated  totals.delegated
 * @param {{gh?: string, timeoutMs?: number}} [opts]
 */
export function readDelegatedTrackers(delegated, { gh = process.env.PROPAGATE_GH_BIN || "gh", timeoutMs = 30000 } = {}) {
  const firstByKey = new Map(); // key -> index of the entry that actually ran gh
  const results = (delegated ?? []).map(({ file, delegatedTo }, idx) => {
    const target = parseGithubIssuesUrl(delegatedTo);
    if (!target) {
      return { file, delegatedTo, status: "unsupported", reason: "not a GitHub issues URL: " + delegatedTo };
    }
    const base = { file, delegatedTo, repo: target.repo, ...(target.labels ? { labels: target.labels } : {}) };
    const key = trackerKey(target);
    if (firstByKey.has(key)) return { __dupOf: firstByKey.get(key), base };
    firstByKey.set(key, idx);
    const args = ["issue", "list", "--repo", target.repo, "--state", "open", "--limit", String(TRACKER_LIMIT), "--json", "number"];
    for (const l of target.labels ?? []) args.push("--label", l);
    const r = spawnSync(gh, args, { encoding: "utf8", timeout: timeoutMs });
    if (r.error) return { ...base, status: "unreadable", reason: gh + ": " + (r.error.code || r.error.message) };
    if (r.status !== 0) {
      const why = (r.stderr || r.stdout || "").trim().split("\n")[0] || "exit " + r.status;
      return { ...base, status: "unreadable", reason: "gh exited " + r.status + ": " + why };
    }
    let list;
    try {
      list = JSON.parse(r.stdout);
    } catch {
      return { ...base, status: "unreadable", reason: "gh output was not JSON" };
    }
    if (!Array.isArray(list)) return { ...base, status: "unreadable", reason: "gh output was not a JSON array" };
    return { ...base, status: "counted", open: list.length, capped: list.length >= TRACKER_LIMIT };
  });

  // Resolve duplicates: same numbers, not summed again.
  const out = results.map((r) => {
    if (r.__dupOf === undefined) return r;
    const first = results[r.__dupOf];
    const { status, open, capped, reason } = first;
    return { ...r.base, status, ...(open !== undefined ? { open, capped } : {}), ...(reason ? { reason } : {}), sharedWith: first.file, inSum: false };
  });
  for (const r of out) if (r.status === "counted" && r.inSum === undefined) r.inSum = true;

  markTrackerOverlap(out);
  return out;
}

/**
 * Overlap: a bare-repo entry includes every filtered entry on that repo. Mutates `out`. Shared by the
 * gh-spawning reader above and the cache reader below, so the two cannot count one repo differently.
 */
function markTrackerOverlap(out) {
  for (const bare of out) {
    if (!bare.repo || bare.labels || bare.sharedWith) continue;
    for (const f of out) {
      if (f === bare || f.repo !== bare.repo || !f.labels) continue;
      f.inSum = false;
      f.includedIn = bare.file;
      (bare.includes ??= []).push(f.delegatedTo);
    }
  }
}

/** The label that marks an issue as a moved handover section (kind:handover), which stays out of `ranked`. */
export const HANDOVER_LABEL = "kind:handover";
const PRIORITY_LABEL_RE = /^priority:\s*p([0-3])$/i;

/** Priority from a `priority:P0..P3` label, else null. The lowest number wins if an issue carries two. */
export function priorityFromLabels(labels) {
  let best = null;
  for (const l of labels ?? []) {
    const m = PRIORITY_LABEL_RE.exec(String(l).trim());
    if (m) best = best === null ? Number(m[1]) : Math.min(best, Number(m[1]));
  }
  return best;
}

/**
 * Merge the tracker cache into a backlog result. Pure and synchronous: it reads a cache object it was
 * handed, never gh. Returns the per-register tracker entries (same shape as `readDelegatedTrackers`, plus
 * `not-fetched` and `stale`), the `ranked` rows for open GitHub issues, and the handover-issue count.
 *
 * Each delegated register ends in exactly one of counted / unreadable / unsupported / not-fetched. A
 * tracker that has never been fetched is `not-fetched`, never `open: 0`.
 *
 * @param {Array<{file: string, delegatedTo: string}>} delegated
 * @param {ReturnType<typeof readTrackerCache>} cache
 */
export function mergeTrackerCache(delegated, cache) {
  const firstByKey = new Map();
  const entries = [];
  for (const { file, delegatedTo } of delegated ?? []) {
    const target = parseGithubIssuesUrl(delegatedTo);
    if (!target) {
      entries.push({ file, delegatedTo, status: "unsupported", reason: "not a GitHub issues URL: " + delegatedTo });
      continue;
    }
    const base = { file, delegatedTo, repo: target.repo, ...(target.labels ? { labels: target.labels } : {}) };
    const key = trackerKey(target);
    if (firstByKey.has(key)) {
      const first = firstByKey.get(key);
      const { status, open, capped, reason, stale, fetchedAt } = first.entry;
      entries.push({
        ...base, status, ...(open !== undefined ? { open, capped } : {}), ...(reason ? { reason } : {}),
        ...(stale ? { stale } : {}), ...(fetchedAt ? { fetchedAt } : {}), sharedWith: first.entry.file, inSum: false,
      });
      continue;
    }
    const c = cache.entries?.[key];
    let entry;
    if (!c) {
      const why = cache.error ?? (cache.present
        ? "this tracker is not in the tracker cache yet"
        : "no tracker cache yet");
      entry = { ...base, status: "not-fetched", reason: why + " — refresh to fetch it (propagate backlog)" };
    } else if (c.status === "counted") {
      entry = { ...base, status: "counted", open: c.issues?.length ?? c.open ?? 0, capped: false, fetchedAt: c.fetchedAt ?? null };
    } else {
      // unreadable on the last attempt: the reason is the news; the rows (if any) are the previous read, stale.
      entry = {
        ...base, status: c.status === "unsupported" ? "unsupported" : "unreadable", reason: c.reason ?? "the last read failed",
        ...(c.stale ? { stale: true, fetchedAt: c.fetchedAt ?? null, lastOpen: c.issues?.length ?? 0 } : {}),
      };
    }
    firstByKey.set(key, { entry, cached: c });
    entries.push(entry);
  }
  for (const r of entries) if (r.status === "counted" && r.inSum === undefined) r.inSum = true;
  markTrackerOverlap(entries);

  // Rows: one per open issue, deduped by repo#number (a bare link and a filtered link on one repo overlap).
  const rows = [];
  const seen = new Set();
  let handoverIssues = 0;
  for (const { entry, cached } of firstByKey.values()) {
    if (!cached || !Array.isArray(cached.issues)) continue;
    let entryHandovers = 0;
    for (const [pos, i] of cached.issues.entries()) {
      // An issue without a number (never from GitHub; a malformed cache) must not collapse into its neighbours.
      const ident = entry.repo + "#" + (i.number ?? "?" + pos);
      if (seen.has(ident)) continue;
      seen.add(ident);
      const labels = Array.isArray(i.labels) ? i.labels : [];
      if (labels.includes(HANDOVER_LABEL)) { handoverIssues++; entryHandovers++; continue; }
      rows.push({
        id: i.number != null ? "#" + i.number : "#?",
        repo: entry.repo,
        url: i.url ?? null,
        text: i.title ?? "",
        priority: priorityFromLabels(labels),
        file: entry.file,
        line: null,
        kind: "github",
        labels,
        sources: [{ file: entry.file, line: null }],
        ...(entry.stale ? { stale: true } : {}),
      });
    }
    if (entryHandovers) entry.handoverIssues = entryHandovers;
  }

  const summed = entries.filter((e) => e.status === "counted" && e.inSum !== false);
  const asOfs = entries.map((e) => Date.parse(e.fetchedAt)).filter(Number.isFinite);
  const asOfMs = asOfs.length ? Math.min(...asOfs) : null;
  const now = Date.now();
  return {
    entries,
    rows,
    handoverIssues,
    summary: {
      cache: { path: cache.path ?? null, present: !!cache.present, error: cache.error ?? null, writtenAt: cache.writtenAt ?? null, ageMs: cache.ageMs ?? null },
      // The oldest successful read among the trackers: "as of" must not claim to be fresher than its stalest part.
      asOf: asOfMs === null ? null : new Date(asOfMs).toISOString(),
      asOfAgeMs: asOfMs === null ? null : Math.max(0, now - asOfMs),
      trackers: entries.length,
      // null when trackers exist but none was read: "no tracker answered" must never render as "0 open"
      // (rule:discernment-checks §2 — found by the R4 network-off check, 2026-10-19).
      openIssues: summed.length || !entries.length ? summed.reduce((n, e) => n + e.open, 0) : null,
      rankedIssues: rows.length,
      handoverIssues,
      counted: entries.filter((e) => e.status === "counted").length,
      unreadable: entries.filter((e) => e.status === "unreadable").length,
      unsupported: entries.filter((e) => e.status === "unsupported").length,
      notFetched: entries.filter((e) => e.status === "not-fetched").length,
      stale: entries.filter((e) => e.stale).length,
    },
  };
}

export function backlog({ searchRoots, stateDir, trackerCache } = {}) {
  const discovery = discoverBacklogFiles(searchRoots ? { searchRoots } : undefined);

  const stateFiles = discovery.stateMd.map((f) => {
    const { text, error } = readTextSafe(f);
    // ADDITIVE (task brief Task 1): `sha256` is a NEW key on every record.
    // Every existing branch below is untouched except for the one extra key
    // appended at each return -- `discoverBacklogFiles`'s own comment blesses
    // this shape ("existing callers read only the keys they know, so widening
    // the result cannot change backlog's behaviour"). Three, and only three,
    // outcomes for this field: a 64-hex digest when the text was read; `null`
    // when `readTextSafe` reported an error (the `error` key already carries
    // the reason, so `sha256: null` here is redundant-but-explicit, never a
    // fourth undocumented state); and simply ABSENT as a key when the file was
    // never in the walk's result at all (a fact `rollup.mjs` establishes by
    // checking file EXISTENCE, not by inspecting this array for a missing sha).
    if (error) return { file: f, error, format: "unreadable", items: [], sha256: null };
    // POINTER STUBS FIRST, exactly as parseTodoLikeFile does at the top of its
    // own dispatch. This branch did not make the call, and the predicate was
    // right about every one of them — so seven signposts reported
    // `state-live-sections, 0 open`, which is indistinguishable from a project
    // that genuinely has no open work. `0 open` is the reading that makes work
    // disappear. Filed as N56; the gap survived because the check was written
    // once for the checkbox/id-keyed paths and this reader was added later.
    if (isPointerStubText(text)) {
      const target = pointerStubTarget(text);
      return {
        file: f,
        error: null,
        format: "pointer-stub",
        detail: target
          ? `pointer stub — state lives at ${target}`
          : "pointer stub — state lives elsewhere (target not named)",
        items: [],
        sha256: sha256OfText(text),
      };
    }
    const { items } = parseStateLiveSections(text, f);
    return { file: f, error: null, format: "state-live-sections", items, sha256: sha256OfText(text) };
  });

  function parseGeneric(files) {
    return files.map((f) => {
      const { text, error } = readTextSafe(f);
      if (error) {
        return { file: f, format: "unreadable", parsed: null, unparsed: `unreadable: ${error}`, stub: false, items: [], sha256: null };
      }
      // Same additive contract as stateFiles above: `parseTodoLikeFile`'s
      // return shape (checkbox / id-keyed / pointer-stub / stub / unrecognised)
      // is untouched; `sha256` is spread in from OUTSIDE it, over the text this
      // function already holds, so parseTodoLikeFile itself never needs to know
      // hashing exists.
      return { ...parseTodoLikeFile(text, f), sha256: sha256OfText(text) };
    });
  }

  const todoFiles = parseGeneric(discovery.todosMd);
  const issueFiles = parseGeneric(discovery.issuesMd);

  const allRawItems = [
    ...stateFiles.flatMap((f) => f.items),
    ...todoFiles.flatMap((f) => f.items),
    ...issueFiles.flatMap((f) => f.items),
  ];

  for (const item of allRawItems) item.priority = extractPriority(item.text);

  const { items: dedupedItems, mergedCount } = dedupeItems(allRawItems);
  dedupedItems.sort((a, b) => {
    const pa = a.priority ?? 99;
    const pb = b.priority ?? 99;
    if (pa !== pb) return pa - pb;
    return 0; // stable: preserve discovery order otherwise
  });

  const genericFiles = [...todoFiles, ...issueFiles];
  const parsedFiles = genericFiles.filter((f) => f.format !== "unrecognised" && f.format !== "unreadable").length;
  const unparsedFileList = genericFiles.filter((f) => f.format === "unrecognised" || f.format === "unreadable");
  const stubFiles = genericFiles.filter((f) => f.stub).length;
  const parsedItems = genericFiles.reduce((sum, f) => sum + (f.open ?? 0), 0) + stateFiles.reduce((sum, f) => sum + f.items.length, 0);
  // ADDITIVE aggregate for the reader's third state (R1): entries under an
  // unreviewed heading, excluded from `parsedItems`/`open` above. `?? 0`
  // because `unrecognised` reports `proposed: null` (G2 — no claim, not a
  // zero claim) and must not silently count as zero staged work either.
  const proposedItems = genericFiles.reduce((sum, f) => sum + (f.proposed ?? 0), 0);

  // Handovers are reported as SECTIONS with a discharge state, not folded into
  // `ranked` items. A handover is a briefing, not a task line: merging it into
  // the item list would put "Four repos carry uncommitted propagation fixes"
  // beside "TM-015 Daily sky timelapse video" and rank them together.
  const handovers = foldHandovers(discovery.handoverMd ?? []);

  // GITHUB (#104, R4). A register that delegates to a tracker holds no items here; the work lives in
  // GitHub issues. `mergeTrackerCache` turns the LAST REFRESH (a cache file) into `ranked` rows. This
  // function never spawns gh -- doctor, the monitor, digest, the dashboard and the rollup all call it,
  // and none of them may wait on a network. `trackerCache` is an injection seam for tests.
  const delegatedList = genericFiles
    .filter((f) => f.format === "delegated")
    .map((f) => ({ file: f.file, delegatedTo: f.delegatedTo }));
  const gh = mergeTrackerCache(
    delegatedList,
    trackerCache ?? readTrackerCache(stateDir ? { stateDir } : undefined),
  );
  // Handover-labelled issues are briefings, not task lines (Phase 4b decision 3): never ranked, counted here.
  handovers.github = { open: gh.handoverIssues };
  const ranked = [...dedupedItems, ...gh.rows];
  ranked.sort((a, b) => {
    const pa = a.priority ?? 99;
    const pb = b.priority ?? 99;
    return pa - pb; // stable: discovery order, then GitHub rows, within a priority
  });

  return {
    generatedAt: new Date().toISOString(),
    stateFiles,
    todoFiles,
    issueFiles,
    handovers,
    dropped: discovery.dropped,
    budgetExceeded: discovery.budgetExceeded,
    totals: {
      stateFilesRead: stateFiles.length,
      todoFilesRead: todoFiles.length,
      issueFilesRead: issueFiles.length,
      parsedFiles,
      unparsedFiles: unparsedFileList.length,
      stubFiles,
      parsedItems,
      proposedItems,
      unparsedFileList: unparsedFileList.map((f) => ({ file: f.file, reason: f.unparsed })),
      // PR-034. A delegated register parses as 0 open because its work is not in
      // the file; the destination is what keeps that from reading as "nothing to
      // do". Listed here, network-free, so every renderer can name it. Counting
      // the tracker is a separate, opt-in call: readDelegatedTrackers().
      delegated: delegatedList,
      // The cache's view of those trackers: per-register status, and the cache's age.
      trackers: { entries: gh.entries, ...gh.summary },
    },
    ranked,
    mergedCount,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// --affects <scope> — a scoped INDEX over the tree-wide walk, never a copy.
//
// Measured 2026-08-27: 31 of 63 entries in propagate's own ISSUES.md name a
// DIFFERENT repo. N53 is an issue about `astro-platform/scripts/hygiene/lib/
// size-caps.sh`, filed here, invisible to anyone standing in that workspace.
//
// That is not a propagation gap. Copying issues downward would create a second
// register to keep in sync — the two-ledger problem already filed as A2. What
// was missing is the ability to ask a scoped question of data already walked:
// rule:delegation-criteria §2, derive on demand rather than remember.
// ─────────────────────────────────────────────────────────────────────────────

/** Every path segment appearing in any discovered register path. */
export function repoSegments(result) {
  const seen = new Set();
  const paths = [
    ...(result.stateFiles ?? []).map((f) => f.file),
    ...(result.todoFiles ?? []).map((f) => f.file),
    ...(result.issueFiles ?? []).map((f) => f.file),
    ...(result.handovers?.files ?? []).map((f) => f.file),
  ];
  for (const p of paths) {
    for (const seg of String(p).split("/")) {
      if (seg && seg !== "." && !seg.endsWith(".md")) seen.add(seg);
    }
  }
  return seen;
}

export function affectsMatcher(name) {
  const needle = String(name).toLowerCase();
  return {
    inPath: (file) => {
      const f = String(file ?? "").toLowerCase();
      return f.includes(`/${needle}/`) || f.startsWith(`${needle}/`);
    },
    inText: (text) => String(text ?? "").toLowerCase().includes(needle),
  };
}

/**
 * Reconstruct each ranked item's BODY from the file it came from.
 *
 * Ranked items carry `text` = the heading only. Matching on that alone found 2
 * cross-filed items for `astro-platform` where bodies find 24 — because an issue
 * titled "N53 · The size-cap check reads STATE.md at the pre-move path" never
 * names the repo it is entirely about. A title-only reader reports a small,
 * plausible, wrong number: rule:discernment-checks §6.
 *
 * Items within a file are contiguous, so an item's body runs from its own line
 * to the line before the next item in that same file.
 *
 * An UNREADABLE file yields no entry rather than an empty string, so the caller
 * can tell "no match" from "never looked" — §2, absence must be attributable.
 */
export function bodiesByItem(ranked, readFile) {
  const read = readFile ?? ((f) => readFileSync(f, "utf8"));
  const byFile = new Map();
  for (const it of ranked ?? []) {
    // A GitHub row has no line in its register (line: null) and no body there: including it would
    // sort to line 0 and cut the previous item's body short.
    if (!it.file || it.kind === "github") continue;
    if (!byFile.has(it.file)) byFile.set(it.file, []);
    byFile.get(it.file).push(it);
  }
  const bodies = new Map();
  for (const [file, items] of byFile) {
    let lines;
    try {
      lines = String(read(file)).split("\n");
    } catch {
      continue;
    }
    items.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    for (let i = 0; i < items.length; i++) {
      const start = Math.max(0, (items[i].line ?? 1) - 1);
      const end = i + 1 < items.length ? Math.max(start, (items[i + 1].line ?? lines.length) - 1) : lines.length;
      bodies.set(items[i], lines.slice(start, end).join("\n"));
    }
  }
  return bodies;
}

/**
 * Split ranked items and handover sections by scope. MUTATES `result` (the
 * caller owns a fresh object from `backlog()`), and returns the stats.
 *
 * `filedElsewhere` is the answer that matters: work recorded about this scope,
 * in someone else's register, that you cannot reach by opening your own.
 */
export function filterByAffects(result, name, readFile) {
  const { inPath, inText } = affectsMatcher(name);
  const rankedBefore = (result.ranked ?? []).length;
  const bodies = bodiesByItem(result.ranked ?? [], readFile);

  let bodyless = 0;
  const own = [], foreign = [];
  for (const it of result.ranked ?? []) {
    const paths = [it.file, ...(it.sources ?? []).map((s) => s.file)];
    if (paths.some((p) => inPath(p))) { own.push(it); continue; }
    // A GitHub issue's body is not on disk; match on what the row carries (repo, title, labels).
    const body = it.kind === "github" ? [it.repo, it.text, ...(it.labels ?? [])].join(" ") : bodies.get(it);
    if (body === undefined) bodyless++;
    if (inText(body ?? it.text)) foreign.push(it);
  }
  result.ranked = [...foreign, ...own];

  let hoBefore = 0, hoForeign = 0;
  if (result.handovers?.files) {
    for (const f of result.handovers.files) {
      const secs = f.sections ?? [];
      hoBefore += secs.length;
      f.sections = secs.filter((sec) => {
        const hay = `${sec.title ?? ""} ${sec.doneWhen ?? ""} ${sec.body ?? ""}`;
        const match = inText(hay) || inPath(f.file);
        if (match && !inPath(f.file)) hoForeign++;
        return match;
      });
    }
    result.handovers.files = result.handovers.files.filter((f) => (f.sections ?? []).length > 0);
  }

  // PR-034: a delegated register belongs to the scope its FILE is in, or whose
  // tracker URL names it. Filtered here, before --trackers runs, so a scoped view
  // neither names nor queries a tracker outside its scope.
  if (Array.isArray(result.totals?.delegated)) {
    result.totals.delegated = result.totals.delegated.filter((d) => inPath(d.file) || inText(d.delegatedTo ?? ""));
    // The cache's per-register view follows the same scope, or a scoped run would name trackers it excluded.
    if (Array.isArray(result.totals.trackers?.entries)) {
      const kept = new Set(result.totals.delegated.map((d) => d.file + "|" + d.delegatedTo));
      result.totals.trackers.entries = result.totals.trackers.entries.filter((e) => kept.has(e.file + "|" + e.delegatedTo));
    }
  }

  return {
    scope: name,
    rankedBefore,
    filedElsewhere: foreign.length,
    filedHere: own.length,
    handoverSectionsBefore: hoBefore,
    handoverSectionsElsewhere: hoForeign,
    bodylessItems: bodyless,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// --brief — the planning-shaped grouping.
//
// Full `backlog` output is 120 KB, of which 107 KB is the ranked list at a mean
// 209 chars per item. It exceeded the tool output limit twice in one session and
// had to be spilled to a file both times — which made the ONE derivation
// carrying open work the one you could not put in front of a planner.
//
// Pure so it can be tested. The renderer in cli.mjs only prints what this
// returns; every decision that could LOSE an item lives here.
// ─────────────────────────────────────────────────────────────────────────────

export const BRIEF_TRUNC = 90;

/**
 * The caveat that must travel with any priority count, in ONE place so the CLI and the dashboard cannot word it
 * differently. A filtered view hides the gap: "P0+P1 = 16" reads as "there are 16 important things" when most items are
 * simply unclassified, so the denominator is stated. Returns the two halves because the CLI colours them differently;
 * the dashboard joins them with an em dash.
 *
 * @param {number} none    items carrying no priority
 * @param {number} listed  items listed
 * @returns {{head: string, tail: string}|null} null when nothing is unprioritised (there is no caveat to make)
 */
export function priorityCaveat(none, listed) {
  if (!(none > 0)) return null;
  return { head: `${none} of ${listed} carry NO priority`, tail: `so "${listed - none} prioritised" is a floor, not a ranking` };
}

/**
 * @returns {{ groups: Map<string, Array>, truncated: number, byPriority: object,
 *             listed: number }}
 *
 * `listed` MUST equal `ranked.length`. Grouping and truncation shorten TEXT;
 * neither may drop an item. A digest that quietly loses rows is worse than no
 * digest, so the count is returned for the caller to assert on rather than
 * trusted (rule:discernment-checks §2).
 */
export function groupForBrief(ranked, { trunc = BRIEF_TRUNC, workspaceOf } = {}) {
  const wsOf = workspaceOf ?? ((f) => String(f ?? "").split("/")[0] || "(unknown)");
  const groups = new Map();
  const byPriority = { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0, none: 0 };
  let truncated = 0, listed = 0;

  for (const item of ranked ?? []) {
    const ws = wsOf(item.file);
    if (!groups.has(ws)) groups.set(ws, []);

    // Collapse whitespace first: several registers wrap an entry across lines,
    // and without this a "90 char" line can render as four.
    let text = String(item.text ?? "").replace(/\s+/g, " ").trim();
    if (item.kind === "github") text = `${item.id} ${text}`;
    if (text.length > trunc) { text = text.slice(0, trunc - 1) + "…"; truncated++; }

    groups.get(ws).push({ ...item, briefText: text });
    listed++;

    const k = item.priority === null || item.priority === undefined ? "none" : `P${item.priority}`;
    if (byPriority[k] !== undefined) byPriority[k]++;
  }

  // Biggest group first — that is where the work is, and a planner scanning a
  // digest reads from the top.
  const sorted = new Map([...groups].sort((a, b) => b[1].length - a[1].length));
  return { groups: sorted, truncated, byPriority, listed };
}

/**
 * #408: readers declared here are checked by tests/unit/blind-readers.test.mjs. `hostile(h)` returns the argument
 * list for an input the reader must NOT recognise (h: {dir, junk, junkText}: a directory, a garbage file, its text);
 * the reader must answer with an unread result (lib/core/unread.mjs `isUnread`) or throw, never a bare 0 or `ok`.
 */
export const READER = {
  parseTodoLikeFile: { hostile: (h) => [h.junkText, "hostile.md"] },
  parseStateLiveSections: { hostile: (h) => [h.junkText, "hostile.md"] },
};
