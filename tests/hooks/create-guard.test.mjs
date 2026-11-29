// create-guard (propagate#460): board fields at creation. Fakes only: fake-owner/fake-repo, board 901.
// decide()/settle() take an injected `api`; one spawned test drives the real hook against a stub binary (PROPAGATE_GH_BIN).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { decide, settle, respond, targets, linesOf } from "../../hooks/create-guard.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "create-guard.mjs");
const bash = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command }, cwd: "/fake/cwd", ...extra });
const CREATE = (body) => `gh issue create -R fake-owner/fake-repo --title t --body "${body}"`;
const BOARD = { number: 901, title: "fake", owner: "fake-owner" };
const FIELDS = {
  Status: { id: 1, type: "single_select", options: { Backlog: "a", Done: "b" } },
  Size: { id: 2, type: "single_select", options: { XS: "a", S: "b", M: "c", L: "d", XL: "e" } },
  Priority: { id: 3, type: "single_select", options: { P0: "a", P1: "b", P2: "c", P3: "d" } },
  Goal: { id: 4, type: "single_select", options: { Parked: "a", G3: "b" } },
  Model: { id: 5, type: "single_select", options: { Sonnet: "a", Opus: "b" } },
};

const preApi = (linked, extra = {}) => ({ linkedBoards: () => linked, repoFromCwd: () => "fake-owner/fake-repo", readFile: () => "", ...extra });

// ---- PRE ----
test("targets: only gh issue create and gh project item-add, never quoted or heredoc text", { tags: ["integration"] }, () => {
  assert.deepEqual(targets("gh issue create -R a/b --title x").map((t) => t.kind), ["issue-create"]);
  assert.deepEqual(targets("gh project item-add 901 --owner o --url u").map((t) => t.kind), ["item-add"]);
  assert.deepEqual(targets(`git commit -m "gh issue create"`), []);
  assert.deepEqual(targets("git commit -F - <<'EOF'\ngh issue create\nEOF"), []);
  assert.deepEqual(targets("gh issue list"), []);
});

test("a body without size: is denied naming size:", { tags: ["integration"] }, () => {
  const d = decide(bash(CREATE("priority: P1")), { api: preApi({ boards: [BOARD] }) });
  assert.equal(d.deny, true);
  assert.match(d.reason, /size: <XS\|S\|M\|L\|XL>/);
  assert.doesNotMatch(d.reason, /lacks[^.]*priority:/);
});

test("a body without priority: is denied naming priority:", { tags: ["integration"] }, () => {
  const d = decide(bash(CREATE("size: M")), { api: preApi({ boards: [BOARD] }) });
  assert.equal(d.deny, true);
  assert.match(d.reason, /priority: <P0\|P1\|P2\|P3>/);
  assert.doesNotMatch(d.reason, /lacks[^.]*size:/);
});

test("a body with both lines is allowed", { tags: ["integration"] }, () => {
  assert.deepEqual(decide(bash(CREATE("size: M\npriority: P2")), { api: preApi({ boards: [BOARD] }) }), { deny: false });
});

test("a heredoc body carrying both lines is allowed", { tags: ["integration"] }, () => {
  const cmd = "gh issue create -R fake-owner/fake-repo --title t --body \"$(cat <<'EOF'\nsize: S\npriority: P0\nEOF\n)\"";
  assert.deepEqual(decide(bash(cmd), { api: preApi({ boards: [BOARD] }) }), { deny: false });
});

test("--body-file is read from disk, relative to the payload cwd", { tags: ["integration"] }, () => {
  const seen = [];
  const readFile = (p) => { seen.push(p); return "size: L\npriority: P3"; };
  const d = decide(bash("gh issue create -R fake-owner/fake-repo --title t --body-file b.md"), { api: preApi({ boards: [BOARD] }, { readFile }) });
  assert.deepEqual(d, { deny: false });
  assert.deepEqual(seen, ["/fake/cwd/b.md"]);
  const bad = decide(bash("gh issue create -R fake-owner/fake-repo --title t --body-file b.md"), { api: preApi({ boards: [BOARD] }, { readFile: () => "no fields" }) });
  assert.equal(bad.deny, true);
});

test("the escape is honoured; an empty reason is not", { tags: ["integration"] }, () => {
  const api = preApi({ boards: [BOARD] });
  assert.deepEqual(decide(bash(CREATE("x") + " # fields-ok: tracking stub"), { api }), { deny: false });
  assert.equal(decide(bash(CREATE("x") + " # fields-ok:"), { api }).deny, true);
});

test("a repo with no linked board is allowed, with the note", { tags: ["integration"] }, () => {
  const d = decide(bash(CREATE("x")), { api: preApi({ boards: [] }) });
  assert.equal(d.deny, false);
  assert.match(d.note, /linked to no board/);
});

test("a failed board read is allowed with a WARNING naming the failure, not read as no board", { tags: ["integration"] }, () => {
  const d = decide(bash(CREATE("x")), { api: preApi({ error: "HTTP 403 rate limited" }) });
  assert.equal(d.deny, false);
  assert.match(d.warn, /HTTP 403 rate limited/);
  assert.equal(d.note, undefined);
});

test("gh project item-add and a non-gh command are allowed untouched", { tags: ["integration"] }, () => {
  const api = preApi({ error: "must not be read" });
  assert.deepEqual(decide(bash("gh project item-add 901 --owner o --url https://github.com/fake-owner/fake-repo/issues/1"), { api }), { deny: false });
  assert.deepEqual(decide(bash("ls -la"), { api }), { deny: false });
  assert.deepEqual(decide({ tool_name: "Edit", tool_input: {} }, { api }), { deny: false });
});

// ---- POST ----
const URL1 = "https://github.com/fake-owner/fake-repo/issues/7";
const post = (command, stdout = `${URL1}\n`) => bash(command, { hook_event_name: "PostToolUse", tool_response: { stdout } });
const DEFAULTS = { goalsFor: () => ["Parked", "G3"], defaultModel: (type, size) => (size === "XL" ? "Opus" : "Sonnet") };

function postApi(over = {}) {
  const calls = { add: [], set: [] };
  const api = {
    linkedBoards: () => ({ boards: [BOARD] }),
    ghJson: () => ({ id: 555, body: "", type: null }),
    readFields: () => FIELDS,
    addItem: (o, n, id) => { calls.add.push([o, n, id]); return "item1"; },
    setFields: (o, n, item, values) => { calls.set.push([o, n, item, values]); return { written: Object.keys(values).length }; },
    listItems: () => [],
    ...over,
  };
  return { api, calls };
}

test("PostToolUse success: addItem once per linked board, setFields gets Status/Size/Priority/Goal/Model", { tags: ["integration"] }, async () => {
  const { api, calls } = postApi({ linkedBoards: () => ({ boards: [BOARD, { number: 902, title: "b", owner: "fake-owner" }] }) });
  const r = await settle(post(CREATE("size: M\npriority: P1\ngoal: G3")), { api, defaults: DEFAULTS });
  assert.equal(calls.add.length, 2);
  assert.deepEqual(calls.add[0], ["fake-owner", 901, 555]);
  assert.equal(calls.set.length, 2);
  assert.deepEqual(calls.set[0][3], { Status: "Backlog", Size: "M", Priority: "P1", Goal: "G3", Model: "Sonnet" });
  assert.match(r.context, /board 901: set Status=Backlog, Size=M, Priority=P1, Goal=G3, Model=Sonnet/);
});

test("a goal: line not allowed by goalsFor falls back to Parked", { tags: ["integration"] }, async () => {
  const { api, calls } = postApi();
  await settle(post(CREATE("size: XL\npriority: P0\ngoal: Nope")), { api, defaults: DEFAULTS });
  assert.equal(calls.set[0][3].Goal, "Parked");
  assert.equal(calls.set[0][3].Model, "Opus");
});

test("boardDefaults unset: Model is absent from the write and named", { tags: ["integration"] }, async () => {
  const { api, calls } = postApi();
  const r = await settle(post(CREATE("size: M\npriority: P1")), { api, defaults: null, defaultsReason: "boardDefaults not configured" });
  assert.equal(Object.hasOwn(calls.set[0][3], "Model"), false);
  assert.equal(calls.set[0][3].Goal, "Parked");
  assert.match(r.context, /left empty: Model \(boardDefaults not configured\)/);
});

test("a write failure produces the warning with the repair command", { tags: ["integration"] }, async () => {
  const { api } = postApi({ setFields: () => { throw new Error("PATCH 422 unprocessable"); } });
  const r = await settle(post(CREATE("size: M\npriority: P1")), { api, defaults: DEFAULTS });
  assert.match(r.context, /WARNING/);
  assert.match(r.context, /PATCH 422 unprocessable/);
  assert.match(r.context, /propagate board fill --board 901 --apply/);
  assert.match(r.context, /added but its fields were NOT all set/);
});

test("an add failure warns that the issue was NOT added, with the repair", { tags: ["integration"] }, async () => {
  const { api } = postApi({ addItem: () => { throw new Error("HTTP 403"); } });
  const r = await settle(post(CREATE("size: M\npriority: P1")), { api, defaults: DEFAULTS });
  assert.match(r.context, /the issue was NOT added \(HTTP 403\)/);
  assert.match(r.context, /board fill --board 901 --apply/);
});

test("a failed linkedBoards read after create warns instead of staying silent", { tags: ["integration"] }, async () => {
  const { api, calls } = postApi({ linkedBoards: () => ({ error: "boom" }) });
  const r = await settle(post(CREATE("size: M\npriority: P1")), { api, defaults: DEFAULTS });
  assert.match(r.context, /boom/);
  assert.equal(calls.add.length, 0);
});

test("gh project item-add success fills the empty rule fields, naming Size and Priority as missing", { tags: ["integration"] }, async () => {
  const item = { id: "item9", repo: "fake-owner/fake-repo", number: 7, state: "open", body: "", values: { Status: null, Goal: null, Size: null, Priority: null, Model: null } };
  const { api, calls } = postApi({ listItems: () => [item] });
  const r = await settle(post(`gh project item-add 901 --owner fake-owner --url ${URL1}`, ""), { api, defaults: DEFAULTS });
  assert.equal(calls.add.length, 0);
  assert.deepEqual(calls.set[0][3], { Status: "Backlog", Goal: "Parked" });
  assert.match(r.context, /Size \(no size: line\)/);
  assert.match(r.context, /Priority \(no priority: line\)/);
});

test("a failed create (no URL) and a non-create command are silent no-ops", { tags: ["integration"] }, async () => {
  const { api, calls } = postApi();
  assert.deepEqual(await settle(post(CREATE("x"), "GraphQL: failed"), { api }), {});
  assert.deepEqual(await settle(post("gh issue list", URL1), { api }), {});
  assert.deepEqual(await settle(post("ls", ""), { api }), {});
  assert.equal(calls.add.length + calls.set.length, 0);
});

test("linesOf reads size, priority and goal lines and refuses near values", { tags: ["integration"] }, () => {
  assert.deepEqual(linesOf("size: xl\npriority: p2\ngoal: G3"), { size: "XL", priority: "P2", goal: "G3" });
  assert.deepEqual(linesOf("size: Small\npriority: P9"), { size: null, priority: null, goal: null });
});

test("respond writes the PreToolUse deny and the PostToolUse context", { tags: ["integration"] }, async () => {
  const out = [];
  await respond(bash(CREATE("x")), { api: preApi({ boards: [BOARD] }) }, (s) => out.push(JSON.parse(s)));
  assert.equal(out[0].hookSpecificOutput.permissionDecision, "deny");
  const { api } = postApi();
  await respond(post(CREATE("size: M\npriority: P1")), { api, defaults: DEFAULTS }, (s) => out.push(JSON.parse(s)));
  assert.equal(out[1].hookSpecificOutput.hookEventName, "PostToolUse");
});

// ---- spawned, with a stub gh ----
function stub(answers) {
  const dir = mkdtempSync(path.join(tmpdir(), "cg-"));
  const bin = path.join(dir, "gh");
  const log = path.join(dir, "calls.log");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${log}"\n${answers}\n`);
  chmodSync(bin, 0o755);
  return { bin, log };
}
const run = (input, bin) => spawnSync(process.execPath, [HOOK], { input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8", env: { ...process.env, PROPAGATE_GH_BIN: bin, PROPAGATE_STATE_DIR: mkdtempSync(path.join(tmpdir(), "cgs-")) } });

test("spawned hook: a real-shaped PreToolUse payload with no fields is denied, and only a read reaches gh", { tags: ["integration"] }, () => {
  const g = stub(`echo '{"data":{"repository":{"projectsV2":{"nodes":[{"number":901,"title":"fake","closed":false,"owner":{"login":"fake-owner"}}]}}}}'`);
  const r = run({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: CREATE("no fields") }, cwd: "/fake" }, g.bin);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /size: .*priority: /);
  const calls = readFileSync(g.log, "utf8").trim().split("\n");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^api graphql/);
});

test("spawned hook: a failed board read allows with the WARNING", { tags: ["integration"] }, () => {
  const g = stub(`echo "HTTP 403 secondary rate limit" >&2; exit 1`);
  const r = run({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: CREATE("x") }, cwd: "/fake" }, g.bin);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /WARNING.*rate limit/);
});

test("garbage stdin and a non-gh Bash command exit 0 silently", { tags: ["integration"] }, () => {
  const g = stub("exit 1");
  for (const input of ["not json {{{", "", JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }), JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "x" } })]) {
    const r = run(input, g.bin);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  }
});
