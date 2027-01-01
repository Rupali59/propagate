/**
 * day-evidence (propagate#340): what local git says about a board item, against real fixture repos (a bare origin and
 * a clone), plus day close's (e), (f) and (g) on top of it, with a stub `gh` whose every call is logged.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.PROPAGATE_STATE_DIR = mkdtempSync(path.join(tmpdir(), "day-ev-state-"));

import { evidenceReader, evidenceLine, isCloseCandidate, mentionsIssue, branchCarries, folderCarries } from "../../lib/report/day-evidence.mjs";
import { buildDayClose, renderDayClose, dayDetailQuery } from "../../lib/report/day.mjs";
import { guideLine, lastCloseRecord } from "../../lib/report/day-close-auto.mjs";
import { ghFetcher } from "../../cli/sprint.mjs";
import { assertUnderTmp } from "../helpers/tmp-git.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

const NOW = new Date(2026, 10, 12, 10, 0, 0).getTime();
const DAY = 24 * 60 * 60 * 1000;
const tmp = (p) => mkdtempSync(path.join(tmpdir(), p));

/** git with the author, committer and reflog clock set to `daysAgo` before NOW. */
function g(dir, args, daysAgo = 0) {
  const when = `${Math.floor((NOW - daysAgo * DAY) / 1000)} +0000`;
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function commit(dir, file, message, daysAgo) {
  writeFileSync(path.join(dir, file), `${message}\n`);
  g(dir, ["add", file], daysAgo);
  g(dir, ["commit", "-q", "-m", message], daysAgo);
}
/** A branch off main with one commit, then back to main. */
function branchWith(dir, name, message, daysAgo) {
  g(dir, ["checkout", "-q", "-b", name, "main"], daysAgo);
  commit(dir, `${name.replace(/\W/g, "-")}.txt`, message, daysAgo);
  g(dir, ["checkout", "-q", "main"], daysAgo);
}
/** Land a branch on main the way a squash merge does: one new commit, no ancestry link. */
function squash(dir, name, message, daysAgo) {
  g(dir, ["merge", "-q", "--squash", name], daysAgo);
  g(dir, ["commit", "-q", "-m", message], daysAgo);
}
const publish = (dir) => {
  g(dir, ["push", "-q", "origin", "main"]);
  g(dir, ["fetch", "-q", "origin"]);
};

function fixture() {
  const root = tmp("day-ev-");
  const bare = path.join(root, "origin.git");
  const dir = path.join(root, "clone");
  g(root, ["init", "-q", "--bare", "-b", "main", assertUnderTmp(bare)]);
  g(root, ["clone", "-q", bare, dir]);
  g(dir, ["checkout", "-q", "-b", "main"]);
  commit(dir, "a.txt", "start", 30);
  g(dir, ["push", "-q", "-u", "origin", "main"]);
  g(dir, ["remote", "set-head", "origin", "main"]);

  commit(dir, "old3.txt", "work on #3", 10);
  commit(dir, "old34.txt", "fix: thing (#34)", 10);
  commit(dir, "other.txt", "see other-repo#4 and x/other#4", 1);
  commit(dir, "new1.txt", "start of the thing for #1", 1);
  commit(dir, "new340.txt", "r#340: more", 1);
  commit(dir, "note6.txt", "docs: mention #6", 9);
  // #2: a branch with a commit that is nowhere else.
  branchWith(dir, "feat/2-open", "wip #2", 1);
  // #5: squash-merged, one commit, after main moved on.
  branchWith(dir, "feat/5-done", "feat: five #5", 9);
  commit(dir, "moved.txt", "unrelated", 9);
  squash(dir, "feat/5-done", "feat: five (#5)", 8);
  // #7: the same with two commits: patch ids match nothing, so it reads as unlanded.
  branchWith(dir, "feat/7-two", "part one #7", 9);
  g(dir, ["checkout", "-q", "feat/7-two"]);
  commit(dir, "seven-b.txt", "part two #7", 9);
  g(dir, ["checkout", "-q", "main"]);
  squash(dir, "feat/7-two", "feat: seven (#7)", 8);
  publish(dir);
  // #6: a branch only just created: nothing of its own, and main already mentions #6.
  g(dir, ["branch", "docs/6-fresh", "main"], 0);
  // #8: an old, unmerged branch and nothing else.
  branchWith(dir, "fix/8-left", "left alone", 12);
  return dir;
}

const REPO = "o/r";
const DIR = fixture();
const checkouts = [{ path: DIR, repo: REPO }, { path: path.join(tmpdir(), "no-such-checkout-340"), repo: "o/broken" }];
const read = evidenceReader({ checkouts, now: NOW });
const ev = (number, repo = REPO) => read({ repo, number });

test("mentionsIssue is word-bounded and ignores another repo's number", { tags: ["integration"] }, () => {
  assert.equal(mentionsIssue("fix (#34)", 34, REPO), true);
  assert.equal(mentionsIssue("fix #340", 34, REPO), false);
  assert.equal(mentionsIssue("Closes o/r#34", 34, REPO), true);
  assert.equal(mentionsIssue("see r#34.", 34, REPO), true);
  assert.equal(mentionsIssue("see other-r#34", 34, REPO), false);
  assert.equal(mentionsIssue("see other#34", 34, REPO), false);
});

test("branch and folder names carry the number; a gate date does not", { tags: ["integration"] }, () => {
  assert.equal(branchCarries("feat/34-x", 34), true);
  assert.equal(branchCarries("feat/340-x", 34), false);
  assert.equal(branchCarries("epic/34", 34), true);
  assert.equal(branchCarries("gate/2026-11-12", 2026), false);
  assert.equal(folderCarries("fix-34-x", 34), true);
  assert.equal(folderCarries("fix-340-x", 34), false);
});

test("active, stalled and never started, each with its evidence", { tags: ["integration"] }, () => {
  assert.equal(ev(1).state, "active");
  assert.match(evidenceLine(ev(1)), /^active \(last commit [0-9a-f]{8} 2026-11-11; no branch\)$/);
  assert.equal(ev(2).state, "active");
  assert.match(evidenceLine(ev(2)), /branch feat\/2-open \(1 unlanded, 2026-11-11\)/);
  assert.equal(ev(3).state, "stalled");
  assert.match(evidenceLine(ev(3)), /^stalled \(last commit [0-9a-f]{8} 2026-11-02; no branch\)$/);
  assert.equal(ev(4).state, "never started", "another repo's #4 is not this #4");
  assert.equal(evidenceLine(ev(4)), "never started (no commit, branch or worktree)");
  assert.equal(ev(8).state, "stalled");
});

test("#34 and #340 are each classified from their own commits", { tags: ["integration"] }, () => {
  assert.equal(ev(34).state, "stalled");
  assert.equal(ev(340).state, "active");
});

test("no checkout and could not check are never folded into a class", { tags: ["integration"] }, () => {
  assert.deepEqual(ev(1, "o/none"), { state: "no checkout" });
  assert.equal(ev(1, "o/broken").state, "could not check");
  assert.match(evidenceLine(ev(1, "o/broken")), /^could not check: git log failed: /);
  const gone = evidenceReader({ checkouts: () => { throw new Error("boom"); }, now: NOW });
  assert.match(evidenceLine(gone({ repo: REPO, number: 1 })), /^could not check: the checkouts map could not be read: boom/);
});

test("a squash-merged branch has nothing unlanded (cherry, not ancestry) and is a candidate to close", { tags: ["integration"] }, () => {
  const five = ev(5);
  assert.equal(five.branches[0].unlanded, 0);
  assert.equal(isCloseCandidate(five), true);
});

test("not candidates: unlanded work, a squash of two commits, a branch just created, no branch", { tags: ["integration"] }, () => {
  assert.equal(isCloseCandidate(ev(2)), false);
  assert.equal(ev(7).branches[0].unlanded, 2, "the documented limit: a multi-commit squash matches no patch id");
  assert.equal(isCloseCandidate(ev(7)), false);
  assert.equal(ev(6).branches[0].unlanded, 0);
  assert.equal(isCloseCandidate(ev(6)), false);
  assert.equal(isCloseCandidate(ev(3)), false);
});

test("without origin/HEAD the class is still derived and nothing is called landed", { tags: ["integration"] }, () => {
  const dir = fixture();
  g(dir, ["remote", "set-head", "origin", "--delete"]);
  const e = evidenceReader({ checkouts: [{ path: dir, repo: REPO }], now: NOW })({ repo: REPO, number: 5 });
  assert.equal(e.state, "stalled");
  assert.match(evidenceLine(e), /unlanded: could not check, origin\/HEAD is not set/);
  assert.equal(isCloseCandidate(e), false);
});

test("a worktree whose branch carries the number is evidence", { tags: ["integration"] }, () => {
  const dir = fixture();
  g(dir, ["worktree", "add", "-q", "-b", "feat/9-tree", path.join(dir, "..", "feat-9-tree"), "main"], 0);
  const e = evidenceReader({ checkouts: [{ path: dir, repo: REPO }], now: NOW })({ repo: REPO, number: 9 });
  assert.equal(e.state, "active");
  assert.match(evidenceLine(e), /worktree feat-9-tree/);
});

// ── day close over a stub gh ────────────────────────────────────────────────

const OPTIONS = [["Backlog", "o-b"], ["Ready", "o-r"], ["In progress", "o-p"], ["Done", "o-d"]].map(([name, id]) => ({ name, id }));
const itemNode = (n, status, { repo = REPO } = {}) => ({
  id: `I${n}`,
  content: { number: n, title: `item ${n}`, body: "", state: "OPEN", closedAt: null, repository: { nameWithOwner: repo }, milestone: null, labels: { nodes: [] } },
  fieldValues: { nodes: status ? [{ name: status, field: { name: "Status" } }] : [] },
});
const conn = (nodes) => ({ totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes });

/**
 * A `gh` that logs its argv and answers from a file. `mutated` flips an item's Status after a mutation so the
 * read-back matches. `laterStatus` answers node reads with a Status the board read did not have.
 */
function stubGh({ prog = [], backlog = [], nostatus = [], laterStatus = {} } = {}) {
  const root = tmp("day-ev-gh-");
  const data = {
    listing: { viewer: { projectsV2: { totalCount: 1, nodes: [{ id: "P7", number: 7, title: "B", closed: false, fields: { nodes: [{ id: "FS7", name: "Status", options: OPTIONS }] } }] } } },
    detail: { viewer: { b7: { number: 7, title: "B", ready: conn([]), prog: conn(prog), backlog: conn(backlog), done: conn([]), recent: conn([]), stale: conn([]), nostatus: conn(nostatus) } } },
    laterStatus,
  };
  writeFileSync(path.join(root, "data.json"), JSON.stringify(data));
  const bin = path.join(root, "gh");
  writeFileSync(bin, `#!${process.execPath}
const fs = require("fs"), path = require("path");
const dir = ${JSON.stringify(root)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(args) + "\\n");
const data = JSON.parse(fs.readFileSync(path.join(dir, "data.json"), "utf8"));
const say = (x) => process.stdout.write(JSON.stringify(x));
if (args[1] === "rate_limit") say({ resources: { graphql: { remaining: 5000 } } });
else {
  const q = String(args.find((a) => a.startsWith("query=")) || "").slice(6);
  if (q.startsWith("mutation")) {
    for (const m of q.matchAll(/itemId:"([^"]+)"/g)) data.laterStatus[m[1]] = "Backlog";
    fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(data));
    say({ data: {} });
  } else if (q.includes("node(id:")) {
    const out = {};
    for (const [, i, id] of q.matchAll(/r(\\d+):node\\(id:"([^"]+)"\\)/g)) {
      const s = data.laterStatus[id];
      out["r" + i] = { id, fieldValues: { nodes: s ? [{ name: s, field: { name: "Status" } }] : [] } };
    }
    say({ data: out });
  } else say({ data: q.includes("projectsV2(first:100)") ? data.listing : data.detail });
}
`);
  chmodSync(bin, 0o755);
  const calls = () => {
    try {
      return readFileSync(path.join(root, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const mutating = () => calls().filter((a) => a.some((x) => x.startsWith("query=mutation") || x === "--method" || x === "-X") || a[0] === "issue");
  return { bin, fetcher: ghFetcher(bin), calls, mutating };
}

/** Every file under a directory with its size and mtime, plus the fixture repo's refs and worktrees. */
function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${p} ${statSync(p).size} ${readFileSync(p).toString("base64")}`);
    }
  };
  walk(process.env.PROPAGATE_STATE_DIR);
  out.push(g(dir, ["for-each-ref"]), g(dir, ["worktree", "list", "--porcelain"]));
  return out.join("\n");
}

const close = (stub, over = {}) => buildDayClose({ sampleRows: [], now: NOW, widget: null, fetcher: stub.fetcher, checkouts, ...over });
const board = () => ({ prog: [itemNode(3, "In progress"), itemNode(4, "In progress"), itemNode(1, "In progress", { repo: "o/none" })], backlog: [itemNode(5, "Backlog")], nostatus: [itemNode(11, null)] });

test("the board read asks for open items with no Status", { tags: ["integration"] }, () => {
  assert.match(dayDetailQuery([7], "2026-11-05"), /nostatus:items\(first:100,query:"no:status is:open"\)/);
});

test("day close prints (e) with evidence, (f) and (g)", { tags: ["integration"] }, async () => {
  const stub = stubGh(board());
  const r = await close(stub);
  assert.equal(r.exit, 0, r.reason);
  const text = renderDayClose(r).join("\n");
  assert.match(text, /o\/r#3 \(board 7\) stalled \(last commit /);
  assert.match(text, /o\/r#4 \(board 7\) never started \(no commit, branch or worktree\)/);
  assert.match(text, /o\/none#1 \(board 7\) no checkout/);
  assert.match(text, /\(f\) candidate to close: landed, still open; never closed automatically \(1\):\n {2}o\/r#5 \(board 7\) on origin\/HEAD [0-9a-f]{8}; /);
  assert.match(text, /not checked for \(f\): 1 open item\(s\): 1 no checkout/);
  assert.match(text, /\(g\) open with no Status -> Backlog \(1\):\n {2}o\/r#11 /);
  assert.deepEqual(r.operations, ["o/r#11: Status -> Backlog"]);
});

test("(f) and (g) without --apply write nothing: no mutating gh call, state and repo unchanged", { tags: ["integration"] }, async () => {
  const stub = stubGh(board());
  const before = snapshot(DIR);
  const r = await close(stub);
  assert.equal(r.closeCandidates.length, 1, "the fixture must have a candidate, or this proves nothing");
  assert.equal(r.noStatus.length, 1, "and a no-Status item");
  assert.ok(stub.calls().length >= 3, "the call log must have recorded the read, or zero mutating calls is blind");
  assert.deepEqual(stub.mutating(), []);
  assert.equal(snapshot(DIR), before);
});

test("--apply writes the no-Status item and never a candidate to close", { tags: ["integration"] }, async () => {
  const stub = stubGh(board());
  const r = await close(stub, { apply: true });
  assert.equal(r.exit, 0, r.reason);
  const sent = stub.mutating().flat().join(" ");
  assert.match(sent, /itemId:"I11",fieldId:"FS7",value:\{singleSelectOptionId:"o-b"\}/);
  assert.doesNotMatch(sent, /I5"/);
  assert.equal(r.readBack.matched, 1);
});

test("an item with a Status is never proposed for Backlog, whatever the no-Status group returns", { tags: ["integration"] }, async () => {
  const r = await close(stubGh({ nostatus: [itemNode(12, "Ready")] }), { apply: true });
  assert.deepEqual(r.noStatus, []);
  assert.deepEqual(r.operations, []);
});

test("--apply from a kept board read re-reads the items and leaves one that got a Status since", { tags: ["integration"] }, async () => {
  const stub = stubGh({ nostatus: [itemNode(11, null), itemNode(13, null)], laterStatus: { I13: "Ready" } });
  const kept = await close(stubGh({ nostatus: [itemNode(11, null), itemNode(13, null)] }));
  assert.equal(kept.noStatus.length, 2);
  const listing = { boards: [{ projectId: "P7", number: 7, title: "B", statusFieldId: "FS7", statusOptions: Object.fromEntries(OPTIONS.map((o) => [o.name, o.id])), finishedFieldId: null }], skipped: [], total: 1 };
  const it = (n) => ({ id: `I${n}`, board: 7, number: n, title: `item ${n}`, repo: REPO, labels: [], state: "OPEN", closedAt: null, body: "", fields: {}, status: null, finished: null, tokens: null, minutes: null });
  const boardRead = { generatedAt: new Date(NOW).toISOString(), listing, byBoard: { 7: { ready: [], prog: [], backlog: [], done: [], recent: [], stale: [], nostatus: [it(11), it(13)] } }, truncated: [] };
  const r = await close(stub, { apply: true, boardRead });
  assert.deepEqual(r.writes, ["o/r#11: Status -> Backlog"]);
  assert.ok(r.notes.some((n) => /\(g\) 1 item\(s\) not written/.test(n)), JSON.stringify(r.notes));
});

test("a kept board read with no no-Status group says (g) was not checked", { tags: ["integration"] }, async () => {
  const listing = { boards: [{ projectId: "P7", number: 7, title: "B", statusFieldId: "FS7", statusOptions: Object.fromEntries(OPTIONS.map((o) => [o.name, o.id])), finishedFieldId: null }], skipped: [], total: 1 };
  const boardRead = { generatedAt: new Date(NOW).toISOString(), listing, byBoard: { 7: { ready: [], prog: [], backlog: [], done: [], recent: [], stale: [] } }, truncated: [] };
  const r = await close(stubGh(), { boardRead });
  assert.ok(r.notes.some((n) => /\(g\) not checked/.test(n)), JSON.stringify(r.notes));
});

test("the last-close record and the guide line count the Backlog writes", { tags: ["integration"] }, () => {
  const rec = lastCloseRecord({ exit: 0, promote: [], closeFix: [], inProgress: [], noStatus: [{}, {}] }, { apply: true, now: NOW });
  assert.equal(rec.backlogged, 2);
  assert.match(guideLine(rec), /2 → Backlog/);
});
