/**
 * The `day close` view of board fields (propagate#460): the open-item gaps of every board, as a printed section and a
 * `waiting` row. READ-ONLY by construction: this module calls `runFill` with `apply: false` and has no path to a write;
 * filling stays `propagate board fill --apply`, a person's call.
 *
 * ABSENCE IS ATTRIBUTABLE. A board that could not be read is named, never counted as having no gaps; a listing that failed
 * is named too. `ok` is false whenever anything could not be read.
 *
 * Closed items' unmeasured Minutes and Tokens are not here: day close's section (d) owns them.
 */
import { defaultGh, ghJson } from "./fields.mjs";
import { OPEN_FIELDS, loadBoardDefaults, runFill } from "./fill.mjs";

/**
 * Pure: turn `runFill` boards into the summary the day close prints and `waiting` shows.
 * @param {{boards: object[], error?: string}} run
 * @returns {{ok: boolean, boardsRead: number, failed: {board: number|string, error: string}[], perBoard: {board: number, counts: object}[], totals: object, gapItems: number}}
 */
export function summariseBoardFields(run) {
  const failed = [];
  if (run.error) failed.push({ board: "all", error: run.error });
  const perBoard = [];
  const totals = {};
  let boardsRead = 0;
  for (const r of run.boards ?? []) {
    if (!r.ok) { failed.push({ board: r.board, error: r.error }); continue; }
    boardsRead++;
    const counts = {};
    for (const f of OPEN_FIELDS) if (r.open_empty?.[f]) { counts[f] = r.open_empty[f]; totals[f] = (totals[f] ?? 0) + r.open_empty[f]; }
    if (Object.keys(counts).length) perBoard.push({ board: r.board, counts });
  }
  return { ok: failed.length === 0, boardsRead, failed, perBoard, totals, gapItems: Object.values(totals).reduce((a, b) => a + b, 0) };
}

const fmtCounts = (c) => OPEN_FIELDS.filter((f) => c[f]).map((f) => `${f} ${c[f]}`).join(", ");

/**
 * The `waiting` row, or null when there is nothing to say (no gaps and every board read).
 * Shape is waiting.mjs's: {kind, what, url, recommendation, answer}.
 */
export function boardFieldsRow(sum, { date = null } = {}) {
  if (sum.ok && !sum.perBoard.length) return null;
  const parts = [];
  for (const b of sum.perBoard) parts.push(`board ${b.board}: ${fmtCounts(b.counts)}`);
  for (const f of sum.failed) parts.push(f.board === "all" ? `COULD NOT LIST BOARDS: ${f.error}` : `board ${f.board} COULD NOT BE READ: ${f.error}`);
  const fillable = sum.perBoard.length > 0;
  return {
    kind: "board-fields",
    what: `open items with empty board fields${date ? ` (day close ${date})` : ""}: ${parts.join("; ")}`,
    url: "",
    recommendation: fillable
      ? "run `propagate board fill --all --apply` to fill the rule's fields (Status, Goal, Model); Size and Priority are judged by a person"
      : "re-run `propagate board fill --all --check` once the board can be read",
    answer: "approve",
  };
}

/** Printed section. Never empty: the no-gaps line names how many boards were read. */
export function renderBoardFields(sum) {
  const L = [];
  if (sum.perBoard.length) {
    L.push(`board fields: ${sum.gapItems} empty field value(s) on open items (${sum.boardsRead} boards read)`);
    for (const b of sum.perBoard) L.push(`  board ${b.board}: ${fmtCounts(b.counts)}`);
    L.push(`  by field: ${fmtCounts(sum.totals)}`);
    L.push("  fill the rule's fields with: propagate board fill --all --apply (Size and Priority are judged, never filled)");
  } else if (sum.ok) L.push(`board fields: no open-item gaps (${sum.boardsRead} boards read)`);
  else L.push(`board fields: no gaps found on the ${sum.boardsRead} board(s) that could be read`);
  for (const f of sum.failed) L.push(f.board === "all" ? `  COULD NOT LIST BOARDS: ${f.error}` : `  board ${f.board} COULD NOT BE READ: ${f.error}`);
  if (!sum.ok) L.push("  the board fields check is incomplete: a read failed, so this is not a clean result");
  return L;
}

/**
 * Read every open board of the owner (a dry run) and summarise. Never throws: a failure is a `failed` entry.
 * @param {{owner?: string|null, gh?: Function, sleep?: Function, env?: object, boardDefaults?: string|null}} [o]
 */
export async function readBoardFields({ owner = null, gh, sleep, env = process.env, boardDefaults = null } = {}) {
  try {
    const g = gh ?? defaultGh(env);
    let who = owner ?? env.PROPAGATE_BOARD_OWNER ?? null;
    if (!who) {
      try { who = ghJson(["api", "user"], { gh: g, ...(sleep ? { sleep } : {}) })?.login ?? null; } catch (e) { return summariseBoardFields({ boards: [], error: `could not read the signed-in user (${e.message})` }); }
      if (!who) return summariseBoardFields({ boards: [], error: "could not read the signed-in user" });
    }
    const { defaults, reason } = await loadBoardDefaults(boardDefaults);
    const run = await runFill({ owner: who, boards: [], all: true, apply: false, gh: g, sleep, defaults: defaults ?? null, defaultsReason: reason ?? null });
    return summariseBoardFields(run);
  } catch (e) {
    return summariseBoardFields({ boards: [], error: `board fields check crashed (${e?.message ?? e})` });
  }
}
