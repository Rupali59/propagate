/**
 * release-staleness.test.mjs — the unreleased-work row of `propagate waiting` (#454). Hermetic: a temp git repo per
 * test, commits with fixed author and committer dates, and a fixed `now`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

import { releaseRows, releaseStaleness } from "../../lib/report/release-staleness.mjs";
import { collectWaiting } from "../../lib/report/waiting.mjs";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-20T12:00:00Z");
const at = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

function git(cwd, args, date) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
  if (date) { env.GIT_AUTHOR_DATE = date; env.GIT_COMMITTER_DATE = date; }
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repo on `main` whose first commit is tagged `tag` (none when null). */
function repo({ tag = "v1.0.0" } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "relstale-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(path.join(dir, "f.txt"), "0\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "chore: initial"], at(30));
  if (tag) git(dir, ["tag", "-a", tag, "-m", tag]);
  return dir;
}
let n = 0;
function commit(dir, subject, daysAgo, file = "f.txt") {
  writeFileSync(path.join(dir, file), `${++n}\n`);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-am", subject], at(daysAgo));
}

test("10 commits in 2 days is not stale; 11 commits is", { tags: ["integration"] }, () => {
  const dir = repo();
  for (let i = 0; i < 10; i++) commit(dir, `fix: change ${i}`, 2 - i * 0.1);
  const r = releaseStaleness(dir, { now: NOW });
  assert.equal(r.stale, false);
  assert.equal(r.commits, 10);
  assert.equal(r.tag, "v1.0.0");
  assert.equal(r.ref, "main");
  commit(dir, "fix: the eleventh", 0.5);
  const r2 = releaseStaleness(dir, { now: NOW });
  assert.equal(r2.stale, true);
  assert.equal(r2.commits, 11);
});

test("3 commits over 8 days is stale on age alone; 7 days is not", { tags: ["integration"] }, () => {
  const dir = repo();
  commit(dir, "fix: a", 8);
  commit(dir, "fix: b", 3);
  commit(dir, "fix: c", 1);
  const r = releaseStaleness(dir, { now: NOW });
  assert.equal(r.commits, 3);
  assert.ok(r.days > 7 && r.days < 9, `days ${r.days}`);
  assert.equal(r.stale, true);
  const dir2 = repo();
  commit(dir2, "fix: a", 7);
  assert.equal(releaseStaleness(dir2, { now: NOW }).stale, false);
});

test("0 commits since the tag is not stale", { tags: ["integration"] }, () => {
  const r = releaseStaleness(repo(), { now: NOW });
  assert.equal(r.stale, false);
  assert.equal(r.commits, 0);
  assert.equal(r.oldest, null);
  assert.equal(r.kind, "none");
  assert.equal(r.next, null);
});

test("no tag is an error, never a fresh result, and the waiting row says it could not be measured", { tags: ["integration"] }, () => {
  const dir = repo({ tag: null });
  const r = releaseStaleness(dir, { now: NOW });
  assert.match(r.error, /no version tag/);
  assert.equal(r.stale, undefined);
  const rows = releaseRows(r);
  assert.equal(rows.length, 1);
  assert.match(rows[0].what, /could not be measured: no version tag/);
  const w = collectWaiting({ gh: () => ({ status: 0, stdout: "[]", stderr: "" }), repos: [], stateDirPath: mkdtempSync(path.join(tmpdir(), "relstale-st-")), reviewsRoot: null, releaseRoot: dir, now: NOW });
  assert.ok(w.rows.some((x) => x.kind === "release" && /could not be measured/.test(x.what)));
});

test("a merge commit is not counted", { tags: ["integration"] }, () => {
  const dir = repo();
  git(dir, ["checkout", "-q", "-b", "side"]);
  commit(dir, "fix: on side", 2, "side.txt");
  git(dir, ["checkout", "-q", "main"]);
  commit(dir, "fix: on main", 1.5);
  git(dir, ["merge", "--no-ff", "-q", "-m", "Merge side", "side"], at(1));
  const r = releaseStaleness(dir, { now: NOW, maxCommits: 1 });
  assert.equal(r.commits, 2, "two real commits; the merge is not one");
  assert.equal(r.stale, true, "2 > 1");
  assert.equal(releaseStaleness(dir, { now: NOW, maxCommits: 2 }).stale, false, "a counted merge would make 3 > 2");
});

test("next is the minor bump with a feat commit and the patch bump for fix-only", { tags: ["integration"] }, () => {
  const a = repo();
  commit(a, "fix: x", 1);
  commit(a, "feat(waiting): y", 1);
  const ra = releaseStaleness(a, { now: NOW });
  assert.equal(ra.kind, "minor");
  assert.equal(ra.next, "1.1.0");
  const b = repo();
  commit(b, "fix: x", 1);
  const rb = releaseStaleness(b, { now: NOW });
  assert.equal(rb.kind, "patch");
  assert.equal(rb.next, "1.0.1");
});

test("the row appears only when stale, with the plan's fields", { tags: ["integration"] }, () => {
  const dir = repo();
  for (let i = 0; i < 11; i++) commit(dir, i === 0 ? "feat: first" : `fix: n${i}`, 2);
  const stateDirPath = mkdtempSync(path.join(tmpdir(), "relstale-st-"));
  const gh = () => ({ status: 0, stdout: "[]", stderr: "" });
  const stale = collectWaiting({ gh, repos: [], stateDirPath, reviewsRoot: null, releaseRoot: dir, now: NOW });
  const row = stale.rows.find((r) => r.kind === "release");
  assert.ok(row, "a stale repo gets a row");
  assert.equal(row.what, "11 commits over 2 days since v1.0.0; next release is minor");
  assert.equal(row.recommendation, "cut v1.1.0 (docs/RELEASE.md; release notes --write --version 1.1.0)");
  assert.equal(row.answer, "approve");

  const fresh = repo();
  commit(fresh, "fix: one", 1);
  const none = collectWaiting({ gh, repos: [], stateDirPath, reviewsRoot: null, releaseRoot: fresh, now: NOW });
  assert.equal(none.rows.filter((r) => r.kind === "release").length, 0);
  assert.ok(none.sources.includes("release staleness"));
  const unasked = collectWaiting({ gh, repos: [], stateDirPath, reviewsRoot: null, now: NOW });
  assert.ok(!unasked.sources.includes("release staleness"), "no releaseRoot reads nothing");
});
