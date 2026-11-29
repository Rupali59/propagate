/**
 * `propagate board fill [--board <n>|--all] [--check] [--apply] [--json] [--owner <login>]` (propagate#460).
 *
 * Fills the EMPTY fields of the owner's boards by rule (lib/board/fill.mjs). A dry run unless `--apply`; `--check` is the
 * explicit spelling of the dry run and refuses to be combined with `--apply`. After `--apply` the boards are re-read and
 * what is still empty is printed.
 *
 * EXIT. 0 nothing is empty. 1 fields remain empty, named per board and field. 2 a board read failed, or the command could
 * not run: a failed read is never a 0.
 */
import { runFill, loadBoardDefaults } from "../lib/board/fill.mjs";
import { defaultGh, ghJson } from "../lib/board/fields.mjs";

const USAGE = "usage: propagate board fill [--board <n>|--all] [--check] [--apply] [--json] [--owner <login>]";

/**
 * @param {string[]} args argv after `board`
 * @param {{out?: Function, err?: Function, gh?: Function, sleep?: Function, boardDefaults?: string|null, env?: object}} [inject] tests
 * @returns {Promise<number>} exit code
 */
export async function boardCmd(args, inject = {}) {
  const out = inject.out ?? ((s) => console.log(s));
  const err = inject.err ?? ((s) => console.error(s));
  const env = inject.env ?? process.env;
  const [sub, ...rest] = args;
  if (sub !== "fill") { err(`board: ${sub ? `unknown subcommand ${sub}` : "a subcommand is required"}\n${USAGE}`); return 2; }

  const flags = { board: [], all: false, check: false, apply: false, json: false, owner: null };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--all") flags.all = true;
    else if (a === "--check") flags.check = true;
    else if (a === "--apply") flags.apply = true;
    else if (a === "--json") flags.json = true;
    else if (a === "--board" || a === "--owner") {
      const v = rest[++i];
      if (!v || v.startsWith("--")) { err(`board fill: ${a} needs a value\n${USAGE}`); return 2; }
      if (a === "--owner") flags.owner = v;
      else if (!/^\d+$/.test(v)) { err(`board fill: --board takes a board number, got ${v}\n${USAGE}`); return 2; }
      else flags.board.push(Number(v));
    } else { err(`board fill: unknown argument ${a}\n${USAGE}`); return 2; }
  }
  if (flags.all === Boolean(flags.board.length)) { err(`board fill: name one of --board <n> or --all\n${USAGE}`); return 2; }
  if (flags.check && flags.apply) { err(`board fill: --check is a read-only run and cannot be combined with --apply\n${USAGE}`); return 2; }

  const gh = inject.gh ?? defaultGh(env);
  const sleep = inject.sleep;
  let owner = flags.owner ?? env.PROPAGATE_BOARD_OWNER ?? null;
  if (!owner) {
    try { owner = ghJson(["api", "user"], { gh, ...(sleep ? { sleep } : {}) })?.login ?? null; } catch (e) { err(`board fill: could not read the signed-in user (${e.message}); pass --owner <login>`); return 2; }
    if (!owner) { err("board fill: could not read the signed-in user; pass --owner <login>"); return 2; }
  }

  let file = inject.boardDefaults;
  if (file === undefined) file = (await import("../lib/core/config.mjs")).INTEGRATIONS.boardDefaults;
  const { defaults, reason } = await loadBoardDefaults(file);

  const run = await runFill({ owner, boards: flags.board, all: flags.all, apply: flags.apply, gh, sleep, defaults: defaults ?? null, defaultsReason: reason ?? null });

  if (flags.json) {
    out(JSON.stringify({ ok: run.exit !== 2, exit: run.exit, applied: flags.apply, defaults: defaults ? "loaded" : reason, ...(run.error ? { error: run.error } : {}), boards: run.boards.map(strip) }, null, 2));
    return run.exit;
  }
  out(`board fill ${flags.apply ? "(--apply)" : "(dry run)"} over ${run.boards.length} board${run.boards.length === 1 ? "" : "s"}`);
  if (!defaults) out(`  note: ${reason}; Goal falls back to Parked and Model is left empty`);
  if (run.error) err(`board fill: ${run.error}`);
  for (const r of run.boards) {
    if (!r.ok) { err(`  board ${r.board}: READ FAILED: ${r.error}`); continue; }
    out(`  board ${r.board}: ${r.items} items, ${r.would_write} with a rule fill${r.applied ? `, ${r.written} written` : ""}`);
    const left = r.remaining ?? r.empty;
    const names = Object.keys(left);
    out(names.length ? `    ${r.applied ? "still empty" : "empty"}: ${names.map((f) => `${f} ${left[f]}`).join(", ")}` : `    nothing is empty`);
    for (const [why, n] of Object.entries(r.gaps.Model)) out(`    Model not filled for ${n}: ${why}`);
    if (r.gaps.Size) out(`    Size is judged, never filled: ${r.gaps.Size} open item${r.gaps.Size === 1 ? "" : "s"} (${r.gaps.sizeItems.slice(0, 5).join(", ")}${r.gaps.Size > 5 ? ", ..." : ""})`);
    if (r.gaps.Priority) out(`    Priority is judged, never filled: ${r.gaps.Priority} open item${r.gaps.Priority === 1 ? "" : "s"}`);
    for (const x of r.refused) out(`    REFUSED ${x.key} ${x.field}: ${x.reason}`);
    for (const x of r.write_errors ?? []) out(`    WRITE FAILED ${x.key}: ${x.error}`);
    if (r.unmeasured.Minutes || r.unmeasured.Tokens) out(`    unmeasured on closed items (never filled; \`propagate costs\` measures them): Minutes ${r.unmeasured.Minutes}, Tokens ${r.unmeasured.Tokens}`);
  }
  if (!flags.apply && run.exit === 1) out("  dry run: nothing was written; pass --apply to fill the rule's fields");
  return run.exit;
}

/** The JSON row: counts and named gaps, without the per-item key lists beyond what a reader needs. */
function strip(r) {
  if (!r.ok) return { board: r.board, ok: false, error: r.error };
  const { sizeItems, priorityItems, ...gaps } = r.gaps;
  return { ...r, gaps: { ...gaps, Size: sizeItems.length ? sizeItems : 0, Priority: priorityItems.length ? priorityItems : 0 } };
}
