/**
 * Fixture for the merge-batch tests (#510): a repo with a LOCAL bare origin, PRs as `refs/pull/<n>/head` on that
 * origin, and a stub `gh` (a node script) that answers the REST calls the command makes. Its `PUT .../merge` does a
 * REAL squash against the remote's current main (a scratch clone, `git merge --squash`), never by reusing the batch's
 * commits, so a tree mismatch between the batch and main shows up exactly as it would on GitHub. Nothing can reach GitHub.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertUnderTmp } from "./tmp-git.mjs";

export const g = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
export const rm = (d) => rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

const STUB = (bare, work, stateFile, logFile) => `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const bare = ${JSON.stringify(bare)}, work = ${JSON.stringify(work)}, stateFile = ${JSON.stringify(stateFile)}, logFile = ${JSON.stringify(logFile)};
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env }).trim();
const bg = (...a) => git(bare, ...a);
const args = process.argv.slice(2);
fs.appendFileSync(logFile, args.join(" ") + "\\n");
const db = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(db));
const xi = args.indexOf("-X");
const method = xi === -1 ? "GET" : args[xi + 1];
const ep = args[xi === -1 ? 1 : xi + 2];
const fields = {};
for (let i = 0; i < args.length; i++) if (args[i] === "-f") { const [k, ...v] = args[i + 1].split("="); fields[k] = v.join("="); }
const fail = (code, msg) => { console.error("gh: " + msg + " (HTTP " + code + ")"); process.exit(1); };
if (args[0] !== "api") fail(400, "stub: unexpected " + args.join(" "));
let m;
const headOf = (n) => bg("rev-parse", "refs/pull/" + n + "/head");
const pr = (n) => db.prs[n] || fail(404, "no PR " + n);
if (method === "GET" && (m = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/.exec(ep))) {
  const n = +m[1], p = pr(n); const head = headOf(n);
  let merged = p.merged === true;
  try { bg("merge-base", "--is-ancestor", head, "refs/heads/main"); if (!p.noAutoMerge) merged = true; } catch {}
  if (db.mergeableNullFor && db.mergeableNullFor[n] > 0) { db.mergeableNullFor[n]--; save(); }
  const nullNow = db.mergeableNullFor && db.mergeableNullFor[n] > 0 ? true : false;
  console.log(JSON.stringify({ number: n, state: merged || p.closed ? "closed" : "open", merged, base: { ref: p.base || "main" }, head: { sha: head, ref: p.ref || "pr-" + n }, body: p.body || "", mergeable: nullNow ? null : (p.mergeable === false ? false : true) }));
  process.exit(0);
}
if (method === "GET" && (m = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)\\/(files|commits)\\?per_page=(\\d+)&page=(\\d+)$/.exec(ep))) {
  const n = +m[1], per = +m[3], page = +m[4]; const head = headOf(n);
  let rows;
  if (m[2] === "commits") rows = bg("rev-list", "refs/heads/main.." + head).split("\\n").filter(Boolean).map((sha) => ({ sha }));
  else rows = bg("diff", "--name-status", "-M", "refs/heads/main..." + head).split("\\n").filter(Boolean).map((l) => { const c = l.split("\\t"); return c[0].startsWith("R") ? { filename: c[2], previous_filename: c[1] } : { filename: c[1] }; });
  console.log(JSON.stringify(rows.slice((page - 1) * per, page * per))); process.exit(0);
}
if (method === "PUT" && (m = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)\\/merge$/.exec(ep))) {
  const n = +m[1], p = pr(n);
  if (db.failPut && db.failPut[n]) { const f = db.failPut[n]; if (f.times === undefined || f.times-- > 0) { save(); fail(f.status, "stub refused"); } }
  if (fields.sha !== headOf(n)) fail(409, "Head branch was modified");
  git(work, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main", "+refs/pull/" + n + "/head:refs/remotes/origin/pr-" + n);
  git(work, "checkout", "-q", "-B", "main", "refs/remotes/origin/main");
  git(work, "merge", "--squash", "refs/remotes/origin/pr-" + n);
  if (db.extraFile && db.extraFile[n]) { fs.writeFileSync(work + "/" + db.extraFile[n], "added by the stub's squash\\n"); git(work, "add", "-A"); }
  git(work, "commit", "-q", "-m", "squash #" + n);
  git(work, "push", "-q", "origin", "main");
  p.merged = true; save();
  console.log(JSON.stringify({ merged: true, sha: git(work, "rev-parse", "HEAD") })); process.exit(0);
}
if (method === "POST" || method === "PATCH") { if (method === "PATCH" && (m = /pulls\\/(\\d+)$/.exec(ep))) { pr(+m[1]).closed = true; save(); } console.log("{}"); process.exit(0); }
fail(404, "stub: no route " + method + " " + ep);
`;

/** A fresh repo whose origin is a bare repo under tmp. `main` has a README and a CHANGELOG. */
export function makeFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "propagate-merge-batch-"));
  const repo = path.join(root, "repo");
  const bare = path.join(root, "origin.git");
  const work = path.join(root, "stub-work");
  mkdirSync(repo);
  g(repo, "init", "-q", "-b", "main");
  g(repo, "config", "user.email", "t@example.com");
  g(repo, "config", "user.name", "t");
  writeFileSync(path.join(repo, "README.md"), "readme\n");
  writeFileSync(path.join(repo, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- base\n");
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", "base");
  g(root, "init", "-q", "--bare", "-b", "main", assertUnderTmp(bare));
  g(repo, "remote", "add", "origin", bare);
  g(repo, "push", "-q", "origin", "main");
  g(root, "clone", "-q", bare, work);
  const stateFile = path.join(root, "gh-state.json");
  const logFile = path.join(root, "gh-calls.log");
  const ghBin = path.join(root, "gh");
  writeFileSync(ghBin, STUB(bare, work, stateFile, logFile));
  chmodSync(ghBin, 0o755);
  writeFileSync(stateFile, JSON.stringify({ prs: {} }));
  const db = () => JSON.parse(readFileSync(stateFile, "utf8"));
  const setDb = (fn) => { const d = db(); fn(d); writeFileSync(stateFile, JSON.stringify(d)); };
  const stateDir = path.join(root, "state");
  const queueDir = path.join(root, "queue");
  mkdirSync(stateDir);
  mkdirSync(path.join(queueDir, "test-runs"), { recursive: true });

  /** A PR: a branch off `from` (default main) with `files` written, pushed as refs/pull/<n>/head. Returns its head sha. */
  const addPr = (n, files, { from = "main", base } = {}) => {
    const wt = path.join(root, `pr-${n}`);
    g(repo, "worktree", "add", "-q", "-b", `pr-${n}`, wt, from === "main" ? "origin/main" : g(bare, "rev-parse", `refs/pull/${from}/head`));
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(wt, f)), { recursive: true });
      writeFileSync(path.join(wt, f), text);
    }
    g(wt, "add", "-A");
    g(wt, "commit", "-q", "-m", `pr ${n}`);
    const head = g(wt, "rev-parse", "HEAD");
    g(wt, "push", "-q", "origin", `HEAD:refs/pull/${n}/head`);
    setDb((d) => { d.prs[n] = base ? { base } : {}; });
    return head;
  };
  /** Push another commit onto a PR head: the head moves. */
  const movePr = (n, file) => {
    const wt = path.join(root, `pr-${n}`);
    writeFileSync(path.join(wt, file), "moved\n");
    g(wt, "add", "-A");
    g(wt, "commit", "-q", "-m", `pr ${n} again`);
    g(wt, "push", "-q", "origin", `HEAD:refs/pull/${n}/head`);
    return g(wt, "rev-parse", "HEAD");
  };
  const gh = (a, o = {}) => {
    try {
      return { status: 0, stdout: execFileSync(ghBin, a, { encoding: "utf8", input: o.input, stdio: ["pipe", "pipe", "pipe"] }), stderr: "" };
    } catch (e) {
      return { status: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" };
    }
  };
  const calls = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean) : []);
  const writeCalls = () => calls().filter((c) => c.includes("-X"));
  const walk = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)).map((x) => `${e.name}/${x}`) : [e.name])) : []);
  /** Every byte that a dry run must not change: state dir, queue dir, local refs and worktrees, remote refs, gh writes. */
  const snapshot = () => [
    ...walk(stateDir).map((f) => `${f}:${readFileSync(path.join(stateDir, f), "utf8")}`),
    g(repo, "for-each-ref"),
    g(repo, "worktree", "list", "--porcelain"),
    g(bare, "for-each-ref"),
    walk(path.join(repo, ".claude")).join(","),
    writeCalls().join("\n"),
  ].join("\n--\n");
  const mainTree = () => g(bare, "rev-parse", "refs/heads/main^{tree}");
  const mainSha = () => g(bare, "rev-parse", "refs/heads/main");
  /** A green test-queue record for the batch head, with the tree the batch ends on. */
  const fakeRun = (batch, over = {}) => {
    const rec = { schema: 1, exit: 0, dirty: false, head: batch.batch_head, tree: batch.trees[batch.trees.length - 1], started_at: new Date().toISOString(), failures: [], outcome: "pass", ...over };
    writeFileSync(path.join(queueDir, "test-runs", "run-1.json"), JSON.stringify(rec));
    return "run-1";
  };
  const logCalls = () => readFileSync(logFile, "utf8");
  return { root, repo, bare, stateDir, queueDir, gh, db, setDb, addPr, movePr, calls, writeCalls, snapshot, mainTree, mainSha, fakeRun, logCalls, cleanup: () => { try { g(repo, "worktree", "prune"); } catch {} rm(root); } };
}
