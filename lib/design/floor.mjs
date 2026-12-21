/**
 * lib/design/floor.mjs: the craft floor a UI change must reach, as pure decisions (propagate#528 step 2).
 *
 * THE FLOOR. A PR that changes a rendered surface, including an old one it only touches, reaches `total / max >= 0.75` on its
 * critique, where `max` already leaves out the heuristics marked not applicable (30/40 and 24/32 both pass). A project may set
 * a higher floor in `.impeccable/propagate.json` (`critique_floor`, a number above 0.75 and at most 1), read at the PR's BASE
 * so a PR cannot lower its own floor. The file is ours and sits beside impeccable's `config.json` because impeccable raises a
 * `config-unknown-keys` finding for any key it does not know.
 *
 * WHAT IS READ. The PR body, as text: one `critique: <total>/<max> <target_path>` line per surface, and `untriaged: <n>`. The
 * critique store itself is gitignored, so these are self-reported lines; that limit is accepted and stated in the rule.
 *
 * EXIT. 0 every check passes, or the PR touches no UI; 1 a check failed; 2 it could not read what it needs. Nothing here reads
 * a file or calls gh: lib/design/floor-read.mjs gathers the inputs.
 */
import { compileGlobs, isUiPath, normalizePath, tryGlob } from "./ui-paths.mjs";

export const BASE_FLOOR = 0.75;
export const OVERRIDE_PATH = ".impeccable/propagate.json";

const MARKER = String.raw`(?:(?:[-*+]|\d+[.)])[ \t]+)?`;
const KEY_LINE = new RegExp(String.raw`^[ \t]*${MARKER}(critique|untriaged):(.*)$`, "i");
const SCORE_REST = /^[ \t]*(\d+(?:\.\d+)?)[ \t]*\/[ \t]*(\d+(?:\.\d+)?)[ \t]+`?(\S+?)`?[ \t]*$/;
const UNTRIAGED_REST = /^[ \t]*(\d+)[ \t]*$/;
const quoted = (raw) => `"${String(raw).trim().slice(0, 120)}"`;

/** The body without HTML comments and fenced code blocks: a commented-out template or a pasted example must not pass the gate. */
export function visibleLines(body) {
  const text = String(body ?? "").replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const out = [];
  let fence = null;
  for (const line of text.split("\n")) {
    const f = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (!fence) out.push(line);
  }
  return out;
}

/**
 * The score and untriaged lines in a PR body. A line that starts with `critique:` or `untriaged:` (after an optional list marker)
 * and does not parse is returned in `malformed`, never dropped: a gate that skips what it cannot read passes the PR it could not read.
 * Several `untriaged` lines count as the highest.
 * @returns {{scores: Array<{total: number, max: number, target: string}>, untriaged: number|null, malformed: Array<{key: string, raw: string}>}}
 */
export function parseBody(body) {
  const scores = [];
  const malformed = [];
  let untriaged = null;
  for (const line of visibleLines(body)) {
    const m = KEY_LINE.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === "critique") {
      const r = SCORE_REST.exec(m[2]);
      if (r) scores.push({ total: Number(r[1]), max: Number(r[2]), target: normalizePath(r[3]).replace(/\/+$/, "") });
      else malformed.push({ key, raw: line });
    } else {
      const r = UNTRIAGED_REST.exec(m[2]);
      if (r) untriaged = Math.max(untriaged ?? 0, Number(r[1]));
      else malformed.push({ key, raw: line });
    }
  }
  return { scores, untriaged, malformed };
}

/**
 * The project override as read at the base commit. Never throws: a bad value is ignored with a warning and the base floor holds.
 * @param {string|null} text the file's text, or null when there is no file
 * @returns {{floor: number, uiGlobs: string[], warnings: string[]}}
 */
export function parseOverride(text) {
  const out = { floor: BASE_FLOOR, uiGlobs: [], warnings: [] };
  if (text === null || text === undefined) return out;
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch {
    out.warnings.push(`${OVERRIDE_PATH} at the base commit is not valid JSON; ignored, floor ${BASE_FLOOR} used`);
    return out;
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    out.warnings.push(`${OVERRIDE_PATH} at the base commit is not a JSON object; ignored, floor ${BASE_FLOOR} used`);
    return out;
  }
  if ("critique_floor" in cfg) {
    const v = cfg.critique_floor;
    if (typeof v === "number" && Number.isFinite(v) && v > BASE_FLOOR && v <= 1) out.floor = v;
    else out.warnings.push(`critique_floor ${JSON.stringify(v)} in ${OVERRIDE_PATH} is not a number above ${BASE_FLOOR} and at most 1; ignored, floor ${BASE_FLOOR} used`);
  }
  if ("ui_globs" in cfg) {
    const g = cfg.ui_globs;
    if (!Array.isArray(g)) out.warnings.push(`ui_globs in ${OVERRIDE_PATH} is not a list; ignored`);
    else {
      for (const x of g) {
        if (tryGlob(x)) out.uiGlobs.push(x.trim());
        else out.warnings.push(`ui_globs entry ${JSON.stringify(x)} in ${OVERRIDE_PATH} is not a compilable glob; that entry is ignored`);
      }
    }
  }
  return out;
}

/** True when a `.gitignore` text ignores `.impeccable/` and does not take it back. Plain patterns only: the common spellings. */
export function ignoresImpeccable(gitignore) {
  let ignored = false;
  for (const raw of String(gitignore ?? "").split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l.startsWith("#")) continue;
    if (/^!\/?\.impeccable(\/|$)/.test(l)) ignored = false;
    else if (/^\/?\.impeccable(\/(\*{1,2})?)?$/.test(l)) ignored = true;
  }
  return ignored;
}

const covers = (target, file) => file === target || file.startsWith(`${target}/`);
const fmt = (n) => String(Math.round(n * 1000) / 1000);

/**
 * @param {object} i
 * @param {string[]} i.files the PR's changed paths
 * @param {string} i.body
 * @param {{floor: number, uiGlobs: string[], warnings: string[]}} i.override
 * @param {boolean} [i.overrideUntracked] `.impeccable/` is gitignored at the base and no override file is tracked
 * @param {string[]} [i.notes] warnings the reader raised (a read it could not finish)
 * @returns {{code: 0|1, lines: string[], failures: string[], uiFiles: string[], floor: number}}
 */
export function evaluateFloor({ files, body, override, overrideUntracked = false, notes = [] }) {
  const lines = [];
  const failures = [];
  const extra = compileGlobs(override.uiGlobs);
  const uiFiles = files.map(normalizePath).filter((f) => isUiPath(f, extra));
  const floor = override.floor;
  for (const w of override.warnings) lines.push(`warning: ${w}`);
  for (const n of notes) lines.push(`warning: ${n}`);
  if (overrideUntracked) lines.push(`override untracked: .impeccable/ is gitignored at the base commit, so a project floor kept there is not seen; floor ${BASE_FLOOR} used`);
  if (!uiFiles.length) return { code: 0, lines: [...lines, `not a UI change: ${files.length} changed file(s), none a UI path; nothing to check`], failures, uiFiles, floor };

  const { scores, untriaged, malformed } = parseBody(body);
  lines.push(`UI change: ${uiFiles.length} UI file(s) of ${files.length}; floor ${fmt(floor)}`);
  for (const m of malformed) failures.push(`malformed ${m.key} line ${quoted(m.raw)}; it must read ${m.key === "critique" ? "`critique: <total>/<max> <target_path>`" : "`untriaged: <n>`"}`);
  if (!scores.length && !malformed.some((m) => m.key === "critique")) failures.push("the PR body has no `critique: <total>/<max> <target_path>` line; a UI change reports one per surface");
  const byTarget = new Map();
  for (const s of scores) byTarget.set(s.target, [...(byTarget.get(s.target) ?? []), s]);
  for (const [target, list] of byTarget) {
    const s = list[list.length - 1];
    if (list.length > 1) {
      const all = list.map((x) => `${x.total}/${x.max}`).join(" then ");
      const f = list[0];
      const near = list.length === 2 && f.max > 0 && Math.abs(f.total - floor * f.max) <= 2 + 1e-9;
      lines.push(`${target}: re-run, scores ${all}; the last one counts`);
      if (!near) failures.push(`${target} has ${list.length} scores (${all}); one re-run is accepted only when the first is within 2 points of the floor ${fmt(floor)}`);
    }
    if (!(s.max > 0)) failures.push(`critique line for ${target} has max ${s.max}; a score needs a positive max`);
    else if (s.total > s.max) failures.push(`critique line for ${target} has ${s.total}/${s.max}; the total cannot exceed the max`);
    else if (s.total < floor * s.max - 1e-9) failures.push(`${target} scores ${s.total}/${s.max} (${fmt(s.total / s.max)}), below the floor ${fmt(floor)}`);
    else lines.push(`${target} scores ${s.total}/${s.max} (${fmt(s.total / s.max)}), at or above the floor`);
  }
  const uncovered = uiFiles.filter((f) => !scores.some((s) => covers(s.target, f)));
  if (scores.length && uncovered.length) failures.push(`${uncovered.length} changed UI file(s) fall under no critique line's target_path: ${uncovered.join(", ")}`);
  if (untriaged === null) {
    if (!malformed.some((m) => m.key === "untriaged")) failures.push("the PR body has no `untriaged: <n>` line; unreported is not zero");
  } else if (untriaged > 0) failures.push(`untriaged: ${untriaged}; every detector finding is triaged (real, or a false positive per theme) whatever the score`);
  for (const f of failures) lines.push(`fail: ${f}`);
  return { code: failures.length ? 1 : 0, lines, failures, uiFiles, floor };
}
