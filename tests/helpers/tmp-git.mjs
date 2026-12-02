/**
 * Test helper: refuse to `git init` anywhere that is not provably under the OS temp dir (#532).
 *
 * Why. Twice on 2026-12-01 the main checkout's shared git config got `core.bare = true`. A
 * `git init --bare <path>` whose path is empty, relative or the repo itself re-initialises
 * that repository in place and writes the flag into the config every worktree shares.
 * The path is resolved here (symlinks included, since the temp dir is a symlink on macOS)
 * and the call throws before git is ever run if it does not sit strictly under `tmpdir()`.
 */
import { execFileSync } from "node:child_process";
import { realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Resolve `p` through symlinks, even when it does not exist yet (resolves its nearest existing parent). */
function resolveReal(p) {
  let head = path.resolve(p);
  const tail = [];
  while (!existsSync(head)) {
    const up = path.dirname(head);
    if (up === head) break;
    tail.unshift(path.basename(head));
    head = up;
  }
  return path.join(realpathSync(head), ...tail);
}

/**
 * Throw unless `target` is strictly inside the OS temp dir. Returns the resolved path.
 * @param {string} target
 * @param {string} [tmpRoot] the temp dir; injectable ONLY so a test can prove the refusal against a scratch repo
 *   without aiming a real `git init` at anything that matters.
 */
export function assertUnderTmp(target, tmpRoot = tmpdir()) {
  if (typeof target !== "string" || target.trim() === "") {
    throw new Error(`refusing git init: target is empty (${JSON.stringify(target)})`);
  }
  const real = resolveReal(target);
  const root = realpathSync(tmpRoot);
  const rel = path.relative(root, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`refusing git init: ${real} is not under the temp dir ${root}`);
  }
  return real;
}

/** `git init [--bare] [-b main] <target>`, after proving `target` is under the temp dir. */
export function initUnderTmp(target, { bare = false, branch, tmpRoot } = {}) {
  const real = assertUnderTmp(target, tmpRoot);
  const args = ["init", "-q"];
  if (bare) args.push("--bare");
  if (branch) args.push("-b", branch);
  args.push(real);
  return execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"] });
}
