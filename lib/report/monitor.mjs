/**
 * monitor.mjs — proactive notification, without the baseline that damned v1.
 *
 * See ~/.claude/plans/okay-pln-these-out-zany-rain.md and the 2026-08-14
 * retirement entry in docs/DECISIONS.md.
 *
 * WHY THIS IS NOT THE RETIRED WATCHER. The v1 launchd watcher detected drift by
 * diffing against a remembered `state.json` mtime baseline. It had to *catch*
 * the change: miss the moment and the information was gone, and a corrupt
 * baseline did not lose drift, it **invented** it — one bad state file fired
 * ~120 spurious rows. Measured over its life: 4,420 runs, 4,384 no-ops (99.2%).
 *
 * This module detects nothing. `reconcile()` derives the answer from content in
 * ~790ms warm / **~5.1s cold under launchd** (measured 2026-08-17, first
 * production run: 724 edges, 5088ms — a bare launchd environment with no warm
 * filesystem cache costs 6.4x the interactive figure), so:
 *
 *   - a missed or coalesced trigger costs NOTHING; the next run derives the same
 *     answer. There is no moment to catch.
 *   - there is no baseline to corrupt, so no run can invent drift.
 *   - it writes no drift rows. Not to a ledger, not to the v2 event store —
 *     that store records decisions a HUMAN made, and a machine observation must
 *     never be indistinguishable from one.
 *
 * WHAT IT REMEMBERS is what it has already told you, keyed on a STABLE ID: `edge:<edge_id>` for an edge, the
 * precomputed `backlog:<kind>:<path>` for a backlog defect. Never content (propagate#296, superseding the content
 * triple `(edge_id, source_content, downstream_content)` this header defended from 2026-08-17).
 *
 * WHY THE TRIPLE WENT. It suppressed only when NOTHING changed, and editing a declared file is a change, so every
 * edit cycle minted a new key for an edge already known: measured 2026-08-29, 76% of notifications were the same
 * edge again (one edge 54 times); measured 2026-11-16, one edge 92 times in the last 300 rows and every 30-minute
 * run notifying. The specification worked as written and was wrong about what it would achieve.
 *
 * THE RULE NOW is additions-only with a 24 h re-entry hold, decided in lib/glance/notifications.mjs decideChannel
 * over `$STATE/notify-state.json`: an edge notifies when it BECOMES actionable, stays quiet while it remains
 * actionable however much it churns, stays quiet if it clears and returns within 24 h, and re-arms after that. The
 * first run with no record seeds silently. It still cannot invent drift: losing `notify-state.json` costs one seeded
 * (silent) run; a CORRUPT one costs one duplicate per open finding. `notified.jsonl` is now the AUDIT LOG of what was
 * sent (with run ids), no longer the dedupe input.
 */

import { appendFile, readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import { STATE_DIR } from "../core/config.mjs";
import { isActionable } from "../graph/graph.mjs";
import { stateDir } from "../core/paths.mjs";

/**
 * Same fallback as lib/events.mjs: `~/.propagate`, deliberately NOT the plugin
 * directory, because a marketplace update destroys that (N13/N14) and this is
 * state that should survive one — losing it is harmless but re-notifying every
 * open finding after every update is noise.
 */
const ROOT = STATE_DIR || stateDir();

export const NOTIFIED_PATH = process.env.PROPAGATE_NOTIFIED || path.join(ROOT, "notified.jsonl");
export const MONITOR_LOG = process.env.PROPAGATE_MONITOR_LOG || path.join(ROOT, "monitor.log");

/**
 * Bound on retained notification records. This file is append-only and read on
 * every run; unbounded growth is the failure GOTCHAS G3 names (an ever-growing
 * store nobody reads). Trimming only ever costs a duplicate notification for a
 * finding older than the cap, which is the same cost as deleting the file.
 */
export const NOTIFIED_CAP = 5000;

// ---------------------------------------------------------------------------
// the key
// ---------------------------------------------------------------------------

/**
 * The notification id of a row: `edge:<edge_id>`, or a defect's own `key`. No content and no numbers, so an
 * edge whose bytes change on every run is ONE id (tests/unit/glance-notify.test.mjs mutates this to put the content
 * back and expects "a changing edge notifies once" to fail).
 *
 * @param {{edge_id?: string, key?: string}} row
 */
export function notifyKey(row) {
  // A pre-computed key wins. Backlog defects arrive from `backlogDefects()`
  // already carrying a stable `key` (`backlog:<kind>:<path>`) because their
  // identity is the FILE: a defect should notify once and stay quiet until it is
  // fixed, not re-fire whenever the file's bytes change. Edges now follow the
  // same principle: the identity is the edge, never its bytes (propagate#296).
  if (row && typeof row.key === "string" && row.key) return row.key;
  return `edge:${row?.edge_id}`;
}

/**
 * The CONTENT TRIPLE `edge_id|sourceContentId|downstreamContentId`, for the Judge "new" dot (lib/report/inbox.mjs
 * contentKey, lib/report/seen-edges.mjs). It is NOT a notification key any more (propagate#296 moved those to
 * `edge:<edge_id>`): "have I seen these exact bytes" is the right question for a row the reader is judging, and the
 * wrong one for whether to interrupt them. `null` content is preserved, so an UNMATCHED glob has a stable triple.
 * @param {{edge_id: string, source?: {contentId: string|null}, downstream?: {contentId: string|null}}} row
 */
export function contentKey(row) {
  const s = row?.source?.contentId ?? "null";
  const d = row?.downstream?.contentId ?? "null";
  return `${row?.edge_id}|${s}|${d}`;
}

/**
 * Backlog defects worth telling someone about, minus the ones already sent.
 *
 * SEPARATE FROM `selectToNotify` because actionability is decided differently
 * and deliberately so: an edge must pass `isActionable(state)`, while a defect
 * IS the finding — `backlogDefects()` has already excluded everything that is
 * merely open work. Reusing the edge filter here would silently drop every
 * defect, since none of them carry a `state`.
 *
 * @param {Array<{key: string}>} defects - backlogDefects() output
 * @param {Set<string>} held - keys that must not notify this run (decideChannel: continuing, re-entered, acked)
 */
export function selectDefectsToNotify(defects, held = new Set()) {
  const toNotify = [];
  const suppressed = [];
  for (const d of defects ?? []) {
    if (held.has(d.key)) suppressed.push(d);
    else toNotify.push(d);
  }
  return { toNotify, suppressed };
}

/**
 * The notification body for backlog defects. Names files, like the edge
 * formatter names edges — "3 problems" sends nobody anywhere.
 */
export function formatDefectNotification(defects, opts = {}) {
  const root = opts.root ? (opts.root.endsWith("/") ? opts.root : opts.root + "/") : "";
  const rel = (p) => (root && p && p.startsWith(root) ? p.slice(root.length) : p || "(unknown)");
  const shown = defects.slice(0, 3);
  const lines = shown.map((d) => `${d.kind} ${rel(d.file)}`);
  if (defects.length > shown.length) lines.push(`+${defects.length - shown.length} more`);
  const title =
    defects.length === 1
      ? "propagate: 1 backlog file holds work no count can see"
      : `propagate: ${defects.length} backlog files hold work no count can see`;
  return { title, body: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// selection — PURE, so the whole decision is testable without launchd or disk
// ---------------------------------------------------------------------------

/**
 * Split reconcile's rows into what to tell the human about and what to hold.
 *
 * `isActionable` comes from lib/graph.mjs so the monitor, `graph`'s worklist and
 * `drain`'s hint can never disagree about what counts as work — two commands
 * reporting different totals for "what needs doing" is worse than either being
 * slightly wrong, and that already happened once (23 vs 21).
 *
 * @param {Array} rows - reconcile() output
 * @param {Set<string>} held - ids that must not notify this run: the complement of decideChannel's `notify`
 *   over the actionable ids (see heldIds)
 * @returns {{toNotify: Array, suppressed: Array, actionable: Array}}
 */
export function selectToNotify(rows, held = new Set()) {
  const actionable = rows.filter((r) => isActionable(r.state));
  const toNotify = [];
  const suppressed = [];
  for (const r of actionable) {
    if (held.has(notifyKey(r))) suppressed.push(r);
    else toNotify.push(r);
  }
  return { toNotify, suppressed, actionable };
}

/**
 * The ids decideChannel did NOT pick to notify, out of `ids`: what selectToNotify / selectDefectsToNotify hold.
 * @param {string[]} ids @param {string[]} notify
 */
export function heldIds(ids, notify) {
  const send = new Set(notify);
  return new Set(ids.filter((id) => !send.has(id)));
}

/**
 * The notification body. Names edges, not just a count — "3 edges need
 * attention" sends nobody anywhere, and a count is the least actionable thing a
 * notification can carry.
 *
 * @param {Array} toNotify
 * @param {{root?: string}} [opts]
 */
/**
 * A path short enough for a notification and still unambiguous.
 *
 * WHY NOT `path.basename`. It was, and in this tree that is barely better than
 * the bare count this function exists to avoid. Measured 2026-09-17 over 44
 * actionable rows: `CLAUDE.md → CLAUDE.md` is the correct rendering of **seven
 * different edges**, because every workspace has a `CLAUDE.md` (53 of them) and
 * most carry a `STATE.md`, `GOTCHAS.md` and `DECISIONS.md` too. The notification
 * was accurate and unusable — "I see something drifting, but can't see what".
 *
 * The first path segment is the workspace, which is the discriminator that
 * matters; the middle is elided because it is the part that makes a line too
 * long to read in a banner.
 */
function shortPath(rel) {
  if (!rel || rel === "(glob)") return "(glob)";
  const parts = rel.split("/").filter(Boolean);
  if (parts.length <= 3) return parts.join("/");
  // Workspace + PARENT DIRECTORY + filename. Keeping the parent is not cosmetic:
  // a first version elided to `workspace/…/file` and, run against the real
  // actionable set, rendered two different edges identically as
  // `astro-platform/…/CLAUDE.md` — the discriminator between
  // `astro-platform/CLAUDE.md` and `astro-compute/CLAUDE.md` is exactly the segment
  // it dropped. Both ends of an edge frequently live in ONE workspace, so the
  // workspace alone separates nothing there.
  return `${parts[0]}/…/${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export function formatNotification(toNotify, opts = {}) {
  const root = opts.root ? (opts.root.endsWith("/") ? opts.root : opts.root + "/") : "";
  const rel = (p) => (root && p && p.startsWith(root) ? p.slice(root.length) : p || "(glob)");
  const shown = toNotify.slice(0, 3);
  const lines = shown.map((r) => `${r.state} ${shortPath(rel(r.source.path))} → ${shortPath(rel(r.downstream.path) || "glob")}`);
  if (toNotify.length > shown.length) lines.push(`+${toNotify.length - shown.length} more`);
  const title = toNotify.length === 1 ? "propagate: 1 edge needs attention" : `propagate: ${toNotify.length} edges need attention`;
  return { title, body: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// persistence — the only mutable thing, and it is not an input to detection
// ---------------------------------------------------------------------------

/** Keys in the audit log. No longer the dedupe input (notify-state.json is, propagate#296); kept for the
 *  readers of notified.jsonl. A missing or corrupt file yields an EMPTY set. */
export async function readNotified(file = NOTIFIED_PATH) {
  if (!existsSync(file)) return new Set();
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return new Set();
  }
  const keys = new Set();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r.key) keys.add(r.key);
    } catch {
      // A malformed line means one duplicate notification, not a crash and not
      // silence. Deliberately not counted: unlike the event store, nothing here
      // is authoritative about the world.
    }
  }
  return keys;
}

/** Record what we just told them. Trimmed to NOTIFIED_CAP, oldest first. */
export async function recordNotified(rows, file = NOTIFIED_PATH, now = new Date(), runId = null) {
  if (rows.length === 0) return;
  await mkdir(path.dirname(file), { recursive: true });
  const ts = now.toISOString();
  // `run_id` — OBSERVABILITY §6 step 2, TODOS PR-031. The design scoped that step to
  // `watcher.log`, which was last written 2026-08-21 and whose producer was deleted;
  // re-pointed here, at the producer that is actually running 48 times a day.
  //
  // WHAT IT UNLOCKS, concretely. `monitor.log` says `notified=6`; these rows say WHICH
  // edges. Before this the only join between them was timestamp proximity, which is
  // exactly the reconstruction PR-020's analysis had to do by hand to establish that
  // 76% of notifications were an edge already notified, re-fired because its bytes
  // changed. With a shared id that join is exact.
  //
  // Nullable on purpose: `readNotified` reads only `r.key`, so an older row without
  // one stays valid, and a caller that does not mint an id still records the
  // notification. Absent is a fact about the row, not a reason to drop it.
  const lines = rows.map((r) =>
    JSON.stringify({ key: notifyKey(r), edge_id: r.edge_id, state: r.state, ts, ...(runId ? { run_id: runId } : {}) }),
  );
  await appendFile(file, lines.join("\n") + "\n");

  try {
    const all = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    if (all.length > NOTIFIED_CAP) {
      const tmp = `${file}.tmp`;
      await writeFile(tmp, all.slice(-NOTIFIED_CAP).join("\n") + "\n");
      await rename(tmp, file);
    }
  } catch {
    /* trimming is housekeeping; failing to trim must never fail the run */
  }
}

/**
 * One telemetry line per invocation, ALWAYS — including runs that notify
 * nothing.
 *
 * This is what makes the three states distinguishable: never ran (no file),
 * ran and found nothing (`notified=0`), ran and told you (`notified>0`).
 * Without it a monitor that died silently looks exactly like a quiet week —
 * `rule:discernment-checks` §2, and the same absence that let a zombie
 * LaunchAgent write 37 MB of stderr for six weeks before anyone noticed.
 */
export async function logRun(stats, file = MONITOR_LOG, now = new Date()) {
  // `run=` goes LAST, deliberately. `lib/report/doctor/environment.mjs:218` renders
  // `last.slice(0, 80)`, so a 36-character id placed after the timestamp would push
  // every stat out of the displayed window — the field would be added and the line
  // would become less useful. Its `/notified=[1-9]/` test is unaffected either way.
  const line =
    `${now.toISOString()} ran=1 rows=${stats.rows} actionable=${stats.actionable} ` +
    `notified=${stats.notified} suppressed=${stats.suppressed} ms=${stats.ms}` +
    (stats.error ? ` error=${JSON.stringify(stats.error)}` : "") +
    (stats.doctor ? ` doctor=${JSON.stringify(stats.doctor)}` : "") +
    (stats.runId ? ` run=${stats.runId}` : "");
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await appendFile(file, line + "\n");
  } catch {
    /* logging must never be why the monitor fails */
  }
  return line;
}
