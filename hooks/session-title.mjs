#!/usr/bin/env node
/**
 * UserPromptSubmit — show the board item a session works on in the session title (propagate#442).
 *
 * Claude Code shows the session title in agent view, /resume, Remote Control, the statusline `session_name` and
 * `claude agents --json` `name`, and a UserPromptSubmit hook may set it with `hookSpecificOutput.sessionTitle`
 * (https://code.claude.com/docs/en/hooks). So the display is the built-in one; this hook only prefixes it.
 *
 * It reads the session's current association from `$STATE/sessions/assoc.jsonl` by `session_id` (the same log
 * `propagate sessions` reads; agent-nudge.mjs and dispatch-model.mjs write it) and returns
 * `{hookSpecificOutput: {hookEventName: "UserPromptSubmit", sessionTitle: "<label> · <owner>/<repo>#<n> · <rest>"}}`.
 * <label> is the role the session HOLDS live (propagate#530, lib/sessions/roles-read.mjs), else the folder it runs in
 * (D1.4 of the eng review 2026-12-01: the title says WHICH session this is, not only what it last touched; this
 * supersedes #442's item-only prefix). <rest> is the payload's `session_title` with any earlier prefix, old or new, stripped,
 * so a name given with /rename is kept and only the prefix changes.
 *
 * SILENT when there is no association, when the title already starts with the item, inside a subagent (agent_type
 * set), and on any error. Never blocks; exit 0. DEPENDENCY-FREE (node builtins only): it runs on every prompt.
 * Needs /reload-plugins after hooks.json changes.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { existingAssociation } from "../lib/sessions/assoc-write.mjs";
import { stateDir } from "../lib/core/paths.mjs";
import { readRoles, roleOfSession } from "../lib/sessions/roles-read.mjs";

// An earlier prefix: `<owner>/<repo>#<n>` (#442), optionally led by a `<label> · ` (this version), then ` · ` or the end.
const PREFIX = /^(?:[^·\n]{1,40} · )?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+(?: · |$)/;

/** The folder a session runs in: the last path segment, or the one before `.claude/worktrees` for a lane's worktree. */
export function folderLabel(cwd) {
  const p = String(cwd ?? "").split(/[\\/]+/).filter(Boolean);
  const wt = p.lastIndexOf("worktrees");
  if (wt > 0 && p[wt - 1] === ".claude" && wt > 1) return p[wt - 2];
  return p.at(-1) ?? "";
}

/**
 * @param {object} input the UserPromptSubmit payload
 * @param {string} logText assoc.jsonl text
 * @param {{roles?: object|null, io?: object}} [o] roles-read.readRoles() and isHeld's injection
 * @returns {string|null} the new title, or null when there is nothing to change.
 */
export function titleFor(input, logText, { roles = null, io } = {}) {
  if (input?.agent_type) return null;
  const sid = input?.session_id;
  if (typeof sid !== "string" || !sid) return null;
  const a = existingAssociation(logText, sid);
  if (!a || typeof a.item !== "string" || !a.item) return null;
  const label = roleOfSession(roles, sid, io) ?? folderLabel(input.cwd);
  const head = label ? `${label} · ${a.item}` : a.item;
  const current = typeof input.session_title === "string" ? input.session_title : "";
  if (current === head || current.startsWith(`${head} · `)) return null;
  const rest = current.replace(PREFIX, "").trim();
  return rest ? `${head} · ${rest}` : head;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(readFileSync(0, "utf8") || "{}");
    let text = "";
    try {
      text = readFileSync(path.join(stateDir(), "sessions", "assoc.jsonl"), "utf8");
    } catch {
      /* no log: no association: silent */
    }
    let roles = null;
    try {
      roles = readRoles(stateDir());
    } catch {
      /* an unreadable roles.json: the folder label stands in */
    }
    const title = titleFor(input, text, { roles });
    if (title) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", sessionTitle: title } }));
  } catch {
    /* a title must never wedge a prompt */
  }
  process.exit(0);
}
