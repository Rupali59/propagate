/**
 * lib/report/day-evidence.mjs — what local git says about a board item, for `day close` (propagate#340).
 *
 * Git only: no GitHub call and no write. One read per checkout (refs, worktrees, every commit message holding a `#`),
 * then `git cherry` and the reflog for the branches that carry an item's number. "Landed" is decided by `git cherry`
 * (patch ids), NEVER ancestry: a squash-merged commit is not an ancestor of the default branch. The limit of that:
 * a squash of SEVERAL commits matches no patch id, so such a branch still reads as unlanded (the safe direction).
 *
 * Everything is as of the last fetch of each checkout. Nothing here fetches.
 *
 * ABSENCE IS ATTRIBUTABLE: a repo with no checkout is `no checkout`, a failed read is `could not check: <reason>`,
 * and neither is ever folded into active / stalled / never started.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

export const ACTIVE_WINDOW_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const TYPES = "feat|fix|perf|refactor|docs|test|chore|epic";
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A branch `<type>/<n>-<slug>`, local or under origin/. `gate/<date>` carries a date, not an issue. */
export const branchCarries = (name, n) => new RegExp(`^(?!gate/)[a-z]+/${n}(-|$)`, "i").test(name);
/** A worktree folder `<type>-<n>-<slug>`. */
export const folderCarries = (name, n) => new RegExp(`^(${TYPES})-${n}(-|$)`, "i").test(name);

/** Does this message name issue `n` of `repo` ("owner/name")? Word-bounded; `other-repo#n` is another issue. */
export function mentionsIssue(message, n, repo) {
  const name = String(repo ?? "").split("/").pop();
  const bare = new RegExp(`(^|[^\\w./-])#${n}(?!\\w)`, "m");
  if (bare.test(message)) return true;
  return Boolean(name) && new RegExp(`(^|[^\\w.-])${esc(name)}#${n}(?!\\w)`, "im").test(message);
}

function runGit(dir, args) {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[k];
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 30000, maxBuffer: 256 * 1024 * 1024, env });
  if (r.error) return { ok: false, err: r.error.code ?? r.error.message };
  if (r.status !== 0) return { ok: false, err: String(r.stderr || `exit ${r.status}`).trim().split("\n")[0] };
  return { ok: true, out: r.stdout };
}

function parseCommits(out) {
  return out.split("\x01").filter((x) => x.includes("\x00")).map((rec) => {
    const [sha, ct, ...body] = rec.split("\x00");
    return { sha, at: Number(ct) * 1000, message: body.join("\x00") };
  });
}

/** One checkout's refs, worktrees and `#` commits. Throws with a readable reason. */
function readCheckout(dir, git) {
  const must = (args, what) => {
    const r = git(dir, args);
    if (!r.ok) throw new Error(`${what} failed: ${r.err}`);
    return r.out;
  };
  const log = (revs, what) => parseCommits(must(["log", ...revs, "-F", "--grep=#", "--format=%x01%H%x00%ct%x00%B"], what));
  const commits = log(["--branches", "--remotes"], "git log");
  const refs = must(["for-each-ref", "--format=%(refname)%00%(committerdate:unix)", "refs/heads", "refs/remotes"], "git for-each-ref")
    .split("\n").filter(Boolean).map((l) => {
      const [full, ct] = l.split("\x00");
      const local = full.startsWith("refs/heads/");
      return { full, local, name: full.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\/[^/]+\//, ""), at: Number(ct) * 1000 };
    });
  const worktrees = must(["worktree", "list", "--porcelain"], "git worktree list").split(/\n\n+/).map((block) => {
    const get = (k) => block.split("\n").find((l) => l.startsWith(`${k} `))?.slice(k.length + 1) ?? null;
    return { path: get("worktree"), head: get("HEAD"), branch: get("branch")?.replace(/^refs\/heads\//, "") ?? null, prunable: /^prunable/m.test(block) };
  }).filter((w) => w.path && !w.prunable);
  const hasDefault = git(dir, ["rev-parse", "--verify", "-q", "origin/HEAD"]).ok;
  const landed = hasDefault ? log(["origin/HEAD"], "git log origin/HEAD") : [];
  return { dir, commits, refs, worktrees, hasDefault, landed };
}

const latest = (commits) => commits.reduce((a, c) => (!a || c.at > a.at ? c : a), null);

/** `+` lines of `git cherry origin/HEAD <ref>`: commits whose patch is not on the default branch. */
function unlandedOn(co, ref, git) {
  if (!co.hasDefault) return { unlanded: null, why: "origin/HEAD is not set" };
  const r = git(co.dir, ["cherry", "origin/HEAD", ref]);
  if (!r.ok) return { unlanded: null, why: `git cherry failed: ${r.err}` };
  return { unlanded: r.out.split("\n").filter((l) => l.startsWith("+")).length };
}

/** A local branch's last ref update, and whether it was only ever created (no work of its own). */
function reflogOf(co, ref, git) {
  const r = git(co.dir, ["reflog", "show", "--date=unix", "--format=%gd%x00%gs", ref]);
  if (!r.ok) return { at: null, createdOnly: false };
  const rows = r.out.split("\n").filter(Boolean).map((l) => l.split("\x00"));
  if (!rows.length) return { at: null, createdOnly: false };
  const t = /@\{(\d+)\}/.exec(rows[0][0]);
  return { at: t ? Number(t[1]) * 1000 : null, createdOnly: rows.every(([, s]) => /^branch: Created from/.test(s ?? "")) };
}

/** The traces of one item in one checkout. */
function tracesIn(co, n, repo, git) {
  const named = co.commits.filter((c) => c.message.includes(`#${n}`) && mentionsIssue(c.message, n, repo));
  const landedCommit = latest(co.landed.filter((c) => c.message.includes(`#${n}`) && mentionsIssue(c.message, n, repo)));
  const worktrees = co.worktrees.filter((w) => folderCarries(path.basename(w.path), n) || (w.branch && branchCarries(w.branch, n)));
  const names = new Set(worktrees.map((w) => w.branch).filter(Boolean));
  const refs = co.refs.filter((r) => branchCarries(r.name, n) || (r.local && names.has(r.name)));
  const branches = refs.map((r) => {
    const flog = r.local ? reflogOf(co, r.full, git) : { at: null, createdOnly: false };
    return { name: r.name, local: r.local, at: Math.max(r.at, flog.at ?? 0), createdOnly: flog.createdOnly, ...unlandedOn(co, r.full, git) };
  });
  for (const w of worktrees.filter((x) => !x.branch && x.head)) {
    const at = git(co.dir, ["log", "-1", "--format=%ct", w.head]);
    branches.push({ name: `(detached) ${path.basename(w.path)}`, local: true, at: at.ok ? Number(at.out.trim()) * 1000 : 0, createdOnly: false, ...unlandedOn(co, w.head, git) });
  }
  return { lastCommit: latest(named), landedCommit, branches, worktrees: worktrees.map((w) => path.basename(w.path)) };
}

/**
 * @param {object} a
 * @param {Array<{path: string, repo: string|null}>|(() => Array)|null} a.checkouts the checkouts map (or its loader)
 * @param {number} a.now epoch ms
 * @returns {(item: {repo: string|null, number: number}) => object} evidence for one item:
 *   `{state: "active"|"stalled"|"never started"|"no checkout"|"could not check", reason?, lastCommit?, landedCommit?, branches?, worktrees?}`
 */
export function evidenceReader({ checkouts, now, git = runGit }) {
  let map = null;
  let mapError = null;
  try {
    map = typeof checkouts === "function" ? checkouts() : checkouts;
    if (!Array.isArray(map)) mapError = "no checkouts map was supplied";
  } catch (e) {
    mapError = `the checkouts map could not be read: ${e.message}`;
  }
  const cache = new Map(); // dir -> checkout read, or Error
  const read = (dir) => {
    if (!cache.has(dir)) {
      try {
        cache.set(dir, readCheckout(dir, git));
      } catch (e) {
        cache.set(dir, e);
      }
    }
    return cache.get(dir);
  };
  return ({ repo, number }) => {
    if (mapError) return { state: "could not check", reason: mapError };
    if (!repo) return { state: "could not check", reason: "the item has no repository" };
    const dirs = map.filter((c) => c.repo && c.repo.toLowerCase() === repo.toLowerCase()).map((c) => c.path);
    if (!dirs.length) return { state: "no checkout" };
    const found = [];
    for (const dir of dirs) {
      const co = read(dir);
      if (co instanceof Error) return { state: "could not check", reason: co.message };
      found.push(tracesIn(co, number, repo, git));
    }
    const ev = {
      lastCommit: latest(found.map((f) => f.lastCommit).filter(Boolean)),
      landedCommit: latest(found.map((f) => f.landedCommit).filter(Boolean)),
      branches: found.flatMap((f) => f.branches),
      worktrees: [...new Set(found.flatMap((f) => f.worktrees))],
    };
    for (const k of ["lastCommit", "landedCommit"]) if (ev[k]) ev[k] = { sha: ev[k].sha.slice(0, 8), at: ev[k].at };
    const times = [ev.lastCommit?.at, ...ev.branches.map((b) => b.at)].filter((t) => t > 0);
    if (!ev.lastCommit && !ev.branches.length && !ev.worktrees.length) return { state: "never started", ...ev };
    return { state: times.some((t) => now - t <= ACTIVE_WINDOW_DAYS * DAY_MS) ? "active" : "stalled", ...ev };
  };
}

/**
 * Candidate to close: at least one branch carries the number, every one of them has nothing unlanded (cherry), at least
 * one of them had work of its own (a branch only just created has nothing to land), and a commit on origin/HEAD names
 * the issue. A proposal for a person: nothing closes it.
 */
export function isCloseCandidate(ev) {
  if (!ev?.branches?.length || !ev.landedCommit) return false;
  if (ev.branches.some((b) => b.unlanded !== 0)) return false;
  const untouched = new Set(ev.branches.filter((b) => b.local && b.createdOnly).map((b) => b.name));
  return ev.branches.some((b) => !untouched.has(b.name));
}

const day = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** The evidence in words, without the class: `last commit 1a2b3c4d 2026-11-10; branch feat/1-x (2 unlanded)`. */
export function evidenceText(ev) {
  if (!ev) return "";
  if (ev.state === "no checkout") return "";
  if (ev.state === "could not check") return ev.reason;
  if (ev.state === "never started") return "no commit, branch or worktree";
  const parts = [ev.lastCommit ? `last commit ${ev.lastCommit.sha} ${day(ev.lastCommit.at)}` : "no commit names it"];
  for (const b of ev.branches) {
    const landed = b.unlanded === null ? `unlanded: could not check, ${b.why}` : b.unlanded ? `${b.unlanded} unlanded` : "nothing unlanded";
    parts.push(`${b.local ? "branch" : "remote branch"} ${b.name} (${landed}${b.at > 0 ? `, ${day(b.at)}` : ""})`);
  }
  if (!ev.branches.length) parts.push("no branch");
  if (ev.worktrees.length) parts.push(`worktree ${ev.worktrees.join(", ")}`);
  return parts.join("; ");
}

/** `active (…)`, `no checkout`, `could not check: <reason>`. */
export function evidenceLine(ev) {
  if (!ev) return "could not check: no evidence was derived";
  if (ev.state === "no checkout") return "no checkout";
  if (ev.state === "could not check") return `could not check: ${ev.reason}`;
  return `${ev.state} (${evidenceText(ev)})`;
}
