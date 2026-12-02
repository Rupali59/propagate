#!/usr/bin/env node
/**
 * core-bare-guard.mjs — run a command (the test suite) and FAIL if the hosting repository's
 * `core.bare` differs afterwards from what it was before (#532).
 *
 * Usage: node scripts/core-bare-guard.mjs <command> [args...]
 *
 * Why a wrapper and not a test file. `node --test` runs files concurrently and has no
 * ordering, so a "run last" test file cannot be last. A wrapper around the whole run sees
 * the shared config before the first file starts and after the last one ends, whichever
 * file or hook in between touched it. The repository read is the COMMON git dir, because
 * worktrees share that one config file.
 *
 * Exit: the command's own exit code, or 97 when the flag changed (a distinct code so a green
 * suite with a changed flag is never read as an ordinary pass), or 98 when the flag could
 * not be read (could-not-look is not a pass).
 */
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { scrubGitLocationEnv } from "../lib/core/git-location-env.mjs";

export const EXIT_FLIPPED = 97;
export const EXIT_UNREADABLE = 98;

/** Value of core.bare in the shared config of the repo hosting `cwd`: "true", "false", "unset", or null when unreadable. */
export function readCoreBare(cwd) {
  try {
    const gitDir = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
      return execFileSync("git", ["--git-dir=" + gitDir, "config", "--type=bool", "--get", "core.bare"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch (e) {
      return e.status === 1 ? "unset" : null;
    }
  } catch {
    return null;
  }
}

/** Decide the verdict from the two readings. Pure, so it is testable without a repo. */
export function verdict(before, after) {
  if (before === null || after === null) return { code: EXIT_UNREADABLE, msg: `core.bare could not be read (before=${before}, after=${after}); the guard has gone blind, it has not found nothing` };
  if (before === "true") return { code: EXIT_FLIPPED, msg: "core.bare was already true before the run; every git operation in this checkout is broken. Fix: git config core.bare false (#532)." };
  if (before !== after) return { code: EXIT_FLIPPED, msg: `core.bare of the hosting repository changed during the run: ${before} -> ${after}. Something in the suite or a hook wrote the shared git config (#532).` };
  return { code: 0, msg: "" };
}

function main(argv) {
  if (argv.length === 0) {
    process.stderr.write("usage: core-bare-guard.mjs <command> [args...]\n");
    return 2;
  }
  const cwd = process.cwd();
  const before = readCoreBare(cwd);
  const r = spawnSync(argv[0], argv.slice(1), { stdio: "inherit", env: scrubGitLocationEnv() });
  const after = readCoreBare(cwd);
  const v = verdict(before, after);
  if (v.code !== 0) {
    process.stderr.write(`\ncore-bare-guard: ${v.msg}\n`);
    return v.code;
  }
  return r.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}
