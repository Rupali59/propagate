/**
 * core-bare.mjs — doctor's `# Checkout` section: is the repository that hosts the
 * plugin's own checkout flagged `core.bare = true`?
 *
 * THE INCIDENT (#532). Twice on one day, the main checkout's shared `.git/config` got
 * `core.bare = true`. Every worktree shares that file, so every git operation in the
 * checkout then failed with `fatal: this operation must be run in a work tree` — the
 * post-merge pull, `check --staged`, worktree creation — while the plugin files sat
 * untouched on disk. Nothing reported it; the first sign was a failing `git pull`.
 *
 * The read goes through `--git-common-dir`, not the worktree's own `.git` file, because
 * the shared config is the one that was changed and the one every worktree obeys.
 *
 * THREE OUTCOMES, never collapsed (`rule:discernment-checks` §2): healthy, bare (a
 * failure, with the fix command), and could-not-read (`inconclusive`, never a pass).
 * A checkout that is not a git repository at all (an npm install of the published
 * package) has no config to be wrong and is reported as such, not as healthy.
 */
export const SEVERITY = "S2";

import { execFileSync } from "node:child_process";

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/**
 * Read `core.bare` of the repository hosting `repoRoot`.
 * @returns {{state: "ok"|"bare"|"not-a-repo"|"unreadable", gitDir?: string, why?: string}}
 */
export function readCoreBare(repoRoot) {
  let gitDir;
  try {
    gitDir = git(["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  } catch (e) {
    const msg = String(e.stderr || e.message || "");
    if (/not a git repository/i.test(msg)) return { state: "not-a-repo", why: "not inside a git repository" };
    return { state: "unreadable", why: msg.trim().split("\n")[0] || "git rev-parse failed" };
  }
  try {
    // `--git-dir` makes git read the config directly, so it works even when the value
    // being read has already broken every work-tree operation.
    const raw = git(["--git-dir=" + gitDir, "config", "--type=bool", "--get", "core.bare"]);
    return { state: raw === "true" ? "bare" : "ok", gitDir };
  } catch (e) {
    // `config --get` exits 1 when the key is unset: git then treats the repo as non-bare.
    if (e.status === 1 && !String(e.stderr || "").trim()) return { state: "ok", gitDir };
    return { state: "unreadable", gitDir, why: String(e.stderr || e.message).trim().split("\n")[0] };
  }
}

export function checkCoreBare({ reporter, repoRoot }) {
  const r = readCoreBare(repoRoot);
  reporter.header("# Checkout");
  if (r.state === "not-a-repo") {
    reporter.info("core.bare", `not checked: ${r.why}`);
    return r;
  }
  if (r.state === "unreadable") {
    reporter.inconclusive("core.bare", `could not read the shared git config: ${r.why}`);
    return r;
  }
  if (r.state === "bare") {
    reporter.check(
      "core.bare",
      false,
      `core.bare=true in ${r.gitDir}/config. Every worktree shares it, so git operations here fail with "this operation must be run in a work tree".`,
      { kind: "command", target: `git --git-dir=${r.gitDir} config core.bare false` },
    );
    return r;
  }
  reporter.check("core.bare", true, "false (shared git config is a work-tree checkout)");
  return r;
}
