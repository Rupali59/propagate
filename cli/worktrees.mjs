/**
 * `propagate worktrees [<repo-or-worktree>...] [--apply] [--json]` (propagate#274, #446): run the cleaner's worktree
 * collector (contract C1) over the named repos, or over the repos the cleaner derives, and post the issue comments
 * it routes (C4). propagate decides nothing: lib/worktrees/cleaner-gc.mjs calls the cleaner, lib/worktrees/routes.mjs posts.
 *
 * Without --apply the cleaner is called WITHOUT --apply and nothing is posted: the dry run lists what would happen.
 * `--release-landed-locks` is passed through to the cleaner (cleaner#27) and only when given; the cleaner applies it only with `--apply`.
 * An applied run appends its record to `$PROPAGATE_STATE_DIR/worktrees-gc.jsonl` (lib/worktrees/gc-record.mjs). `--install` writes the
 * daily 03:30 launchd plist FILE (propagate#555) and never calls launchctl.
 * EXIT. The cleaner's own 0 (clean or applied) and 1 (findings, or refused) pass through; 2 is could not run, and is the
 * answer for an unset cleaner (`cleaner not configured`), never 0. A route whose `gh` call failed raises a clean 0 to 1.
 */
import path from "node:path";

import { stateDir } from "../lib/core/paths.mjs";
import { runCleanerGc } from "../lib/worktrees/cleaner-gc.mjs";
import { postRoutes } from "../lib/worktrees/routes.mjs";
import { appendGcRecord, gcRecordLines, gcRecordPath } from "../lib/worktrees/gc-record.mjs";

const USAGE = "usage: propagate worktrees [<repo-or-worktree>...] [--apply] [--release-landed-locks] [--json] [--install]";

/**
 * @param {string[]} args argv after `worktrees`
 * @param {{cleanerDir?: string|null, stateDirPath?: string, out?: Function, err?: Function, spawn?: Function, ghBin?: string}} [inject] tests
 * @returns {Promise<number>} exit code
 */
export async function worktreesCmd(args, inject = {}) {
  const out = inject.out ?? ((s) => console.log(s));
  const err = inject.err ?? ((s) => console.error(s));
  const flags = args.filter((a) => a.startsWith("--"));
  for (const f of flags) {
    if (f !== "--apply" && f !== "--json" && f !== "--release-landed-locks" && f !== "--install") { err(`worktrees: unknown argument ${f}\n${USAGE}`); return 2; }
  }
  const apply = flags.includes("--apply");
  const json = flags.includes("--json");
  const releaseLandedLocks = flags.includes("--release-landed-locks");

  if (flags.includes("--install")) {
    // propagate#555: the daily job. Writes the plist FILE and stops; loading it is a human launchd step, so launchctl is never called here.
    const { writeWorktreesGcPlist, WORKTREES_GC_LABEL } = inject.plist ?? (await import("../lib/core/plist.mjs"));
    const res = await writeWorktreesGcPlist();
    out(`wrote ${res.path}`);
    out("\n  Not loaded. To arm it:");
    out(`    launchctl bootstrap gui/$(id -u) ${JSON.stringify(res.path)}`);
    out("  To disarm:");
    out(`    launchctl bootout gui/$(id -u)/${WORKTREES_GC_LABEL}`);
    return 0;
  }
  const named = args.filter((a) => !a.startsWith("--")).map((p) => path.resolve(p));

  let cleanerDir = inject.cleanerDir;
  if (cleanerDir === undefined) cleanerDir = (await import("../lib/core/config.mjs")).INTEGRATIONS.cleanerDir;

  // No paths named: pass none and the cleaner derives its own repository set (C1). A set derived from propagate's
  // workspaces omitted a repository the cleaner audits, and its route was lost (propagate#274 live smoke).
  const repos = named;

  const sdir = inject.stateDirPath ?? stateDir();
  const at = (inject.now ?? new Date()).toISOString();
  // An applied run always leaves a record, including the run that could not start; a write failure is exit 2, never silent.
  const record = (run, exit) => {
    if (!apply) return null;
    try { appendGcRecord(sdir, gcRecordLines({ at, run, exit, releaseLandedLocks })); return null; } catch (e) { return `could not write the run record ${gcRecordPath(sdir)}: ${e.message}`; }
  };

  const run = runCleanerGc({ cleanerDir, paths: repos, apply, releaseLandedLocks, ...(inject.spawn ? { spawn: inject.spawn } : {}) });
  if (!run.ok) {
    const recErr = record(run, 2);
    if (recErr) err(`worktrees: ${recErr}`);
    if (json) out(JSON.stringify({ ok: false, exit: 2, code: run.code, reason: run.reason, applied: false }, null, 2));
    else err(`worktrees: ${run.reason}`);
    return 2;
  }

  let posts;
  try {
    posts = postRoutes({ routes: run.result.routes, apply, stateDir: sdir, ghBin: inject.ghBin, ...(inject.spawn ? { spawn: inject.spawn } : {}) });
  } catch (e) {
    err(`worktrees: could not read the routes ledger (${e.message}); no route was posted`);
    return 2;
  }
  const failed = posts.counts.failed ?? 0;
  let exit = run.exit === 0 && failed ? 1 : run.exit;
  const recErr = record(run, exit);
  if (recErr) { err(`worktrees: ${recErr}`); exit = 2; }

  if (json) {
    out(JSON.stringify({ ok: true, exit, applied: apply, repos: repos.length ? repos : "cleaner-derived", cleaner_exit: run.exit, actions: run.result.actions, refused: run.result.refused, ...(releaseLandedLocks ? { released_locks: run.result.releasedLocks, locks_held: run.result.locksHeld } : {}), routes: posts.rows, route_counts: posts.counts }, null, 2));
    return exit;
  }
  out(`worktrees ${apply ? "(--apply)" : "(dry run)"} over ${repos.length ? `${repos.length} named repositor${repos.length === 1 ? "y" : "ies"}` : "the repositories the cleaner derives"}`);
  if (run.result.summary) out(`  cleaner summary: ${run.result.summary.total ?? "?"} worktrees, tier A ${run.result.summary.tier_a ?? "?"}, tier B ${run.result.summary.tier_b ?? "?"}`);
  for (const e of run.result.releasedLocks ?? []) out(`  lock ${String(e.status ?? "?").padEnd(8)} ${e.path}${e.reason ? `  ${e.reason}` : ""}${e.error ? `  ${e.error}` : ""}`);
  for (const h of run.result.locksHeld ?? []) out(`  stays locked ${h.path}  (${(h.failed ?? []).join(", ")})`);
  for (const a of run.result.actions) out(`  ${String(a.status ?? "?").padEnd(8)} ${String(a.verdict ?? "?").padEnd(22)} ${a.path}${a.error ? `  ${a.error}` : ""}`);
  for (const r of run.result.refused) out(`  REFUSED ${r.path}: ${r.reason}`);
  if (!run.result.actions.length && !run.result.refused.length) out("  the cleaner proposed no action");
  for (const r of posts.rows) out(`  route ${r.status}${r.key ? ` ${r.key}` : ""}${r.head_missing ? " (head missing)" : ""}${r.error ? `: ${r.error}` : ""}`);
  if (!posts.rows.length) out("  routes: none");
  if (!apply && posts.rows.some((r) => r.status === "would-post")) out("  dry run: nothing was removed or posted; pass --apply");
  if (failed) err(`worktrees: ${failed} route comment(s) failed; they are retried on the next --apply`);
  return exit;
}
