/**
 * broadcast-ack.test.mjs — `broadcast ack`, the ack fold in the index, the status column and the coordinator-scope hold
 * (propagate#267, ack gate). gh is a function that records every call; no network.
 */
// @size medium — builds throwaway git repos
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { broadcastCmd } from "../../cli/broadcast.mjs";
import { ackChild } from "../../lib/broadcast/ack.mjs";
import { readAcks } from "../../lib/broadcast/deliver.mjs";
import { mergeParent, refreshIndex, searchQuery, writeIndex } from "../../lib/broadcast/index.mjs";
import { planBroadcast } from "../../lib/broadcast/new.mjs";
import { ackText, renderStatus } from "../../lib/broadcast/status.mjs";
import { initUnderTmp } from "../helpers/tmp-git.mjs";

const NOW = Date.parse("2026-12-21T10:00:00Z");
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "back-")));
const repoDir = path.join(root, "a");
mkdirSync(repoDir);
initUnderTmp(repoDir, { branch: "main" });
execFileSync("git", ["-C", repoDir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "--allow-empty", "-q", "-m", "x"]);
const elsewhere = path.join(root, "elsewhere");
mkdirSync(elsewhere);

let n = 0;
function fixture({ visibility = "PRIVATE", comments = [], extraIndex = {} } = {}) {
  const state = path.join(root, `st${n++}`);
  mkdirSync(path.join(state, "sessions"), { recursive: true });
  writeFileSync(path.join(state, "sessions", "checkouts.json"), JSON.stringify({ checkouts: [{ path: repoDir, repo: "acme/a" }] }));
  writeIndex({ generatedAt: new Date(NOW).toISOString(), readStartedAt: "x", truncated: false, parents: { "acme/hub#1": { title: "P", children: [{ repo: "acme/a", number: 11, title: "Do it", state: "open" }], ...extraIndex } } }, state);
  const calls = [];
  const gh = (args, o = {}) => {
    calls.push(args);
    const k = `${args[0]} ${args[1]}`;
    if (k === "repo view") return { status: 0, stdout: JSON.stringify({ visibility }), stderr: "" };
    if (k === "issue view") return { status: 0, stdout: JSON.stringify({ comments }), stderr: "" };
    if (k === "issue comment") return gh.failComment ? { status: 1, stdout: "", stderr: "HTTP 502" } : { status: 0, stdout: "", stderr: "" };
    return { status: 9, stdout: "", stderr: "unexpected" };
  };
  return { state, gh, calls };
}
const dirBytes = (dir) => readdirSync(dir, { recursive: true }).sort().map((f) => { try { return `${f}:${readFileSync(path.join(dir, f), "utf8")}`; } catch { return f; } }).join("\n");
const ack = (f, o = {}) => ackChild({ ref: "acme/a#11", line: "will fix it; nothing waits", session: "sess-9", cwd: repoDir, stateDirPath: f.state, gh: f.gh, now: NOW, ...o });
const posts = (f) => f.calls.filter((c) => c[0] === "issue" && c[1] === "comment");

test("ack: one issue comment with the marker and no session id, a local row with the id; the gate input is then clear", { tags: ["integration"] }, () => {
  const f = fixture();
  const r = ack(f);
  assert.equal(r.code, 0, r.message);
  assert.equal(posts(f).length, 1);
  const body = posts(f)[0][posts(f)[0].indexOf("--body") + 1];
  assert.match(body, /^<!-- propagate-broadcast-ack kind=ack -->\nACK acme\/a#11 \(2026-12-21\): will fix it; nothing waits$/);
  assert.equal(body.includes("sess-9"), false, "no session id on GitHub");
  const rows = readAcks(f.state);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_id, "sess-9");
});

test("ack: a second ACK posts nothing but still writes its local row; an ACK after a NACK posts", { tags: ["integration"] }, () => {
  const had = fixture({ comments: [{ body: "<!-- propagate-broadcast-ack kind=ack -->\nACK acme/a#11 (2026-12-20): earlier", createdAt: "2026-12-20T00:00:00Z" }] });
  assert.equal(ack(had).code, 0);
  assert.equal(posts(had).length, 0, "the newest marker is already an ACK");
  assert.equal(readAcks(had.state).length, 1);
  const nack = fixture({ comments: [{ body: "<!-- propagate-broadcast-ack kind=nack -->\nNACK acme/a#11 (2026-12-20) declined: not mine", createdAt: "2026-12-20T00:00:00Z" }] });
  assert.equal(ack(nack).code, 0);
  assert.equal(posts(nack).length, 1, "an ACK after a NACK posts");
  const decl = fixture();
  assert.equal(ack(decl, { declined: true, line: "not ours" }).code, 0);
  assert.match(posts(decl)[0][posts(decl)[0].indexOf("--body") + 1], /kind=nack -->\nNACK acme\/a#11 \(2026-12-21\) declined: not ours$/);
});

test("ack: refusals leave the state dir byte-identical and post nothing (wrong cwd, no session, not a child, multi-line)", { tags: ["integration"] }, () => {
  const f = fixture();
  const before = dirBytes(f.state);
  for (const [o, code, re] of [
    [{ cwd: elsewhere }, 1, /not a known checkout/],
    [{ session: null }, 1, /no session id/],
    [{ ref: "acme/a#99" }, 1, /not an open broadcast child/],
    [{ line: "two\nlines" }, 1, /one non-blank line/],
    [{ line: "   " }, 1, /one non-blank line/],
    [{ ref: "nonsense" }, 2, /owner\/repo#N/],
  ]) {
    const r = ack(f, o);
    assert.equal(r.code, code, JSON.stringify(o));
    assert.match(r.message, re);
  }
  assert.equal(posts(f).length, 0);
  assert.equal(dirBytes(f.state), before);
});

test("ack: a gh failure on the comment is exit 2 with nothing written", { tags: ["integration"] }, () => {
  const f = fixture();
  f.gh.failComment = true;
  const before = dirBytes(f.state);
  const r = ack(f);
  assert.equal(r.code, 2);
  assert.match(r.message, /HTTP 502/);
  assert.equal(dirBytes(f.state), before, "no local row: the gate keeps blocking");
});

test("ack: a public repo with no identity map is exit 2 and nothing is posted; with a map, a forbidden literal is exit 1", { tags: ["integration"] }, () => {
  const f = fixture({ visibility: "PUBLIC" });
  const r = ack(f);
  assert.equal(r.code, 2);
  assert.match(r.message, /cannot scrub, nothing posted/);
  assert.equal(posts(f).length, 0);
  writeFileSync(path.join(f.state, "identity-map.json"), JSON.stringify({ names: { "Zorblax Corp": "a client" } }));
  const ok = ack(f, { line: "will tell Zorblax Corp" });
  assert.equal(ok.code, 0, ok.message);
  const body = posts(f)[0][posts(f)[0].indexOf("--body") + 1];
  assert.match(body, /will tell a client$/);
  assert.equal(body.includes("Zorblax"), false, "the public comment is scrubbed");
  const g = fixture({ visibility: "PUBLIC" });
  writeFileSync(path.join(g.state, "identity-map.json"), JSON.stringify({ names: { "Zorblax Corp": "a client" } }));
  // the literal is assembled at run time: this file must not carry it (lib/core/public-forbidden.mjs)
  const held = ack(g, { line: `ask ${["rupali", "b"].join(".")} about it` });
  assert.equal(held.code, 1);
  assert.match(held.message, /rephrase/);
  assert.equal(posts(g).length, 0);
});

test("refreshIndex: a marker comment becomes acked; a quoted marker mid-body does not; a refresh without it keeps the stored ack", { tags: ["integration"] }, async () => {
  const c = (comments) => ({ search: { issueCount: 1, nodes: [{ number: 1, title: "P", repository: { nameWithOwner: "acme/hub" }, subIssues: { totalCount: 1, nodes: [{ number: 11, title: "c", state: "OPEN", repository: { nameWithOwner: "acme/a" }, comments: { nodes: comments } }] } }] } });
  const fetcher = (data) => ({ graphql: async (q) => (fetcher.q = q, data) });
  const marker = { body: "<!-- propagate-broadcast-ack kind=ack -->\nACK acme/a#11 (2026-12-21): on it", createdAt: "2026-12-21T08:00:00Z" };
  const r1 = await refreshIndex({ fetcher: fetcher(c([{ body: "hi", createdAt: "2026-12-20T00:00:00Z" }, marker])), owner: "acme", now: NOW });
  assert.deepEqual(r1.index.parents["acme/hub#1"].children[0].acked, { kind: "ack", at: "2026-12-21T08:00:00Z", line: "on it" });
  assert.match(searchQuery("acme"), /comments\(last:20\)\{nodes\{body createdAt\}\}/);
  const quoted = { body: "> <!-- propagate-broadcast-ack kind=ack -->\nre: ACK", createdAt: "2026-12-21T08:00:00Z" };
  const mid = { body: "see <!-- propagate-broadcast-ack kind=ack --> above", createdAt: "2026-12-21T08:00:00Z" };
  const r2 = await refreshIndex({ fetcher: fetcher(c([quoted, mid])), owner: "acme", now: NOW });
  assert.equal(Object.hasOwn(r2.index.parents["acme/hub#1"].children[0], "acked"), false, "absent, never null");
  // the ack fell out of the last 20 comments: the stored ack is kept by the merge
  const merged = mergeParent(r1.index, "acme/hub#1", r2.index.parents["acme/hub#1"], NOW);
  assert.equal(merged.parents["acme/hub#1"].children[0].acked.kind, "ack");
  // status <n> / new --apply merge REST children, which carry no comments
  const viaRest = mergeParent(r1.index, "acme/hub#1", { title: "P", children: [{ repo: "acme/a", number: 11, title: "c", state: "open" }] }, NOW);
  assert.equal(viaRest.parents["acme/hub#1"].children[0].acked.line, "on it");
  // a newer NACK replaces it
  const nack = { body: "<!-- propagate-broadcast-ack kind=nack -->\nNACK acme/a#11 (2026-12-22) declined: no", createdAt: "2026-12-22T00:00:00Z" };
  const r3 = await refreshIndex({ fetcher: fetcher(c([marker, nack])), owner: "acme", now: NOW });
  assert.equal(r3.index.parents["acme/hub#1"].children[0].acked.kind, "nack");
});

test("status column: acked <date>: <line>, declined: <reason>, unacked (shown N times); a closed child says nothing", { tags: ["integration"] }, () => {
  const c = { repo: "acme/a", number: 11, state: "open" };
  const idx = (acked) => ({ parents: { "acme/hub#1": { children: [{ repo: "acme/a", number: 11, ...(acked ? { acked } : {}) }] } } });
  assert.equal(ackText(c, { showings: 3 }, idx(null), []), "unacked (shown 3 times)");
  assert.equal(ackText(c, null, idx(null), []), "unacked (shown 0 times)");
  assert.equal(ackText(c, null, idx({ kind: "ack", at: "2026-12-21T08:00:00Z", line: "on it" }), []), "acked 2026-12-21: on it");
  assert.equal(ackText(c, null, idx({ kind: "nack", at: "x", line: "not mine" }), []), "declined: not mine");
  assert.equal(ackText(c, null, idx(null), [{ child: "ACME/A#11", kind: "ack", ts: "2026-12-21T09:00:00Z", line: "local" }]), "acked 2026-12-21: local", "the local row covers the gap before a refresh");
  assert.equal(ackText({ ...c, state: "closed" }, null, idx(null), []), "");
  const res = { broadcasts: [{ title: "P", completed: 0, total: 1, children: [{ ref: "acme/a#11", repo: "acme/a", number: 11, state: "open", boardStatus: "status not read", ageDays: 1 }] }] };
  assert.match(renderStatus(res, "acme/hub", { index: idx({ kind: "ack", at: "2026-12-21T08:00:00Z", line: "on it" }), now: NOW }).join("\n"), /acked 2026-12-21: on it/);
});

test("broadcast ack through the command: usage errors exit 2 before any gh call, success exits 0", { tags: ["integration"] }, async () => {
  const f = fixture();
  const out = [];
  const io = { log: (s) => out.push(s), error: (s) => out.push(s) };
  assert.equal(await broadcastCmd(["ack"], { io, gh: f.gh, stateDirPath: f.state }), 2);
  assert.equal(await broadcastCmd(["ack", "acme/a#11"], { io, gh: f.gh, stateDirPath: f.state }), 2);
  assert.equal(await broadcastCmd(["ack", "acme/a#11", "x", "--declined", "y"], { io, gh: f.gh, stateDirPath: f.state }), 2);
  assert.equal(await broadcastCmd(["ack", "acme/a#11", "x", "--bogus"], { io, gh: f.gh, stateDirPath: f.state }), 2);
  assert.equal(f.calls.length, 0);
  assert.equal(await broadcastCmd(["ack", "acme/a#11", "will do it"], { io, gh: f.gh, stateDirPath: f.state, cwd: repoDir, session: "s" }), 0);
  assert.equal(await broadcastCmd(["ack", "acme/a#11", "--declined", "later"], { io, gh: f.gh, stateDirPath: f.state, cwd: repoDir, session: "s" }), 0);
});

test("broadcast new: a destination in the coordinator's scope is HELD, the others are planned (no whole-command exit)", { tags: ["integration"] }, () => {
  const gh = (args) => {
    const k = `${args[0]} ${args[1]}`;
    if (k === "repo view") return { status: 0, stdout: JSON.stringify({ visibility: "PRIVATE", hasIssuesEnabled: true }), stderr: "" };
    if (k === "issue list") return { status: 0, stdout: "[]", stderr: "" };
    return { status: 9, stdout: "", stderr: "unexpected" };
  };
  const roles = { claims: [{ role: "coordinator", scope: ["a"], sessionId: null }] };
  const plan = planBroadcast({ title: "Check", goal: "G3", hub: "acme/hub", children: [{ repo: "acme/a", title: "t", body: "b" }, { repo: "acme/b", title: "t", body: "b" }], stateDirPath: root, gh, roles });
  assert.equal(plan.ok, true);
  assert.match(plan.children[0].held, /^coordinator-scope: acme\/a/);
  assert.equal(plan.children[1].held, null);
  const free = planBroadcast({ title: "Check", goal: "G3", hub: "acme/hub", children: [{ repo: "acme/a", title: "t", body: "b" }], stateDirPath: root, gh, roles: null });
  assert.equal(free.children[0].held, null);
});

// ── a FULL refresh must not erase a stored ack whose comment fell out of the last 20 ─────────────────────────────────
const searchWith = (comments) => ({ search: { issueCount: 1, nodes: [{ number: 1, title: "P", repository: { nameWithOwner: "acme/hub" }, subIssues: { totalCount: 1, nodes: [{ number: 11, title: "c", state: "OPEN", repository: { nameWithOwner: "acme/a" }, comments: { nodes: comments } }] } }] } });
const STORED = { kind: "ack", at: "2026-12-20T00:00:00Z", line: "on it" };
const storedIndex = (dir) => writeIndex({ generatedAt: "2026-12-19T00:00:00.000Z", readStartedAt: "x", truncated: false, parents: { "acme/hub#1": { title: "P", children: [{ repo: "acme/a", number: 11, title: "c", state: "open", acked: STORED }] } } }, dir);
const ackedIn = (dir) => JSON.parse(readFileSync(path.join(dir, "broadcast", "index.json"), "utf8")).parents["acme/hub#1"].children[0].acked;

test("full refresh through `broadcast status` keeps a stored ack the new read cannot see", { tags: ["integration"] }, async () => {
  const dir = path.join(root, `full${n++}`);
  storedIndex(dir);
  const gh = (args) => (args[0] === "issue" && args[1] === "list" ? { status: 0, stdout: "[]", stderr: "" } : { status: 0, stdout: "[]", stderr: "" });
  const io = { log: () => {}, error: () => {} };
  const code = await broadcastCmd(["status", "--hub", "acme/hub"], { io, gh, stateDirPath: dir, broadcastOwner: "acme", now: NOW, fetcher: { graphql: async () => searchWith([{ body: "unrelated", createdAt: "2026-12-21T00:00:00Z" }]) } });
  assert.equal(code, 0);
  assert.deepEqual(ackedIn(dir), STORED, "the ack fell out of the last 20 comments; the stored one is carried over");
  // and a NEWER marker in the read still wins over the stored ack
  await broadcastCmd(["status", "--hub", "acme/hub"], { io, gh, stateDirPath: dir, broadcastOwner: "acme", now: NOW, fetcher: { graphql: async () => searchWith([{ body: "<!-- propagate-broadcast-ack kind=nack -->\nNACK acme/a#11 (2026-12-21) declined: no", createdAt: "2026-12-21T00:00:00Z" }]) } });
  assert.equal(ackedIn(dir).kind, "nack");
});

test("full refresh through `day open` (refreshBroadcastIndex) keeps a stored ack the new read cannot see", { tags: ["integration"] }, async () => {
  const { refreshBroadcastIndex } = await import("../../cli/day.mjs");
  const dir = path.join(root, `day${n++}`);
  storedIndex(dir);
  const r = { graphqlCalls: 0, notes: [] };
  await refreshBroadcastIndex(r, { fetcher: { graphql: async () => searchWith([]) }, now: NOW, inject: { broadcastOwner: "acme", stateDirPath: dir } });
  assert.equal(r.graphqlCalls, 1);
  assert.deepEqual(r.notes, []);
  assert.equal(JSON.parse(readFileSync(path.join(dir, "broadcast", "index.json"), "utf8")).generatedAt, new Date(NOW).toISOString(), "the index WAS refreshed");
  assert.deepEqual(ackedIn(dir), STORED);
});
