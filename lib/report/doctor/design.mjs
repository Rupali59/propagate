/**
 * design.mjs: doctor's `# Design` section (propagate#528 step 3). REPORT ONLY: every line is a warn or an info, never a verdict,
 * so this section cannot change doctor's exit code.
 *
 *   (a) the impeccable install: EVERY entry for it in `installed_plugins.json` (a user scope and a project scope can differ), and
 *       whether any is below the version its marketplace lists now.
 *   (b) adoption: the repos that render a UI and have no tracked `.impeccable/config.json`. The population comes from the
 *       checkouts cache (refreshed first), one row per repo, and a population under MIN_POPULATION prints "scan blind" instead of
 *       a verdict, because a short list is a walk that went wrong, not a clean tree. Root-only: a monorepo app folder is missed.
 *   (c) `impeccable doctor --json` through the plugin's own launcher, run on the ADOPTED repos only, one process each, within a
 *       total cap of 60 s (the repos left out are named); the count and wall time are printed so a slow section is visible. The
 *       launcher DOWNLOADS its engine as a last resort when no engine is on disk, so doctor first looks for one the way the
 *       launcher does (IMPECCABLE_BIN, the sibling binary, the home binary, the version-pinned cache) and skips the run, saying
 *       so, when there is none: a health check must never trigger a download. An engine reachable only through PATH is not
 *       counted, so that case is skipped rather than risked.
 *
 * Everything outside this file is injected through `io` (existence, reads, git tracking, the launcher run, the clock), so the
 * tests run against a fixture and never the real binary.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { CLAUDE_INSTALLED_PLUGINS, CLAUDE_KNOWN_MARKETPLACES } from "../../core/paths.mjs";
import { shortPath } from "../../core/config.mjs";

export const SEVERITY = "S3";
export const MIN_POPULATION = 5;
const PLUGIN = "impeccable";
const SKIP_SEGMENTS = new Set([".templates", "_archive", "Experiments"]);
const DOCTOR_TIMEOUT_MS = 30000;
export const DOCTOR_TOTAL_CAP_MS = 60000;

/** Numeric dotted-version compare: negative when a < b. Anything that is not dotted digits compares as unknown (null). */
export function compareVersions(a, b) {
  const pa = /^\d+(\.\d+)*$/.test(String(a)) ? String(a).split(".").map(Number) : null;
  const pb = /^\d+(\.\d+)*$/.test(String(b)) ? String(b).split(".").map(Number) : null;
  if (!pa || !pb) return null;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** @returns {Array<{key: string, marketplace: string, scope: string, version: string|null, installPath: string|null}>} every install entry of impeccable */
export function impeccableEntries(installed) {
  const out = [];
  const plugins = installed?.plugins ?? installed ?? {};
  for (const [key, list] of Object.entries(plugins)) {
    if (!key.startsWith(`${PLUGIN}@`) || !Array.isArray(list)) continue;
    for (const e of list) out.push({ key, marketplace: key.slice(PLUGIN.length + 1), scope: String(e?.scope ?? "unknown"), version: e?.version == null ? null : String(e.version), installPath: typeof e?.installPath === "string" ? e.installPath : null });
  }
  return out;
}

/** The version a marketplace lists for impeccable now, or `{error}` saying why not. */
export function marketplaceLatest(known, marketplace, readFile) {
  const entry = known?.[marketplace];
  const dir = typeof entry?.installLocation === "string" ? entry.installLocation : typeof entry?.source?.path === "string" ? entry.source.path : null;
  if (!dir) return { error: `marketplace ${marketplace} is not in known_marketplaces.json` };
  try {
    const listing = JSON.parse(readFile(path.join(dir, ".claude-plugin", "marketplace.json")));
    const p = Array.isArray(listing?.plugins) ? listing.plugins.find((x) => x?.name === PLUGIN) : null;
    if (!p || p.version == null) return { error: `${marketplace}'s listing names no version for ${PLUGIN}` };
    return { version: String(p.version) };
  } catch (e) {
    return { error: `${marketplace}'s listing could not be read (${e?.code ?? e?.message ?? e})` };
  }
}

/** The plugin's native launcher: the user-scope install first, else any install whose launcher exists. */
export function launcherFor(entries, exists) {
  const ordered = [...entries].sort((a, b) => (a.scope === "user" ? -1 : 0) - (b.scope === "user" ? -1 : 0));
  for (const e of ordered) {
    if (!e.installPath) continue;
    const p = path.join(e.installPath, "skills", PLUGIN, "scripts", PLUGIN);
    if (exists(p)) return p;
  }
  return null;
}

/** Is an engine binary on disk where the launcher looks before it would download one? @returns {string|null} the path found */
export function enginePresent(launcher, io, env = process.env) {
  const dir = path.dirname(launcher);
  let version = "";
  try {
    version = io.readFile(path.join(dir, "VERSION")).trim().split(/\s+/)[0] ?? "";
  } catch {
    /* no VERSION file: the pinned-cache candidate is skipped */
  }
  const os = { darwin: "darwin", linux: "linux", win32: "windows" }[io.platform ?? process.platform] ?? "unknown";
  const arch = { arm64: "arm64", x64: "x64" }[io.arch ?? process.arch] ?? "unknown";
  const home = env.HOME || "/nonexistent";
  const candidates = [env.IMPECCABLE_BIN, path.join(dir, "bin", `${os}-${arch}`, "impeccable"), path.join(home, ".impeccable", "bin", "impeccable"), version && path.join(env.IMPECCABLE_HOME || path.join(home, ".impeccable"), "bin", version, "impeccable")];
  return candidates.filter(Boolean).find((c) => io.exists(c)) ?? null;
}

/** Does this repo root render a UI: a DESIGN.md, a next.config.*, or a Flutter pubspec. */
export function rendersUi(root, io) {
  if (io.exists(path.join(root, "DESIGN.md"))) return true;
  if (io.list(root).some((n) => /^next\.config\.[cm]?[jt]s$/.test(n))) return true;
  const pub = path.join(root, "pubspec.yaml");
  if (io.exists(pub)) {
    try {
      return /^\s*flutter:|sdk:\s*flutter/m.test(io.readFile(pub));
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * The rendering repos among the checkouts: archived and template/archive/experiment paths out, one row per repo (the primary
 * checkout over a worktree of it), then those that render a UI.
 * @returns {{population: Array<{root: string, repo: string|null}>, seen: number}}
 */
export function renderingRepos(checkouts, io) {
  const byKey = new Map();
  for (const c of checkouts ?? []) {
    if (!c || typeof c.path !== "string") continue;
    if (c.path.split(path.sep).some((s) => SKIP_SEGMENTS.has(s))) continue;
    if (io.exists(path.join(c.path, "ARCHIVED.md"))) continue;
    const key = c.repo ? `repo:${c.repo.toLowerCase()}` : `path:${c.path}`;
    const have = byKey.get(key);
    if (!have || (!io.isPrimary(have.path) && io.isPrimary(c.path))) byKey.set(key, c);
  }
  const rows = [...byKey.values()].filter((c) => rendersUi(c.path, io)).map((c) => ({ root: c.path, repo: c.repo ?? null }));
  rows.sort((a, b) => a.root.localeCompare(b.root));
  return { population: rows, seen: byKey.size };
}

const realIo = () => ({
  exists: (p) => existsSync(p),
  readFile: (p) => readFileSync(p, "utf8"),
  list: (d) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  },
  isPrimary: (p) => {
    try {
      return statSync(path.join(p, ".git")).isDirectory();
    } catch {
      return false;
    }
  },
  tracked: (root, file) => spawnSync("git", ["-C", root, "ls-files", "--error-unmatch", "--", file], { encoding: "utf8", timeout: 5000, stdio: "ignore" }).status === 0,
  runDoctor: (launcher, root, timeoutMs = DOCTOR_TIMEOUT_MS) => {
    const r = spawnSync(launcher, ["doctor", "--json"], { cwd: root, encoding: "utf8", timeout: timeoutMs });
    return { status: r.status, stdout: r.stdout ?? "", error: r.error ? (r.error.code === "ETIMEDOUT" ? `timed out after ${(timeoutMs / 1000).toFixed(0)} s` : (r.error.code ?? r.error.message)) : null };
  },
  now: () => Date.now(),
});

/** The checkouts, refreshed first (the sessions cache is rebuilt on every read). */
async function liveCheckouts() {
  const { loadContext } = await import("../../sessions/resolve.mjs");
  return loadContext({ refresh: true }).checkouts;
}

export async function checkDesign({ reporter, installed, known, checkouts, io: ioIn } = {}) {
  const io = { ...realIo(), ...(ioIn ?? {}) };
  reporter.header("# Design (impeccable)");

  // (a) the install
  const inst = installed === undefined ? readJson(CLAUDE_INSTALLED_PLUGINS, io) : installed;
  const entries = impeccableEntries(inst);
  if (!entries.length) {
    reporter.info("impeccable install", inst ? "no entry for impeccable in installed_plugins.json" : "installed_plugins.json could not be read, so the install was not checked");
  } else {
    const kn = known === undefined ? readJson(CLAUDE_KNOWN_MARKETPLACES, io) : known;
    const versions = [...new Set(entries.map((e) => e.version ?? "unknown"))];
    const listed = entries.map((e) => `${e.scope} ${e.version ?? "unknown"}`).join(", ");
    let clean = true;
    if (versions.length > 1) {
      clean = false;
      reporter.warn("impeccable scopes differ", `${listed}; the scope a session loads depends on where it starts`);
    }
    for (const mp of [...new Set(entries.map((e) => e.marketplace))]) {
      const latest = marketplaceLatest(kn, mp, io.readFile);
      if (latest.error) {
        clean = false;
        reporter.info("impeccable latest unknown", latest.error);
        continue;
      }
      const stale = [];
      const ahead = [];
      for (const e of entries.filter((x) => x.marketplace === mp)) {
        if (!e.version) {
          clean = false;
          reporter.warn("impeccable version missing", `the ${e.scope} entry records no version, so it cannot be compared with the listing's ${latest.version}`);
          continue;
        }
        const c = compareVersions(e.version, latest.version);
        if (c === null) {
          clean = false;
          reporter.warn("impeccable version unparseable", `the ${e.scope} entry's version "${e.version}" or the listing's "${latest.version}" is not dotted numbers, so they were not compared`);
        } else if (c < 0) stale.push(e);
        else if (c > 0) ahead.push(e);
      }
      if (stale.length) {
        clean = false;
        reporter.warn("impeccable is stale", `${stale.map((e) => `${e.scope} ${e.version}`).join(", ")} below the marketplace's ${latest.version} (claude plugin update ${PLUGIN}@${mp})`);
      }
      if (ahead.length) {
        clean = false;
        reporter.warn("impeccable is ahead of its listing", `${ahead.map((e) => `${e.scope} ${e.version}`).join(", ")} above the listing's ${latest.version}; the listing may be stale or the install is from elsewhere`);
      }
    }
    if (clean) reporter.info("impeccable install", `${entries.length} entr${entries.length === 1 ? "y" : "ies"}, all at ${versions[0]}, equal to the marketplace listing`);
  }

  // (b) adoption
  const cks = checkouts ?? (await liveCheckouts().catch((e) => ({ error: e.message })));
  if (cks?.error) {
    reporter.info("impeccable adoption", `not checked: the checkouts could not be listed (${cks.error})`);
    return;
  }
  const { population } = renderingRepos(cks, io);
  if (population.length < MIN_POPULATION) {
    reporter.warn("impeccable adoption: scan blind", `only ${population.length} rendering repo(s) found (fewer than ${MIN_POPULATION}); the listing has gone blind, it has not found nothing`);
    return;
  }
  const adopted = [];
  const missing = [];
  for (const r of population) {
    const cfg = path.join(r.root, ".impeccable", "config.json");
    if (io.exists(cfg) && io.tracked(r.root, ".impeccable/config.json")) adopted.push(r);
    else missing.push(r);
  }
  if (missing.length) reporter.warn("impeccable not adopted", `${missing.length} of ${population.length} rendering repos have no tracked .impeccable/config.json: ${missing.map((r) => shortPath(r.root)).join(", ")} (root only: a monorepo app folder is not seen)`);
  else reporter.info("impeccable adoption", `all ${population.length} rendering repos track .impeccable/config.json`);

  // (c) impeccable doctor, on the adopted repos only
  if (!adopted.length) return;
  const launcher = launcherFor(entries, io.exists);
  if (!launcher) {
    reporter.warn("impeccable doctor not run", "no launcher found under any install path in installed_plugins.json");
    return;
  }
  if (!enginePresent(launcher, io, io.env ?? process.env)) {
    reporter.warn("impeccable doctor not run", `no engine binary on disk for ${launcher}, and the launcher would download one; run impeccable once yourself, or set IMPECCABLE_BIN`);
    return;
  }
  const t0 = io.now();
  let withFindings = 0;
  let total = 0;
  let ran = 0;
  const skipped = [];
  for (const r of adopted) {
    const left = DOCTOR_TOTAL_CAP_MS - (io.now() - t0);
    if (left <= 0) {
      skipped.push(r);
      continue;
    }
    ran++;
    const res = io.runDoctor(launcher, r.root, Math.min(DOCTOR_TIMEOUT_MS, left));
    if (res.error || res.status !== 0) {
      reporter.warn("impeccable doctor failed", `${shortPath(r.root)}: ${res.error ?? `exit ${res.status}`}`);
      continue;
    }
    let findings;
    try {
      findings = JSON.parse(res.stdout).findings;
      if (!Array.isArray(findings)) throw new Error("no findings list");
    } catch {
      reporter.warn("impeccable doctor unreadable", `${shortPath(r.root)}: its --json output has no findings list`);
      continue;
    }
    total += findings.length;
    if (findings.length) {
      withFindings++;
      reporter.warn("impeccable doctor", `${shortPath(r.root)}: ${findings.length} finding(s): ${findings.slice(0, 5).map((f) => f?.id ?? "?").join(", ")}${findings.length > 5 ? ", ..." : ""}`);
    }
  }
  if (skipped.length) reporter.warn("impeccable doctor skipped", `${skipped.length} repo(s) left out after the ${DOCTOR_TOTAL_CAP_MS / 1000} s total cap: ${skipped.map((r) => shortPath(r.root)).join(", ")}`);
  reporter.info("impeccable doctor", `${ran} of ${adopted.length} adopted repo(s) run, ${withFindings} with findings (${total} in all), ${((io.now() - t0) / 1000).toFixed(1)} s`);
}

function readJson(p, io) {
  try {
    const j = JSON.parse(io.readFile(p));
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}
