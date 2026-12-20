/**
 * lib/worktrees/harness.mjs — the shared core of the WorktreeCreate and WorktreeRemove hooks (propagate#560).
 *
 * WHY. Claude Code creates worktrees (`--worktree`, `isolation: "worktree"`, background sessions) with a bare
 * `git worktree add`: no copy-on-write node_modules, no lock, no owner, no record. With no WorktreeRemove hook it removes
 * them with `git worktree remove --force`, which is the command rule:branch-and-worktree-names bans for lane worktrees
 * (it deleted untracked reports twice). These hooks replace both ends.
 *
 * SHAPE. Every git command is built by a pure `*Argv` function below and run through ONE injectable runner, so a test can
 * record every argv a whole create or remove builds and assert that no force flag is among them.
 *
 * FAIL-SOFT, NOT FAIL-OPEN. After `git worktree add` succeeded, a failing extra (clone, install, lock, record) is logged
 * to stderr and creation still succeeds, because Claude Code treats a failed hook as a failed worktree. A failing
 * `git worktree add` itself throws, and the hook exits non-zero with the reason.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";

/** Branch prefix for harness worktrees: the declared exception in rule:branch-and-worktree-names (`worktree-agent-<id>`). */
export const BRANCH_PREFIX = "worktree-";

// ---- pure argv builders: no force flag may ever come out of these -------------------------------------------------

/** `git worktree add`: an existing branch is checked out, a new one is created from `base`. */
export const addArgv = ({ repo, wt, branch, base, branchExists }) =>
  branchExists ? ["-C", repo, "worktree", "add", wt, branch] : ["-C", repo, "worktree", "add", wt, "-b", branch, base];
export const lockArgv = ({ repo, wt, reason }) => ["-C", repo, "worktree", "lock", "--reason", reason, wt];
export const unlockArgv = ({ repo, wt }) => ["-C", repo, "worktree", "unlock", wt];
/** NO force flag, ever: git itself then refuses a worktree with modified or untracked files. */
export const removeArgv = ({ repo, wt }) => ["-C", repo, "worktree", "remove", wt];
/** `-d`, never the force form: git refuses a branch that is not merged. */
export const branchDeleteArgv = ({ repo, branch }) => ["-C", repo, "branch", "-d", branch];

/** The lock reason, in the format the cleaner parses (rule:branch-and-worktree-names). */
export function lockReason({ name, sessionId, date }) {
  return `active: harness worktree ${name}, session ${sessionId || "unknown"}; unlock when merged; since ${date}`;
}

/** A worktree name from the hook payload is one path segment of safe characters, or it is refused. */
export function validName(name) {
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.includes("..");
}

// ---- runner --------------------------------------------------------------------------------------------------------

/**
 * Default runner. Child stdout goes to OUR stderr (fd 2): the hook's stdout carries only the worktree path, as the
 * docs require ("Redirect any other hook output to stderr").
 */
export function defaultRun(cmd, args, { cwd, capture = false, timeout = 600000 } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout, stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", 2, 2] });
  return { status: r.status ?? (r.error ? 127 : 1), out: r.stdout ?? "", err: r.stderr ?? "" };
}

const git = (run, args) => run("git", args, { capture: true });
const ok = (r) => r.status === 0;

// ---- state record --------------------------------------------------------------------------------------------------

/** Append one line to `<state>/worktrees.jsonl`. Never throws: a record that cannot be written must not break the hook. */
export function recordWorktreeEvent(stateDir, entry, now = () => new Date()) {
  try {
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(path.join(stateDir, "worktrees.jsonl"), JSON.stringify({ ts: now().toISOString(), ...entry }) + "\n");
    return true;
  } catch (e) {
    process.stderr.write(`worktrees: could not write record: ${e.message}\n`);
    return false;
  }
}

// ---- repo facts ----------------------------------------------------------------------------------------------------

/** The main checkout of the repo `cwd` belongs to, found through the shared git dir so a worktree cwd resolves to the primary. */
export function primaryOf(run, cwd) {
  const r = git(run, ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!ok(r)) throw new Error(`not inside a git repository: ${cwd}${r.err ? ` (${r.err.trim()})` : ""}`);
  return realpathSync(path.dirname(r.out.trim()));
}

/** The default branch ref: origin's HEAD target when set, else a local `main` or `master`, else null. Null is never read as "landed". */
export function defaultRef(run, repo) {
  const o = git(run, ["-C", repo, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  if (ok(o) && o.out.trim()) return o.out.trim();
  for (const b of ["main", "master"]) if (ok(git(run, ["-C", repo, "show-ref", "--verify", "--quiet", `refs/heads/${b}`]))) return b;
  return null;
}

// ---- dependencies --------------------------------------------------------------------------------------------------

function appDirs(primary) {
  const out = [];
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === "package.json")) out.push(dir);
    if (depth >= 2) return;
    for (const e of entries) if (e.isDirectory() && !["node_modules", ".claude", ".worktrees", ".git"].includes(e.name)) walk(path.join(dir, e.name), depth + 1);
  };
  walk(primary, 1);
  return out;
}

/**
 * Seed dependencies the way scripts/worktree-new.sh does, never with a symlink (G11): npm lockfile means an APFS
 * `cp -c -R` of the primary's node_modules, then `npm install`; pnpm means `pnpm install`; node_modules tracked in git
 * (vendored) is left alone. Returns a list of warnings, never throws.
 */
export function seedDeps({ primary, wt, run = defaultRun }) {
  const warnings = [];
  for (const dir of appDirs(primary)) {
    const rel = path.relative(primary, dir);
    const dst = path.join(wt, rel, "node_modules");
    const src = path.join(dir, "node_modules");
    const base = path.join(wt, rel);
    try {
      if (!existsSync(path.join(base, "package.json"))) continue;
      if (existsSync(dst)) continue; // vendored: tracked in git, already checked out
      if (existsSync(path.join(base, "pnpm-lock.yaml"))) {
        if (run("pnpm", ["install"], { cwd: base }).status !== 0) warnings.push(`${rel || "."}: pnpm install failed`);
        continue;
      }
      if (!existsSync(path.join(base, "package-lock.json"))) continue;
      if (existsSync(src)) {
        const c = run("cp", ["-c", "-R", src, dst], { capture: true });
        if (c.status !== 0) {
          rmSync(dst, { recursive: true, force: true }); // our own half-written copy, never a real worktree
          warnings.push(`${rel || "."}: APFS clone failed, plain install`);
        }
      }
      if (run("npm", ["install", "--silent"], { cwd: base }).status !== 0) warnings.push(`${rel || "."}: npm install failed`);
    } catch (e) {
      warnings.push(`${rel || "."}: ${e.message}`);
    }
  }
  return warnings;
}

/** Copy the primary's real gitignored `.env` and `.env.local` files: a WorktreeCreate hook replaces `.worktreeinclude` handling. */
export function seedEnv({ primary, wt, run = defaultRun }) {
  const warnings = [];
  const r = git(run, ["-C", primary, "ls-files", "-o", "-i", "--exclude-standard"]);
  if (!ok(r)) return [`env files: could not list ignored files`];
  for (const f of r.out.split("\n").filter((x) => /(^|\/)\.env(\.local)?$/.test(x))) {
    try {
      const dst = path.join(wt, f);
      if (existsSync(dst)) continue;
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(path.join(primary, f), dst);
    } catch (e) {
      warnings.push(`env ${f}: ${e.message}`);
    }
  }
  return warnings;
}

// ---- create --------------------------------------------------------------------------------------------------------

/**
 * Create, lock, seed and record one harness worktree. Returns `{path, branch, warnings}`.
 * Throws only when the name is refused or `git worktree add` fails; every later step is fail-soft.
 */
export function createWorktree({ input, stateDir, run = defaultRun, now = () => new Date() }) {
  const name = input?.name;
  if (!validName(name)) throw new Error(`refusing worktree name ${JSON.stringify(name)}: expected one segment of letters, digits, '.', '_' or '-'`);
  const primary = primaryOf(run, input.cwd || process.cwd());
  const wt = path.join(primary, ".claude", "worktrees", name);
  const branch = `${BRANCH_PREFIX}${name}`;
  if (existsSync(wt)) throw new Error(`${wt} already exists`);
  mkdirSync(path.dirname(wt), { recursive: true });
  const branchExists = ok(git(run, ["-C", primary, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]));
  const base = (() => {
    const o = git(run, ["-C", primary, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
    return ok(o) && o.out.trim() ? o.out.trim() : "HEAD";
  })();
  const add = git(run, addArgv({ repo: primary, wt, branch, base, branchExists }));
  if (!ok(add)) throw new Error(`git worktree add failed: ${(add.err || add.out).trim()}`);

  const warnings = [];
  const step = (label, fn) => {
    try {
      const w = fn();
      if (Array.isArray(w)) warnings.push(...w);
    } catch (e) {
      warnings.push(`${label}: ${e.message}`);
    }
  };
  const date = now().toISOString().slice(0, 10);
  step("lock", () => {
    const l = git(run, lockArgv({ repo: primary, wt, reason: lockReason({ name, sessionId: input.session_id, date }) }));
    if (!ok(l)) throw new Error((l.err || l.out).trim() || `exit ${l.status}`);
  });
  step("deps", () => seedDeps({ primary, wt, run }));
  step("env", () => seedEnv({ primary, wt, run }));
  recordWorktreeEvent(stateDir, { event: "created", path: wt, branch, session_id: input.session_id ?? null, name, ...(warnings.length ? { warnings } : {}) }, now);
  for (const w of warnings) process.stderr.write(`worktrees: ${w}\n`);
  return { path: wt, branch, warnings };
}

// ---- remove --------------------------------------------------------------------------------------------------------

/**
 * Decide and carry out one removal. Returns `{outcome: "removed"|"kept"|"gone", reason?}`; `kept` carries the reason.
 * Removes only a clean worktree with no stash of its own whose commits are all on the default branch (by `git cherry`,
 * which compares patch ids, so a rebased commit counts and a squash does not: a squash keeps, the safe direction).
 */
export function removeWorktree({ input, stateDir, run = defaultRun, now = () => new Date(), unlockOnKeep = true }) {
  const wt = input?.worktree_path;
  const rec = (entry) => recordWorktreeEvent(stateDir, { path: wt ?? null, session_id: input?.session_id ?? null, ...entry }, now);
  if (typeof wt !== "string" || !path.isAbsolute(wt)) {
    const reason = "worktree_path missing or not absolute";
    rec({ event: "kept", reason });
    return { outcome: "kept", reason };
  }
  if (!existsSync(wt)) {
    rec({ event: "removed", note: "directory already gone" });
    return { outcome: "gone" };
  }
  const kept = (reason, repo, branch) => {
    // Unlock so the cleaner's own run can judge it (a failed unlock is only a note), unless the caller keeps the lock (#563).
    let unlocked = false;
    if (repo && unlockOnKeep) unlocked = ok(git(run, unlockArgv({ repo, wt })));
    rec({ event: "kept", branch: branch ?? null, reason, unlocked });
    return { outcome: "kept", reason };
  };

  const common = git(run, ["-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const own = git(run, ["-C", wt, "rev-parse", "--path-format=absolute", "--git-dir"]);
  if (!ok(common) || !ok(own)) return kept("not a git worktree");
  if (common.out.trim() === own.out.trim()) return kept("not a linked worktree: this is a main checkout");
  const repo = realpathSync(path.dirname(common.out.trim()));
  const br = git(run, ["-C", wt, "symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = ok(br) ? br.out.trim() : null;

  const st = git(run, ["-C", wt, "status", "--porcelain", "--untracked-files=all"]);
  if (!ok(st)) return kept("status could not be read", repo, branch);
  if (st.out.trim()) return kept(`uncommitted changes (${st.out.trim().split("\n").length} paths)`, repo, branch);

  if (branch) {
    const sl = git(run, ["-C", repo, "stash", "list"]);
    if (!ok(sl)) return kept("stash list could not be read", repo, branch);
    const mine = sl.out.split("\n").filter((l) => l.includes(`: On ${branch}:`) || l.includes(`: WIP on ${branch}:`));
    if (mine.length) return kept(`${mine.length} stash entr${mine.length === 1 ? "y" : "ies"} on ${branch}`, repo, branch);
  }

  const def = defaultRef(run, repo);
  if (!def) return kept("default branch unknown (no origin/HEAD, main or master), landing cannot be judged", repo, branch);
  const ch = git(run, ["-C", wt, "cherry", def, branch ?? "HEAD"]);
  if (!ok(ch)) return kept(`git cherry against ${def} failed`, repo, branch);
  const own_commits = ch.out.split("\n").filter((l) => l.startsWith("+")).length;
  if (own_commits) return kept(`${own_commits} commit(s) not on ${def}`, repo, branch);

  git(run, unlockArgv({ repo, wt }));
  const rm = git(run, removeArgv({ repo, wt }));
  if (!ok(rm)) return kept(`git worktree remove refused: ${(rm.err || rm.out).trim()}`, repo, branch);
  let branchDeleted = false;
  if (branch && branch.startsWith(BRANCH_PREFIX)) branchDeleted = ok(git(run, branchDeleteArgv({ repo, branch })));
  rec({ event: "removed", branch, branch_deleted: branchDeleted });
  return { outcome: "removed" };
}

// ---- end of a subagent's life (propagate#563) ----------------------------------------------------------------------

/** The lock reason git holds for `wt`, `""` for a lock with no reason, `null` when unlocked or not listed. */
export function lockReasonOf(run, repo, wt) {
  const r = git(run, ["-C", repo, "worktree", "list", "--porcelain"]);
  if (!ok(r)) return null;
  for (const block of r.out.split(/\n\n+/)) {
    const lines = block.split("\n");
    if (lines[0] !== `worktree ${wt}`) continue;
    const l = lines.find((x) => x === "locked" || x.startsWith("locked "));
    return l === undefined ? null : l.slice("locked".length).trim();
  }
  return null;
}

/** True only for a lock reason `lockReason` wrote for this worktree name: anything else belongs to a human or another tool. */
export const isHookLock = (reason, name) => typeof reason === "string" && reason.startsWith(`active: harness worktree ${name}, session `);

/** The newest `created` record for `name` that no later `removed` record for the same path closes, or null. */
function openCreatedRecord(stateDir, name) {
  let rows = [];
  try {
    rows = readFileSync(path.join(stateDir, "worktrees.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return null;
  }
  let found = null;
  for (const r of rows) {
    if (r.event === "created" && r.name === name) found = r;
    else if (r.event === "removed" && found && r.path === found.path) found = null;
  }
  return found;
}

/**
 * SubagentStop, for the worktree the WorktreeCreate hook made for that subagent. Claude Code keeps such a worktree and never
 * fires WorktreeRemove for it (docs, hooks: WorktreeRemove), so without this the lock `createWorktree` wrote is never released.
 * The subagent is the owner and it has ended, which is the one moment its lock stops being true.
 *
 * Returns `{outcome: "none"|"foreign"|"removed"|"kept"|"gone", reason?}`.
 *  - none: no record says this hook made a worktree for that agent (the common case: most subagents have no worktree).
 *  - foreign: the worktree is locked with a reason this hook did not write, or is not locked at all; it is left exactly as found.
 *  - removed / kept: `removeWorktree`'s decision (clean, no stash, commits landed). A kept one stays LOCKED, with the reason
 *    `createWorktree` wrote ("unlock when merged"), which is the format the cleaner and the daily release judge once it lands.
 */
export function endLaneWorktree({ input, stateDir, run = defaultRun, now = () => new Date() }) {
  const id = input?.agent_id;
  if (typeof id !== "string" || !id) return { outcome: "none" };
  const name = id.startsWith("agent-") ? id : `agent-${id}`;
  const rec = openCreatedRecord(stateDir, name);
  if (!rec || typeof rec.path !== "string") return { outcome: "none" };
  const wt = rec.path;
  if (!existsSync(wt)) return removeWorktree({ input: { worktree_path: wt, session_id: input.session_id }, stateDir, run, now });
  let repo;
  try {
    repo = primaryOf(run, wt);
  } catch (e) {
    recordWorktreeEvent(stateDir, { event: "kept", path: wt, session_id: input.session_id ?? null, reason: `subagent ended: ${e.message}`, unlocked: false }, now);
    return { outcome: "kept", reason: e.message };
  }
  const reason = lockReasonOf(run, repo, wt);
  if (!isHookLock(reason, name)) {
    const why = reason === null ? "not locked" : `locked by another owner: ${reason || "(no reason)"}`;
    recordWorktreeEvent(stateDir, { event: "skipped", path: wt, session_id: input.session_id ?? null, reason: `subagent ended, ${why}` }, now);
    return { outcome: "foreign", reason: why };
  }
  return removeWorktree({ input: { worktree_path: wt, session_id: input.session_id }, stateDir, run, now, unlockOnKeep: false });
}
