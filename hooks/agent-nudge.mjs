#!/usr/bin/env node
/**
 * PostToolUse (Bash) — offer the edge-settler agent at the moment it pays (propagate#251).
 *
 * Rupali, 2026-11-12: "the session takes care of itself, it asks the agent to be run on a hook". So the decision
 * to delegate is not left to the session remembering that the agent exists: when a `settle <file> --json` comes
 * back with NUDGE_AT or more edges to settle, this hook adds one line of context naming the agent and the
 * deterministic gate its output must pass (`settle <file> --check`).
 *
 * Informs only: never blocks, always exit 0, no output when it has nothing to say. Silent inside any subagent
 * (agent_type set), so edge-settler's own `settle --json` never tells it to dispatch itself.
 *
 * SECOND JOB (propagate#442): after the nudge, derive the board item the session is working on from the command it just
 * ran (lib/sessions/derive.mjs) and append one `derived` association (lib/sessions/assoc-write.mjs, newest wins, the same
 * item is a no-op). PostToolUse fires only on success, so a failed command never associates; a read (`gh issue view`)
 * is not a signal. Never in a subagent: a lane's commands are not the coordinator's work. The goal comes from today's
 * day snapshot when the item is in it, else null. Errors leave the hook silent. The name stays because hooks.json and
 * tests/hooks/hook-imports.test.mjs name it. The session title is set by hooks/session-title.mjs.
 *
 * THIRD JOB (propagate#574, opt-in with `taskNudge: true` in config.yml): when work lands in the main session, add one line
 * asking it to update its task list. A merge is read from the engine's own `tool_response.gitOperation` (pr merged,
 * branch merged). A commit is rarely recorded there, so it also counts when a `git commit` segment (derive.mjs's quote-
 * and heredoc-aware splitting, `git -C`/`-c` skipped) is paired with git's `[<branch> <sha>] <subject>` header in the
 * output: the header is the proof the commit happened, so a rejected commit behind `| tail`, or a message that merely
 * mentions `merge` or `--dry-run`, stays silent. Never for amended, cherry-picked or rebased, never when the command was
 * backgrounded (`backgroundTaskId`: nothing has happened yet), never in a subagent (`agent_id`, not `agent_type`: the
 * latter is also set in a main session started with `--agent`; see hooks/background-guard.mjs). At most one line per
 * session per 10 minutes; what landed meanwhile is named in the next one. It cannot see merges done on GitHub or in
 * another session, nor lane commits made in their own worktrees.
 *
 * FOURTH JOB (propagate#647), the one that runs ONLY in a subagent: when a lane's `worktree-new.sh` call prints
 * `worktree ready: <path>`, record that the lane owns it (lib/worktrees/owner.mjs). The lane-end cleanup acts on owned
 * worktrees and on nothing else. No output.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { associateSession, goalFromSnapshot } from "../lib/sessions/assoc-write.mjs";
import { deriveItem, segments, tokens, unquote } from "../lib/sessions/derive.mjs";
import { CONFIG } from "../lib/core/config.mjs";
import { stateDir } from "../lib/core/paths.mjs";
import { isMain } from "../lib/core/is-main.mjs";

// #253: `propagate` is not on PATH; skills call `node ${CLAUDE_PLUGIN_ROOT}/cli.mjs`. A hook gets
// CLAUDE_PLUGIN_ROOT in its env, so the nudge names the absolute CLI it can actually run.
const CLI = path.join(process.env.CLAUDE_PLUGIN_ROOT || path.dirname(path.dirname(fileURLToPath(import.meta.url))), "cli.mjs");

export const NUDGE_AT = 3;

/**
 * Bash's tool_response carries stdout; accept a bare string too, since the shape is the harness's, not ours.
 * A LARGE output is truncated in `stdout` and the full text is in `persistedOutputPath`. Measured on the first live
 * run (2026-11-12): a 10-edge worklist was 51.6 KB, `stdout` held 29,957 chars, the JSON did not parse and the nudge
 * stayed silent. A worklist big enough to nudge is exactly the one that gets truncated, so the file is read first.
 */
function stdoutOf(r) {
  if (typeof r === "string") return r;
  if (typeof r?.persistedOutputPath === "string") {
    try {
      return readFileSync(r.persistedOutputPath, "utf8");
    } catch {
      /* fall through to the truncated stdout; it will fail to parse and the hook stays silent */
    }
  }
  return typeof r?.stdout === "string" ? r.stdout : "";
}

/** @returns {string|null} the context line, or null */
export function nudge(input) {
  if (input?.agent_type) return null;
  if (input?.tool_name !== "Bash") return null;
  const cmd = String(input.tool_input?.command ?? "");
  if (!/\bsettle\b/.test(cmd) || !/--json\b/.test(cmd) || /--check\b/.test(cmd)) return null;
  let w;
  try {
    w = JSON.parse(stdoutOf(input.tool_response).trim().split("\n").pop());
  } catch {
    return null;
  }
  const items = Array.isArray(w?.items) ? w.items : [];
  if (items.length < NUDGE_AT || w.allNeverVerified) return null;
  const file = w.file ?? "<file>";
  return (
    `propagate: ${items.length} edges to settle on ${w.fileShort ?? file}. Dispatch the propagate:edge-settler agent on it ` +
    `instead of walking them here; save its JSON and gate it with \`node '${CLI}' settle '${file}' --check <proposals.json>\`. ` +
    `Apply only what the check passes; take every refused edge back to the user as a question.`
  );
}

/** A lane's own helper call records the worktree it made (#647). Silent on every error. */
export async function recordLaneOwnership(input, dir = stateDir()) {
  try {
    if (!input?.agent_id || !/worktree-new/.test(String(input.tool_input?.command ?? ""))) return [];
    const { recordOwnership } = await import("../lib/worktrees/owner.mjs");
    return recordOwnership({ input, stateDir: dir });
  } catch {
    return [];
  }
}

/** Append the derived association for this payload, if it carries a signal. Silent on every error. */
export function deriveAssociation(input, dir = stateDir(), now = new Date()) {
  try {
    if (input?.agent_type || input?.tool_name !== "Bash" || typeof input.session_id !== "string" || !input.session_id) return null;
    const hit = deriveItem(String(input.tool_input?.command ?? ""), String(input.cwd ?? process.cwd()));
    if (!hit) return null;
    const goal = goalFromSnapshot(hit.item, dir, now);
    return associateSession(
      input.session_id,
      { item: hit.item, goal, source: "derived", signal: hit.signal, ...(goal ? {} : { goal_source: "not in today's snapshot" }) },
      dir,
      now,
    );
  } catch {
    return null; // a hook that informs must never wedge the session
  }
}

export const TASK_NUDGE_WINDOW_MS = 10 * 60 * 1000;
const TASK_NUDGE_FILE = "task-nudge.json";
// git's `[<branch> <sha>] <subject>`, also `[main (root-commit) <sha>]` and `[detached HEAD <sha>]`.
const COMMIT_HEADER = /^\[(?:detached HEAD|\S+)(?: \(root-commit\))? ([0-9a-f]{7,40})\]/m;
// git options that sit between `git` and the subcommand; the first four take a separate value.
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/** The subcommand, arguments and `-C` directories of a `git ...` segment, global options skipped; null for any other command. */
function gitCall(seg) {
  const toks = tokens(seg).map(unquote);
  while (toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) toks.shift();
  if (toks[0] !== "git") return null;
  let i = 1;
  const dirs = [];
  while (i < toks.length && toks[i].startsWith("-")) {
    if (toks[i] === "-C" && toks[i + 1] !== undefined) dirs.push(toks[i + 1]);
    i += GIT_VALUE_OPTS.has(toks[i]) ? 2 : 1;
  }
  return i < toks.length ? { sub: toks[i], args: toks.slice(i + 1), dirs } : null;
}

// `gh pr merge` flags that take a separate value, so the value is not mistaken for the PR number.
const GH_VALUE_OPTS = new Set(["-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email", "-R", "--repo", "--match-head-commit"]);

/** The merge a `gh pr merge [<n>] ...` segment performs: `{ number }` (number null for the current branch), or null. */
function ghMerge(seg) {
  const toks = tokens(seg).map(unquote);
  while (toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) toks.shift();
  if (toks[0] !== "gh" || toks[1] !== "pr" || toks[2] !== "merge") return null;
  let number = null;
  for (let i = 3; i < toks.length; i++) {
    const t = toks[i];
    if (t === "|" || t === "|&" || t === ">" || t === ">>" || t === "2>&1") break;
    if (t === "--auto" || t === "--disable-auto") return null; // queued or cancelled, nothing landed
    if (GH_VALUE_OPTS.has(t)) i++;
    else if (!t.startsWith("-") && number === null) number = /^#?(\d+)$/.exec(t)?.[1] ?? /\/pull\/(\d+)/.exec(t)?.[1] ?? null;
  }
  return { number };
}

const isRealCommit = (g) => g?.sub === "commit" && !g.args.some((a) => a === "--amend" || a === "--dry-run");

/** The directory a `git commit` segment runs in: the payload cwd moved by earlier `cd <dir>` segments and its own `-C`. */
function commitDir(command, cwd) {
  let dir = typeof cwd === "string" && cwd ? cwd : null;
  for (const seg of segments(command)) {
    const toks = tokens(seg).map(unquote);
    if (toks[0] === "cd" && toks[1]) dir = dir ? path.resolve(dir, toks[1]) : path.isAbsolute(toks[1]) ? toks[1] : null;
    const g = gitCall(seg);
    if (!isRealCommit(g)) continue;
    let d = dir;
    for (const c of g.dirs) d = d ? path.resolve(d, c) : path.isAbsolute(c) ? c : null;
    return d;
  }
  return dir;
}

const FRESH_COMMIT_S = 120;

/** `git log -1` of the commit's directory: its short sha, only when HEAD was committed just now (a rejected commit leaves an old HEAD). One git call. */
function headSha(dir, now) {
  if (!dir) return null;
  try {
    const out = execFileSync("git", ["-C", dir, "log", "-1", "--format=%h %ct"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
    const [sha, ct] = out.split(" ");
    return /^[0-9a-f]{4,40}$/.test(sha) && Math.abs(now.getTime() / 1000 - Number(ct)) <= FRESH_COMMIT_S ? sha : null;
  } catch {
    return null;
  }
}

/** What landed in this payload, as short phrases (`commit \`abc1234\``, `PR #12 merged`, `branch x merged`). */
function landedItems(input, now) {
  const r = input.tool_response;
  if (r && typeof r === "object" && (r.backgroundTaskId || r.interrupted === true || r.is_error === true)) return [];
  const command = String(input.tool_input?.command ?? "");
  const segs = segments(command);
  const calls = segs.map(gitCall);
  const merges = segs.map(ghMerge).filter(Boolean);
  const commits = calls.filter(isRealCommit);
  const gitLanding = calls.some((g) => g && (g.sub === "commit" || g.sub === "merge"));
  // the engine's gitOperation is trusted only when the command itself is a landing command; output that merely mentions one is not
  if (!commits.length && !merges.length && !gitLanding) return [];
  const out = stdoutOf(r);
  const op = r && typeof r === "object" ? r.gitOperation : null;
  const items = [];
  if (op?.pr?.action === "merged") items.push(op.pr.number ? `PR #${op.pr.number} merged` : "PR merged");
  else if (merges.length && !op && !/\b(failed|error|not mergeable|cannot be merged)\b/i.test(out)) {
    for (const m of merges) items.push(m.number ? `PR #${m.number} merged` : "PR merged");
  }
  if (op?.branch?.action === "merged" && op.branch.ref) items.push(`branch ${op.branch.ref} merged`);
  const kind = op?.commit?.kind;
  if (commits.length && (!kind || kind === "committed")) {
    const sha = (typeof op?.commit?.sha === "string" && op.commit.sha) || headSha(commitDir(command, input.cwd), now) || COMMIT_HEADER.exec(out)?.[1];
    if (sha) items.push(`commit \`${sha.slice(0, 7)}\``);
    else if (kind === "committed") items.push("a commit");
  }
  return items;
}

/**
 * The task-list line when work lands in the main session, or null (propagate#574). Opt-in through `config.taskNudge`.
 * Debounced per session under `dir`: within TASK_NUDGE_WINDOW_MS of the last nudge a landing is held in `pending` and
 * the next nudge names it too. No session id means no debounce. Any filesystem failure returns null, never throws.
 * @returns {string|null}
 */
export function taskNudge(input, { config = CONFIG, dir = stateDir(), now = new Date() } = {}) {
  try {
    if (config?.taskNudge !== true || input?.agent_id || input?.tool_name !== "Bash") return null;
    const items = landedItems(input, now);
    if (!items.length) return null;
    const line = (all) =>
      `Landed: ${[...new Set(all)].join(", ")}. If this finishes a task, mark it completed; if not, note on the in-progress task where it stopped.`;
    const sid = typeof input.session_id === "string" ? input.session_id : "";
    if (!sid) return line(items);
    const file = path.join(dir, TASK_NUDGE_FILE);
    let book = {};
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) book = parsed;
    } catch (err) {
      if (err?.code !== "ENOENT" && !(err instanceof SyntaxError)) return null; // unreadable: stay silent
    }
    const t = now.getTime();
    for (const [k, v] of Object.entries(book)) if (!(t - Number(v?.lastNudgeAt) < 24 * 3600 * 1000)) delete book[k]; // prune old sessions
    const entry = book[sid];
    const pending = Array.isArray(entry?.pending) ? entry.pending : [];
    const held = entry && t - Number(entry.lastNudgeAt) < TASK_NUDGE_WINDOW_MS;
    book[sid] = held ? { lastNudgeAt: entry.lastNudgeAt, pending: [...pending, ...items] } : { lastNudgeAt: t, pending: [] };
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(book));
    return held ? null : line([...pending, ...items]);
  } catch {
    return null; // a hook that informs must never wedge the session
  }
}

if (isMain(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, "utf8") || "{}");
    deriveAssociation(input);
    await recordLaneOwnership(input);
    const lines = [nudge(input), taskNudge(input)].filter(Boolean);
    if (lines.length) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: lines.join("\n") } }));
  } catch {
    /* an informing hook must never wedge the session */
  }
  process.exit(0);
}
