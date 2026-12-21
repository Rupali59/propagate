/**
 * deliver.mjs — which open broadcast children a session still owes an acknowledgement for (propagate#267, ack gate).
 *
 * NODE BUILTINS ONLY (plus index.mjs and roles-read.mjs, which import nothing else): hooks/broadcast-gate.mjs and
 * hooks/broadcast-remind.mjs run this on every tool call or prompt, and lib/core/config.mjs runs workspace discovery at
 * import time.
 *
 * `repoOfDir(dir)` maps a directory to its `owner/repo` through git (worktrees resolve to their primary checkout) and the
 * checkouts cache, by EXACT realpath match: nearly every checkout is nested under the hub's own, so a `within` match
 * would map everything to the hub. `unacked` is the matcher the gate and the reminder share.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { broadcastDir } from "./index.mjs";
import { claimFor } from "../sessions/roles-read.mjs";

const DAY = 24 * 60 * 60 * 1000;
/** An index older than this switches the gate off, so a machine that never refreshes is not wedged forever. */
export const GATE_MAX_INDEX_AGE = 30 * DAY;
export const ACK_MARKER = "<!-- propagate-broadcast-ack kind=";
const ACKS_RE = /^acks-\d{4}-\d{2}\.jsonl$/;

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

const defaultGit = (dir, args) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** null when absent (unlike session-guide's readCache, which throws); THROWS when unreadable or malformed. */
export function readCheckoutsCache(dir) {
  let text;
  try {
    text = readFileSync(path.join(dir, "sessions", "checkouts.json"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const m = JSON.parse(text);
  if (!Array.isArray(m?.checkouts)) throw new Error("checkouts.json has no checkouts array");
  return m;
}

/** The nearest existing directory at or above `dir`. */
function existingDir(dir) {
  let d = path.resolve(dir);
  for (;;) {
    try {
      realpathSync(d);
      return d;
    } catch {
      const up = path.dirname(d);
      if (up === d) return d;
      d = up;
    }
  }
}

/**
 * `owner/repo` of the checkout that holds `dir`, or null (no cache, not a repo, a submodule, a repo the cache lacks).
 * A repo cloned after the cache was last written resolves to null until the next CLI refresh.
 */
export function repoOfDir(dir, cache, { git = defaultGit } = {}) {
  if (!cache || !Array.isArray(cache.checkouts) || !dir) return null;
  const start = real(existingDir(dir));
  const common = git(start, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common || path.basename(common) !== ".git") return null; // not a repo, or a submodule (.git/modules/x)
  const primary = real(path.dirname(common));
  for (const c of cache.checkouts) {
    if (c && typeof c.path === "string" && c.repo && real(c.path) === primary) return String(c.repo);
  }
  return null;
}

const unquote = (v) => String(v).trim().replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();

/** The entries of a top-level `searchRoots:` in config.yml text: a block list or an inline `[a, b]`. Builtins only, so a mirror. */
export function searchRootsOf(text) {
  const lines = String(text).split("\n");
  const i = lines.findIndex((l) => /^searchRoots:/.test(l));
  if (i === -1) return [];
  const inline = /^searchRoots:\s*\[(.*)\]\s*(#.*)?$/.exec(lines[i]);
  if (inline) return inline[1].split(",").map(unquote).filter(Boolean);
  const out = [];
  for (const l of lines.slice(i + 1)) {
    const m = /^\s*-\s+(.*)$/.exec(l);
    if (m) out.push(unquote(m[1]));
    else if (l.trim() && !/^\s*#/.test(l)) break;
  }
  return out.filter(Boolean);
}

const expandHome = (raw) => (raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw);

/**
 * The hub root, as lib/core/config.mjs resolves it: PROPAGATE_HUB_ROOT, else `hubRoot:` in `$STATE/config.yml`, else a
 * SINGLE declared `searchRoots:` entry (an install that predates `hubRoot`; two or more stay null, because which of them is
 * the hub would be a guess). null when none.
 */
export function hubRootOf(stateDirPath) {
  const env = process.env.PROPAGATE_HUB_ROOT;
  let raw = env && env.trim() ? env.trim() : null;
  if (!raw) {
    let text = "";
    try {
      text = readFileSync(path.join(stateDirPath, "config.yml"), "utf8");
    } catch {
      return null;
    }
    raw = text.match(/^hubRoot:\s*["']?([^"'#\n]+?)["']?\s*(#.*)?$/m)?.[1] ?? null;
    if (!raw) {
      const roots = searchRootsOf(text);
      const one = roots.length === 1 ? expandHome(roots[0]) : null;
      raw = one && path.isAbsolute(one) ? one : null;
    }
  }
  if (!raw) return null;
  return real(expandHome(raw));
}

/** Every row of every `acks-YYYY-MM.jsonl`; an unreadable line is skipped. [] when none. */
export function readAcks(dir) {
  const d = broadcastDir(dir);
  let names = [];
  try {
    names = readdirSync(d).filter((f) => ACKS_RE.test(f)).sort();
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

/** One append per ack; the month is the row's UTC ts. */
export function appendAck(dir, row) {
  const f = path.join(broadcastDir(dir), `acks-${String(row.ts).slice(0, 7)}.jsonl`);
  mkdirSync(path.dirname(f), { recursive: true });
  appendFileSync(f, `${JSON.stringify(row)}\n`);
  return f;
}

/** A hook error goes to a file and never to the tool call: a safety hook must not wedge work. */
export function logHookError(dir, hook, err) {
  try {
    const f = path.join(broadcastDir(dir), "hook-errors.jsonl");
    mkdirSync(path.dirname(f), { recursive: true });
    appendFileSync(f, `${JSON.stringify({ ts: new Date().toISOString(), hook, error: String(err?.message ?? err) })}\n`);
  } catch {
    // nothing more to do
  }
}

const refOf = (c) => `${c.repo}#${c.number}`.toLowerCase();

/**
 * @param {object} o
 * @param {string} o.target directory the work happens in
 * @param {object|null} o.index readIndex() result
 * @param {object[]} [o.acks] readAcks() rows
 * @param {object|null} [o.roles] readRoles() result
 * @param {object|null} o.cache readCheckoutsCache() result
 * @param {string|null} [o.hubRoot]
 * @param {number} [o.now]
 * @param {Function} [o.git] tests inject
 * @returns {{state: "ok"|"stale"|"none", repo: string|null, children: object[], ageMs: number|null}}
 */
export function unacked({ target, index, acks = [], roles = null, cache, hubRoot = null, now = Date.now(), git }) {
  const none = (repo = null, ageMs = null) => ({ state: "none", repo, children: [], ageMs });
  if (!index) return none();
  const ageMs = now - Date.parse(index.generatedAt);
  if (!Number.isFinite(ageMs) || ageMs > GATE_MAX_INDEX_AGE) return { state: "stale", repo: null, children: [], ageMs: Number.isFinite(ageMs) ? ageMs : null };
  const done = new Set(acks.map((r) => String(r.child).toLowerCase()));
  // Cheap check before repoOfDir, which spawns git: is any open child unacknowledged anywhere?
  const open = Object.values(index.parents ?? {}).flatMap((p) => (Array.isArray(p?.children) ? p.children : [])).filter((c) => c && c.state !== "closed" && !c.acked && !done.has(refOf(c)));
  if (!open.length) return none(null, ageMs);
  const repo = repoOfDir(target, cache, { git });
  if (!repo) return none(null, ageMs);
  // The coordinator does not acknowledge its own broadcasts: its claimed scope (bare repo names) and the hub repo itself.
  if (claimFor(roles, "coordinator", repo)) return none(repo, ageMs);
  if (hubRoot && repoOfDir(hubRoot, cache, { git })?.toLowerCase() === repo.toLowerCase()) return none(repo, ageMs);
  const seen = new Set();
  const children = open.filter((c) => String(c.repo).toLowerCase() === repo.toLowerCase() && !seen.has(refOf(c)) && seen.add(refOf(c)));
  return { state: "ok", repo, children, ageMs };
}

export const ackCommand = (c) => `propagate broadcast ack ${c.repo}#${c.number} "<one line: what you will do, and what waits for the user>"  (or --declined "<reason>")`;

const SOFT_STALE_MS = 7 * DAY;
const REFRESH = "propagate broadcast status";

/** The text a deny or a reminder carries for a matched result (`state: "ok"`). */
export function listChildren(res) {
  const lines = res.children.map((c) => `- ${c.repo}#${c.number} "${String(c.title ?? "").slice(0, 80)}"\n  ${ackCommand(c)}`);
  const old = typeof res.ageMs === "number" && res.ageMs >= SOFT_STALE_MS ? ` The local broadcast list is ${Math.floor(res.ageMs / DAY)} days old and may be stale.` : "";
  return `${lines.join("\n")}\nIf a child is already closed, run \`${REFRESH}\` (not gated, one query) to refresh the list.${old}`;
}

/** The one line for a list past the 30-day ceiling (the gate is off). */
export const staleLine = (res) => `the broadcast list is ${typeof res.ageMs === "number" ? `${Math.floor(res.ageMs / DAY)} days old` : "unreadable"}, past the ${GATE_MAX_INDEX_AGE / DAY}-day ceiling, so the broadcast gate is off here; run \`${REFRESH}\` to refresh it`;
