/**
 * handovers.mjs — handover sections, and which of them anyone has scoped.
 *
 * WHY THIS EXISTS. `HANDOVERS.md` is 1,085 lines with ZERO status markers of
 * any kind; resolutions are appended as new dated sections rather than marking
 * the item they resolve. So the file records what happened and cannot record
 * that it was handled — the same defect as a ledger with no close path, in
 * prose form.
 *
 * Measured 2026-08-22: its 2026-08-17 section names its own discharge
 * condition in prose — "my edits are exactly the files with an mtime between
 * 19:02 and 19:14". Running that by hand showed film-media, design-studio and the hub
 * clean but astro-practice still holding 3 such files, five days on. The
 * condition existed and was correct; it had simply never been written as
 * something a reader could find.
 *
 * THIS MODULE DOES NOT RUN THE CONDITION, and that is deliberate rather than
 * lazy. Deriving "closed" would mean executing shell written inside a markdown
 * file — a hole wide enough to drive anything through, and against the tool's
 * stated posture: it never edits a downstream, it tells a human. The condition
 * is REPORTED so a person runs it.
 *
 *     ## <date> · <title>
 *     **Done when:** <a condition someone can run>     -> open
 *     **Resolved:** <date> — <what happened>            -> closed
 *     **Moved:** <date> → <url>                         -> moved
 *     (neither)                                         -> unknown
 *
 * THREE STATES (plus `moved`, below), NEVER TWO. Defaulting the third to "closed" would report a
 * thousand lines of unscoped prose as finished; defaulting it to "open" would
 * claim every historical note is outstanding. Neither is true. `unknown` means
 * nobody has said what would finish it, which is the honest description of
 * almost the whole file and is exactly the kind of absence
 * rule:discernment-checks §2 requires be named rather than guessed.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { scanStructure, markerInWindow } from "../docs/tokens.mjs";

/**
 * A section heading, in EITHER shape the tree actually uses.
 *
 *   ## 2026-08-17 · Title     the long append-only HANDOVERS.md, dated
 *   ## 1 · Title              a dated HANDOVER-*.md, numbered within the file
 *
 * The first version required a date, and reported **0 sections for
 * Motherboard/HANDOVER-2026-08-14.md, which has 7** — a file full of real work
 * reading as empty. That is the precise hazard `backlog.mjs`'s own header
 * warns about ("a parser that silently returns 0 for a shape it does not
 * recognise reports 'nothing open' for a file full of real work"), committed
 * by the module being added to it.
 *
 * When the heading carries no date, the file's own date is used — a dated
 * handover names its date in the filename, so the section is still
 * identifiable.
 */
//
// Three id forms: a date, a number, or a short LETTER id (one capital letter plus
// up to two digits: E, V0, S, B, W, R). astro-darpan's goals use the letter ids,
// and its DECISIONS, STATE and issue bodies cite them, so renumbering was refused
// (2026-11-05). The letter form REQUIRES a separator and a space after it, so
// prose headings such as `## Notes`, `## TODO: …` or `## API docs` never parse as a
// section. Exported because goals.mjs splits section bodies and must use this
// same pattern: two copies drifted once already, and a body split by a different
// regex than the headings pairs every later body with the wrong goal.
export const SECTION_RE =
  /^##\s+(?:(\d{4}-\d{2}-\d{2})|(\d+)|([A-Z]\d{0,2})(?=\s*[·\-–—:]\s))\s*[·\-–—:.]?\s*(.*)$/;

/** `HANDOVER-doppler-import-2026-08-20.md` -> `2026-08-20`. */
const FILE_DATE_RE = /(\d{4}-\d{2}-\d{2})/;

/** Bold or plain, colon-terminated. Tolerates the markup the file actually uses. */
const DONE_WHEN_RE = /^\s*\*{0,2}Done when:?\*{0,2}\s*:?\s*(.+)$/i;
const RESOLVED_RE = /^\s*\*{0,2}Resolved:?\*{0,2}\s*:?\s*(.+)$/i;
// `**Moved:** 2026-10-17 → https://github.com/o/r/issues/1`. The date AND the
// arrow AND a destination are required: a bare "Moved: to the other repo" is
// prose, and `moved` is a claim that the work now lives somewhere countable.
const MOVED_RE = /^\s*\*{0,2}Moved:?\*{0,2}\s*:?\s*(\d{4}-\d{2}-\d{2}\s*(?:→|->)\s*\S.*)$/i;

/**
 * How many non-empty lines after a heading may still carry a section-level
 * marker.
 *
 * WITHOUT THIS BOUND THE PARSER LIES, and it did: run against the live
 * 1,085-line HANDOVERS.md it reported 2 sections closed, and BOTH were false.
 * One matched a sub-item's `**Resolved:** 2026-08-15 ...` deep in a section
 * body; the other matched the word mid-sentence in flowing prose. A
 * section-level marker belongs directly under its heading — anything further
 * down is discussion about resolutions, not a declaration that this section is
 * resolved.
 *
 * `closed` is the one state that must never be wrong, because it is the only
 * one that makes work disappear.
 */
const MARKER_WINDOW = 3;

/**
 * FOURTH STATE, `moved` (2026-10-17, R1). Work that LEFT this file for a tracker
 * is not work that FINISHED, so `moved` is never counted as closed: `closed` is
 * the one state that makes work disappear, and a moved section is still live at
 * its destination. Precedence when several markers share the window:
 * `Resolved` (explicit finish) > `Moved` (work left) > `Done when` (open).
 * Same window, same fence rule as the other markers.
 */

/**
 * Fence handling moved to `lib/docs/tokens.mjs` 2026-09-24 (PR-003 3b), which
 * now owns the heading scan, the fence rule and the marker window for every
 * register reader. The N51 record and the reason fenced lines CONSUME the window
 * without being matched live with the code there, in one place, rather than in a
 * second copy here.
 *
 * MARKER_WINDOW above stays: the window LOGIC is centralised, but its VALUE
 * belongs to this document kind and is passed in.
 */

/**
 * Parse one handover file into dated sections with a discharge state.
 *
 * Never throws. An unreadable file returns `error` set and `totals: null` —
 * distinct from a readable file with no sections, which returns a real
 * `{open: 0, closed: 0, unknown: 0, moved: 0}`. "Found nothing" and "could not look" are
 * different facts and the caller must be able to tell them apart.
 *
 * @param {string} filePath
 * @returns {{file: string, error: string|null, sections: Array<{date: string, title: string, status: "open"|"closed"|"unknown"|"moved", doneWhen: string|null, resolved: string|null, moved: string|null, line: number}>, totals: {open: number, closed: number, unknown: number, moved: number}|null}}
 */
export function parseHandovers(filePath) {
  if (!existsSync(filePath)) {
    return { file: filePath, error: `not found: ${filePath}`, sections: [], totals: null };
  }
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    return { file: filePath, error: `unreadable: ${err.message}`, sections: [], totals: null };
  }

  const lines = text.split("\n");
  const sections = [];
  let current = null;
  let sinceHeading = 0; // non-empty lines seen since the current heading

  const close = () => {
    if (!current) return;
    current.status = current.resolved ? "closed" : current.moved ? "moved" : current.doneWhen ? "open" : "unknown";
    sections.push(current);
    current = null;
  };

  // ROUTED THROUGH lib/docs/tokens.mjs 2026-09-24 (PR-003 3b). This loop used to
  // hand-roll the fence tracking, heading scan and marker window the tokenizer
  // now owns. It was the ONLY other module in lib/ carrying a window, so this
  // takes that logic from two copies to one. The bounds are unchanged because
  // they came from HERE: MARKER_WINDOW and the fenced-lines-consume-the-window
  // rule are this module own paid-for knowledge, extracted rather than invented.
  const struct = scanStructure(lines.join("\n"));
  const fileDate = (FILE_DATE_RE.exec(path.basename(filePath)) || [])[1] || null;

  for (const h of struct.headings) {
    const m = SECTION_RE.exec(lines[h.line - 1]);
    if (!m) continue; // a heading, but not a dated section heading
    close();
    current = {
      date: m[1] || fileDate,
      ordinal: m[2] ? Number(m[2]) : null,
      label: m[3] || null,
      title: (m[4] || "").trim(),
      status: "unknown",
      doneWhen: null,
      resolved: null,
      moved: null,
      line: h.line,
    };
    const d = markerInWindow(lines, h.line, MARKER_WINDOW, DONE_WHEN_RE);
    if (d) current.doneWhen = d.value;
    const r = markerInWindow(lines, h.line, MARKER_WINDOW, RESOLVED_RE);
    if (r) current.resolved = r.value;
    const mv = markerInWindow(lines, h.line, MARKER_WINDOW, MOVED_RE);
    if (mv) current.moved = mv.value;
  }
  close();

  const totals = { open: 0, closed: 0, unknown: 0, moved: 0 };
  for (const s of sections) totals[s.status] += 1;

  return { file: filePath, error: null, sections, totals };
}

/** `HANDOVERS.md` or a dated `HANDOVER-*.md`, as found beside each other. */
export function isHandoverFile(name) {
  return name === "HANDOVERS.md" || (name.startsWith("HANDOVER") && name.endsWith(".md"));
}

/**
 * Fold many handover files into one report.
 *
 * Files that could not be read are kept in `unreadable` rather than dropped:
 * a fold that silently omits them reports a smaller, cleaner-looking backlog
 * than actually exists, which is the failure this whole module is about.
 *
 * @param {string[]} files
 */
export function foldHandovers(files) {
  const parsed = [];
  const unreadable = [];
  const totals = { open: 0, closed: 0, unknown: 0, moved: 0 };
  for (const f of files) {
    const r = parseHandovers(f);
    if (r.error) {
      unreadable.push({ file: f, reason: r.error });
      continue;
    }
    parsed.push(r);
    for (const k of Object.keys(totals)) totals[k] += r.totals[k];
  }
  return { files: parsed, unreadable, totals, filesScanned: files.length };
}

/** Relative-to-a-root display path, for report lines. */
export function shortPath(file, root) {
  return root && file.startsWith(root) ? path.relative(root, file) : file;
}

/**
 * #408: readers declared here are checked by tests/unit/blind-readers.test.mjs. `hostile(h)` returns the argument
 * list for an input the reader must NOT recognise (h: {dir, junk, junkText}: a directory, a garbage file, its text);
 * the reader must answer with an unread result (lib/core/unread.mjs `isUnread`) or throw, never a bare 0 or `ok`.
 */
export const READER = {
  parseHandovers: { hostile: (h) => [h.dir] },
};
