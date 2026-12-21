#!/usr/bin/env node
/**
 * PreToolUse — refuses file edits, commits, pushes, PR create/merge and `merge batch land` in a repo that has an open,
 * unacknowledged broadcast child, until the session runs `propagate broadcast ack` (propagate#267, ack gate).
 *
 * WHAT IT GATES. `Edit|Write|NotebookEdit` by the file's directory; Bash by the command: `git commit`, `git push`
 * (also as `git -C <dir> commit|push`), `gh pr create`, `gh pr merge`, `merge batch land`. Target directory of a command:
 * a leading `cd <dir> &&`, or `git -C <dir>`, else the cwd. `git status` and every other command pass.
 *
 * WHEN IT DOES NOT: the index is missing or older than 30 days (the list says `stale`), the repo is not in the checkouts
 * cache, the repo is in the coordinator's claimed scope or is the hub repo, the child is acknowledged (index or local
 * row). It FAILS OPEN on any error and records it in `$STATE/broadcast/hook-errors.jsonl`: a safety hook must not wedge
 * work. Subagents are not exempt (Agent-tool lanes share the parent's id).
 *
 * COST. hooks.json registers it once for Edit|Write|NotebookEdit and once per Bash command keyword, each with an `if` glob
 * and a distinct `--for` argument (the argument is ignored here; it keeps the registrations from being folded). A command
 * matching two registrations (`git commit && git push`) runs the hook twice, about 208-323 ms each; accepted.
 *
 * KNOWN GAPS (a strong gate on the common paths, not a sandbox): quoted, `~`, `$VAR` or backtick paths (they fall back to
 * the cwd, never to ungated); a `cd <dir>` that is not the leading `cd <dir> &&` of the command; `-R <repo>` of `gh pr` and
 * the repo a `merge batch land` acts on, which are judged by the cwd; `;` separators after the first command; subshells and
 * `pushd`; writes through `sed -i` or redirects; MCP file writers.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { isMain } from "../lib/core/is-main.mjs";
import { stateDir } from "../lib/core/paths.mjs";
import { hubRootOf, listChildren, logHookError, readAcks, readCheckoutsCache, unacked } from "../lib/broadcast/deliver.mjs";
import { readIndex } from "../lib/broadcast/index.mjs";
import { readRoles } from "../lib/sessions/roles-read.mjs";

const stripHeredocs = (cmd) => {
  const lines = String(cmd).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    for (const m of lines[i].matchAll(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/g)) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== m[1]) j++;
      if (j >= lines.length) return out.join("\n");
      i = j;
    }
  }
  return out.join("\n");
};
// A quoted string becomes a placeholder token (not a space), so `git -C "a b" commit` keeps `-C` and its value paired.
const QUOTED = "__Q__";
const stripQuotes = (s) => s.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, QUOTED);
const plainPath = (p) => (p && p !== QUOTED && !p.includes(QUOTED) && !/[$`~*?"'\\]/.test(p) ? p : null);

/**
 * The first `git` call in `s` that names a subcommand: its subcommand, and the `-C <dir>` it carries (the last one wins, as
 * in git). Global options before the subcommand are skipped: `-C <dir>`, `-c k=v`, `--git-dir=..`, `--work-tree=..`,
 * `--no-pager`, `-P`, `--paginate`, `--no-optional-locks` and any other `-x` / `--long[=v]`. The subcommand must be followed
 * by whitespace or the end of the string, so `git commit-tree` and `git push-x` are not `commit` / `push`. A `-C` whose value
 * cannot be parsed contributes no dir, so the target falls back to the cwd; it never makes the call ungated.
 * @returns {{sub: string, dir: string|null}|null}
 */
export function gitCall(s) {
  for (const m of s.matchAll(/(?:^|[\s;&|(])git((?:\s+[^\s;&|()]+)*)/g)) {
    const toks = m[1].trim().split(/\s+/).filter(Boolean);
    let dir = null;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (t === "-C") {
        dir = toks[++i] ?? null;
      } else if (t === "-c" || t === "--exec-path" || t === "--namespace" || t === "--super-prefix" || t === "--config-env") {
        i++;
      } else if (t.startsWith("-")) {
        // --no-pager, -P, --git-dir=x, --work-tree=x, --paginate, ...
      } else {
        return { sub: t, dir };
      }
    }
  }
  return null;
}

/**
 * The directory a gated Bash command acts in, or null when the command is not gated.
 * @returns {{target: string}|null}
 */
export function bashTarget(command, cwd) {
  const s = stripQuotes(stripHeredocs(command));
  const git = gitCall(s);
  const gated = (git && (git.sub === "commit" || git.sub === "push")) || /(?:^|[\s;&|(])gh\s+pr\s+(?:create|merge)\b/.test(s) || /(?:^|[\s;&|(])merge\s+batch\s+land\b/.test(s);
  if (!gated) return null;
  let base = cwd;
  const cd = /^\s*cd\s+(\S+)\s*&&/.exec(s);
  const cdDir = cd ? plainPath(cd[1]) : null;
  if (cdDir) base = path.resolve(cwd, cdDir);
  const c = git?.dir ? plainPath(git.dir) : null;
  return { target: c ? path.resolve(base, c) : base };
}

/** Which directory a payload acts in: a path for Edit|Write|NotebookEdit, the command's target for Bash, else null (not ours). */
export function targetOf(input) {
  const cwd = input.cwd || process.cwd();
  const ti = input.tool_input ?? {};
  if (input.tool_name === "Bash") return bashTarget(ti.command ?? "", cwd)?.target ?? null;
  if (["Edit", "Write", "NotebookEdit"].includes(input.tool_name)) {
    const f = ti.file_path ?? ti.notebook_path;
    return f ? path.dirname(path.resolve(cwd, f)) : null;
  }
  return null;
}

/**
 * @returns {{deny: boolean, reason?: string}}
 */
export function decide(input, o = {}) {
  const dir = o.stateDirPath ?? stateDir();
  try {
    const target = targetOf(input);
    if (!target) return { deny: false };
    let index = null;
    try {
      index = readIndex(dir);
    } catch (e) {
      logHookError(dir, "broadcast-gate", `index: ${e.message}`);
      return { deny: false };
    }
    if (!index) return { deny: false };
    let cache = null;
    let roles = null;
    let acks = [];
    try {
      cache = readCheckoutsCache(dir);
      roles = readRoles(dir);
      acks = readAcks(dir);
    } catch (e) {
      logHookError(dir, "broadcast-gate", e.message);
      return { deny: false };
    }
    const res = unacked({ target, index, acks, roles, cache, hubRoot: hubRootOf(dir), now: o.now ?? Date.now(), git: o.git });
    if (res.state !== "ok" || !res.children.length) return { deny: false };
    return { deny: true, reason: `${res.repo} has ${res.children.length} unacknowledged broadcast item${res.children.length === 1 ? "" : "s"}. Acknowledge before editing, committing or pushing here:\n${listChildren(res)}` };
  } catch (e) {
    logHookError(dir, "broadcast-gate", e);
    return { deny: false };
  }
}

export function respond(input, o = {}, write = (s) => process.stdout.write(s)) {
  const d = decide(input, o);
  if (d.deny) write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `propagate broadcast-gate: ${d.reason}` } }));
  return d;
}

if (isMain(import.meta.url)) {
  try {
    respond(JSON.parse(readFileSync(0, "utf8") || "{}"));
  } catch {
    // unreadable payload or a bug here: not ours to judge
  }
  process.exit(0);
}
