/**
 * git-location-env.mjs — drop the variables that tell git WHICH repository to act on (#532).
 *
 * A git hook runs with GIT_DIR (and GIT_INDEX_FILE, GIT_PREFIX, ...) pointing at the repository
 * being committed to. A test run started from `.githooks/pre-commit` inherits them, so a
 * fixture's `git init .` does not create the fixture repo: it re-initialises the HOSTING
 * repository, writing `core.bare = true` into the config every worktree shares. Measured: the
 * pre-commit hook run from a worktree flipped the flag; `tests/unit/blind-readers.test.mjs`
 * was the file that did it (`git init -q .` under an inherited GIT_DIR).
 *
 * Anything that launches tests or fixtures from a hook-reachable path passes its env through here.
 */
export const GIT_LOCATION_VARS = Object.freeze([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES",
]);

/** A copy of `env` without the repository-location variables. */
export function scrubGitLocationEnv(env = process.env) {
  const out = { ...env };
  for (const k of GIT_LOCATION_VARS) delete out[k];
  return out;
}
