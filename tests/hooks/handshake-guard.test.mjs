// handshake-guard (propagate#523): rule:session-handshake as a WARN-ONLY PreToolUse check on SendMessage.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { handshakeWarning } from "../../hooks/handshake-guard.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "handshake-guard.mjs");
const send = (message) => ({ tool_name: "SendMessage", tool_input: { to: "peer", message } });

test("a well-formed message is silent", { tags: ["integration"] }, () => {
  assert.equal(handshakeWarning(send("MSG hub-3\nplease file the issue\nEOM")), null);
  assert.equal(handshakeWarning(send("MSG lane-L4-1\npart one\nCONT")), null);
});

test("a message without a first-line MSG warns and names only what is missing", { tags: ["integration"] }, () => {
  const w = handshakeWarning(send("please file the issue\nEOM"));
  assert.match(w, /first line `MSG <id>`/);
  assert.doesNotMatch(w, /last line/);
});

test("a message without a last-line EOM warns and names only what is missing", { tags: ["integration"] }, () => {
  const w = handshakeWarning(send("MSG hub-3\nplease file the issue"));
  assert.match(w, /last line `EOM`/);
  assert.doesNotMatch(w, /first line/);
});

test("both missing: one warning names both", { tags: ["integration"] }, () => {
  const w = handshakeWarning(send("hello"));
  assert.match(w, /first line.*and a last line/);
});

test("an EOM in the middle does not count: it must be the LAST line", { tags: ["integration"] }, () => {
  assert.match(handshakeWarning(send("MSG a-1\nEOM\nmore text")), /last line/);
});

test("an empty message (a notify_when_idle subscription) and a non-text message are silent", { tags: ["integration"] }, () => {
  assert.equal(handshakeWarning(send("")), null);
  assert.equal(handshakeWarning(send("  \n ")), null);
  assert.equal(handshakeWarning(send({ type: "shutdown_request" })), null);
  assert.equal(handshakeWarning({ tool_name: "Bash", tool_input: { command: "ls" } }), null);
});

test("a lane's report is judged by the same rule (no exemption for subagents)", { tags: ["integration"] }, () => {
  assert.match(handshakeWarning({ ...send("report without framing"), agent_id: "lane-1", agent_type: "general-purpose" }), /WARNING/);
});

const run = (payload) => spawnSync(process.execPath, [HOOK], { env: hermeticEnv(), input: typeof payload === "string" ? payload : JSON.stringify(payload), encoding: "utf8" });

test("as a process: the warning is additionalContext, never a deny, and exit is 0", { tags: ["integration"] }, () => {
  const bad = run(send("no frame here"));
  assert.equal(bad.status, 0);
  const out = JSON.parse(bad.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.match(out.hookSpecificOutput.additionalContext, /handshake WARNING/);
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined, "warn-only: it must never decide");
  const good = run(send("MSG hub-1\nbody\nEOM"));
  assert.equal(good.status, 0);
  assert.equal(good.stdout, "");
  assert.equal(run(send("")).stdout, "");
  const garbage = run("{not json");
  assert.equal(garbage.status, 0);
  assert.equal(garbage.stdout, "");
});
