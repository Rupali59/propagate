/**
 * lib/worktrees/gc-record.mjs — the run record of `propagate worktrees --apply` (propagate#555): one JSONL file,
 * `$PROPAGATE_STATE_DIR/worktrees-gc.jsonl`, appended to once per applied run. A run is a `run` line followed by one line per
 * removal, per unlock, per refusal and per lock that stayed locked, so a daily scheduled job is auditable without its stdout.
 *
 * Only an applied run writes. A dry run changes nothing, and a record of it would read as "the job ran" in a file whose job is to
 * show that something was done. A run that could not start (the cleaner is not configured, or its output broke the contract) still
 * writes its `run` line, with `ok:false` and the reason: a missing night must not look like a quiet one (rule:discernment-checks §2).
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export const GC_RECORD_FILE = "worktrees-gc.jsonl";
export const gcRecordPath = (stateDir) => path.join(stateDir, GC_RECORD_FILE);

/**
 * The lines for one applied run. Pure.
 * @param {{at: string, run: object, exit: number, releaseLandedLocks: boolean}} o `run` is runCleanerGc's return
 * @returns {object[]}
 */
export function gcRecordLines({ at, run, exit, releaseLandedLocks }) {
  if (!run.ok) return [{ kind: "run", at, ok: false, exit, release_landed_locks: releaseLandedLocks, code: run.code, reason: run.reason }];
  const r = run.result;
  const unlocked = (r.releasedLocks ?? []).filter((e) => e.status === "unlocked");
  const removed = r.actions.filter((a) => a.status === "removed" || a.status === "pruned");
  return [
    {
      kind: "run", at, ok: true, exit, cleaner_exit: run.exit, release_landed_locks: releaseLandedLocks,
      counts: { removed: removed.length, failed: r.actions.filter((a) => a.status === "FAIL").length, refused: r.refused.length, unlocked: unlocked.length, locks_held: r.locksHeld === null ? null : r.locksHeld.length },
    },
    ...r.actions.map((a) => ({ kind: "removal", at, path: a.path, verdict: a.verdict, status: a.status, ...(a.error ? { error: a.error } : {}), ...(a.branch_delete ? { branch_delete: a.branch_delete.status ?? a.branch_delete } : {}) })),
    ...(r.releasedLocks ?? []).map((e) => ({ kind: "unlock", at, path: e.path, status: e.status, branch: e.branch ?? null, head: e.head ?? null, lock: e.lock ?? null, ...(e.reason ? { reason: e.reason } : {}), ...(e.error ? { error: e.error } : {}), checks: (e.checks ?? []).map((c) => ({ name: c.name, ok: c.ok, detail: c.detail })) })),
    ...r.refused.map((x) => ({ kind: "refused", at, path: x.path, reason: x.reason })),
    ...(r.locksHeld ?? []).map((h) => ({ kind: "lock-held", at, path: h.path, failed: h.failed ?? [] })),
  ];
}

/** Append the lines; throws on a write failure, which the caller turns into exit 2. */
export function appendGcRecord(stateDir, lines) {
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(gcRecordPath(stateDir), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}
