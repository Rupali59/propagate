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
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { associateSession, goalFromSnapshot } from "../lib/sessions/assoc-write.mjs";
import { deriveItem, segments, tokens, unquote } from "../lib/sessions/derive.mjs";
import { CONFIG } from "../lib/core/config.mjs";
import { stateDir } from "../lib/core/paths.mjs";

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

/** The subcommand and its arguments of a `git ...` segment, global options skipped; null for any other command. */
function gitCall(seg) {
  const toks = tokens(seg).map(unquote);
  while (toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) toks.shift();
  if (toks[0] !== "git") return null;
  let i = 1;
  while (i < toks.length && toks[i].startsWith("-")) i += GIT_VALUE_OPTS.has(toks[i]) ? 2 : 1;
  return i < toks.length ? { sub: toks[i], args: toks.slice(i + 1) } : null;
}

/** The sha of a commit this payload proves landed, or null. Needs the command AND git's header in the output. */
function commitSha(command, out) {
  const m = COMMIT_HEADER.exec(out);
  if (!m) return null;
  const hit = segments(command).some((seg) => {
    const g = gitCall(seg);
    return g?.sub === "commit" && !g.args.some((a) => a === "--amend" || a === "--dry-run");
  });
  return hit ? m[1] : null;
}

/** What landed in this payload, as short phrases (`commit \`abc1234\``, `PR #12 merged`, `branch x merged`). */
function landedItems(input) {
  const r = input.tool_response;
  if (r && typeof r === "object" && r.backgroundTaskId) return [];
  const op = r && typeof r === "object" ? r.gitOperation : null;
  const items = [];
  if (op?.pr?.action === "merged") items.push(op.pr.number ? `PR #${op.pr.number} merged` : "PR merged");
  if (op?.branch?.action === "merged" && op.branch.ref) items.push(`branch ${op.branch.ref} merged`);
  const kind = op?.commit?.kind;
  if (kind === "committed" || (!kind && !items.length)) {
    const sha = (typeof op?.commit?.sha === "string" && op.commit.sha) || commitSha(String(input.tool_input?.command ?? ""), stdoutOf(r));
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
    const items = landedItems(input);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(readFileSync(0, "utf8") || "{}");
    deriveAssociation(input);
    const lines = [nudge(input), taskNudge(input)].filter(Boolean);
    if (lines.length) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: lines.join("\n") } }));
  } catch {
    /* an informing hook must never wedge the session */
  }
  process.exit(0);
}
