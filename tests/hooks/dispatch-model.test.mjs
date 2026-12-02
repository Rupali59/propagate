// dispatch-model (propagate#265): a dispatch that disagrees with its issue's Model field is refused unless the
// prompt states a reason, and an allowed dispatch moves a Backlog / Ready item to In progress.
// Tested by EFFECT (rule:safety-flag-needs-a-test): a fake `gh` records every call, so "no write on deny" is a
// count of calls, not a read of the hook's own output. Snapshots and payloads are literals, never built through a
// helper that could only express valid ones (rule:mutate-behind-the-fixture-builder).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { extractRefs, decide } from "../../hooks/dispatch-model.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "dispatch-model.mjs");

const todayIso = () => new Date().toISOString();
const staleIso = () => new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();

const item = (model, status) => ({
  model,
  goal: "G1",
  status,
  projectId: "PVT_1",
  itemId: "PVTI_1",
  statusFieldId: "PVTSSF_1",
  inProgressOptionId: "opt-prog",
});

/** One sandbox per test: a state dir with an optional snapshot, and a fake gh that logs its calls. */
function sandbox({ snapshot, ghFails = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "dispatch-model-"));
  const state = path.join(root, "state");
  mkdirSync(path.join(state, "day"), { recursive: true });
  mkdirSync(path.join(state, "lanes", "live"), { recursive: true }); // an empty live-lane registry (#463): a missing one is warned about, and these tests assert silence
  if (snapshot !== undefined) writeFileSync(path.join(state, "day", "items.json"), typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot));
  const log = path.join(root, "gh.log");
  const gh = path.join(root, "gh");
  writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n${ghFails ? 'echo "HTTP 502 bad gateway" >&2\nexit 1' : "echo '{\"data\":{}}'"}\n`);
  chmodSync(gh, 0o755);
  const run = (payload, extraEnv = {}) => {
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      // The queue and the usage reading are stubbed: a test must never admit units on, or read samples from, the real machine (#529).
      env: { ...process.env, PROPAGATE_STATE_DIR: state, PROPAGATE_GH_BIN: gh, PROPAGATE_TEST_QUEUE_BIN: path.join(root, "no-such-test-queue"), PROPAGATE_SAMPLES_PATH: path.join(root, "no-samples.jsonl"), ...extraEnv },
    });
    const out = r.stdout.trim() ? JSON.parse(r.stdout) : null;
    return {
      status: r.status,
      raw: r.stdout,
      ctx: out?.hookSpecificOutput?.additionalContext ?? "",
      deny: out?.hookSpecificOutput?.permissionDecision === "deny",
      reason: out?.hookSpecificOutput?.permissionDecisionReason ?? "",
      updated: out?.hookSpecificOutput?.updatedInput ?? null,
      decision: out?.hookSpecificOutput?.permissionDecision ?? null,
    };
  };
  return {
    run,
    state,
    writes: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    overrides: () => {
      const f = path.join(state, "day", "overrides.jsonl");
      return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    },
    snapshot: () => JSON.parse(readFileSync(path.join(state, "day", "items.json"), "utf8")),
  };
}

const dispatch = (prompt, model) => ({
  tool_name: "Agent",
  tool_input: { description: "x", subagent_type: "general-purpose", prompt, ...(model === undefined ? {} : { model }) },
});

const SNAP = (status = "Ready", model = "Sonnet") => ({ generatedAt: todayIso(), items: { "o/r#7": item(model, status) } });

test("a matching model is allowed and makes exactly one In progress write", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run(dispatch("Do o/r#7 now.", "sonnet"));
  assert.equal(r.status, 0);
  assert.equal(r.deny, false);
  assert.equal(sb.writes().length, 1, "one write");
  assert.match(sb.writes()[0], /updateProjectV2ItemFieldValue/);
  assert.match(sb.writes()[0], /PVTI_1/);
  assert.match(sb.writes()[0], /opt-prog/);
  assert.match(r.ctx, /o\/r#7 moved to In progress/);
});

test("an absent model is a mismatch: denied, naming the ref and both fixes, 0 writes", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run(dispatch("Do o/r#7 now."));
  assert.equal(r.deny, true);
  assert.match(r.reason, /o\/r#7/);
  assert.match(r.reason, /sonnet/);
  assert.match(r.reason, /inherit/);
  assert.match(r.reason, /model: "sonnet"/);
  assert.match(r.reason, /model_reason/);
  assert.equal(sb.writes().length, 0);
  assert.equal(sb.overrides().length, 0);
});

test("a mismatch with model_reason is allowed, records one override row and makes one write", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Backlog", "Sonnet") });
  const r = sb.run(dispatch("Do o/r#7 now.\nmodel_reason: the question is still undecided\n", "opus"));
  assert.equal(r.deny, false);
  const rows = sb.overrides();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref, "o/r#7");
  assert.equal(rows[0].expected, "sonnet");
  assert.equal(rows[0].actual, "opus");
  assert.equal(rows[0].reason, "the question is still undecided");
  assert.equal(rows[0].subagent_type, "general-purpose");
  assert.ok(rows[0].ts);
  assert.equal(sb.writes().length, 1);
});

test("a mismatch without a reason is denied and makes 0 writes", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run(dispatch("Do o/r#7 now. model_reason: not at line start", "haiku"));
  assert.equal(r.deny, true);
  assert.match(r.reason, /uses haiku/);
  assert.equal(sb.writes().length, 0);
  assert.equal(sb.overrides().length, 0);
});

test("an empty model_reason does not count as a reason", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run(dispatch("Do o/r#7.\nmodel_reason:   \n", "haiku"));
  assert.equal(r.deny, true);
  assert.equal(sb.writes().length, 0);
});

test("with several refs and no marker, the dispatch is refused asking for `issue:`, and nothing is written", { tags: ["integration"] }, () => {
  const snapshot = { generatedAt: todayIso(), items: { "o/r#7": item("Sonnet", "Ready"), "o/r#8": item("Opus", "Ready") } };
  const sb = sandbox({ snapshot });
  const before = JSON.stringify(sb.snapshot());
  const r = sb.run(dispatch("Do o/r#7 and read o/r#8.", "sonnet"));
  assert.equal(r.deny, true);
  assert.match(r.reason, /issue: owner\/repo#N/);
  assert.match(r.reason, /o\/r#7/);
  assert.match(r.reason, /o\/r#8/);
  assert.equal(sb.writes().length, 0);
  assert.equal(sb.overrides().length, 0);
  assert.equal(JSON.stringify(sb.snapshot()), before, "snapshot untouched");
});

test("a stale snapshot is allowed with 'not checked' and 0 writes", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: { generatedAt: staleIso(), items: { "o/r#7": item("Sonnet", "Ready") } } });
  const r = sb.run(dispatch("Do o/r#7 now.", "haiku"));
  assert.equal(r.deny, false);
  assert.match(r.ctx, /model not checked: no day snapshot from today \(run propagate day open\)/);
  assert.equal(sb.writes().length, 0);
});

test("a missing snapshot is allowed with 'not checked' and 0 writes", { tags: ["integration"] }, () => {
  const sb = sandbox();
  const r = sb.run(dispatch("Do o/r#7 now."));
  assert.equal(r.deny, false);
  assert.match(r.ctx, /model not checked: no day snapshot from today/);
  assert.equal(sb.writes().length, 0);
});

test("an unreadable snapshot is allowed with 'not checked'", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: "{not json" });
  const r = sb.run(dispatch("Do o/r#7 now."));
  assert.equal(r.deny, false);
  assert.match(r.ctx, /model not checked/);
  assert.equal(sb.writes().length, 0);
});

test("a ref that is not in the snapshot is allowed, named, and not written", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP() });
  const r = sb.run(dispatch("Do o/r#99 now.", "haiku"));
  assert.equal(r.deny, false);
  assert.match(r.ctx, /not checked: o\/r#99 is not on a board/);
  assert.equal(sb.writes().length, 0);
});

test("In progress, In review and Done items are allowed and never written", { tags: ["integration"] }, () => {
  for (const status of ["In progress", "In review", "Done"]) {
    const sb = sandbox({ snapshot: SNAP(status, "Sonnet") });
    const r = sb.run(dispatch("Do o/r#7 now.", "sonnet"));
    assert.equal(r.deny, false, status);
    assert.equal(sb.writes().length, 0, `${status}: no write`);
  }
});

test("gh exiting 1 still allows the dispatch and reports the failure", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet"), ghFails: true });
  const r = sb.run(dispatch("Do o/r#7 now.", "sonnet"));
  assert.equal(r.status, 0);
  assert.equal(r.deny, false);
  assert.match(r.ctx, /could not move o\/r#7 to In progress/);
  assert.match(r.ctx, /502/);
  assert.equal(sb.writes().length, 1, "it tried once");
  assert.equal(sb.snapshot().items["o/r#7"].status, "Ready", "a failed write leaves the snapshot status alone");
});

test("a missing gh binary still allows the dispatch and reports it", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run(dispatch("Do o/r#7", "sonnet"), { PROPAGATE_GH_BIN: "/nonexistent/gh" });
  assert.equal(r.status, 0);
  assert.equal(r.deny, false);
  assert.match(r.ctx, /could not move/);
});

test("a second dispatch after a successful write makes 0 writes", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  sb.run(dispatch("Do o/r#7 now.", "sonnet"));
  assert.equal(sb.writes().length, 1);
  assert.equal(sb.snapshot().items["o/r#7"].status, "In progress");
  const r = sb.run(dispatch("Again o/r#7.", "sonnet"));
  assert.equal(r.deny, false);
  assert.equal(sb.writes().length, 1, "still one");
});

// Since #529 every dispatch carries admission notes (no `units:` line, no queue, no samples in the sandbox), so "silent" means
// silent about the MODEL and the board: no deny, no move, no association.
test("no ref in the prompt: exit 0, nothing about the model or the board, no write", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP() });
  const r = sb.run(dispatch("Review the diff and report.", "haiku"));
  assert.equal(r.status, 0);
  assert.equal(r.deny, false);
  assert.doesNotMatch(r.ctx, /model not checked|moved to|associated with|override/);
  assert.equal(sb.writes().length, 0);
});

test("a bare #n with two repos named matches no ref: exit 0, nothing about the model or the board", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: { generatedAt: todayIso(), items: { "a/b#5": item("Sonnet", "Ready") } } });
  const r = sb.run(dispatch("See github.com/a/b and github.com/c/d, fix #5.", "haiku"));
  assert.equal(r.status, 0);
  assert.equal(r.deny, false);
  assert.doesNotMatch(r.ctx, /model not checked|moved to|associated with|override/);
  assert.equal(sb.writes().length, 0);
});

test("a tool other than Agent or Task is ignored", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP() });
  const r = sb.run({ tool_name: "ExitPlanMode", tool_input: { plan: "o/r#7" } });
  assert.equal(r.status, 0);
  assert.equal(r.raw, "");
  assert.equal(sb.writes().length, 0);
});

test("Task is checked like Agent", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run({ tool_name: "Task", tool_input: { prompt: "o/r#7", model: "haiku" } });
  assert.equal(r.deny, true);
});

// ── ref extraction ──────────────────────────────────────────────────────────

test("extractRefs: owner/repo#n and issue URLs", { tags: ["integration"] }, () => {
  assert.deepEqual(extractRefs("see a/b#3 and https://github.com/c/d/issues/4"), ["a/b#3", "c/d#4"]);
});

test("extractRefs: a bare #n counts only when exactly one repo is named", { tags: ["integration"] }, () => {
  assert.deepEqual(extractRefs("fix a/b#3, then #5"), ["a/b#3", "a/b#5"]);
  assert.deepEqual(extractRefs("see github.com/a/b, fix #5"), ["a/b#5"]);
});

test("extractRefs: a bare #n with two repos named matches no ref", { tags: ["integration"] }, () => {
  assert.deepEqual(extractRefs("see github.com/a/b and github.com/c/d, fix #5"), []);
  assert.deepEqual(extractRefs("fix #5"), []);
});

test("extractRefs: a file path is not a ref, and duplicates collapse", { tags: ["integration"] }, () => {
  assert.deepEqual(extractRefs("edit hooks/rule-guard.mjs"), []);
  assert.deepEqual(extractRefs("a/b#3 a/b#3 https://github.com/a/b/issues/3"), ["a/b#3"]);
});

test("decide (pure): an absent model against a Model is a mismatch", { tags: ["integration"] }, () => {
  const d = decide(dispatch("o/r#7"), SNAP("Ready", "Haiku"), new Date());
  assert.match(d.deny, /haiku/);
  assert.deepEqual(d.moves, []);
});

// ── auto-association (propagate#318) ───────────────────────────────────────
// An allowed dispatch associates the DISPATCHING session with the item's goal and item. Tested by EFFECT: the bytes of
// assoc.jsonl before and after, never the hook's own description of what it did.

const assocLog = (sb) => {
  const f = path.join(sb.state, "sessions", "assoc.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
};
const withSession = (payload, id) => ({ ...payload, session_id: id });

test("an allowed dispatch associates the dispatching session with the item's goal and item", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run(withSession(dispatch("Do o/r#7 now.", "sonnet"), "sess-aaaa"));
  assert.equal(r.deny, false);
  const lines = assocLog(sb).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].event, "associate");
  assert.equal(lines[0].rowKey, "session:sess-aaaa");
  assert.equal(lines[0].goal, "G1");
  assert.equal(lines[0].item, "o/r#7");
  assert.equal(lines[0].row.sessionId, "sess-aaaa", "session-guide finds an association by row.sessionId");
  assert.match(r.ctx, /session associated with o\/r#7 \(G1\)/);
});

test("a dispatch for a DIFFERENT item moves the association (newest wins, #442): both lines stay in the log", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  mkdirSync(path.join(sb.state, "sessions"), { recursive: true });
  const prior = JSON.stringify({ ts: "2026-11-18T00:00:00.000Z", event: "associate", rowKey: "interactive:sess-bbbb:42", goal: "G9", item: "o/other#1", row: { sessionId: "sess-bbbb" } }) + "\n";
  writeFileSync(path.join(sb.state, "sessions", "assoc.jsonl"), prior);
  const r = sb.run(withSession(dispatch("Do o/r#7 now.", "sonnet"), "sess-bbbb"));
  assert.equal(r.deny, false);
  const lines = assocLog(sb).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2, "history keeps the prior line");
  assert.ok(assocLog(sb).startsWith(prior), "the prior line is untouched");
  assert.equal(lines[1].item, "o/r#7");
  assert.equal(lines[1].source, "dispatch");
  assert.match(r.ctx, /session associated with o\/r#7 \(G1\), moved from o\/other#1/);
});

test("a dispatch for the SAME item is a no-op: the log is byte-identical and the hook says it skipped", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  mkdirSync(path.join(sb.state, "sessions"), { recursive: true });
  const prior = JSON.stringify({ ts: "2026-11-18T00:00:00.000Z", event: "associate", rowKey: "interactive:sess-bbbb:42", goal: "G1", item: "o/r#7", row: { sessionId: "sess-bbbb" } }) + "\n";
  writeFileSync(path.join(sb.state, "sessions", "assoc.jsonl"), prior);
  const r = sb.run(withSession(dispatch("Do o/r#7 now.", "sonnet"), "sess-bbbb"));
  assert.equal(r.deny, false);
  assert.equal(assocLog(sb), prior, "not one byte appended");
  assert.match(r.ctx, /session not associated \(already associated with o\/r#7\)/);
});

test("a denied dispatch associates nothing", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run(withSession(dispatch("Do o/r#7 now."), "sess-cccc"));
  assert.equal(r.deny, true);
  assert.equal(assocLog(sb), "");
});

test("a payload with no session id associates nothing and says why", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  const r = sb.run(dispatch("Do o/r#7 now.", "sonnet"));
  assert.equal(r.deny, false);
  assert.equal(assocLog(sb), "");
  assert.match(r.ctx, /session not associated \(no session id/);
});

test("a second dispatch by the same session appends nothing", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: SNAP("Ready", "Sonnet") });
  sb.run(withSession(dispatch("Do o/r#7 now.", "sonnet"), "sess-dddd"));
  const once = assocLog(sb);
  sb.run(withSession(dispatch("Do o/r#7 again.", "sonnet"), "sess-dddd"));
  assert.equal(assocLog(sb), once);
});

// ── the served issue (propagate#346, #273) ─────────────────────────────────
// A prompt cites other issues as reading material; only the `issue:` marker's issue is checked, moved, overridden or
// associated. Tested by EFFECT: the calls the fake gh received, the override rows and the snapshot bytes.

const TWO = () => ({
  generatedAt: todayIso(),
  items: { "acme/app#272": item("Sonnet", "Ready"), "acme/app#267": item("Opus", "Backlog"), "acme/other#232": item("Opus", "Backlog") },
});

test("the marker wins over a cited issue: the cited Opus item is neither checked, moved nor overridden", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: TWO() });
  const r = sb.run(dispatch("issue: acme/app#272\nRead the '#267 phase 2' section of acme/app#267's plan.", "sonnet"));
  assert.equal(r.deny, false, r.reason);
  assert.equal(sb.writes().length, 1, "one write, for the served issue");
  assert.match(sb.writes()[0], /PVTI_1/);
  assert.equal(sb.snapshot().items["acme/app#272"].status, "In progress");
  assert.equal(sb.snapshot().items["acme/app#267"].status, "Backlog", "cited item untouched");
  assert.equal(sb.overrides().length, 0);
});

test("an override is recorded against the served issue, never the cited one", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: TWO() });
  const r = sb.run(dispatch("issue: acme/app#267\nSee acme/app#272.\nmodel_reason: undecided\n", "haiku"));
  assert.equal(r.deny, false, r.reason);
  const rows = sb.overrides();
  assert.deepEqual(rows.map((o) => o.ref), ["acme/app#267"]);
  assert.equal(sb.snapshot().items["acme/app#272"].status, "Ready", "cited item untouched");
});

test("a brief citing another repo's numbers changes no status: gh calls and snapshot bytes are identical", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: TWO() });
  const before = readFileSync(path.join(sb.state, "day", "items.json"), "utf8");
  const r = sb.run(dispatch("issue: acme/app#272\nExamples from acme/other#232 and acme/other#211, and #5.", "sonnet"));
  assert.equal(r.deny, false, r.reason);
  assert.equal(sb.writes().length, 1, "only the served issue is written");
  const after = sb.snapshot();
  assert.equal(after.items["acme/other#232"].status, "Backlog");
  assert.equal(JSON.stringify(after.items["acme/other#232"]), JSON.stringify(JSON.parse(before).items["acme/other#232"]));
  assert.doesNotMatch(r.ctx, /other#232/);
});

test("a served issue already In progress makes 0 writes even when the brief cites Backlog items", { tags: ["integration"] }, () => {
  const snap = TWO();
  snap.items["acme/app#272"].status = "In progress";
  const sb = sandbox({ snapshot: snap });
  const before = readFileSync(path.join(sb.state, "day", "items.json"), "utf8");
  sb.run(dispatch("issue: acme/app#272\nSee acme/app#267 and acme/other#232.", "sonnet"));
  assert.equal(sb.writes().length, 0);
  assert.equal(readFileSync(path.join(sb.state, "day", "items.json"), "utf8"), before, "snapshot bytes unchanged");
});

test("`issue: #N` resolves against the one repo the prompt names", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: TWO() });
  const r = sb.run(dispatch("issue: #272\nWork in github.com/acme/app, and read #267.", "sonnet"));
  assert.equal(r.deny, false, r.reason);
  assert.equal(sb.writes().length, 1);
  assert.equal(sb.snapshot().items["acme/app#272"].status, "In progress");
  assert.equal(sb.snapshot().items["acme/app#267"].status, "Backlog");
});

test("`issue: #N` with no repo to resolve against is allowed, said, and writes nothing", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: TWO() });
  const r = sb.run(dispatch("issue: #272\nDo it.", "haiku"));
  assert.equal(r.deny, false);
  assert.match(r.ctx, /model not checked: `issue: #272` has no repo/);
  assert.equal(sb.writes().length, 0);
});

test("the marker is case-insensitive and must start a line", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: TWO() });
  assert.equal(sb.run(dispatch("ISSUE: acme/app#272\nSee acme/app#267.", "sonnet")).deny, false);
  assert.equal(sb.writes().length, 1);
  const sb2 = sandbox({ snapshot: TWO() });
  const r = sb2.run(dispatch("note issue: acme/app#272 and acme/app#267.", "sonnet"));
  assert.equal(r.deny, true, "mid-line text is not a marker, so two issues and no marker is refused");
  assert.equal(sb2.writes().length, 0);
});

test("a single issue with no marker is still served by the text, as before", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: TWO() });
  assert.equal(sb.run(dispatch("Do acme/app#272 now.", "sonnet")).deny, false);
  assert.equal(sb.writes().length, 1);
});

test("a dispatch with a marker associates the session with the served issue only", { tags: ["integration"] }, () => {
  const sb = sandbox({ snapshot: TWO() });
  sb.run(withSession(dispatch("issue: acme/app#272\nSee acme/app#267.", "sonnet"), "sess-eeee"));
  const lines = assocLog(sb).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.item), ["acme/app#272"]);
});

test("decide (pure): the marker beats text refs", { tags: ["integration"] }, () => {
  const d = decide(dispatch("issue: acme/app#272\nacme/app#267", "sonnet"), TWO(), new Date());
  assert.deepEqual(d.refs, ["acme/app#272"]);
  assert.deepEqual(d.moves.map((m) => m.ref), ["acme/app#272"]);
});

// live smoke (#409): a propagate code lane needs `live-smoke:` or `live_smoke_reason:`; read-only agents are exempt.
const smokeInput = (prompt, subagent_type = "general-purpose") => ({ tool_name: "Agent", tool_input: { subagent_type, model: "sonnet", prompt } });
const P = "issue: Rupali59/propagate#409\nbuild it";

test("live smoke: deny a code lane with no line, naming #409 and both forms", { tags: ["integration"] }, () => {
  const d = decide(smokeInput(P), null).deny;
  assert.match(d, /#409/);
  assert.match(d, /live-smoke:/);
  assert.match(d, /live_smoke_reason:/);
});
test("live smoke: allow with a live-smoke line", { tags: ["integration"] }, () => {
  assert.equal(decide(smokeInput(`${P}\nlive-smoke: node hooks/x.mjs`), null).deny, undefined);
});
test("live smoke: allow with live_smoke_reason", { tags: ["integration"] }, () => {
  assert.equal(decide(smokeInput(`${P}\nlive_smoke_reason: docs only`), null).deny, undefined);
});
test("live smoke: deny an empty reason", { tags: ["integration"] }, () => {
  assert.match(decide(smokeInput(`${P}\nlive_smoke_reason:   `), null).deny, /#409/);
  assert.match(decide(smokeInput(`${P}\nlive-smoke:`), null).deny, /#409/);
});
for (const t of ["propagate:literature-researcher", "propagate:literature-rater", "propagate:doc-curator", "propagate:adversarial-reviewer", "Explore", "Plan"]) {
  test(`live smoke: read-only agent ${t} is exempt`, () => {
    assert.equal(decide(smokeInput(P, t), null).deny, undefined);
  });
}
test("live smoke: a different repo is not checked", { tags: ["integration"] }, () => {
  assert.equal(decide(smokeInput("issue: Rupali59/other#5\nbuild it"), null).deny, undefined);
});
test("live smoke: a malformed payload is allowed", { tags: ["integration"] }, () => {
  const r = spawnSync("node", [HOOK], { input: "{not json", encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(decide({ tool_name: "Agent" }, null).deny, undefined);
  assert.equal(decide(null, null).deny, undefined);
});

// #533 and #524: two lines a brief may be missing. Both are context, never a refusal, and tested through the real hook process.
const briefInput = (prompt, type = "general-purpose") => ({ tool_name: "Agent", tool_input: { description: "x", subagent_type: type, prompt, model: "sonnet" } });
const TIMEOUT_WARN = /no timeout guidance \(#533\)/;
const GBRAIN_LINE = /gbrain: load code_def, code_refs and code_blast/;

test("#533: a brief naming a test command with no timeout guidance gets the warning, and is not denied", { tags: ["integration"] }, () => {
  const sb = sandbox({});
  const r = sb.run(briefInput("Do the work. Run npm test when done."));
  assert.equal(r.deny, false);
  assert.match(r.ctx, TIMEOUT_WARN);
  assert.match(r.ctx, /--max-run 540/);
  assert.match(r.ctx, /do not report early/);
});
for (const guidance of ["Run it with timeout: 600000.", "Use test-queue run --profile lane --max-run 540 -- npm test", "explicit 600000 ms timeout"]) {
  test(`#533: timeout guidance (${guidance}) silences the warning`, { tags: ["integration"] }, () => {
    const sb = sandbox({});
    assert.doesNotMatch(sb.run(briefInput(`Run npm test.\n${guidance}`)).ctx, TIMEOUT_WARN);
  });
}
test("#533: no test command, no warning; a read-only agent type is exempt", { tags: ["integration"] }, () => {
  const sb = sandbox({});
  assert.doesNotMatch(sb.run(briefInput("Just edit the doc.")).ctx, TIMEOUT_WARN);
  assert.doesNotMatch(sb.run(briefInput("Run npm test.", "Plan")).ctx, TIMEOUT_WARN);
});

test("#524: a served-issue lane's brief ends with the gbrain line, other fields survive, no permission decision is made", { tags: ["integration"] }, () => {
  const sb = sandbox({});
  for (const type of ["general-purpose", "Explore"]) {
    const input = { tool_name: "Agent", tool_input: { description: "d", subagent_type: type, prompt: "issue: o/r#7\nFix it.", model: "sonnet", run_in_background: true, name: "n" } };
    const r = sb.run(input);
    assert.equal(r.deny, false);
    assert.match(r.updated.prompt, /^issue: o\/r#7\nFix it\.\n\n/);
    assert.match(r.updated.prompt, new RegExp(GBRAIN_LINE.source + "[^\\n]*$"), "the line is the end of the brief");
    assert.equal((r.updated.prompt.match(/gbrain: load/g) ?? []).length, 1, "exactly one line");
    const { prompt: _a, ...rest } = r.updated;
    const { prompt: _b, ...expected } = input.tool_input;
    assert.deepEqual(rest, expected, "every other tool_input field is carried through unchanged");
    assert.equal(r.decision, null, "never allow (auto-approve) or ask: the normal permission flow decides");
  }
});
test("#524: no updatedInput when the brief names the tools, has no issue line, is another agent type, or the dispatch is denied", { tags: ["integration"] }, () => {
  const sb = sandbox({});
  assert.equal(sb.run(briefInput("issue: o/r#7\nUse code_def first.")).updated, null);
  assert.equal(sb.run(briefInput("Fix it.")).updated, null, "no issue line: not a served lane");
  assert.equal(sb.run(briefInput("issue: o/r#7\nFix it.", "Plan")).updated, null);
  const denied = sb.run({ tool_name: "Agent", tool_input: { description: "x", subagent_type: "general-purpose", prompt: "issue: Rupali59/propagate#7\nFix it." } });
  assert.equal(denied.deny, true, "a propagate code lane with no live-smoke line is refused");
  assert.equal(denied.updated, null, "a deny emits no updatedInput");
});
