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
import { existsSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUNDLE_SET, resolveStateDir } from "../../machine/bundle.mjs";

/**
 * An absolute path under another account's home (`/Users/<x>/...`, `/home/<x>/...`) that is not
 * this machine's home: the shape a config.yml copied from a first machine carries. Pure string test.
 */
export function foreignHome(value, home = os.homedir()) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return null;
  const m = /^\/(?:Users|home)\/([^/]+)(?:\/|$)/.exec(value);
  if (!m) return null;
  const own = home.replace(/\/+$/, "");
  if (value === own || value.startsWith(own + "/")) return null;
  return m[1];
}

/** Severity: S3, a missing path degrades one feature and is named, never silent. */
export const SEVERITY = "S3";

/**
 * @param {object} o
 * @param {import("./reporter.mjs").Reporter} o.reporter
 * @param {Array<{key:string,value:string,resolved:string}>} [o.read] injectable for tests
 * @param {Array<{key:string,value:string,message:string}>} [o.errors] injectable for tests
 * @param {(p:string)=>boolean} [o.exists] injectable for tests
 */
export async function checkConfigPaths({ reporter, read, errors, exists = existsSync, home = os.homedir() }) {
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
  // Written as an absolute path under a different home: it will only ever resolve on the machine that wrote it.
  let foreign = 0;
  for (const r of read) {
    const who = foreignHome(r.value, home);
    if (who) {
      foreign++;
      reporter.warn("config path under another home", `${r.key}: ${r.value} (home "${who}" is not this machine's; write it hub-relative or with ~)`);
    }
  }
  if (missing === 0 && foreign === 0) reporter.check(label, true, `${read.length} present`);
}

/**
 * Every durable record the workspace expects (the SAME BUNDLE_SET `machine export` carries), looked
 * up in the state dir. Each is reported as present or as absent with the path looked at; a state dir
 * that does not exist is "not checked", a different fact from "every record absent" (§2). The one
 * absence that matters on a joining machine, events/, is a warning naming the fix.
 *
 * @param {object} o
 * @param {import("./reporter.mjs").Reporter} o.reporter
 * @param {string} [o.stateDir]
 * @param {ReadonlyArray<{path:string,kind:string}>} [o.set] injectable for tests
 */
export async function checkDurableRecords({ reporter, stateDir = resolveStateDir(), set = BUNDLE_SET }) {
  const label = "durable records";
  if (set.length === 0) {
    reporter.warn("durable records", "not checked: the bundle set is empty, so this scan is blind");
    return;
  }
  if (!existsSync(stateDir)) {
    reporter.warn("durable records", `not checked: state dir ${stateDir} does not exist`);
    return;
  }
  const present = [];
  const absent = [];
  for (const m of set) {
    const abs = path.join(stateDir, m.path);
    let ok = false;
    try {
      const st = lstatSync(abs);
      ok = m.kind === "dir" ? st.isDirectory() : st.isFile();
    } catch { /* absent */ }
    (ok ? present : absent).push(m.path);
  }
  if (absent.length === 0) {
    reporter.check(label, true, `${present.length} of ${set.length} present`);
    return;
  }
  reporter.info(label, `${present.length} of ${set.length} present; absent (nothing on disk under ${stateDir}): ${absent.join(", ")}`);
  if (absent.includes("events")) {
    reporter.warn("durable records: events absent", `no events/ in ${stateDir}: on a joining machine run \`propagate machine import <export> --apply\` BEFORE any bootstrap (bootstrap cannot rebuild judgements)`);
  }
}
