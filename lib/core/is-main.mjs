// lib/core/is-main.mjs — "was this module executed directly?", answered the one safe way.
//
// Node's ESM loader resolves symlinks in `import.meta.url` but leaves `process.argv[1]` as
// typed. The plugin is served through a symlinked marketplace directory, so a raw
// `import.meta.url === pathToFileURL(process.argv[1]).href` is FALSE on the served path: the
// script decides it was imported, runs nothing, and exits 0. Every hook that compared raw was
// silently off from the day serving moved to the symlink (#577) — and "exit 0, no output" is
// exactly what a healthy quiet hook looks like, so nothing noticed for four days.
//
// So: resolve BOTH sides. This replaces three hand-rolled copies (gotcha-guard, rule-guard,
// cli.mjs) and every raw comparison; `tests/integration/entry-guards.test.mjs` fails on any
// new entry point that compares without it.

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * True when the module at `moduleUrl` is the script Node was asked to run.
 * Never throws: an unresolvable path falls back to a lexical comparison, and when the
 * file NAMES match but the paths do not, says so on stderr — a mismatch there is the shape
 * of this bug, and silence is what hid it.
 *
 * @param {string} moduleUrl   the caller's `import.meta.url`
 * @param {string} [argv1]     defaults to `process.argv[1]`
 */
export function isMain(moduleUrl, argv1 = process.argv[1]) {
  if (!argv1 || !moduleUrl) return false;
  let self;
  try {
    self = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
  let a;
  let b;
  try {
    a = realpathSync(argv1);
    b = realpathSync(self);
  } catch {
    a = path.resolve(argv1);
    b = self;
  }
  if (a === b) return true;
  if (path.basename(a) === path.basename(b) && process.env.PROPAGATE_ISMAIN_QUIET !== "1") {
    process.stderr.write(`isMain: ${path.basename(b)} matched by name but not by path (${a} vs ${b}); not running main\n`);
  }
  return false;
}
