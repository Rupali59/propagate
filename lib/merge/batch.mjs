/**
 * batch.mjs — `propagate merge batch` (#510): rule:merge-queue-local-gates as phases. Plan (a dry run), build one tree,
 * gate it once, land each PR pinned to its head and check main's tree after every step.
 *
 * `gh` and `run` (git and other programs) are injected. GitHub is read by REST only, and the dry run never fetches:
 * it uses `git ls-remote` and the pulls API, so it writes nothing (rule:safety-flag-needs-a-test; the test snapshots
 * state dir, local refs, remote refs and the gh call log).
 *
 * Exit codes are the CLI's: 0 ok, 1 refused or red, 2 could not run. Every function returns `{code, lines}` and never
 * prints; `lines` is what the CLI shows.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, openSync, closeSync, realpathSync } from "node:fs";
import path from "node:path";

import { readGate } from "../report/waiting.mjs";
import { checkRunEvidence } from "../report/test-queue.mjs";
import { writeGatePass } from "../report/waiting.mjs";

const SHA = /^[0-9a-f]{40}$/;
const CHANGELOG = "CHANGELOG.md";
const ok = (r) => r.status === 0;
const first = (s) => String(s ?? "").trim().split("\n")[0];

/** Run git; `cwd` is the directory of the repo or worktree. */
const git = (run, cwd, args) => run("git", ["-C", cwd, ...args], { capture: true });

// ── GitHub reads (REST) ─────────────────────────────────────────────────────────────────────────────────────────

function ghJson(gh, endpoint, what) {
  const r = gh(["api", endpoint]);
  if (r.status !== 0) return { ok: false, error: `${what}: ${first(r.stderr || r.stdout) || `gh exited ${r.status}`}` };
  try {
    return { ok: true, json: JSON.parse(r.stdout) };
  } catch {
    return { ok: false, error: `${what}: output was not JSON` };
  }
}

/** Every page of a list endpoint, 100 at a time. A page that fails fails the whole read: a short list would pass for a whole one. */
function ghPages(gh, endpoint, what) {
  const all = [];
  for (let page = 1; page <= 50; page++) {
    const r = ghJson(gh, `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`, what);
    if (!r.ok) return r;
    if (!Array.isArray(r.json)) return { ok: false, error: `${what}: page ${page} was not a list` };
    all.push(...r.json);
    if (r.json.length < 100) return { ok: true, json: all };
  }
  return { ok: false, error: `${what}: more than 50 pages, refusing to read a partial list` };
}

/** One PR's facts: state, base, head, mergeable, changed paths (old and new names), commit shas. */
export function fetchPr(gh, repo, n) {
  const base = `repos/${repo}/pulls/${n}`;
  const pr = ghJson(gh, base, `PR #${n}`);
  if (!pr.ok) return pr;
  const files = ghPages(gh, `${base}/files`, `PR #${n} files`);
  if (!files.ok) return files;
  const commits = ghPages(gh, `${base}/commits`, `PR #${n} commits`);
  if (!commits.ok) return commits;
  const paths = new Set();
  for (const f of files.json) {
    if (f.filename) paths.add(f.filename);
    if (f.previous_filename) paths.add(f.previous_filename);
  }
  const p = pr.json;
  return { ok: true, pr: { n, state: p.state, merged: p.merged === true, base: p.base?.ref, head: p.head?.sha, mergeable: p.mergeable, paths: [...paths], commits: commits.json.map((c) => c.sha) } };
}

// ── the plan (dry run) ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Read every PR and decide whether they can land as one batch. Refusals are all listed, not the first.
 * @returns {{ok:boolean, code:number, refusals:string[], prs:object[], mode:"squash"|"single"|null}}
 */
export function planBatch({ gh, repo, prs }) {
  const refusals = [];
  const read = [];
  if (!Array.isArray(prs) || prs.length < 1) return { ok: false, code: 2, refusals: ["give at least one PR number"], prs: [], mode: null };
  if (new Set(prs).size !== prs.length) return { ok: false, code: 2, refusals: ["a PR number is listed twice"], prs: [], mode: null };
  for (const n of prs) {
    const r = fetchPr(gh, repo, n);
    if (!r.ok) return { ok: false, code: 2, refusals: [r.error], prs: [], mode: null };
    read.push(r.pr);
  }
  for (const p of read) {
    if (p.state !== "open") refusals.push(`#${p.n} is not open (${p.merged ? "merged" : p.state})`);
    if (p.base !== "main") refusals.push(`#${p.n} targets ${p.base}, not main: a stacked PR is out of scope (rule:merge-queue-local-gates §3), land the stack's lowest PR first`);
    if (p.mergeable === false) refusals.push(`#${p.n} is not mergeable (conflicts with main): rebase it or hand it to a lane`);
    if (!SHA.test(String(p.head))) refusals.push(`#${p.n} has no head sha`);
  }
  let changelog = false;
  for (let i = 0; i < read.length; i++) {
    for (let j = i + 1; j < read.length; j++) {
      const a = read[i];
      const b = read[j];
      const shared = a.commits.filter((c) => b.commits.includes(c));
      if (shared.length) refusals.push(`#${a.n} and #${b.n} share ${shared.length} commit${shared.length === 1 ? "" : "s"} (${shared[0].slice(0, 7)}${shared.length > 1 ? ", ..." : ""}): they are not independent, land one first`);
      const both = a.paths.filter((x) => b.paths.includes(x));
      for (const x of both) {
        if (x === CHANGELOG) changelog = true;
        else refusals.push(`#${a.n} and #${b.n} both touch ${x}: the batch tree would differ from each squash, land them one at a time`);
      }
    }
  }
  const mode = changelog ? "single" : "squash";
  return { ok: refusals.length === 0, code: refusals.length ? 1 : 0, refusals, prs: read, mode };
}

const modeLine = (mode) => (mode === "single"
  ? "landing mode: single merge (CHANGELOG.md is touched by more than one PR, rule:merge-queue-local-gates §4): the batch branch is pushed to main as a fast-forward"
  : "landing mode: squash, one PR at a time, each pinned to its head, main's tree checked after every step");

/** `merge batch <pr...>` without --apply, and the preface of --apply. Writes nothing. */
export function dryRun({ gh, run, root, repo, prs }) {
  const plan = planBatch({ gh, repo, prs });
  const lines = [];
  if (plan.refusals.length) {
    for (const r of plan.refusals) lines.push(`refused: ${r}`);
    return { code: plan.code, lines, plan };
  }
  const lr = run("git", ["-C", root, "ls-remote", "origin", "refs/heads/main"], { capture: true });
  const mainSha = ok(lr) ? lr.out.split(/\s+/)[0] : null;
  lines.push(`batch of ${plan.prs.length}: ${plan.prs.map((p) => `#${p.n}@${p.head.slice(0, 7)}`).join(", ")}  (origin/main ${mainSha ? mainSha.slice(0, 7) : "unread"})`);
  lines.push(modeLine(plan.mode));
  lines.push("dry run: --apply would fetch main and each PR head, build chore/merge-batch-<id> in a locked worktree, merge the PRs in this order and record each tree; nothing was written");
  return { code: 0, lines, plan, mainSha };
}

// ── the state file ──────────────────────────────────────────────────────────────────────────────────────────────

const batchesDir = (stateDir) => path.join(stateDir, "merge-batches");
const stateFile = (stateDir, id) => path.join(batchesDir(stateDir), `${id}.json`);
const ID_RE = /^\d{4}-\d{2}-\d{2}-\d+$/;

export function loadBatch(stateDir, id) {
  if (!ID_RE.test(String(id ?? ""))) return { ok: false, error: `"${id}" is not a batch id (YYYY-MM-DD-<n>)` };
  try {
    const b = JSON.parse(readFileSync(stateFile(stateDir, id), "utf8"));
    if (b?.schema !== 1 || b.id !== id) throw new Error("not a schema 1 batch record for this id");
    return { ok: true, batch: b };
  } catch (e) {
    return { ok: false, error: e.code === "ENOENT" ? `no batch ${id} under ${batchesDir(stateDir)}` : `batch ${id} is not readable (${e.message})` };
  }
}

/** Write the state under a lock file, atomically. A held lock is a refusal, never a wait. */
export function writeBatch(stateDir, batch) {
  mkdirSync(batchesDir(stateDir), { recursive: true });
  const lock = `${stateFile(stateDir, batch.id)}.lock`;
  let fd;
  try {
    fd = openSync(lock, "wx");
  } catch (e) {
    throw new Error(`batch ${batch.id} is locked by another run (${lock}): ${e.code}`);
  }
  try {
    const file = stateFile(stateDir, batch.id);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(batch, null, 2)}\n`);
    renameSync(tmp, file);
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

/** The next free `YYYY-MM-DD-<n>`. */
export function nextId(stateDir, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  let n = 1;
  try {
    for (const f of readdirSync(batchesDir(stateDir))) {
      const m = new RegExp(`^${day}-(\\d+)\\.json$`).exec(f);
      if (m) n = Math.max(n, Number(m[1]) + 1);
    }
  } catch {
    // no directory yet: the first batch of the day
  }
  return `${day}-${n}`;
}

// ── build ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** Keep both sides of every conflict block, ours then theirs. Returns null when a marker is left, which is never a resolution. */
export function unionConflicts(text) {
  const out = [];
  let state = "plain";
  for (const line of text.split("\n")) {
    if (state === "plain" && line.startsWith("<<<<<<< ")) state = "ours";
    else if (state === "ours" && line.startsWith("=======")) state = "theirs";
    else if (state === "theirs" && line.startsWith(">>>>>>> ")) state = "plain";
    else out.push(line);
  }
  const joined = out.join("\n");
  return state === "plain" && !/^(?:<<<<<<<|=======|>>>>>>>)(?: |$)/m.test(joined) ? joined : null;
}

const treeOf = (run, cwd, ref = "HEAD") => {
  const r = git(run, cwd, ["rev-parse", `${ref}^{tree}`]);
  return ok(r) ? r.out.trim() : null;
};

/** `merge batch <pr...> --apply`: build the batch branch in a locked worktree. */
export function build({ gh, run, root, repo, prs, stateDir, now = () => new Date(), session = "session" }) {
  const lines = [];
  const plan = planBatch({ gh, repo, prs });
  if (!plan.ok) return { code: plan.code, lines: plan.refusals.map((r) => `refused: ${r}`) };
  const id = nextId(stateDir, now());
  const branch = `chore/merge-batch-${id}`;
  const wtRel = path.join(".claude", "worktrees", `chore-merge-batch-${id}`);
  const wt = path.join(root, wtRel);
  const refs = plan.prs.map((p) => `+refs/pull/${p.n}/head:refs/merge-batch/${id}/pr-${p.n}`);
  const f = git(run, root, ["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main", ...refs]);
  if (!ok(f)) return { code: 2, lines: [`could not fetch main and the PR heads: ${first(f.err)}`] };
  for (const p of plan.prs) {
    const got = git(run, root, ["rev-parse", `refs/merge-batch/${id}/pr-${p.n}`]);
    if (!ok(got) || got.out.trim() !== p.head) return { code: 1, lines: [`refused: #${p.n} moved while fetching (API ${p.head.slice(0, 7)}, fetched ${ok(got) ? got.out.trim().slice(0, 7) : "nothing"}): run again`] };
  }
  const base = git(run, root, ["rev-parse", "refs/remotes/origin/main"]).out.trim();
  const add = git(run, root, ["worktree", "add", "-b", branch, wt, base]);
  if (!ok(add)) return { code: 2, lines: [`could not create the worktree ${wt}: ${first(add.err)}`] };
  const reason = `active: merge batch ${id}, ${session}; unlock when landed; since ${now().toISOString().slice(0, 10)}`;
  const lock = git(run, root, ["worktree", "lock", "--reason", reason, wt]);
  if (!ok(lock)) lines.push(`warning: could not lock the worktree (${first(lock.err)})`);
  seedDependencies(run, root, wt);
  const dirty = git(run, wt, ["status", "--porcelain"]);
  if (!ok(dirty) || dirty.out.trim()) {
    return { code: 1, lines: [...lines, `refused: the fresh worktree ${wt} is not clean, so a gate run on it would be rejected as dirty (rule:merge-queue-local-gates §2):`, ...dirty.out.trim().split("\n").slice(0, 10)] };
  }
  const batch = { schema: 1, id, repo, status: "building", mode: plan.mode, base_sha: base, branch, worktree: wt, created: now().toISOString(), prs: plan.prs.map((p) => ({ n: p.n, head: p.head })), trees: [], batch_head: null, landed: [] };
  for (const p of plan.prs) {
    let m = git(run, wt, ["merge", "--no-ff", "--no-edit", p.head]);
    if (!ok(m)) {
      const conflicted = git(run, wt, ["diff", "--name-only", "--diff-filter=U"]).out.trim().split("\n").filter(Boolean);
      const onlyLog = conflicted.length > 0 && conflicted.every((x) => x === CHANGELOG);
      const merged = onlyLog ? resolveChangelog(run, wt) : false;
      if (!merged) {
        git(run, wt, ["merge", "--abort"]);
        batch.status = "conflict";
        batch.conflict = { pr: p.n, files: conflicted };
        writeBatch(stateDir, batch);
        return { code: 1, lines: [...lines, `conflict merging #${p.n}: ${conflicted.join(", ") || "(no conflicted file listed)"}; state written to ${stateFile(stateDir, id)} for the resolver`] };
      }
      m = { status: 0 };
    }
    batch.trees.push(treeOf(run, wt));
  }
  batch.batch_head = git(run, wt, ["rev-parse", "HEAD"]).out.trim();
  batch.status = "built";
  writeBatch(stateDir, batch);
  lines.push(`built ${branch} at ${batch.batch_head.slice(0, 7)} in ${wt}`, `state: ${stateFile(stateDir, id)}`, `next: propagate merge batch gate ${id}  (main session only)`);
  return { code: 0, lines, batch };
}

/** A CHANGELOG-only conflict is resolved keep-both; true when the merge commit was made. */
function resolveChangelog(run, wt) {
  const file = path.join(wt, CHANGELOG);
  const merged = unionConflicts(readFileSync(file, "utf8"));
  if (merged === null) return false;
  writeFileSync(file, merged);
  if (!ok(git(run, wt, ["add", CHANGELOG]))) return false;
  return ok(run("git", ["-C", wt, "commit", "--no-edit", "--quiet"], { capture: true }));
}

/** Link dependencies the way scripts/worktree-new.sh does: an untracked node_modules is cloned from the primary; a tracked one is already there. */
function seedDependencies(run, root, wt) {
  const src = path.join(root, "node_modules");
  const dst = path.join(wt, "node_modules");
  if (!existsSync(src) || existsSync(dst)) return;
  if (ok(git(run, root, ["ls-files", "--error-unmatch", "node_modules/.package-lock.json"]))) return;
  run("cp", ["-c", "-R", src, dst], { capture: true });
}

// ── gate ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The newest run record whose head is `head`: the record test-queue wrote for the run just made. */
export function findRun(queueDirPath, head) {
  const dir = path.join(queueDirPath, "test-runs");
  let best = null;
  try {
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      try {
        const r = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
        if (r?.schema === 1 && r.head === head && (!best || String(r.started_at) > String(best.run.started_at))) best = { id: f.slice(0, -5), run: r };
      } catch {
        // an unreadable record is not the run we want
      }
    }
  } catch {
    return null;
  }
  return best;
}

/**
 * `merge batch gate <id>`: run the suite once on the batch tree through test-queue, then record a gate pass for each PR head.
 * `runQueue({cwd, profile, suite})` returns `{exit}`; the run record is found by the batch head.
 */
export function gate({ run, stateDir, queueDirPath, id, profile = "full", suite = ["npm", "test"], runQueue, now = Date.now }) {
  const r = loadBatch(stateDir, id);
  if (!r.ok) return { code: 2, lines: [r.error] };
  const b = r.batch;
  if (b.status !== "built" && b.status !== "gated") return { code: 1, lines: [`batch ${id} is ${b.status}, not built: ${b.status === "conflict" ? "resolve the conflict and build again" : "nothing to gate"}`] };
  const headNow = git(run, b.worktree, ["rev-parse", "HEAD"]);
  if (!ok(headNow) || headNow.out.trim() !== b.batch_head) return { code: 1, lines: [`refused: ${b.worktree} is no longer at the built head ${String(b.batch_head).slice(0, 7)}: build again`] };
  const q = runQueue({ cwd: b.worktree, profile, suite });
  if (q.exit !== 0) {
    const found = findRun(queueDirPath, b.batch_head);
    const names = (found?.run.failures ?? []).map((x) => (typeof x === "string" ? x : x.name ?? JSON.stringify(x))).slice(0, 20);
    return { code: 1, lines: [`red: the suite exited ${q.exit} on the batch tree; nothing recorded`, ...names.map((n) => `  failing: ${n}`)] };
  }
  const found = findRun(queueDirPath, b.batch_head);
  if (!found) return { code: 2, lines: [`the suite passed but no test-queue run record with head ${b.batch_head.slice(0, 7)} was found under ${queueDirPath}: nothing recorded`] };
  const lines = [];
  for (const p of b.prs) {
    const c = checkRunEvidence({ dir: queueDirPath, runId: found.id, sha: p.head, repoDir: b.worktree });
    if (!c.ok) return { code: 1, lines: [`run ${found.id} does not back a pass on #${p.n} ${p.head.slice(0, 7)}:`, ...c.reasons.map((x) => `  - ${x}`), "nothing recorded"] };
  }
  for (const p of b.prs) {
    const c = checkRunEvidence({ dir: queueDirPath, runId: found.id, sha: p.head, repoDir: b.worktree });
    const peak = c.run.cpu_busy?.peak;
    writeGatePass(stateDir, p.head, `merge batch ${id}`, now(), { run_id: found.id, run_tree: c.run.tree ?? null, cpu_peak: typeof peak === "number" ? peak : null });
    lines.push(`recorded gate pass for #${p.n} ${p.head.slice(0, 7)} on run ${found.id}`);
  }
  b.status = "gated";
  b.gate = { run_id: found.id, run_tree: found.run.tree ?? null };
  writeBatch(stateDir, b);
  lines.push(`next: propagate merge batch land ${id} --apply  (needs the maintainer's word)`);
  return { code: 0, lines };
}

// ── cleanup after a land (#647) ─────────────────────────────────────────────────────────────────────────────────

/** `git worktree list --porcelain` as records. @returns {{path: string, head: string|null, lock: string|null}[]|null} null when unreadable */
function worktreeList(run, root) {
  const r = git(run, root, ["worktree", "list", "--porcelain"]);
  if (!ok(r)) return null;
  return r.out.split(/\n\n+/).filter((b) => b.startsWith("worktree ")).map((block) => {
    const ls = block.split("\n");
    const head = ls.find((x) => x.startsWith("HEAD "));
    const lock = ls.find((x) => x === "locked" || x.startsWith("locked "));
    return { path: ls[0].slice("worktree ".length), head: head ? head.slice(5) : null, lock: lock === undefined ? null : lock.slice("locked".length).trim() };
  });
}

/** The issues of this repo a PR is for: the number in its branch name and its closing keywords. */
export function prIssues(json) {
  const out = new Set();
  const branch = /^[a-z]+\/(\d+)-/.exec(String(json?.head?.ref ?? ""));
  if (branch) out.add(Number(branch[1]));
  for (const m of String(json?.body ?? "").matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi)) out.add(Number(m[1]));
  return [...out];
}

const samePath = (a, b) => {
  try { return realpathSync(a) === realpathSync(b); } catch { return path.resolve(a) === path.resolve(b); }
};

/**
 * Called only once main's tree equals the batch tree. Removes the batch worktree (never `--force`; only a lock this
 * batch wrote is lifted), its branch and its fetch refs, and unlocks each landed PR's lane worktree: the one whose HEAD
 * is the pinned head AND whose lock reads `active: lane <issue>, ` for that PR. Nothing else is touched, and no lane
 * worktree is removed. A step that cannot be done is said, and never changes the land's result.
 */
function cleanupAfterLand({ gh, run, root, b }) {
  const lines = [];
  const todo = [];
  const record = { worktree: "left", branch: "left", refs_deleted: 0, unlocked: [] };
  const list = worktreeList(run, root);
  if (!list) return { lines: ["cleanup skipped: the worktree list could not be read"], todo: [], record: { ...record, error: "worktree list unreadable" } };

  const mine = list.find((w) => samePath(w.path, b.worktree));
  const ours = `active: merge batch ${b.id},`;
  if (!mine) {
    record.worktree = "not-listed";
  } else if (mine.lock !== null && !mine.lock.startsWith(ours)) {
    lines.push(`cleanup: batch worktree left, it is locked by another owner: ${mine.lock || "(no reason)"}`);
  } else {
    if (mine.lock !== null) git(run, root, ["worktree", "unlock", b.worktree]);
    const rm = git(run, root, ["worktree", "remove", b.worktree]);
    if (ok(rm)) {
      record.worktree = "removed";
      lines.push("cleanup: batch worktree removed");
    } else {
      if (mine.lock !== null) git(run, root, ["worktree", "lock", "--reason", mine.lock, b.worktree]);
      lines.push(`cleanup: batch worktree left, git refused to remove it: ${first(rm.err)}`);
      todo.push(`  look at ${b.worktree}, then: git worktree unlock ${b.worktree} && git worktree remove ${b.worktree} && git branch -D ${b.branch}`);
    }
  }
  if (record.worktree !== "left") {
    const tip = git(run, root, ["rev-parse", `refs/heads/${b.branch}`]);
    if (ok(tip) && tip.out.trim() === b.batch_head) {
      // -D is justified by the tree check above: a squash leaves no ancestry, but main's tree IS this branch's tree.
      const del = git(run, root, ["branch", "-D", b.branch]);
      if (ok(del)) {
        record.branch = `deleted (main's tree ${String(b.trees[b.trees.length - 1]).slice(0, 7)} equals the batch tree)`;
        lines.push(`cleanup: branch ${b.branch} deleted, main's tree equals its tree`);
      } else lines.push(`cleanup: branch ${b.branch} left: ${first(del.err)}`);
    } else if (ok(tip)) {
      lines.push(`cleanup: branch ${b.branch} left, it moved past the built head`);
    }
  }
  const refs = git(run, root, ["for-each-ref", "--format=%(refname)", `refs/merge-batch/${b.id}/`]);
  for (const ref of ok(refs) ? refs.out.split("\n").filter(Boolean) : []) {
    if (ok(git(run, root, ["update-ref", "-d", ref]))) record.refs_deleted++;
  }

  for (const p of b.prs) {
    const at = list.filter((w) => w.head === p.head && w.lock !== null && !samePath(w.path, b.worktree));
    if (!at.length) continue;
    const pr = ghJson(gh, `repos/${b.repo}/pulls/${p.n}`, `PR #${p.n}`);
    if (!pr.ok) {
      lines.push(`cleanup: #${p.n}'s lane worktree left locked: ${pr.error}`);
      continue;
    }
    const issues = prIssues(pr.json);
    for (const w of at) {
      if (!issues.some((i) => w.lock.startsWith(`active: lane ${i}, `))) {
        lines.push(`cleanup: ${w.path} is at #${p.n}'s head but its lock is not that lane's, left locked`);
        continue;
      }
      if (ok(git(run, root, ["worktree", "unlock", w.path]))) {
        record.unlocked.push({ n: p.n, worktree: w.path });
        lines.push(`cleanup: unlocked #${p.n}'s lane worktree ${w.path}`);
      }
    }
  }
  return { lines, todo, record };
}

// ── land ────────────────────────────────────────────────────────────────────────────────────────────────────────

function ghStatus(r) {
  const m = /HTTP (\d{3})/.exec(`${r.stderr}${r.stdout}`);
  return m ? Number(m[1]) : null;
}

/** Poll until GitHub has computed `mergeable` for the PR. `false` is an answer; `null` for the whole bound is not. */
function waitMergeable({ gh, repo, n, sleep, clock, boundMs = 60000 }) {
  const t0 = clock();
  for (;;) {
    const r = ghJson(gh, `repos/${repo}/pulls/${n}`, `PR #${n}`);
    if (!r.ok) return { error: r.error };
    if (r.json.merged === true) return { merged: true };
    if (r.json.mergeable !== null && r.json.mergeable !== undefined) return { mergeable: r.json.mergeable, head: r.json.head?.sha, state: r.json.state };
    if (clock() - t0 >= boundMs) return { error: `#${n}: GitHub did not compute mergeable within ${boundMs / 1000} s` };
    sleep(2000);
  }
}

/** Everything `land` checks before it writes: heads unmoved, gate records on the batch tree, main where the batch expects it. */
export function landPreflight({ gh, run, root, stateDir, id }) {
  const r = loadBatch(stateDir, id);
  if (!r.ok) return { code: 2, lines: [r.error] };
  const b = r.batch;
  const refuse = [];
  if (b.status === "conflict" || b.status === "building") return { code: 1, lines: [`batch ${id} is ${b.status}: nothing to land`] };
  if (b.status === "built") return { code: 1, lines: [`refused: batch ${id} has not been gated: run \`merge batch gate ${id}\` first`] };
  if (b.status === "landed") return { code: 1, lines: [`batch ${id} already landed`] };
  const finalTree = b.trees[b.trees.length - 1];
  const todo = b.prs.filter((p) => !b.landed.some((l) => l.n === p.n));
  for (const l of b.landed) if (l.tree_ok !== true) refuse.push(`#${l.n} landed but main's tree did not match the batch tree: resolve that before landing more`);
  for (const p of todo) {
    const pr = ghJson(gh, `repos/${b.repo}/pulls/${p.n}`, `PR #${p.n}`);
    if (!pr.ok) return { code: 2, lines: [pr.error] };
    if (pr.json.head?.sha !== p.head) refuse.push(`#${p.n} head moved since the build (${p.head.slice(0, 7)} to ${String(pr.json.head?.sha).slice(0, 7)}): build and gate again`);
    if (pr.json.state !== "open") refuse.push(`#${p.n} is no longer open`);
  }
  for (const p of b.prs) {
    const g = readGate(stateDir, p.head);
    if (!g.ok) return { code: 2, lines: [g.problem] };
    if (!g.gate) refuse.push(`no gate record for #${p.n} ${p.head.slice(0, 7)}`);
    else if (!g.gate.run_tree || g.gate.run_tree !== finalTree) refuse.push(`the gate record for #${p.n} is for tree ${String(g.gate.run_tree).slice(0, 7)}, not the batch tree ${String(finalTree).slice(0, 7)}`);
  }
  const lr = run("git", ["-C", root, "ls-remote", "origin", "refs/heads/main"], { capture: true });
  const mainSha = ok(lr) ? lr.out.split(/\s+/)[0] : null;
  if (!mainSha) return { code: 2, lines: ["could not read origin/main"] };
  const known = [b.base_sha, ...b.landed.map((l) => l.main_sha)];
  if (!known.includes(mainSha)) refuse.push(`origin/main is ${mainSha.slice(0, 7)}, which is neither the build base ${b.base_sha.slice(0, 7)} nor a step this batch landed: main moved, build and gate again`);
  if (b.landed.length && known[known.length - 1] !== mainSha && known.includes(mainSha)) refuse.push(`origin/main is behind the last landed step: read it again`);
  if (refuse.length) return { code: 1, lines: refuse.map((x) => `refused: ${x}`) };
  return { code: 0, lines: [], batch: b, todo, mainSha };
}

/**
 * `merge batch land <id> [--apply]`. Without --apply it prints the plan and touches nothing.
 * `sleep(ms)` and `clock()` are injected so the mergeable poll is testable.
 */
export function land({ gh, run, root, stateDir, id, apply = false, sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms), clock = Date.now }) {
  const pre = landPreflight({ gh, run, root, stateDir, id });
  if (pre.code !== 0) return pre;
  const { batch: b, todo } = pre;
  const lines = [modeLine(b.mode), `would land ${todo.map((p) => `#${p.n}`).join(", ")} from origin/main ${pre.mainSha.slice(0, 7)}`];
  if (!apply) return { code: 0, lines: [...lines, "dry run: add --apply to land (writes main: needs the maintainer's word)"] };
  b.status = "landing";
  writeBatch(stateDir, b);
  const fail = (msg) => {
    writeBatch(stateDir, b);
    return { code: 1, lines: [...lines, msg, `rerun \`merge batch land ${id} --apply\` to resume from the first PR not landed`] };
  };
  const fetchMain = () => git(run, root, ["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
  if (b.mode === "single") {
    if (pre.mainSha !== b.base_sha) return fail(`refused: origin/main moved from ${b.base_sha.slice(0, 7)} to ${pre.mainSha.slice(0, 7)}; a fast-forward push would not be one`);
    const push = git(run, b.worktree, ["push", "origin", `${b.batch_head}:refs/heads/main`]);
    if (!ok(push)) return fail(`push of ${b.batch_head.slice(0, 7)} to main was refused: ${first(push.err)}`);
    const f = fetchMain();
    if (!ok(f)) return fail(`pushed, but could not fetch main to check it: ${first(f.err)}`);
    for (const p of todo) {
      b.landed.push({ n: p.n, main_sha: b.batch_head, tree_ok: true });
      const st = ghJson(gh, `repos/${b.repo}/pulls/${p.n}`, `PR #${p.n}`);
      if (st.ok && st.json.merged !== true) {
        gh(["api", "-X", "POST", `repos/${b.repo}/issues/${p.n}/comments`, "-f", `body=Landed in main as part of merge batch ${id} (fast-forward to ${b.batch_head}).`]);
        gh(["api", "-X", "PATCH", `repos/${b.repo}/pulls/${p.n}`, "-f", "state=closed"]);
        lines.push(`#${p.n}: GitHub did not mark it merged, commented and closed it`);
      }
    }
  } else {
    for (const p of todo) {
      const k = b.prs.findIndex((x) => x.n === p.n);
      let state = waitMergeable({ gh, repo: b.repo, n: p.n, sleep, clock });
      if (state.error) return fail(state.error);
      if (state.mergeable === false) return fail(`#${p.n} is not mergeable now: stopped before merging it`);
      const put = () => gh(["api", "-X", "PUT", `repos/${b.repo}/pulls/${p.n}/merge`, "-f", `sha=${p.head}`, "-f", "merge_method=squash"]);
      let m = put();
      if (m.status !== 0 && ghStatus(m) === 405) {
        state = waitMergeable({ gh, repo: b.repo, n: p.n, sleep, clock });
        if (state.error) return fail(state.error);
        m = put();
      }
      if (m.status !== 0) {
        const code = ghStatus(m);
        return fail(`#${p.n} was not merged: ${code === 409 ? "its head moved (HTTP 409), build and gate again" : first(m.stderr || m.stdout)}`);
      }
      const f = fetchMain();
      if (!ok(f)) return fail(`#${p.n} merged, but could not fetch main to check it: ${first(f.err)}`);
      const mainSha = git(run, root, ["rev-parse", "refs/remotes/origin/main"]).out.trim();
      const tree = treeOf(run, root, "refs/remotes/origin/main");
      const same = tree === b.trees[k];
      b.landed.push({ n: p.n, main_sha: mainSha, tree_ok: same });
      if (!same) {
        const diff = git(run, root, ["diff", "--name-status", b.trees[k], tree]).out.trim().split("\n").slice(0, 10);
        return fail(`#${p.n} merged, but main's tree ${String(tree).slice(0, 7)} is not the batch tree ${String(b.trees[k]).slice(0, 7)} after it; stopped. Differences:\n${diff.map((x) => `  ${x}`).join("\n")}`);
      }
      lines.push(`#${p.n} landed; main's tree equals the batch tree at step ${k + 1}`);
    }
  }
  const f = fetchMain();
  const finalTree = f && ok(f) ? treeOf(run, root, "refs/remotes/origin/main") : null;
  if (finalTree !== b.trees[b.trees.length - 1]) return fail(`final check failed: main's tree ${String(finalTree).slice(0, 7)} is not the batch tree ${String(b.trees[b.trees.length - 1]).slice(0, 7)}`);
  b.status = "landed";
  writeBatch(stateDir, b);
  const cleaned = cleanupAfterLand({ gh, run, root, b });
  b.cleanup = cleaned.record;
  writeBatch(stateDir, b);
  lines.push(
    `landed ${b.prs.length}; main's tree equals the batch tree`,
    ...cleaned.lines,
    "now, in order:",
    "  node scripts/test-impact/map.mjs --after-merge   (in the main checkout, on main: records the impact map; never commits)",
    ...cleaned.todo,
    "  record the cost on each issue (rule:record-completion-cost)",
  );
  return { code: 0, lines };
}
