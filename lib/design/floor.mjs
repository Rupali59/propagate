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
import { compileGlobs, isUiPath, normalizePath } from "./ui-paths.mjs";

export const BASE_FLOOR = 0.75;
export const OVERRIDE_PATH = ".impeccable/propagate.json";

const SCORE_LINE = /^[ \t]*critique:[ \t]*(\d+(?:\.\d+)?)[ \t]*\/[ \t]*(\d+(?:\.\d+)?)[ \t]+(\S+)[ \t]*$/gim;
const UNTRIAGED_LINE = /^[ \t]*untriaged:[ \t]*(\d+)[ \t]*$/im;

/** The score lines and the untriaged count in a PR body. @returns {{scores: Array<{total: number, max: number, target: string}>, untriaged: number|null}} */
export function parseBody(body) {
  const text = String(body ?? "").replace(/\r\n?/g, "\n");
  const scores = [...text.matchAll(SCORE_LINE)].map((m) => ({ total: Number(m[1]), max: Number(m[2]), target: normalizePath(m[3]).replace(/\/+$/, "") }));
  const u = UNTRIAGED_LINE.exec(text);
  return { scores, untriaged: u ? Number(u[1]) : null };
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
    if (Array.isArray(g) && g.every((x) => typeof x === "string" && x.trim())) out.uiGlobs = g.map((x) => x.trim());
    else out.warnings.push(`ui_globs in ${OVERRIDE_PATH} is not a list of non-empty strings; ignored`);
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
 * @returns {{code: 0|1, lines: string[], failures: string[], uiFiles: string[], floor: number}}
 */
export function evaluateFloor({ files, body, override, overrideUntracked = false }) {
  const lines = [];
  const failures = [];
  const extra = compileGlobs(override.uiGlobs);
  const uiFiles = files.map(normalizePath).filter((f) => isUiPath(f, extra));
  const floor = override.floor;
  for (const w of override.warnings) lines.push(`warning: ${w}`);
  if (overrideUntracked) lines.push(`override untracked: .impeccable/ is gitignored at the base commit, so a project floor kept there is not seen; floor ${BASE_FLOOR} used`);
  if (!uiFiles.length) return { code: 0, lines: [...lines, `not a UI change: ${files.length} changed file(s), none a UI path; nothing to check`], failures, uiFiles, floor };

  const { scores, untriaged } = parseBody(body);
  lines.push(`UI change: ${uiFiles.length} UI file(s) of ${files.length}; floor ${fmt(floor)}`);
  if (!scores.length) failures.push("the PR body has no `critique: <total>/<max> <target_path>` line; a UI change reports one per surface");
  for (const s of scores) {
    if (!(s.max > 0)) failures.push(`critique line for ${s.target} has max ${s.max}; a score needs a positive max`);
    else if (s.total > s.max) failures.push(`critique line for ${s.target} has ${s.total}/${s.max}; the total cannot exceed the max`);
    else if (s.total < floor * s.max - 1e-9) failures.push(`${s.target} scores ${s.total}/${s.max} (${fmt(s.total / s.max)}), below the floor ${fmt(floor)}`);
    else lines.push(`${s.target} scores ${s.total}/${s.max} (${fmt(s.total / s.max)}), at or above the floor`);
  }
  const uncovered = uiFiles.filter((f) => !scores.some((s) => covers(s.target, f)));
  if (scores.length && uncovered.length) failures.push(`${uncovered.length} changed UI file(s) fall under no critique line's target_path: ${uncovered.join(", ")}`);
  if (untriaged === null) lines.push("no `untriaged: <n>` line; counted as 0");
  else if (untriaged > 0) failures.push(`untriaged: ${untriaged}; every detector finding is triaged (real, or a false positive per theme) whatever the score`);
  for (const f of failures) lines.push(`fail: ${f}`);
  return { code: failures.length ? 1 : 0, lines, failures, uiFiles, floor };
}
