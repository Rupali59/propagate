/**
 * lib/worktrees/routes.mjs — contract C4 (propagate#446): the cleaner routes a Tier B worktree whose next step belongs
 * to an issue as `{kind: "issue-comment", repo: "<owner/name>", issue: <n>, body: "<evidence line>"}`. propagate posts
 * the comment, once per head, and never decides the verdict.
 *
 * Posts happen ONLY under `apply`: a dry run lists what it would post and calls nothing. The dedupe ledger is
 * `$STATE/cleaner/routes-posted.jsonl`, one line per posted route, keyed `<repo>#<issue>@<head>`; a route with no `head`
 * is refused (status and count head_missing) and never posted: a body hash is not a head. A failed `gh` call is named and
 * counted and is NOT written to the ledger, so the next run retries it. The exception is an issue that does not exist:
 * no retry can fix that, so it is written with `outcome: "no-such-issue"`, reported on every run and not asked again.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { sideEffectsEnabled, sideEffectsSkipLine } from "../core/config.mjs";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const ledgerPath = (stateDir) => path.join(stateDir, "cleaner", "routes-posted.jsonl");

/** gh's answer for a missing issue. A repository gh cannot resolve reads differently and may be a login problem: that one stays a failure. */
const NO_SUCH_ISSUE = /Could not resolve to an issue or pull request with the number of/i;

const FULL_SHA = /^[0-9a-f]{40}$/;
const headOk = (r) => typeof r.head === "string" && FULL_SHA.test(r.head);

/** The dedupe key of one route; only called for a route with a full 40-char head. */
export function routeKey(r) {
  return `${r.repo}#${r.issue}@${r.head}`;
}

/** Why a route cannot be posted, or null. A malformed route is reported, never silently dropped. */
export function invalidReason(r) {
  if (!r || typeof r !== "object") return "route is not an object";
  if (r.kind !== "issue-comment") return `unsupported kind ${JSON.stringify(r.kind)}`;
  if (typeof r.repo !== "string" || !REPO.test(r.repo)) return `repo ${JSON.stringify(r.repo)} is not owner/name`;
  if (!Number.isInteger(r.issue) || r.issue < 1) return `issue ${JSON.stringify(r.issue)} is not a positive integer`;
  if (typeof r.body !== "string" || !r.body.trim()) return "body is empty";
  return null;
}

/** Settled keys, each with its outcome (`posted` or `no-such-issue`). A missing ledger is empty; an unreadable one throws (the caller exits 2, never posts blind). */
export function loadPosted(stateDir) {
  let text;
  try {
    text = readFileSync(ledgerPath(stateDir), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return new Map();
    throw e;
  }
  const keys = new Map();
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try { const e = JSON.parse(l); if (typeof e?.key === "string") keys.set(e.key, e.outcome ?? "posted"); } catch { /* a torn line posts again rather than hiding a route */ }
  }
  return keys;
}

/**
 * @param {{routes: object[], apply: boolean, stateDir: string, ghBin?: string, spawn?: Function, now?: () => number}} o
 * @returns {{rows: Array<{key: string|null, status: string, repo?: string, issue?: number, error?: string}>, counts: Record<string, number>}}
 */
export function postRoutes({ routes, apply, stateDir, ghBin = process.env.PROPAGATE_GH_BIN || "gh", spawn = spawnSync, now = Date.now }) {
  const settled = loadPosted(stateDir);
  const record = (base, outcome) => {
    mkdirSync(path.dirname(ledgerPath(stateDir)), { recursive: true });
    appendFileSync(ledgerPath(stateDir), `${JSON.stringify({ key: base.key, ts: new Date(now()).toISOString(), repo: base.repo, issue: base.issue, ...(outcome === "posted" ? {} : { outcome }) })}\n`);
    settled.set(base.key, outcome);
    rows.push({ ...base, status: outcome });
  };
  const rows = [];
  let skippedSaid = false;
  for (const r of routes) {
    const bad = invalidReason(r);
    if (bad) { rows.push({ key: null, status: "invalid", error: bad }); continue; }
    if (!headOk(r)) { rows.push({ key: null, repo: r.repo, issue: r.issue, head: null, head_missing: true, status: "head_missing" }); continue; }
    const key = routeKey(r);
    const base = { key, repo: r.repo, issue: r.issue, head: r.head };
    if (settled.has(key)) { rows.push({ ...base, status: settled.get(key) === "posted" ? "already-posted" : settled.get(key) }); continue; }
    if (!apply) { rows.push({ ...base, status: "would-post" }); continue; }
    // #485: the comment post is the outward effect; the ledger append below follows it and is skipped with it.
    if (!sideEffectsEnabled()) {
      if (!skippedSaid) { process.stderr.write(`${sideEffectsSkipLine("comment posting")}\n`); skippedSaid = true; }
      rows.push({ ...base, status: "skipped-not-owner" });
      continue;
    }
    const g = spawn(ghBin, ["issue", "comment", String(r.issue), "-R", r.repo, "--body", r.body], { encoding: "utf8" });
    if (!g.error && g.status !== 0 && NO_SUCH_ISSUE.test(String(g.stderr ?? ""))) { record(base, "no-such-issue"); continue; }
    if (g.error || g.status !== 0) {
      rows.push({ ...base, status: "failed", error: g.error ? g.error.message : (String(g.stderr ?? "").trim() || `gh exited ${g.status}`) });
      continue;
    }
    record(base, "posted");
  }
  const counts = {};
  for (const x of rows) counts[x.status] = (counts[x.status] ?? 0) + 1;
  return { rows, counts };
}
