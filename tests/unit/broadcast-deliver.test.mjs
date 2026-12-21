/**
 * broadcast-deliver.test.mjs — repoOfDir and the unacked matcher (propagate#267, ack gate). Real git repos and worktrees under
 * the OS temp dir; placeholder names only; no network, no gh.
 */
// @size medium — builds throwaway git repos
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { GATE_MAX_INDEX_AGE, appendAck, readAcks, repoOfDir, unacked } from "../../lib/broadcast/deliver.mjs";
import { initUnderTmp } from "../helpers/tmp-git.mjs";

const NOW = Date.parse("2026-12-21T10:00:00Z");
const DAY = 86400000;
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bdeliver-")));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
const repo = (dir) => {
  mkdirSync(dir, { recursive: true });
  initUnderTmp(dir, { branch: "main" });
  git(dir, "commit", "--allow-empty", "-q", "-m", "x");
  return dir;
};

// hub repo with two repos nested BELOW it (the real layout: nearly every checkout sits under the hub's own)
const hub = repo(path.join(root, "hub"));
mkdirSync(path.join(hub, "propagation"), { recursive: true });
const a = repo(path.join(hub, "a"));
const b = repo(path.join(hub, "b"));
const wt = path.join(a, ".claude", "worktrees", "feat-x");
git(a, "worktree", "add", "-q", "-b", "feat/x", wt);
const wt2 = path.join(a, ".worktrees", "other");
git(a, "worktree", "add", "-q", "-b", "feat/y", wt2);
const link = path.join(root, "link-to-a");
symlinkSync(a, link);
const plain = path.join(root, "plain");
mkdirSync(plain);

const cache = { generatedAt: "2026-12-20T00:00:00Z", checkouts: [{ path: hub, repo: "acme/hub" }, { path: a, repo: "acme/a" }, { path: b, repo: "acme/b" }, { path: path.join(root, "nolink"), repo: null }] };
const child = (r, n, extra = {}) => ({ repo: r, number: n, title: `t${n}`, state: "open", ...extra });
const indexOf = (children, age = DAY) => ({ generatedAt: new Date(NOW - age).toISOString(), readStartedAt: "x", truncated: false, parents: { "acme/hub#1": { title: "P", children } } });
const kids = [child("acme/a", 11), child("acme/hub", 12), child("acme/b", 13)];

test("repoOfDir: primary checkout, both worktree layouts, a symlinked path, and a file path that does not exist yet", { tags: ["integration"] }, () => {
  assert.equal(repoOfDir(a, cache), "acme/a");
  assert.equal(repoOfDir(wt, cache), "acme/a", ".claude/worktrees resolves to its primary repo");
  assert.equal(repoOfDir(wt2, cache), "acme/a", ".worktrees resolves to its primary repo");
  assert.equal(repoOfDir(link, cache), "acme/a", "a symlink is resolved on both sides");
  assert.equal(repoOfDir(path.join(a, "src", "not", "yet"), cache), "acme/a", "a directory that does not exist walks up");
  assert.equal(repoOfDir(path.join(hub, "propagation"), cache), "acme/hub", "a repo nested below the hub is not mapped to the hub, and the hub's own subfolder is");
});

test("repoOfDir: a non-repo dir, a submodule, a missing cache and a repo absent from the cache are all null", { tags: ["integration"] }, () => {
  assert.equal(repoOfDir(plain, cache), null, "not a repo");
  assert.equal(repoOfDir(a, null), null, "missing cache");
  assert.equal(repoOfDir(a, { checkouts: [{ path: hub, repo: "acme/hub" }] }), null, "a repo the cache lacks is null, never the hub");
  assert.equal(repoOfDir(a, cache, { git: () => `${a}/.git/modules/x` }), null, "a submodule's git-common-dir is not named .git");
  assert.equal(repoOfDir("", cache), null);
});

test("unacked: an unacked child in the target repo is listed, and only that repo's", { tags: ["integration"] }, () => {
  const r = unacked({ target: a, index: indexOf(kids), cache, now: NOW });
  assert.equal(r.state, "ok");
  assert.equal(r.repo, "acme/a");
  assert.deepEqual(r.children.map((c) => c.number), [11]);
});

test("unacked: acked in the index, acked only in the local log, and a NACK all clear the child", { tags: ["integration"] }, () => {
  assert.deepEqual(unacked({ target: a, index: indexOf([child("acme/a", 11, { acked: { kind: "ack", at: "2026-12-20", line: "x" } })]), cache, now: NOW }).children, []);
  assert.deepEqual(unacked({ target: a, index: indexOf(kids), acks: [{ child: "Acme/A#11", kind: "ack" }], cache, now: NOW }).children, [], "case-insensitive local row");
  assert.deepEqual(unacked({ target: a, index: indexOf([child("acme/a", 11, { acked: { kind: "nack", at: "2026-12-20", line: "no" } })]), cache, now: NOW }).children, []);
});

test("unacked: index ages. 10 days still lists, 31 days is stale with no children, no index is none", { tags: ["integration"] }, () => {
  assert.equal(unacked({ target: a, index: indexOf(kids, 10 * DAY), cache, now: NOW }).children.length, 1);
  const stale = unacked({ target: a, index: indexOf(kids, 31 * DAY), cache, now: NOW });
  assert.equal(stale.state, "stale");
  assert.deepEqual(stale.children, []);
  assert.equal(GATE_MAX_INDEX_AGE, 30 * DAY);
  assert.equal(unacked({ target: a, index: null, cache, now: NOW }).state, "none");
  assert.equal(unacked({ target: a, index: { generatedAt: "not a date", parents: {} }, cache, now: NOW }).state, "stale", "an unreadable age is never read as fresh");
});

test("unacked: the hub repo (including propagation/) and a coordinator-scope repo are exempt; a repo BELOW the hub is not", { tags: ["integration"] }, () => {
  const idx = indexOf(kids);
  assert.equal(unacked({ target: path.join(hub, "propagation"), index: idx, cache, hubRoot: hub, now: NOW }).state, "none", "a folder in the hub repo is the hub");
  assert.equal(unacked({ target: hub, index: idx, cache, hubRoot: hub, now: NOW }).state, "none");
  assert.equal(unacked({ target: a, index: idx, cache, hubRoot: hub, now: NOW }).children.length, 1, "below the hub root, still listed");
  const roles = { claims: [{ role: "coordinator", scope: ["a", "hub"], sessionId: null }] };
  assert.equal(unacked({ target: a, index: idx, roles, cache, now: NOW }).state, "none", "scope entries are bare repo names");
  assert.equal(unacked({ target: b, index: idx, roles, cache, now: NOW }).children.length, 1, "a repo outside the scope is not exempt");
  assert.equal(unacked({ target: wt, index: idx, roles, cache, now: NOW }).state, "none", "a worktree of an exempt repo is exempt");
});

test("unacked: a target outside every repo, or a repo with no child, is none", { tags: ["integration"] }, () => {
  assert.equal(unacked({ target: plain, index: indexOf(kids), cache, now: NOW }).state, "none");
  assert.equal(unacked({ target: a, index: indexOf([child("acme/b", 13)]), cache, now: NOW }).children.length, 0);
});

test("readAcks and appendAck round-trip, skip an unreadable line, and an absent directory reads []", { tags: ["integration"] }, () => {
  const dir = path.join(root, "state");
  assert.deepEqual(readAcks(dir), []);
  appendAck(dir, { ts: "2026-12-21T10:00:00.000Z", session_id: "s1", child: "acme/a#11", kind: "ack", line: "doing it" });
  writeFileSync(path.join(dir, "broadcast", "acks-2026-12.jsonl"), "{not json\n", { flag: "a" });
  const rows = readAcks(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_id, "s1");
});

test("hubRootOf: hubRoot wins; a SINGLE searchRoots entry (block or inline) is the hub, as in lib/core/config.mjs; two stay null", { tags: ["integration"] }, async () => {
  const { hubRootOf, searchRootsOf } = await import("../../lib/broadcast/deliver.mjs");
  const saved = process.env.PROPAGATE_HUB_ROOT;
  process.env.PROPAGATE_HUB_ROOT = "";
  try {
    const st = (yml) => {
      const d = mkdtempSync(path.join(root, "cfg-"));
      if (yml !== null) writeFileSync(path.join(d, "config.yml"), yml);
      return d;
    };
    assert.equal(hubRootOf(st(`hubRoot: ${hub}\nsearchRoots:\n  - ${plain}\n`)), hub, "hubRoot first");
    assert.equal(hubRootOf(st(`other: 1\nsearchRoots:\n  - ${hub}  # the hub\nnext: 2\n`)), hub, "one block entry");
    assert.equal(hubRootOf(st(`searchRoots: ["${hub}"]\n`)), hub, "one inline entry, quoted");
    assert.equal(hubRootOf(st(`searchRoots:\n  - ${hub}\n  - ${plain}\n`)), null, "two roots: which is the hub would be a guess");
    assert.equal(hubRootOf(st(`searchRoots:\n  - relative/dir\n`)), null, "a relative root is not inferred");
    assert.equal(hubRootOf(st(null)), null, "no config.yml");
    assert.deepEqual(searchRootsOf("searchRoots:\n  - a\n  - 'b'\nx: 1\n"), ["a", "b"]);
    assert.deepEqual(searchRootsOf("x: 1\n"), [], "absent key");
    // the exemption itself follows: with only searchRoots declared, the hub repo is exempt
    const s = st(`searchRoots:\n  - ${hub}\n`);
    assert.equal(unacked({ target: path.join(hub, "propagation"), index: indexOf(kids), cache, hubRoot: hubRootOf(s), now: NOW }).state, "none");
  } finally {
    if (saved === undefined) delete process.env.PROPAGATE_HUB_ROOT;
    else process.env.PROPAGATE_HUB_ROOT = saved;
  }
});
