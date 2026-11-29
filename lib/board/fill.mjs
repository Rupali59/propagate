/**
 * The rule that fills a board's EMPTY fields (propagate#460), and the run that applies it.
 *
 *   Status = Backlog on an open item, Done on a closed one      Goal = Parked, where the board has a Goal field
 *   Model  = boardDefaults.defaultModel(type, size, body), once Size is set
 *
 * Only empty fields are ever written: a field with a value is never read as a candidate. Size and Priority on an open item
 * are JUDGED, never invented: they are listed as gaps. Minutes and Tokens on a closed item come only from a cost record
 * (`costs lanes` / `costs window`), so they are counted as "unmeasured" and never filled.
 *
 * THE DEFAULTS RULE LIVES OUTSIDE THIS REPO. `boardDefaults` (env PROPAGATE_BOARD_DEFAULTS or config
 * integrations.boardDefaults) is a path to a module exporting `goalsFor(board)` and `defaultModel(type, size, body)`.
 * Unset, Goal falls back to Parked and Model is left empty with a stated reason, never guessed.
 *
 * A DRY RUN WRITES NOTHING: `fillBoard` reaches `setFields` only when `apply` is true (tests snapshot the gh call log).
 * A FAILED BOARD READ IS NEVER A CLEAN ONE: the board's row carries `error`, and the run's exit is 2.
 */
import { pathToFileURL } from "node:url";
import path from "node:path";
import { FieldRefusal, GhError, listBoards, listItems, readFields, resolveValues, setFields } from "./fields.mjs";

/** Fields the rule reads or writes; their ids are asked of the items endpoint, which lists only the title otherwise. */
export const FILL_FIELDS = Object.freeze(["Status", "Goal", "Model", "Size", "Priority", "Item type", "Minutes", "Tokens"]);

/** The fields an open item is expected to carry. */
export const OPEN_FIELDS = Object.freeze(["Size", "Priority", "Goal", "Model", "Status"]);

const isEmpty = (v) => v === null || v === undefined || v === "";
const keyOf = (it) => `${it.repo ?? "?"}#${it.number ?? it.id}`;

/**
 * Load the boardDefaults module. Returns `{defaults}` or `{reason}`; an unset or unreadable path is a reason, never a throw.
 * @param {string|null|undefined} file
 */
export async function loadBoardDefaults(file) {
  if (typeof file !== "string" || !file.length) return { reason: "boardDefaults not configured: set PROPAGATE_BOARD_DEFAULTS or integrations.boardDefaults" };
  let mod;
  try { mod = await import(pathToFileURL(path.resolve(file)).href); } catch (e) { return { reason: `boardDefaults could not be loaded (${String(e?.message ?? e).split("\n")[0]})` }; }
  if (typeof mod.defaultModel !== "function" || typeof mod.goalsFor !== "function") return { reason: "boardDefaults must export goalsFor(board) and defaultModel(type, size, body)" };
  return { defaults: { goalsFor: mod.goalsFor, defaultModel: mod.defaultModel } };
}

/**
 * Pure: what the rule would write, and what it cannot. Nothing here reads or writes the network.
 * @param {{board: number, items: object[], fields: object, defaults?: {goalsFor: Function, defaultModel: Function}|null, defaultsReason?: string|null}} o
 */
export function planBoard({ board, items, fields, defaults = null, defaultsReason = null }) {
  const planned = []; // {id, key, values:{Name: value}}
  const refused = []; // {key, field, value, reason}
  const gaps = { Size: [], Priority: [], Model: [] }; // Model entries are {key, reason}
  const unmeasured = { Minutes: 0, Tokens: 0 };
  const open = {}; // per field: OPEN items whose value is empty now, whether or not the rule can fill it (the day close row counts these)
  const has = (name) => Object.hasOwn(fields, name);
  const goalList = defaults ? safeGoals(defaults, board) : null;

  for (const it of items) {
    const v = it.values;
    const closed = it.state === "closed";
    const key = keyOf(it);
    const want = {};
    if (has("Status") && isEmpty(v.Status)) want.Status = closed ? "Done" : "Backlog";
    if (has("Goal") && isEmpty(v.Goal)) {
      if (Array.isArray(goalList) && !goalList.includes("Parked")) refused.push({ key, field: "Goal", value: "Parked", reason: `the boardDefaults goal list for board ${board} does not include Parked` });
      else want.Goal = "Parked";
    }
    if (has("Model") && isEmpty(v.Model)) {
      if (isEmpty(v.Size)) gaps.Model.push({ key, reason: "Size is not set" });
      else if (!defaults) gaps.Model.push({ key, reason: defaultsReason ?? "boardDefaults not configured" });
      else {
        const m = defaults.defaultModel(v["Item type"] ?? null, v.Size, it.body);
        if (isEmpty(m)) gaps.Model.push({ key, reason: "boardDefaults returned no model" });
        else want.Model = m;
      }
    }
    if (!closed) {
      for (const f of OPEN_FIELDS) if (has(f) && isEmpty(v[f])) open[f] = (open[f] ?? 0) + 1;
      if (has("Size") && isEmpty(v.Size)) gaps.Size.push(key);
      if (has("Priority") && isEmpty(v.Priority)) gaps.Priority.push(key);
    } else {
      if (has("Minutes") && isEmpty(v.Minutes)) unmeasured.Minutes++;
      if (has("Tokens") && isEmpty(v.Tokens)) unmeasured.Tokens++;
    }
    // Resolve before planning: a name the board lacks is refused here, so nothing is ever sent for it.
    const ok = {};
    for (const [name, value] of Object.entries(want)) {
      try { resolveValues(board, fields, { [name]: value }); ok[name] = value; } catch (e) {
        if (!(e instanceof FieldRefusal)) throw e;
        refused.push({ key, field: name, value, reason: e.message });
      }
    }
    if (Object.keys(ok).length) planned.push({ id: it.id, key, values: ok });
  }
  return { planned, refused, gaps, unmeasured, open };
}

function safeGoals(defaults, board) {
  try { const g = defaults.goalsFor(board); return Array.isArray(g) ? g : null; } catch { return null; }
}

/** Count what is empty NOW from a plan: planned fills, refused fills and judged gaps, per field. */
export function emptyCounts(plan) {
  const c = {};
  const bump = (name, n = 1) => { if (n) c[name] = (c[name] ?? 0) + n; };
  for (const p of plan.planned) for (const name of Object.keys(p.values)) bump(name);
  for (const r of plan.refused) bump(r.field);
  bump("Size", plan.gaps.Size.length);
  bump("Priority", plan.gaps.Priority.length);
  bump("Model", plan.gaps.Model.length);
  return c;
}

function readBoard(owner, n, io) {
  const fields = readFields(owner, n, io);
  const ids = FILL_FIELDS.filter((f) => fields[f]).map((f) => fields[f].id);
  return { fields, items: listItems(owner, n, { fieldIds: ids, ...io }) };
}

/**
 * Read one board, plan, and (only with apply) write. Never throws for a gh failure: the row carries `error`.
 * @returns {Promise<object>} the board's row
 */
export async function fillBoard({ owner, board, apply = false, gh, sleep, defaults = null, defaultsReason = null }) {
  const io = { ...(gh ? { gh } : {}), ...(sleep ? { sleep } : {}) };
  let state;
  try { state = readBoard(owner, board, io); } catch (e) { return { board, ok: false, error: e.message }; }
  const { fields, items } = state;
  let plan = planBoard({ board, items, fields, defaults, defaultsReason });
  const row = { board, ok: true, items: items.length, empty: emptyCounts(plan), unmeasured: plan.unmeasured, gaps: summariseGaps(plan), refused: plan.refused, open_empty: plan.open, would_write: plan.planned.length, applied: false, written: 0, write_errors: [] };
  if (!apply) return row;

  row.applied = true;
  for (const p of plan.planned) {
    try { setFields(owner, board, p.id, p.values, { ...io, fields }); row.written++; } catch (e) {
      if (!(e instanceof FieldRefusal || e instanceof GhError)) throw e;
      row.write_errors.push({ key: p.key, error: e.message });
    }
  }
  // Re-read: what is still empty is what the board says now, not what we think we wrote.
  try { state = readBoard(owner, board, io); } catch (e) { return { ...row, ok: false, error: `re-read after --apply failed: ${e.message}` }; }
  plan = planBoard({ board, items: state.items, fields: state.fields, defaults, defaultsReason });
  // `empty` and `gaps` are the RE-READ's (propagate#460); the counts from before the writes stay as `empty_before`.
  const after = emptyCounts(plan);
  return { ...row, items: state.items.length, empty_before: row.empty, empty: after, unmeasured: plan.unmeasured, gaps: summariseGaps(plan), refused: plan.refused, open_empty: plan.open };
}

function summariseGaps(plan) {
  const reasons = {};
  for (const g of plan.gaps.Model) reasons[g.reason] = (reasons[g.reason] ?? 0) + 1;
  return { Size: plan.gaps.Size.length, Priority: plan.gaps.Priority.length, Model: reasons, sizeItems: plan.gaps.Size, priorityItems: plan.gaps.Priority };
}

/** What a board still has empty: after --apply `empty` is the re-read's, so this is `empty` either way. */
export const remainingOf = (row) => row.empty ?? {};

/**
 * Run the fill over boards. Exit: 2 when any board read failed, else 1 when any field is still empty, else 0.
 * @returns {Promise<{exit: number, boards: object[]}>}
 */
export async function runFill({ owner, boards, all = false, apply = false, gh, sleep, defaults, defaultsReason }) {
  let nums = boards;
  if (all) {
    try { nums = listBoards(owner, { ...(gh ? { gh } : {}), ...(sleep ? { sleep } : {}) }).map((b) => b.number); } catch (e) { return { exit: 2, boards: [], error: `could not list ${owner}'s boards: ${e.message}` }; }
    if (!nums.length) return { exit: 2, boards: [], error: `${owner} has no open boards: the listing has gone blind, it has not found nothing` };
  }
  const rows = [];
  for (const n of nums) rows.push(await fillBoard({ owner, board: n, apply, gh, sleep, defaults, defaultsReason }));
  const failed = rows.some((r) => !r.ok);
  const empty = rows.some((r) => r.ok && Object.keys(remainingOf(r)).length);
  const writeFailed = rows.some((r) => r.write_errors?.length);
  return { exit: failed ? 2 : empty || writeFailed ? 1 : 0, boards: rows };
}
