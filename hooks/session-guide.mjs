#!/usr/bin/env node
/**
 * SessionStart hook (propagate#272, lane D): tells a session which folder, repos, goal and item it serves, and which
 * guidance files to read first.
 *
 * DEPENDENCY-FREE ON PURPOSE (node builtins only). `lib/sessions/resolve.mjs` imports `lib/core/config.mjs`, which runs
 * workspace discovery at module load, and `assoc.mjs` imports proper-lockfile: measured, importing resolve.mjs alone
 * adds about 0.2 s to a process whose bare start is about 0.08 s on this machine (re-measured 2026-11-15, propagate#267 review 6). The CEO review (S7) caps the hook,
 * so it re-implements the three small reads it needs; tests/hooks/session-guide.test.mjs asserts parity with
 * `readCheckouts`, `fold` and `folderOf`, so the copies cannot drift unnoticed.
 *
 * WHAT IT READS: `$STATE/sessions/checkouts.json` (the CLI refreshes it; the hook never builds it) and
 * `$STATE/sessions/assoc.jsonl`. It NEVER calls `claude`, `readLive` or the network, and runs git only for ONE
 * `git rev-parse --git-common-dir` when the cwd is inside `.claude/worktrees/` and the ref-only `rev-list --count` of the stale-checkout line below. Workspace and hub are found by reading
 * `.propagates.yml` markers on the ancestors of cwd and `hubRoot` (env or `$STATE/config.yml`), never by discovery.
 *
 * BROADCASTS (propagate#267 phase 2): it also reads `$STATE/broadcast/index.json` (the CLI writes it; the hook never builds
 * it) and adds one `Broadcast:` line for the open broadcast children in the repos the session works in. `readIndexCopy`
 * is pinned to lib/broadcast/index.mjs `readIndex` by a parity test. The broadcast read has its OWN try/catch: a failure
 * there drops only the broadcast line and logs one errors.log line; the session line still prints.
 *
 * WHAT IT WRITES: one append per injection to `$STATE/broadcast/shown-YYYY-MM.jsonl` (UTC month of the row), one row per
 * child the line COVERED, `{ts, session_id, source, repo, child, listed, attended, entrypoint}`. The hub session shows a
 * summary and records no rows. Contexts, not sessions: compact keeps the session id, clear and fork make a new one.
 *
 * THE GLANCE LINE (propagate#295): one line, at most 140 characters, from `$STATE/glance.json` (the CLI writes it; the
 * hook never computes it): at most 3 items plus the glance's age, ending `Run: propagate glance`. It is the LAST line of
 * the block and the last thing cut (its room is reserved before the cut order runs). It prints in unplaced folders and
 * with no checkouts cache too, as the whole output (ruling 2026-11-16): never silent. `readGlanceCopy` is pinned to
 * lib/glance/store.mjs `readGlance` by a parity test.
 *
 * DAY CLOSE CATCH-UP (propagate#339): `dayCloseStep` reads `$STATE/day/last-close.json`; when the last close has not run
 * today it takes `$STATE/day/close.lock` and starts `day close --apply` DETACHED (never waited for), then prints one line.
 * Otherwise the line is the last run's outcome (counts, `rate-limited, will retry next session`, `failed (exit N)`,
 * `partial: N of M written`). The hook itself makes no GitHub call and no board write: lib/report/day-close-auto.mjs
 * imports node builtins only. Off: PROPAGATE_DAY_CLOSE_AUTO=0 or `dayCloseAuto: false` in config.yml (the line says so).
 *
 * ROLES (propagate#530): it reads `$STATE/sessions/roles.json` and adds one line saying who coordinates, on EVERY start source
 * (a compaction included). `readRolesCopy` and `isHeldCopy` are pinned to lib/sessions/roles-read.mjs by a parity test. A role is
 * HELD only while its recorded pid answers `process.kill(pid, 0)` AND its socket file exists (builtins, under 1 ms); never a name.
 *
 * STALE CHECKOUT (propagate#530, D1.5): when the session's workspace or hub checkout is behind its LAST-FETCHED
 * `origin/<default>`, one line says so. Refs only, never a fetch: one `git rev-list --count` per checkout, 500 ms timeout each,
 * skipped when the folder has no `.git`; no remote prints nothing. This is the one place the hook runs git beyond
 * `rev-parse --git-common-dir`.
 *
 * FAILS OPEN: any error appends one line to `$STATE/sessions/errors.log` and exits 0, printing only the glance line.
 * Output is one `additionalContext` block of at most 2,000 characters (the platform ignores over 10,000).
 * Takes effect only after `/reload-plugins` or a new session.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { CLAUDE_HOME, stateDir } from "../lib/core/paths.mjs";
import { catchUpDecision, guideLine as dayCloseGuideLine, startCatchUp, ymd as dayYmd } from "../lib/report/day-close-auto.mjs";
import { isMain } from "../lib/core/is-main.mjs";
import { signalByName } from "../lib/glance/signals.mjs";

export const CAP = 2000;

// The state dir comes from the path registry, never a literal (tests/portability/path-registry-literals). paths.mjs imports
// only node builtins, so this costs the hook nothing; config.mjs (discovery at load) stays out.
const stateDirOf = () => stateDir();

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const within = (child, parent) => child === parent || child.startsWith(parent + path.sep);

/** null when absent or unreadable. Same contract as resolve.readCheckouts. */
function readCache(dir) {
  const m = JSON.parse(readFileSync(path.join(dir, "sessions", "checkouts.json"), "utf8"));
  if (!Array.isArray(m?.checkouts)) throw new Error("checkouts.json has no checkouts array");
  return m;
}

/** null when absent; THROWS when unreadable or malformed. Same contract as lib/sessions/roles-read.mjs readRoles (parity-tested). */
export function readRolesCopy(dir) {
  let text;
  try {
    text = readFileSync(path.join(dir, "sessions", "roles.json"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const m = JSON.parse(text);
  if (!m || typeof m !== "object" || !Array.isArray(m.claims)) throw new Error("roles.json has no claims array");
  return m;
}

/** Same rule as lib/sessions/roles-read.mjs isHeld (parity-tested): the pid answers AND the socket exists; no pid, socket only. */
export function isHeldCopy(claim, io = {}) {
  const { alive, exists = existsSync } = io;
  const live = alive ?? defaultAliveCopy;
  if (!claim || !claim.sessionId) return false;
  const recorded = typeof claim.socket === "string" && claim.socket && exists(claim.socket) && (typeof claim.pid !== "number" || live(claim.pid));
  if (recorded) return true;
  if (typeof claim.pid !== "number") return false;
  return (io.resolve ?? ((id) => resolveLiveSessionCopy(id, { alive: live, exists })))(claim.sessionId) !== null;
}

function defaultAliveCopy(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Same rule as lib/sessions/roles-read.mjs resolveLiveSession (parity-tested): the live session file naming this id (a resumed session's new pid). */
export function resolveLiveSessionCopy(sessionId, { alive = defaultAliveCopy, exists = existsSync, sessionsDir = path.join(CLAUDE_HOME, "sessions"), sockDir = "/tmp/cc-socks", list = readdirSync, read = (f) => readFileSync(f, "utf8") } = {}) {
  let names;
  try {
    names = list(sessionsDir);
  } catch {
    return null;
  }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    let m;
    try {
      m = JSON.parse(read(path.join(sessionsDir, n)));
    } catch {
      continue;
    }
    if (m?.sessionId !== sessionId || typeof m.pid !== "number" || !alive(m.pid)) continue;
    const socket = path.join(sockDir, `${m.pid}.sock`);
    if (exists(socket)) return { pid: m.pid, socket };
  }
  return null;
}

/**
 * The routing line for the roles on file, one per claim. Never throws.
 * held and not me: `Coordinator for <scope>: <name> (live). Send <scope> findings to it with SendMessage (MSG <id> … EOM,
 *   rule:session-handshake); do not file on <repos> yourself.`
 * vacant: `No live coordinator for <scope>: file on the hub board.`   me: `You are the coordinator for <scope>.`
 * Another role than coordinator gets the plain `<role> for <scope>: <name> (live).` and says nothing when vacant.
 * @returns {string|null}
 */
export function roleLines(dir, sessionId, io) {
  let roles;
  try {
    roles = readRolesCopy(dir);
  } catch (e) {
    logError(dir, `roles: ${e?.message ?? e}`);
    return "roles unreadable: see sessions/errors.log";
  }
  if (!roles) return null;
  const out = [];
  for (const c of roles.claims) {
    if (!c || typeof c.role !== "string" || !Array.isArray(c.scope) || !c.scope.length) continue;
    const scope = c.scope.join(" + ");
    const held = isHeldCopy(c, io);
    if (c.role !== "coordinator") {
      if (held) out.push(c.sessionId === sessionId ? `You hold the ${c.role} role for ${scope}.` : `${c.role} for ${scope}: ${c.name || "unnamed"} (live).`);
      continue;
    }
    if (c.sessionId && c.sessionId === sessionId && held) out.push(`You are the coordinator for ${scope}.`);
    else if (held) out.push(`Coordinator for ${scope}: ${c.name || "unnamed"} (live). Send ${c.scope.join(" or ")} findings to it with SendMessage (MSG <id> … EOM, rule:session-handshake); do not file on ${c.scope.join(" or ")} yourself.`);
    else out.push(`No live coordinator for ${scope}: file on the hub board.`);
  }
  return out.length ? out.join("\n") : null;
}

export const GIT_TIMEOUT_MS = 500;

/**
 * One line per checkout (the session's workspace, and the hub when it is a different one) that is behind its LAST-FETCHED
 * origin default branch. Refs only: never fetches. A folder with no `.git`, no remote, a failed or timed-out git call, or
 * 0 commits behind prints nothing.
 * @param {{workspaceRoot?: string, hub?: string|null}} folder
 * @param {{git?: (dir: string, args: string[]) => string|null}} [io] tests inject
 * @returns {string[]}
 */
export function staleLines(folder, { git = defaultGit } = {}) {
  const out = [];
  for (const dir of new Set([folder.workspaceRoot, folder.hub].filter(Boolean))) {
    if (!existsSync(path.join(dir, ".git"))) continue;
    const n = Number(git(dir, ["rev-list", "--count", "HEAD..origin/HEAD"]) ?? git(dir, ["rev-list", "--count", "HEAD..origin/main"]));
    if (!Number.isInteger(n) || n <= 0) continue;
    let def = "main";
    try {
      def = readFileSync(path.join(dir, ".git", "refs", "remotes", "origin", "HEAD"), "utf8").trim().replace(/^ref:\s*refs\/remotes\/origin\//, "") || "main";
    } catch {
      // no loose origin/HEAD: the fallback ref above was origin/main
    }
    out.push(`${path.basename(dir)} checkout is ${n} commit${n === 1 ? "" : "s"} behind origin: read records from origin (git show origin/${def}:<path>) or pull (hub GOTCHAS G9)`);
  }
  return out;
}

function defaultGit(dir, args) {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** null when absent; THROWS when unreadable or malformed. Same contract as lib/broadcast/index.mjs readIndex. */
export function readIndexCopy(dir) {
  let text;
  try {
    text = readFileSync(path.join(dir, "broadcast", "index.json"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const m = JSON.parse(text);
  if (!m || typeof m !== "object" || !m.parents || typeof m.parents !== "object" || typeof m.generatedAt !== "string") throw new Error("index.json has no parents object / generatedAt");
  return m;
}

/**
 * null when absent; THROWS when unreadable, malformed, or of a newer major. Same contract as lib/glance/store.mjs
 * readGlance (parity-tested): change one, change both.
 */
export function readGlanceCopy(dir) {
  let text;
  try {
    text = readFileSync(path.join(dir, "glance.json"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const g = JSON.parse(text);
  if (!g || typeof g !== "object" || typeof g.schema_version !== "number") throw new Error("glance.json has no schema_version");
  if (g.schema_version > 1) throw new Error("glance format newer than this reader");
  if (typeof g.generatedAt !== "string" || Number.isNaN(Date.parse(g.generatedAt)) || !Array.isArray(g.items)) throw new Error("glance.json has no generatedAt / items");
  return g;
}

export const GLANCE_MAX = 140;
const GLANCE_TAIL = ". Run: propagate glance";
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Copy of lib/glance/render.mjs SOURCE_RANK (parity-tested): user-impacting sources before doctor's internal checks. */
export const GLANCE_SOURCE_RANK = Object.freeze(["jobs", "work", "broadcast", "hooks", "guard", "monitor", "edges", "metrics", "doctor"]);
const COUNTED = { doctor: "checks", jobs: "jobs", work: "items" };
const clipWords = (s, n) => {
  s = String(s);
  if (s.length <= n) return s;
  const cut = s.slice(0, Math.max(n - 1, 0));
  const sp = cut.lastIndexOf(" ");
  return sp > 0 ? `${cut.slice(0, sp).replace(/[\s,;:(·-]+$/, "")}…` : "…";
};

/**
 * The session's glance line. Never throws: every failure is a line that says what to run.
 * ONE ITEM PER SOURCE (ruling 2026-11-16), as lib/glance/render.mjs groups the terminal view: needs-you sources first,
 * then broken, each by GLANCE_SOURCE_RANK; at most 3 sources. PLAIN bracketed badges (`[BROKEN]`), never escape
 * codes: this text is read by Claude, not shown in a terminal. Free text is cut at a word boundary.
 */
export function glanceLine(dir, now = Date.now()) {
  let g;
  try {
    g = readGlanceCopy(dir);
  } catch (e) {
    return /newer than this reader/.test(e?.message ?? "") ? "glance format newer than this reader; run propagate glance" : "glance unavailable: run propagate glance";
  }
  if (!g) return "glance: not computed yet; run propagate glance";
  if (g.verdict === "blind") return "glance: nothing to read yet; run propagate glance";
  const ageMs = now - Date.parse(g.generatedAt);
  const age = ageMs > 3600000 ? `Glance ${Math.round(ageMs / 3600000)}h ago` : `Glance as of ${hhmm(Date.parse(g.generatedAt))}`;
  if (ageMs > (Number(g.stale_after_s) || 21600) * 1000) return `${age} (stale): unknown, recompute${GLANCE_TAIL}`;
  const by = new Map();
  // An acked item (propagate#296, lib/glance/acks.mjs) is counted, never listed: someone said "I know".
  let acked = 0;
  for (const i of g.items) {
    if (!i || typeof i !== "object" || i.verdict === "working") continue;
    if (i.ack) { acked++; continue; }
    if (!by.has(i.signal)) by.set(i.signal, []);
    by.get(i.signal).push(i);
  }
  const rank = (s) => (GLANCE_SOURCE_RANK.includes(s) ? GLANCE_SOURCE_RANK.indexOf(s) : GLANCE_SOURCE_RANK.length);
  const groups = [...by].map(([signal, its]) => {
    const needs = its.filter((i) => i.verdict === "needs_you").length;
    const unknown = its.filter((i) => i.verdict === "broken" && i.flag === "unknown").length;
    const broken = its.length - needs - unknown;
    return { signal, its, needs, broken, unknown, state: needs ? "needs_you" : broken ? "broken" : "unknown" };
  }).sort((a, b) => (a.state === "needs_you" ? 0 : 1) - (b.state === "needs_you" ? 0 : 1) || rank(a.signal) - rank(b.signal));
  if (!groups.length && acked) return `${age}: no unacknowledged problems, ${acked} acked${GLANCE_TAIL}`;
  if (!groups.length) return `${age}: all clear, ${g.signals_checked ?? "?"} signals checked${GLANCE_TAIL}`;
  const shown = groups.slice(0, 3);
  const more = (groups.length > 3 ? `; +${groups.length - 3} more` : "") + (acked ? `; ${acked} acked` : "");
  const head = `${age}: `;
  const word = { needs_you: "[NEEDS YOU]", broken: "[BROKEN]", unknown: "[UNKNOWN]" };
  const one = (gr) => {
    const lead = `${word[gr.state]} ${gr.signal === "metrics" ? "doctor history" : gr.signal}: `;
    let what;
    // The badge already says UNKNOWN or NEEDS YOU, so a single item's own text follows it unprefixed.
    const free = !COUNTED[gr.signal] && gr.its.length === 1;
    if (free) what = String(gr.its[0].what ?? "");
    else what = [gr.needs ? `${gr.needs} need${gr.needs === 1 ? "s" : ""} you` : "", gr.broken ? `${gr.broken} failing` : "", gr.unknown ? `${gr.unknown} unknown` : ""].filter(Boolean).join(", ");
    return { lead, what, free };
  };
  const parts = shown.map(one);
  const render = (ps) => `${head}${ps.map((p) => p.lead + p.what).join("; ")}${more}${GLANCE_TAIL}`;
  if (render(parts).length <= GLANCE_MAX) return render(parts);
  // Over the cap: clip only the free-text parts (a count is never cut), sharing what room is left between them.
  const free = parts.filter((p) => p.free);
  const fixed = render(parts.map((p) => (p.free ? { ...p, what: "" } : p))).length;
  const each = Math.max(Math.floor((GLANCE_MAX - fixed) / Math.max(free.length, 1)), 2);
  const out = render(parts.map((p) => (p.free ? { ...p, what: clipWords(p.what, each) } : p)));
  return out.length <= GLANCE_MAX ? out : `${out.slice(0, GLANCE_MAX - GLANCE_TAIL.length - 1)}…${GLANCE_TAIL}`;
}

const DAY = 86400000;
const PTR = " · propagate broadcast status";
const short = (s) => String(s).split("/").pop();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** `ack`, `nack` or null: the index's `acked`, else the newest local row (lib/broadcast/deliver.mjs readAcks writes them). */
const ackKind = (c, acks) => c.acked?.kind ?? [...acks].reverse().find((r) => String(r.child).toLowerCase() === `${c.repo}#${c.number}`.toLowerCase())?.kind ?? null;

/**
 * Every row of `$STATE/broadcast/acks-YYYY-MM.jsonl`; [] when none, an unreadable line skipped. Same contract as
 * lib/broadcast/deliver.mjs readAcks (parity-tested): change one, change both.
 */
export function readAcksCopy(dir) {
  const d = path.join(dir, "broadcast");
  let names = [];
  try {
    names = readdirSync(d).filter((f) => /^acks-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const rows = [];
  for (const n of names) {
    for (const line of readFileSync(path.join(d, n), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r && typeof r.child === "string") rows.push(r);
      } catch {
        // skipped
      }
    }
  }
  return rows;
}

/**
 * What the session is told about broadcasts. `groups` are the parents with children in this session's repos (the hub
 * session matches every child). Returns null when there is nothing to say. `levels[i]` is the line at cut level i:
 * 0 lists items, 1 counts only, then no line at all.
 */
export function broadcastFor(folder, index, now = Date.now(), acks = []) {
  if (!index) return null;
  const mine = new Set((folder.repos ?? []).map((r) => r.toLowerCase()));
  const byKey = new Map(); // keys compared case-insensitively: one parent seen twice is one group
  for (const [key, p] of Object.entries(index.parents)) {
    const kids = (Array.isArray(p?.children) ? p.children : []).filter((c) => c && c.state !== "closed" && (folder.all || mine.has(String(c.repo).toLowerCase())));
    if (!kids.length) continue;
    const g = byKey.get(key.toLowerCase()) ?? { key, title: String(p.title ?? ""), kids: [] };
    for (const c of kids) if (!g.kids.some((x) => `${x.repo}#${x.number}`.toLowerCase() === `${c.repo}#${c.number}`.toLowerCase())) g.kids.push(c);
    byKey.set(key.toLowerCase(), g);
  }
  const groups = [...byKey.values()];
  if (!groups.length) return null;
  const ageDays = Math.floor((now - Date.parse(index.generatedAt)) / DAY);
  // The ceiling is the broadcast signal's own staleAfterMs (lib/glance/signals.mjs), not a second hard-coded 7.
  const stale = Number.isFinite(ageDays) && now - Date.parse(index.generatedAt) >= signalByName("broadcast").staleAfterMs;
  const warn = Number.isFinite(ageDays) && now - Date.parse(index.generatedAt) >= DAY ? ` may be stale (${ageDays}d)` : "";
  const trunc = index.truncated ? " (index truncated)" : "";
  if (stale) return { groups, coveredAt: () => [], levels: [`Broadcast: stale (${ageDays}d): items not shown${PTR}`] };
  if (folder.all) {
    const n = groups.reduce((a, g) => a + g.kids.length, 0);
    const m = new Set(groups.flatMap((g) => g.kids.map((c) => String(c.repo).toLowerCase()))).size;
    return { groups, coveredAt: () => [], levels: [`Broadcast: ${n} open across ${m} repos${warn}${trunc}${PTR}`] };
  }
  const label = (g) => `${short(g.key.split("#")[0])}#${g.key.split("#")[1]} "${clip(g.title, 60)}"`;
  const items = (g) => {
    const shownKids = g.kids.slice(0, 3).map((c) => `${short(c.repo)}#${c.number}${c.goal === null ? " (goal not set)" : ""}${ackKind(c, acks) === "nack" ? " (declined)" : ackKind(c, acks) ? " (acked)" : ""}`);
    return shownKids.join(", ") + (g.kids.length > 3 ? `, +${g.kids.length - 3} more` : "");
  };
  const l0 = `Broadcast: ${groups.map((g) => `${label(g)} → ${g.kids.length} here: ${items(g)}`).join(" ; ")}${warn}${trunc}${PTR}`;
  const noGoal = (g) => g.kids.filter((c) => c.goal === null).length;
  const l1 = `Broadcast: ${groups.map((g) => `${label(g)} → ${g.kids.length} here${noGoal(g) ? `, ${noGoal(g)} goal not set` : ""}`).join(" ; ")}${warn}${trunc}${PTR}`;
  // Every child the line COVERED gets a row, listed or only counted (so "+N more" is not later reported as never shown).
  // One row per child even when two parents hold it (a double-write would double its showings).
  const coveredAt = (level) => {
    const seen = new Set();
    return groups.flatMap((g) => g.kids.map((c, i) => ({ repo: c.repo, child: `${c.repo}#${c.number}`, listed: level === 0 && i < 3 }))).filter((r) => !seen.has(r.child.toLowerCase()) && seen.add(r.child.toLowerCase()));
  };
  return { groups, coveredAt, levels: [l0, l1] };
}

/** The latest `associate` per rowKey not followed by `forgotten`; then the newest one whose row carries this session id. */
function associationFor(dir, sessionId) {
  let text;
  try {
    text = readFileSync(path.join(dir, "sessions", "assoc.jsonl"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const cur = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue; // an unreadable line is skipped, as fold() does
    }
    if (!ev || typeof ev.event !== "string" || typeof ev.rowKey !== "string") continue;
    if (ev.event === "associate") cur.set(ev.rowKey, ev);
    else if (ev.event === "forgotten") cur.set(ev.rowKey, null);
  }
  let best = null;
  for (const a of cur.values()) {
    if (a && a.row?.sessionId === sessionId && (!best || String(a.ts) > String(best.ts))) best = a;
  }
  return best;
}

/** A linked worktree's main checkout. Called only when cwd is inside `.claude/worktrees/`. */
function mainCheckout(cwd) {
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
  const common = r.status === 0 ? r.stdout.trim() : null;
  if (!common || path.basename(common) !== ".git") return cwd;
  return path.dirname(common);
}

const isWorkspaceDir = (dir) => {
  try {
    return /^workspace:\s*true\s*(#.*)?$/m.test(readFileSync(path.join(dir, ".propagates.yml"), "utf8"));
  } catch {
    return false;
  }
};

function hubRootOf(dir) {
  const env = process.env.PROPAGATE_HUB_ROOT;
  const raw = env && env.trim() ? env.trim() : (() => {
    try {
      return readFileSync(path.join(dir, "config.yml"), "utf8").match(/^hubRoot:\s*["']?([^"'#\n]+?)["']?\s*(#.*)?$/m)?.[1] ?? null;
    } catch {
      return null;
    }
  })();
  if (!raw) return null;
  return real(raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw);
}

/**
 * Same answer as resolve.folderOf, from the cache plus marker files. `{unplaced: true}` outside every workspace.
 * The owner is the nearest ancestor of cwd carrying `workspace: true`.
 */
export function placeOf(cwdIn, cache, dir) {
  const hub = hubRootOf(dir);
  const cwd = real(/[\\/]\.claude[\\/]worktrees[\\/]/.test(cwdIn) ? mainCheckout(cwdIn) : cwdIn);
  if (hub && cwd === hub) return { workspace: "hub", project: "(all)", repos: [], all: true, workspaceRoot: hub, cwd };
  let owner = null;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (isWorkspaceDir(d)) {
      owner = d;
      break;
    }
    if (d === path.dirname(d)) break;
  }
  if (!owner) return { unplaced: true };
  const rel = path.relative(owner, cwd);
  const project = rel ? rel.split(path.sep)[0] : "(workspace root)";
  const repos = new Set();
  let containing = null;
  for (const c of cache.checkouts) {
    if (!c.repo) continue;
    const cp = real(c.path);
    if (within(cp, cwd)) repos.add(c.repo);
    else if (within(cwd, cp) && within(cp, owner) && (!containing || cp.length > containing.cp.length)) containing = { cp, repo: c.repo };
  }
  if (containing) repos.add(containing.repo);
  return { workspace: path.basename(owner), project, repos: [...repos].sort(), workspaceRoot: owner, cwd, hub };
}

/** The guidance files, same walk as show.guidanceFor. */
export function guidance(folder) {
  const top = folder.all ? folder.cwd : folder.hub && within(folder.cwd, folder.hub) ? folder.hub : folder.workspaceRoot;
  const out = [];
  for (let d = folder.cwd; ; d = path.dirname(d)) {
    const f = path.join(d, "CLAUDE.md");
    if (existsSync(f)) out.push(f);
    if (d === top || d === path.dirname(d)) break;
  }
  if (!folder.all && folder.project && !folder.project.startsWith("(")) {
    for (const base of new Set([folder.workspaceRoot, folder.hub].filter(Boolean))) {
      for (const name of ["STATE.md", "DECISIONS.md", "GOTCHAS.md"]) {
        const f = path.join(base, "propagation", "state", folder.project, name);
        if (existsSync(f)) out.push(f);
      }
    }
  }
  return out;
}

/**
 * Build the block, at most CAP characters. Repos are dropped from the end first ("+N more"), then guidance files.
 * @returns {string|null}
 */
export function buildBlock(args) {
  return compose(args).text;
}

/** buildBlock plus which broadcast cut level was used (0 items, 1 counts, -1 no line), so the shown rows match the text. */
export function compose({ folder, assoc, sessionId, files, broadcast = null, glance = null, dayLine = null, notes = [] }) {
  // The glance line is LAST to be cut: its room comes off the cap before any other cut is considered (propagate#295).
  // The day-close line (propagate#339) sits just above it and is reserved the same way: an outcome is never cut away.
  // So are the role and stale-checkout lines (`notes`, propagate#530): who to send findings to is not optional context.
  const tail2 = [...notes, dayLine, glance].filter(Boolean).join("\n");
  const cap = tail2 ? CAP - tail2.length - 1 : CAP;
  const withGlance = (r) => (tail2 ? { ...r, text: `${r.text}\n${tail2}` } : r);
  const sid = String(sessionId).slice(0, 8);
  const head = folder.all ? "Session: hub (all repos)" : `Session: ${folder.project} (${folder.workspace})`;
  const tail = assoc
    ? ` · goal ${assoc.goal ?? "-"} · item ${assoc.item ?? "-"}`
    : ` · unassociated: propagate sessions assoc ${sid} --from owner/repo#n`;
  const more = (n) => ` +${n} more: propagate sessions show ${sid}`;
  const reads = (fs) => (fs.length ? `. Read first: ${fs.join(", ")}.` : ".");
  const repos = folder.repos;
  // The pointer is the LAST thing in the block, so a cut list always ends by saying where the rest is.
  const line = (n, fs) => {
    const r = folder.all || n === 0 ? "" : ` · repos: ${repos.slice(0, n).join(", ")}`;
    return `${head}${r}${tail}${reads(fs)}${n < repos.length && !folder.all ? more(repos.length - n) : ""}`;
  };
  let n = repos.length;
  let fs = files;
  // Cut order within the cap: broadcast items, then the whole broadcast line, then repos, then guidance files.
  const levels = broadcast?.levels ?? [];
  for (let bl = 0; bl < levels.length; bl++) {
    const text = `${line(n, fs)}\n${levels[bl]}`;
    if (text.length <= cap) return withGlance({ text, level: bl });
  }
  let text = line(n, fs);
  while (text.length > cap && n > 0) text = line(--n, fs);
  while (text.length > cap && fs.length > 0) text = line(n, (fs = fs.slice(0, -1)));
  return withGlance({ text: text.length > cap ? text.slice(0, cap) : text, level: -1 });
}

function logError(dir, err) {
  try {
    const f = path.join(dir, "sessions", "errors.log");
    mkdirSync(path.dirname(f), { recursive: true });
    appendFileSync(f, `${new Date().toISOString()} session-guide: ${String(err?.message ?? err).replace(/\s+/g, " ").slice(0, 300)}\n`);
  } catch {
    // nothing left to try; the hook still exits 0
  }
}

/** @returns {string|null} the additionalContext text, or null for "inject nothing" */
export function run(payload, dir = stateDirOf(), { dayLine = null, io = {} } = {}) {
  // The glance line prints in EVERY folder, placed or not, and with no checkouts cache (ruling 2026-11-16).
  const glance = glanceLine(dir);
  const sessionId = String(payload?.session_id ?? "");
  // The role line prints in every folder and on every start source, compaction included (propagate#530).
  const roleLine = roleLines(dir, sessionId, io);
  const bare = [roleLine, dayLine, glance].filter(Boolean).join("\n");
  let cache;
  try {
    cache = readCache(dir);
  } catch (e) {
    if (e.code === "ENOENT") return bare; // no cache: the CLI has not run yet, so the glance is all there is to say
    throw e;
  }
  const cwd = payload?.cwd || process.env.CLAUDE_PROJECT_DIR;
  if (!cwd) return bare;
  const folder = placeOf(cwd, cache, dir);
  if (folder.unplaced) return bare;
  const assoc = sessionId ? associationFor(dir, sessionId) : null;
  // The broadcast read has its OWN try/catch: a failure drops only the broadcast line (propagate#267 review 4).
  let broadcast = null;
  const now = Date.now();
  try {
    broadcast = broadcastFor(folder, readIndexCopy(dir), now, readAcksCopy(dir));
  } catch (e) {
    logError(dir, `broadcast: ${e?.message ?? e}`);
  }
  let stale = [];
  try {
    stale = staleLines(folder, io);
  } catch (e) {
    logError(dir, `stale checkout: ${e?.message ?? e}`);
  }
  const { text, level } = compose({ folder, assoc, sessionId: sessionId || "<id>", files: guidance(folder), broadcast, glance, dayLine, notes: [roleLine, ...stale].filter(Boolean) });
  if (broadcast && level >= 0) {
    try {
      const attended = process.env.CLAUDE_CODE_SESSION_ATTENDED;
      const rows = broadcast.coveredAt(level).map((c) => JSON.stringify({ ts: new Date(now).toISOString(), session_id: sessionId, source: payload?.source ?? null, repo: c.repo, child: c.child, listed: c.listed, attended: attended === undefined ? null : attended === "1", entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null }));
      if (rows.length) {
        const f = path.join(dir, "broadcast", `shown-${new Date(now).toISOString().slice(0, 7)}.jsonl`);
        mkdirSync(path.dirname(f), { recursive: true });
        appendFileSync(f, rows.join("\n") + "\n");
      }
    } catch (e) {
      logError(dir, `broadcast shown record: ${e?.message ?? e}`);
    }
  }
  return text;
}

/**
 * The day-close line, and the catch-up it may start. Never throws and never waits: a failure is a line saying so.
 * @returns {string|null} null only when there is no record and nothing was started or refused
 */
export function dayCloseStep(dir, { env = process.env, now = Date.now() } = {}) {
  try {
    let configText = "";
    try {
      configText = readFileSync(path.join(dir, "config.yml"), "utf8");
    } catch {
      // no config.yml: defaults
    }
    const d = catchUpDecision({ dir, now, env, configText });
    if (d.action === "off") return `day close: auto catch-up is off (${d.why})`;
    if (d.action === "start") {
      const s = startCatchUp(dir, { now, env });
      if (s.started) return `day close: catch-up started in the background (${d.rec ? `last close ${d.rec.date}` : "first run"}), result in close-${dayYmd(now)}.txt`;
      // Another session already holds the lock: that is a run in flight, not a failure.
      return d.rec ? `day close: catch-up not started (${s.why}); last: ${dayCloseGuideLine(d.rec)}` : `day close: catch-up not started (${s.why})`;
    }
    return d.rec ? dayCloseGuideLine(d.rec) : null;
  } catch (e) {
    logError(dir, `day close: ${e?.message ?? e}`);
    return `day close: catch-up check failed (${String(e?.message ?? e).slice(0, 80)}); see sessions/errors.log`;
  }
}

if (isMain(import.meta.url)) {
  const dir = stateDirOf();
  try {
    let raw = "";
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      raw = "";
    }
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const text = run(payload, dir, { dayLine: dayCloseStep(dir) });
    if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }));
  } catch (e) {
    logError(dir, e);
    // Fail open, but never silent: the glance line alone, in its own try (glanceLine itself never throws).
    try {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: glanceLine(dir) } }));
    } catch {
      // nothing left to try
    }
  }
  process.exit(0);
}
