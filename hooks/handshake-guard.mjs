#!/usr/bin/env node
/**
 * PreToolUse (SendMessage) — warns when a cross-session message is not in the handshake shape (propagate#523).
 *
 * rule:session-handshake says every cross-session message carries `MSG <id>` as its first line and ends with `EOM` (or
 * `CONT` when the message continues). Nothing checked it, so a peer message and its reply were both silent until the work
 * was done and the sender could not tell "received, working" from "never arrived" or "cut off" (2026-12-01).
 *
 * WARN-ONLY. It never denies: a refused message is worse than a loose one, and a lane's report must always get through.
 * It adds one additionalContext line naming what is missing. Lanes report in the same shape, so they are NOT exempt.
 * The one exemption is an EMPTY message (a pure `notify_when_idle` subscription carries no text to frame). A non-string
 * message (a structured control message such as a shutdown request) has no lines to check and is silent too.
 *
 * Fails open and silent: garbage stdin or any error exits 0 with no output. The payload field is `tool_input.message`.
 * Needs /reload-plugins after hooks.json changes.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MSG_RE = /^MSG\s+\S+/;
const END_RE = /^(EOM|CONT)$/;

/**
 * @param {object} input the PreToolUse payload
 * @returns {string|null} the warning, or null when the message is framed, empty, or not text
 */
export function handshakeWarning(input) {
  if (input?.tool_name !== "SendMessage") return null;
  const message = input?.tool_input?.message;
  if (typeof message !== "string" || !message.trim()) return null;
  const lines = message.trim().split(/\r?\n/).map((l) => l.trim());
  const missing = [];
  if (!MSG_RE.test(lines[0])) missing.push("a first line `MSG <id>`");
  if (!END_RE.test(lines.at(-1))) missing.push("a last line `EOM` (or `CONT` when it continues)");
  if (!missing.length) return null;
  return `propagate handshake WARNING (rule:session-handshake): this SendMessage lacks ${missing.join(" and ")}. Without them the receiver cannot tell a complete message from a cut-off one, and the sender cannot tell "received" from "never arrived". Send it anyway only if it is not a cross-session hand-off; otherwise add the lines. The receiver replies \`ACK <id>\` before acting.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const w = handshakeWarning(JSON.parse(readFileSync(0, "utf8") || "{}"));
    if (w) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: w } }));
  } catch {
    /* a warning must never wedge a send */
  }
  process.exit(0);
}
