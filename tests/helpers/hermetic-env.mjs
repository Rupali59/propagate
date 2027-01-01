/**
 * The environment a test hands to anything that reads HOME (#668).
 *
 * Why. Tests scoped PROPAGATE_SEARCH_ROOTS and PROPAGATE_STATE_DIR but not HOME, so a spawned `rollup` or `doctor`
 * scanned the operator's real ~/.claude (gigabytes of transcripts): 20 s a run instead of 1 s, and a result that
 * depended on whose machine it ran on.
 *
 * `hermeticEnv(overrides)` is for spawns. `withHermeticHome(fn)` is for in-process tests: many modules resolve
 * os.homedir() when first imported, so the import must happen inside it.
 *
 * Not set at runner level on purpose: tests/unit/no-identity-names.test.mjs reads the real identity map and
 * tests/helpers/real-workspace.mjs finds the real tree, and both would go blind.
 * tests/helpers/home-recorder.mjs is the runtime check that spawns use this.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Operator overrides that would point a test at the real machine. Deleted; a test that wants one passes it. */
export const OPERATOR_VARS = [
  "PROPAGATE_HUB_ROOT",
  "PROPAGATE_RULES_DIR",
  "PROPAGATE_HUB_STATE",
  "PROPAGATE_IDENTITY_MAP",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_PLUGIN_ROOT",
];

/** So a fixture can commit without a global git config. */
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

let base = null;
let home = null;

/** One temp directory per test process, removed when it exits. Never derived from the real HOME (N46). */
function baseDir() {
  if (!base) {
    base = mkdtempSync(path.join(tmpdir(), "hermetic-"));
    process.on("exit", () => {
      try {
        rmSync(base, { recursive: true, force: true });
      } catch {
        // A detached child may still be writing; the OS temp dir is cleared anyway.
      }
    });
  }
  return base;
}

/** The hermetic HOME: shared by every call in this process, so what one spawn writes the next one reads. */
function hermeticHomeDir() {
  if (!home) home = mkdtempSync(path.join(baseDir(), "home-"));
  return home;
}

/**
 * A spawn env: the current one, with a hermetic HOME, a fresh PROPAGATE_STATE_DIR, a git identity and no operator
 * overrides. NODE_OPTIONS, TESTIMPACT_*, NODE_TEST_CONTEXT, PATH and PROPAGATE_GH_BIN are kept. `overrides` win.
 */
export function hermeticEnv(overrides = {}) {
  const env = { ...process.env };
  for (const k of OPERATOR_VARS) delete env[k];
  return {
    ...env,
    HOME: hermeticHomeDir(),
    PROPAGATE_STATE_DIR: mkdtempSync(path.join(baseDir(), "state-")),
    ...GIT_IDENTITY,
    ...overrides,
  };
}

/** Run `fn` (sync or async) with process.env.HOME pointed at the hermetic HOME, then restore it. */
export async function withHermeticHome(fn) {
  const had = Object.hasOwn(process.env, "HOME");
  const before = process.env.HOME;
  process.env.HOME = hermeticHomeDir();
  try {
    return await fn();
  } finally {
    if (had) process.env.HOME = before;
    else delete process.env.HOME;
  }
}
