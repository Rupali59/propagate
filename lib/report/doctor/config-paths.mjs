/**
 * config-paths.mjs — doctor's "config paths exist" check (#485).
 *
 * WHAT IT MEASURES: every path config.yml supplied (`hubRoot`, `searchRoots[n]`,
 * `integrations.*`), after resolution (lib/core/paths.mjs `resolveConfigPath`),
 * is looked up on disk. A path that does not exist is a named warning carrying
 * the key and the resolved path, because a configured-but-missing path degrades
 * silently elsewhere: searchRoots drops it, an integration reads as off.
 *
 * WHAT IT REFUSES TO DO: read "nothing to check" as a pass. Zero keys read is
 * reported as `scanned no config paths` (rule:discernment-checks §2), and a value
 * resolveConfigPath refused (hub-relative, no hubRoot) is a warning naming the
 * key and the fix, not a skip (GOTCHAS G24: null reads as "not configured").
 *
 * Findings warn and never vote: a path on an unmounted drive is the machine's
 * state, not a defect in propagate.
 */
import { existsSync } from "node:fs";

/** Severity: S3, a missing path degrades one feature and is named, never silent. */
export const SEVERITY = "S3";

/**
 * @param {object} o
 * @param {import("./reporter.mjs").Reporter} o.reporter
 * @param {Array<{key:string,value:string,resolved:string}>} [o.read] injectable for tests
 * @param {Array<{key:string,value:string,message:string}>} [o.errors] injectable for tests
 * @param {(p:string)=>boolean} [o.exists] injectable for tests
 */
export async function checkConfigPaths({ reporter, read, errors, exists = existsSync }) {
  if (!read || !errors) {
    const cfg = await import("../../core/config.mjs");
    read ??= cfg.CONFIG_PATHS_READ;
    errors ??= cfg.CONFIG_PATH_ERRORS;
  }
  const label = "config paths exist";
  if (read.length === 0 && errors.length === 0) {
    reporter.info(label, "scanned no config paths (config.yml names none)");
    return;
  }
  let missing = 0;
  for (const e of errors) {
    missing++;
    reporter.warn("config path unresolved", `${e.key}: ${e.message}`);
  }
  for (const r of read) {
    if (!exists(r.resolved)) {
      missing++;
      reporter.warn("config path missing", `${r.key}: ${r.resolved} (written as ${r.value})`);
    }
  }
  if (missing === 0) reporter.check(label, true, `${read.length} present`);
}
