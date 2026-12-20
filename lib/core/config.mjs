/**
 * Skill config + paths. Single place to know where things live.
 *
 * V2: workspaces auto-discovered from .propagates.yml markers under
 * SEARCH_ROOTS (instead of hardcoded). Backwards-compatible: callers
 * still import { WORKSPACES } and get the same array shape.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, statSync, mkdirSync, readFileSync } from "node:fs";

import { parse as parseYaml } from "yaml";

import { discoverWorkspacesSync } from "./discovery.mjs";
import { HOME, CLAUDE_RULES, CLAUDE_SKILLS, expandHome, resolveConfigPath, stateDir, STATE_DIR_DEFAULT } from "./paths.mjs";

// Re-exported so existing consumers of config.mjs that reach for the pure
// registry through it (rather than importing lib/core/paths.mjs directly)
// keep working. Per the plan: config.mjs imports paths.mjs and re-exports;
// no consumer of config.mjs changes shape as a result.
export { PATHS, PATHS_DIAGNOSTIC, requirePath } from "./paths.mjs";

/**
 * Install-time configuration: `$PROPAGATE_STATE_DIR/config.yml`, else
 * `~/.propagate/config.yml`.
 *
 * Precedence is **env > file > built-in default**, in that order and no other.
 * Every machine already running this skill has no config.yml and some have the
 * env vars exported, so any other ordering silently changes behaviour that
 * already works — a config layer that moves defaults is a migration, not a feature.
 *
 * MUST NOT THROW. STATE.md's known hazards: "A throw at config.mjs module load
 * bricks watcher, CLI and UI simultaneously." A config file is hand-written, so
 * a malformed one is a typo — it degrades to defaults and SAYS SO on stderr.
 * Degrading silently would be the other half of the bug: the tool would run with
 * defaults while the operator believed their file was in force.
 *
 * Deliberately NOT the plugin directory: a marketplace update destroys that
 * (N13/N14), and configuration must outlive an update.
 */
const CONFIG_ROOT = process.env.PROPAGATE_STATE_DIR || STATE_DIR_DEFAULT;
export const CONFIG_PATH = path.join(CONFIG_ROOT, "config.yml");

/**
 * The full set of top-level `config.yml` keys anything in this file reads.
 * `CONFIG` below only checked "is this a plain object" (rule:discernment-checks
 * §1 territory: a check that cannot fail is worse than no check) — no schema
 * validated the keys inside it, so `huRoot:` (a typo of `hubRoot:`) was accepted
 * and silently ignored. A registry whose whole promise is "keeps adding things"
 * cannot have adding-a-thing fail silently, so an unrecognised key now warns on
 * stderr naming itself and the recognised set — never throws, per this module's
 * degrade-not-throw contract.
 */
const RECOGNIZED_CONFIG_KEYS = new Set([
  "hubRoot",
  "searchRoots",
  "scheduler",
  "deliveryMaxCommits",
  "deliveryMaxDays",
  "integrations",
  "maxDepth",
  "rulesDir",
  "tasks",
  "hooks",
  // propagate#463: lane-start guards. `lanes.disk.warnGiB`, `lanes.disk.refuseGiB`, `lanes.maxHeavy` (lib/lanes/guards.mjs).
  "lanes",
  // propagate#339: `dayCloseAuto: false` turns off the SessionStart day-close catch-up. hooks/session-guide.mjs reads
  // it by regex (it must not import this file), so this entry is what keeps the key from warning as unrecognised.
  "dayCloseAuto",
  // #486: the operator's own marketplace name, kept out of this PUBLIC repo. Read through lib/core/marketplace.mjs.
  "marketplace",
  // #485: `sideEffects: false` makes this machine read-only for everything that reaches outside it (notifications,
  // GitHub writes, release publishing). Absent means true. Read through sideEffectsEnabled().
  "sideEffects",
  // #574: `taskNudge: true` turns on agent-nudge's third job (a line asking the session to update its task list when a
  // commit or merge lands). Opt-in: absent or anything but the boolean true is off.
  "taskNudge",
]);

export const CONFIG = (() => {
  try {
    if (!existsSync(CONFIG_PATH)) return {};
    const parsed = parseYaml(readFileSync(CONFIG_PATH, "utf8"));
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      console.error(`propagate: ${CONFIG_PATH} is not a mapping — ignoring it, using defaults`);
      return {};
    }
    const unknown = Object.keys(parsed).filter((k) => !RECOGNIZED_CONFIG_KEYS.has(k));
    if (unknown.length) {
      console.error(
        `propagate: ${CONFIG_PATH} has unrecognised key(s): ${unknown.join(", ")} — ignored. ` +
          `Recognised: ${[...RECOGNIZED_CONFIG_KEYS].sort().join(", ")}`,
      );
    }
    return parsed;
  } catch (err) {
    console.error(
      `propagate: could not read ${CONFIG_PATH} (${err?.message ?? err}) — ignoring it, using defaults`,
    );
    return {};
  }
})();

/**
 * Whether this machine owns outward side effects (#485 decision 3). `sideEffects: false` in config.yml turns every
 * guarded call site off; absent, or any value other than the boolean false, is on, so an existing install is unchanged.
 * `config` is a parameter so a test can state the setting without touching the file.
 */
export function sideEffectsEnabled(config = CONFIG) {
  return config?.sideEffects !== false;
}

/** The one line printed when a guarded call site is skipped. `what` names the effect. */
export function sideEffectsSkipLine(what) {
  return `propagate: ${what} skipped: this machine is not the side-effects owner (config sideEffects: false)`;
}

/**
 * Where this skill actually lives, derived from this file's own location.
 *
 * Was hardcoded to ~/.claude/skills/propagate, which meant the skill could not
 * find itself anywhere else -- installed as a marketplace plugin, cloned for
 * development, or run from a worktree, every path built from it pointed at a
 * directory that did not exist. `import.meta.url` is the only self-location
 * that survives being moved.
 */
export const SKILL_DIR = (() => {
  // WALK UP TO A MARKER, do not count "..".
  //
  // This was `path.resolve(import.meta.url, "..", "..")` — correct while this file was
  // lib/config.mjs, and wrong by exactly one level the moment it became
  // lib/core/config.mjs (2026-08-20). Seventeen tests went red with
  // `ENOENT .../lib/cross-allow.yml`: every path built on SKILL_DIR silently gained a
  // `lib/` segment. A hardcoded depth encodes this file's position in the tree, which
  // is the one thing a reorganisation changes.
  //
  // Walking to `package.json` self-heals under any future regrouping. The counted form
  // remains as the fallback because config.mjs MUST NOT THROW at module load
  // (STATE.md known hazards: a throw here bricks watcher, CLI and UI at once), and a
  // missing marker is a broken install, not a reason to take the process down.
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(dir, "package.json")) && existsSync(path.join(dir, "SKILL.md"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return path.resolve(fileURLToPath(import.meta.url), "..", "..");
})();

/**
 * THE HUB ROOT — one declared fact, everything hub-relative derived from it.
 *
 * WHY THIS EXISTS. The hub was restated FOUR times in this file: `searchRoots`,
 * `marketplaceDir`, `portsFile` and the rules symlink, each independently
 * overridable and each defaulting to one author's `~/Documents/GitHub`.
 * `portsFile` was fixed TWICE on 2026-08-23 — once when the registry moved into
 * `execution/`, again when `execution/` moved under `scripts/`. One fact restated
 * four times means a reorganisation has to find all four, and the ones you miss
 * fail SILENTLY: `pick()` returns null, and null reads as "not configured"
 * rather than "configured wrong".
 *
 * NULL WHEN UNDECLARED, NEVER A GUESS. The old built-in default handed a fresh
 * machine `~/Documents/GitHub` — plausible, wrong, and silent: discovery found
 * zero workspaces and everything reported healthy. That is the exact failure
 * this tool exists to catch, and it was living in its own config.
 *
 * NEVER THROWS. STATE.md's known hazards: "A throw at config.mjs module load
 * bricks watcher, CLI and UI simultaneously." Unconfigured is a VALUE the
 * readers inspect (rule:discernment-checks §2), which is why the companion
 * diagnostic below names the fix and not merely the problem.
 */
const _hub = (() => {
  const fromEnv = process.env.PROPAGATE_HUB_ROOT;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return { root: expandHome(fromEnv.trim()), source: "PROPAGATE_HUB_ROOT" };
  }
  const fromFile = typeof CONFIG.hubRoot === "string" && CONFIG.hubRoot.trim() ? CONFIG.hubRoot.trim() : null;
  if (fromFile) return { root: expandHome(fromFile), source: `${CONFIG_PATH} hubRoot` };

  // MIGRATION PATH, and the distinction is the whole point. Every install that
  // predates `hubRoot` has an explicit `searchRoots:` and no hub, so a strict
  // null would silently drop marketplaceDir and portsFile to null on all of
  // them — measured on this machine: both resolved before, both null after.
  // Null reads as "not configured" rather than "configured wrong", which is the
  // exact failure the sentinel exists to prevent, arriving by a different door.
  //
  // Inferring from ONE explicitly declared root is not the guess this design
  // rejects: the operator WROTE that path. The rejected guess was a built-in
  // default nobody declared. Two or more roots stay null, because "which of
  // these is the hub" has no answer that is not a guess.
  const declared = Array.isArray(CONFIG.searchRoots) ? CONFIG.searchRoots.filter((r) => typeof r === "string" && r.trim()) : [];
  if (declared.length === 1 && path.isAbsolute(expandHome(declared[0].trim()))) {
    return { root: expandHome(declared[0].trim()), source: `${CONFIG_PATH} searchRoots (inferred — declare hubRoot to be explicit)` };
  }
  return { root: null, source: null };
})();

export const HUB_ROOT = _hub.root;

/**
 * Every path read from config.yml, and every one that could not be resolved
 * (#485). `resolveConfigPath` throws on a hub-relative value with no hubRoot,
 * but a throw at module load bricks the CLI, so each call site goes through
 * `fromConfig`, which records the failure here and yields null. Doctor's
 * "config paths exist" check reads both lists, so a refused value is reported
 * by key, never silently read as "not configured" (GOTCHAS G24).
 */
export const CONFIG_PATHS_READ = [];
export const CONFIG_PATH_ERRORS = [];
function fromConfig(key, value) {
  try {
    const resolved = resolveConfigPath(value, HUB_ROOT);
    CONFIG_PATHS_READ.push({ key, value, resolved });
    return resolved;
  } catch (err) {
    CONFIG_PATH_ERRORS.push({ key, value, message: err.message });
    return null;
  }
}
if (_hub.root && _hub.source?.endsWith(" hubRoot")) {
  CONFIG_PATHS_READ.push({ key: "hubRoot", value: CONFIG.hubRoot, resolved: _hub.root });
}

/**
 * Why HUB_ROOT is what it is. `null` root carries the fix, not just the fact —
 * a diagnostic that says "not configured" without saying what to run is a dead
 * end on a fresh machine.
 */
export const HUB_ROOT_DIAGNOSTIC = _hub.root
  ? `hub root ${_hub.root} (from ${_hub.source})${existsSync(_hub.root) ? "" : " — DECLARED BUT MISSING ON DISK"}`
  : `hub root is not configured — tried PROPAGATE_HUB_ROOT and ${CONFIG_PATH} hubRoot. ` +
    `Fix: propagate setup --hub <path>`;

/**
 * The plan-goal Surface gate's switch (#297, glance design §6): `hooks.planSurfaceGate` in config.yml, overridden by
 * PROPAGATE_PLAN_SURFACE_GATE. `on|true|yes|1` and `off|false|no|0` (any case, or a YAML boolean).
 *
 * DEFAULT, when neither is set: ON only in the owner's tree, OFF elsewhere. propagate is public, and without this a
 * fresh install would have every plan denied from the enforcement date for a convention it never adopted. "The
 * owner's tree" is the same fact plan-goal's goal check already depends on: a declared hub (HUB_ROOT, the root
 * SEARCH_ROOTS and so GOALS.md discovery derive from), or an approvals log the hook has written before
 * (`<stateDir>/plans/approvals.jsonl`). Unreadable or unknown values fall back to that default, never throw.
 * @returns {{on: boolean, source: string}}
 */
export function planSurfaceGate({ env = process.env, config = CONFIG, hubRoot = HUB_ROOT, approvalsPath } = {}) {
  const parse = (v) => {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    if (typeof v !== "string") return null;
    const t = v.trim().toLowerCase();
    if (["on", "true", "yes", "1"].includes(t)) return true;
    if (["off", "false", "no", "0"].includes(t)) return false;
    return null;
  };
  const fromEnv = parse(env.PROPAGATE_PLAN_SURFACE_GATE);
  if (fromEnv !== null) return { on: fromEnv, source: "PROPAGATE_PLAN_SURFACE_GATE" };
  const fromFile = parse(config?.hooks?.planSurfaceGate);
  if (fromFile !== null) return { on: fromFile, source: `${CONFIG_PATH} hooks.planSurfaceGate` };
  if (hubRoot) return { on: true, source: "default: hub declared" };
  const appr = approvalsPath ?? path.join(env.PROPAGATE_STATE_DIR ? path.resolve(env.PROPAGATE_STATE_DIR) : STATE_DIR_DEFAULT, "plans", "approvals.jsonl");
  if (existsSync(appr)) return { on: true, source: "default: approvals log present" };
  return { on: false, source: "default: no hub and no approvals log (outside the owner's tree)" };
}

/** A path under the declared hub, or null when no hub is declared. */
function underHub(...segments) {
  return HUB_ROOT ? path.join(HUB_ROOT, ...segments) : null;
}

/**
 * Roots under which workspace discovery walks looking for `.propagates.yml`
 * markers. Each root is walked to a configurable max depth (see discovery.mjs).
 *
 * `~/Documents/GitHub` is this author's layout, not a law. Override with
 * PROPAGATE_SEARCH_ROOTS (colon-separated, like PATH) on any machine that keeps
 * code elsewhere -- without it, discovery on another machine silently finds
 * zero workspaces and the watcher reports healthy forever, which is precisely
 * the "abandoned automation reports itself healthy" failure this skill exists
 * to catch.
 *
 * Nonexistent roots are dropped rather than carried, so a stale entry in the
 * env var cannot make every later walk fail.
 */
const _roots = (() => {
  // Precedence: env > config.yml > built-in default. See CONFIG above for why
  // this order is the only safe one.
  const raw = process.env.PROPAGATE_SEARCH_ROOTS;
  const fromFile = Array.isArray(CONFIG.searchRoots)
    ? CONFIG.searchRoots
        .map((v, n) => (typeof v === "string" && v.trim() ? fromConfig(`searchRoots[${n}]`, v) : null))
        .filter((v) => typeof v === "string" && v.length)
    : [];
  const configured = Boolean(raw) || fromFile.length > 0;
  const candidates = raw
    ? raw.split(":").map((s) => s.trim()).filter(Boolean).map(expandHome)
    : fromFile.length
      ? fromFile
      : HUB_ROOT
        ? [HUB_ROOT]
        : []; // no hub declared -> no roots. HUB_ROOT_DIAGNOSTIC says why.
  const usable = candidates.filter((p) => existsSync(p));
  return { roots: usable.length ? usable : candidates, candidates, usable, configured };
})();

export const SEARCH_ROOTS = _roots.roots;

/**
 * WHY the configured roots yielded nothing — the distinction the message above
 * did not make, and the reason a fresh machine was unactionable.
 *
 * "Zero workspaces" has two causes with two different fixes, and until
 * 2026-08-19 both printed the identical line:
 *   roots-missing — the configured path does not exist. A CONFIG error; fix by
 *                   setting PROPAGATE_SEARCH_ROOTS (or running `init`).
 *   no-markers    — the path exists and contains no `.propagates.yml` flagged
 *                   `workspace: true`. An ONBOARDING step; fix by adding a marker.
 * Telling someone to add a marker to a directory that does not exist is worse
 * than saying nothing, which is why this is a distinction and not a nicety.
 *
 * `unconfigured` is called out separately because the default is this author's
 * layout (~/Documents/GitHub), not a law — on any other machine its absence is
 * expected, not a fault, and the message should say so.
 *
 * Computed here rather than at each call site so `status`, `doctor` and the
 * metrics layer cannot drift into describing the same state three ways. Pure
 * string derivation over already-collected data: adds no I/O and cannot throw,
 * which STATE.md's "discovery must never throw" invariant requires.
 * @type {"ok"|"roots-missing"|"no-markers"|"unconfigured"}
 */
const _rootsDiagnostic =
  _roots.usable.length === 0 ? (_roots.configured ? "roots-missing" : "unconfigured") : "ok";

/**
 * How scheduled work runs, if at all: `launchd` | `systemd` | `none`.
 *
 * The default follows the PLATFORM, because declaring launchd on a machine that has no
 * launchd is a declaration that can never come true — and a component that can never run
 * must not read as a component that is merely down.
 *
 * `none` is first-class, not degraded. The v1 watcher is retired, `reconcile` derives
 * drift from content in ~1.2s, and `rule:delegation-criteria` §2 prefers derive-on-demand.
 * A machine with no scheduler loses proactive notification and nothing else.
 *
 * `systemd` is declarable but unimplemented on purpose: naming it makes the gap visible in
 * `doctor` instead of leaving Linux users to infer it from a launchctl error.
 *
 * Unknown values fall back to `none` rather than throwing — a typo in a hand-written config
 * must not brick every entry point (STATE.md known hazards).
 * @type {"launchd"|"systemd"|"none"}
 */
export const SCHEDULERS = Object.freeze(["launchd", "systemd", "none"]);
export const SCHEDULER = (() => {
  const raw = process.env.PROPAGATE_SCHEDULER ?? CONFIG.scheduler;
  if (typeof raw === "string" && SCHEDULERS.includes(raw.trim())) return raw.trim();
  if (typeof raw === "string" && raw.trim()) {
    console.error(
      `propagate: unknown scheduler ${JSON.stringify(raw)} in ${CONFIG_PATH} — using "none". ` +
        `Valid: ${SCHEDULERS.join(", ")}`,
    );
    return "none";
  }
  return process.platform === "darwin" ? "launchd" : "none";
})();

/** True when launchd is both selected and actually available. */
export const LAUNCHD_ACTIVE = SCHEDULER === "launchd" && process.platform === "darwin";

/**
 * Bounds for doctor's `# Delivery` gate (`lib/report/doctor/delivery.mjs`):
 * how many shipped-path commits, or how many days, the served plugin may lag
 * behind source before doctor FAILS rather than warns.
 *
 * EXPLICIT BUILT-IN DEFAULTS, ON PURPOSE (G24). A config key read with no
 * built-in fallback resolves to `undefined`/`null` the moment nobody has
 * written a `config.yml`, which on every machine but the author's is every
 * machine — and `null` is not "no limit", it is a value that fails every
 * numeric comparison silently, which is the delivery gate simply never firing
 * while doctor reports the section as if it had run. Same shape as G24's
 * canonical incident: a sentinel arriving by the door of "nobody configured
 * this" rather than "this was configured wrong".
 *
 * Values are the ones the plan's decision ledger (D5) derived from the two
 * recorded incidents: 2026-09-16 was four undelivered PRs; 2026-09-24 was 48
 * commits over 7 days. Both trip either bound; a developer in the normal
 * window between a VERSION bump and running `plugin update` trips neither.
 */
export const DELIVERY_MAX_COMMITS = (() => {
  const raw = process.env.PROPAGATE_DELIVERY_MAX_COMMITS ?? CONFIG.deliveryMaxCommits;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 10;
})();

export const DELIVERY_MAX_DAYS = (() => {
  const raw = process.env.PROPAGATE_DELIVERY_MAX_DAYS ?? CONFIG.deliveryMaxDays;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 7;
})();

/**
 * One entry per renamed key whose OLD name actually supplied a value, so doctor can say exactly
 * what to rename (#322): `{ key, via: "config" | "env", name, replacement }`, e.g.
 * `{ key: "standardsFile", via: "env", name: "PROPAGATE_STANDARDS_FILE", replacement: "PROPAGATE_KB_STANDARDS_FILE" }`.
 * Filled by `pickRenamed` while INTEGRATIONS is built. Empty means every value came from a new
 * name or a default; it never means "not checked".
 */
export const LEGACY_CONFIG_USED = [];

/**
 * Optional integrations with things outside this skill.
 *
 * Every one of these was a hardcoded path to something only this author has —
 * a private marketplace repo, a ports registry, a Homebrew binary. Absent is the
 * normal case on any other machine, so absent must mean "skip this feature",
 * never "error". The codebase already had the right template for that in
 * `auditSkill`'s `{ran:false}` result; these follow it.
 *
 * Env var per integration so a machine can override without a config file at all.
 */
export const INTEGRATIONS = (() => {
  const i = (CONFIG.integrations && typeof CONFIG.integrations === "object") ? CONFIG.integrations : {};
  //
  // `legacy` is a COMPATIBILITY SHIM, not a default. It is the path this value was
  // hardcoded to before 2026-08-19, and it is used only when nothing is configured
  // AND it actually exists on disk — so the machine that has always worked keeps
  // working, and every other machine gets null (feature skips) instead of a
  // confident path into a directory that was never there.
  //
  // Remove each `legacy` once `init` has written the value into config.yml. Until
  // then, deleting them would be a silent regression for the author, and keeping
  // them unconditional would be the portability bug this phase exists to fix.
  const pick = (envName, key, legacy = null) => {
    const fromEnv = process.env[envName];
    if (fromEnv !== undefined) {
      if (typeof fromEnv === "string" && fromEnv.length) return expandHome(fromEnv);
    } else if (typeof i[key] === "string" && i[key].length) {
      return fromConfig(`integrations.${key}`, i[key]);
    }
    return legacy && existsSync(legacy) ? legacy : null;
  };
  // A renamed key: the new env/key, then the old env/key, then the new default path if it
  // exists, then the old default path if it exists, else null. The old NAME is recorded in
  // LEGACY_CONFIG_USED only when it supplied the value; an old default path is not a config key.
  // A key with no old name passes oldEnv = oldKey = null.
  const pickRenamed = (newEnv, newKey, oldEnv, oldKey, defaults = []) => {
    const usable = (v) => typeof v === "string" && v.length;
    const freshEnv = process.env[newEnv];
    if (usable(freshEnv)) return expandHome(freshEnv);
    if (freshEnv === undefined && usable(i[newKey])) return fromConfig(`integrations.${newKey}`, i[newKey]);
    if (oldKey) {
      const fromEnv = process.env[oldEnv];
      const old = fromEnv ?? i[oldKey];
      if (usable(old)) {
        const resolvedOld = fromEnv !== undefined ? expandHome(old) : fromConfig(`integrations.${oldKey}`, old);
        LEGACY_CONFIG_USED.push(
          fromEnv !== undefined
            ? { key: oldKey, via: "env", name: oldEnv, replacement: newEnv }
            : { key: oldKey, via: "config", name: oldKey, replacement: newKey },
        );
        return resolvedOld;
      }
    }
    for (const d of defaults) if (d && existsSync(d)) return d;
    return null;
  };
  const kbStandardsFile = pickRenamed(
    "PROPAGATE_KB_STANDARDS_FILE",
    "kbStandardsFile",
    "PROPAGATE_STANDARDS_FILE",
    "standardsFile",
    [underHub("scripts", "execution", "kb-standards.yml"), underHub("scripts", "execution", "standards.yml")],
  );
  const kbStandardsDir = pickRenamed(
    "PROPAGATE_KB_STANDARDS_DIR",
    "kbStandardsDir",
    "PROPAGATE_STANDARDS_DIR",
    "standardsDir",
    [underHub("kb", "standards"), underHub("standards")],
  );
  return {
    marketplaceDir: pick(
      "PROPAGATE_MARKETPLACE_DIR",
      "marketplaceDir",
      underHub("skills-marketplace"),
    ),
    // `execution/ports.yml`, not the repo root. The registry moved into
    // `execution/` and this default was left behind, so `pick()` found nothing at
    // the legacy path and resolved to null — which reads as "no ports integration
    // configured" rather than "the default is stale". The failure was quiet in
    // exactly the way a wrong default always is: nothing errored, the ports check
    // simply stopped running and the null leaked into STANDALONE_SEEDS.
    portsFile: pick(
      "PROPAGATE_PORTS_FILE",
      "portsFile",
      underHub("scripts", "execution", "ports.yml"),
    ),
    // Siblings of portsFile, and resolved the same way for the same reason: all
    // three registries live in `scripts/execution/` and key on
    // `<Workspace>/<unit-path>` — the identity `propagate manifest` joins on.
    // A null here must read as "not configured" at the point of use, never as a
    // unit that happens to have no Doppler binding (G24: the sentinel failure
    // arriving by the opposite door).
    deployFile: pick(
      "PROPAGATE_DEPLOY_FILE",
      "deployFile",
      underHub("scripts", "execution", "deploy.yml"),
    ),
    mongoFile: pick(
      "PROPAGATE_MONGO_FILE",
      "mongoFile",
      underHub("scripts", "execution", "mongo.yml"),
    ),
    // access.yml: which robot reaches which GA4 property, keyed `<Workspace>/<repo>` under
    // `properties:`. Same directory and resolution as its siblings.
    accessFile: pick(
      "PROPAGATE_ACCESS_FILE",
      "accessFile",
      underHub("scripts", "execution", "access.yml"),
    ),
    // services.yml: how each external service is run (accounts, limits, detect rules, hazards), and
    // the folder of per-service pages it points at. Same directory and resolution as the registries
    // above. A null reads as "services not configured" -> `propagate services` says could-not-run
    // with the reason, never "zero services" (rule:discernment-checks §6).
    servicesFile: pick(
      "PROPAGATE_SERVICES_FILE",
      "servicesFile",
      underHub("scripts", "execution", "services.yml"),
    ),
    servicesDir: pick(
      "PROPAGATE_SERVICES_DIR",
      "servicesDir",
      underHub("rules", "conventions", "services"),
    ),
    // kb-standards.yml: the registry of standards (id, kind, page, authority, detect, probe) and the
    // folder of per-standard pages it points at; kb-references.yml is its sibling for references.
    // A null reads as "knowledge base not configured", never "zero standards"
    // (rule:discernment-checks §6). `standardsFile`/`standardsDir` below are aliases of the same
    // values for one release, so callers can move to the kb names gradually.
    kbStandardsFile,
    kbStandardsDir,
    kbReferencesFile: pickRenamed(
      "PROPAGATE_KB_REFERENCES_FILE",
      "kbReferencesFile",
      null,
      null,
      // The old default second: an unmoved hub may already hold references.yml, and reporting it
      // "not configured" would be a false absence (precedence step 4).
      [underHub("scripts", "execution", "kb-references.yml"), underHub("scripts", "execution", "references.yml")],
    ),
    // The folder of evaluator's registers, read by `kb search` (#323). No default: the registers have no fixed home,
    // and null reads as "no registers configured", which `kb search` skips and says nothing false about.
    registersDir: pick("PROPAGATE_REGISTERS_DIR", "registersDir", null),
    // kb review (#325): the folder of review directories, and the hub's source-tier table. No defaults here:
    // lib/kb/review/paths.mjs derives the reviews dir from kbStandardsDir when this is unset.
    kbReviewsDir: pick("PROPAGATE_KB_REVIEWS_DIR", "kbReviewsDir", null),
    // The tier table defaults to the hub's scripts/execution/kb-tiers.yml when it exists, as kb-references.yml does.
    // Without that default `kb review check` could not run on a configured hub (ISSUE-002, /qa 2026-11-23).
    kbTiersFile: pickRenamed("PROPAGATE_KB_TIERS_FILE", "kbTiersFile", null, null, [underHub("scripts", "execution", "kb-tiers.yml")]),
    // The polite-pool contact address for `kb discover` (#356). No default and never guessed: null reads as "none set".
    kbContact: pick("PROPAGATE_KB_CONTACT", "kbContact", null),
    standardsFile: kbStandardsFile,
    standardsDir: kbStandardsDir,
    // The instruction-budget exceptions list (plan budget-2). Same directory, same
    // resolution; absent means doctor SKIPS the budget gate as info (a fresh machine
    // has no such list, and no instruction load of this author's to judge).
    instructionBudgetFile: pick(
      "PROPAGATE_INSTRUCTION_BUDGET_FILE",
      "instructionBudgetFile",
      underHub("scripts", "execution", "instruction-budget.yml"),
    ),
    // Deliberately-accepted doctor reds (Discovery integrity). Beside instruction-budget.yml; absent
    // means doctor says so (a failure only if something failed that needed an exception).
    healthExceptionsFile: pick(
      "PROPAGATE_HEALTH_EXCEPTIONS_FILE",
      "healthExceptionsFile",
      underHub("scripts", "execution", "health-exceptions.yml"),
    ),
    telegramDir: pick("PROPAGATE_TELEGRAM_DIR", "telegramDir", path.join(CLAUDE_SKILLS, "telegram")),
    notifier: pick("PROPAGATE_NOTIFIER", "notifier"),
    // The usage widget checkout whose src/collect/{daily-cap,day-used}.mjs give the daily cap (`day open`,
    // `day close`, `sprint plan`). No default: it is a separate private repo, so a machine without it
    // reads as "not configured" and those commands exit 2 naming this key.
    usageWidgetDir: pick("PROPAGATE_USAGE_WIDGET_DIR", "usageWidgetDir"),
    // The cleaner checkout whose scripts/worktree-gc.sh (C1) removes landed lane worktrees and whose
    // logs/last-audit.json (C3) the glance reads (#274, #446). No default: it is a separate repo, so a machine
    // without it reads as "cleaner not configured" (`propagate worktrees` exits 2, the glance row says so), never 0.
    cleanerDir: pick("PROPAGATE_CLEANER_DIR", "cleanerDir"),
    // A module exporting goalsFor(board) and defaultModel(type, size, body): the per-board Goal list and the Model rule that
    // `propagate board fill` applies (#460). No default: the rule lives in a private hub, so unset reads as "boardDefaults not
    // configured" (Goal falls back to Parked, Model is left empty and reported), never as a guess.
    boardDefaults: pick("PROPAGATE_BOARD_DEFAULTS", "boardDefaults"),
  };
})();

/**
 * One diagnostic string per INTEGRATIONS key — HUB_ROOT_DIAGNOSTIC's shape
 * (:150-159 above), generalised for the registry that never got one. This is
 * the gap N95 and PR-016 name directly: `INTEGRATIONS.marketplaceDir` is
 * `null` on an unconfigured machine and `lib/skills/skills-scan.mjs:464`
 * happens to guard its own call site, but nothing named the FIX anywhere —
 * exactly the sentinel failure G24 describes, arriving through INTEGRATIONS'
 * door instead of HUB_ROOT's.
 *
 * Mirrors `requirePath()`/`PATHS_DIAGNOSTIC` in lib/core/paths.mjs, which
 * INTEGRATIONS cannot use directly: it is hub- and discovery-derived
 * (underHub()), not a pure join, so it stays in this file per the plan (§2).
 */
export const INTEGRATIONS_DIAGNOSTIC = (() => {
  const envNames = {
    marketplaceDir: "PROPAGATE_MARKETPLACE_DIR",
    portsFile: "PROPAGATE_PORTS_FILE",
    deployFile: "PROPAGATE_DEPLOY_FILE",
    mongoFile: "PROPAGATE_MONGO_FILE",
    accessFile: "PROPAGATE_ACCESS_FILE",
    servicesFile: "PROPAGATE_SERVICES_FILE",
    servicesDir: "PROPAGATE_SERVICES_DIR",
    kbStandardsFile: "PROPAGATE_KB_STANDARDS_FILE",
    kbStandardsDir: "PROPAGATE_KB_STANDARDS_DIR",
    kbReferencesFile: "PROPAGATE_KB_REFERENCES_FILE",
    registersDir: "PROPAGATE_REGISTERS_DIR",
    kbReviewsDir: "PROPAGATE_KB_REVIEWS_DIR",
    kbTiersFile: "PROPAGATE_KB_TIERS_FILE",
    kbContact: "PROPAGATE_KB_CONTACT",
    standardsFile: "PROPAGATE_STANDARDS_FILE",
    standardsDir: "PROPAGATE_STANDARDS_DIR",
    instructionBudgetFile: "PROPAGATE_INSTRUCTION_BUDGET_FILE",
    healthExceptionsFile: "PROPAGATE_HEALTH_EXCEPTIONS_FILE",
    telegramDir: "PROPAGATE_TELEGRAM_DIR",
    notifier: "PROPAGATE_NOTIFIER",
    usageWidgetDir: "PROPAGATE_USAGE_WIDGET_DIR",
    cleanerDir: "PROPAGATE_CLEANER_DIR",
    boardDefaults: "PROPAGATE_BOARD_DEFAULTS",
  };
  const out = {};
  for (const [key, envName] of Object.entries(envNames)) {
    const value = INTEGRATIONS[key];
    out[key] =
      typeof value === "string" && value.length
        ? `ok: ${value}`
        : `${key} is not configured — tried ${envName} and ${CONFIG_PATH} integrations.${key}. ` +
          `Fix: propagate setup --hub <path>, or set ${envName}`;
  }
  return out;
})();

/**
 * Returns INTEGRATIONS[key], or THROWS naming the fix. See requirePath() in
 * lib/core/paths.mjs, which this mirrors for the one nullable registry that
 * stays in this file. A null must never reach an unguarded existsSync
 * silently (G24, N95, PR-016 in one line) — callers that need an integration
 * rather than merely wanting to skip a feature when it is absent should use
 * this instead of reading INTEGRATIONS[key] directly.
 */
export function requireIntegration(key) {
  const value = INTEGRATIONS[key];
  if (typeof value === "string" && value.length) return value;
  throw new Error(
    `propagate: requireIntegration(${JSON.stringify(key)}) — ` +
      `${INTEGRATIONS_DIAGNOSTIC[key] ?? `unknown integration (not declared in INTEGRATIONS): ${key}`}`,
  );
}

/**
 * Workspaces watched for propagation. Discovered at module-load time
 * (sync) by walking SEARCH_ROOTS for .propagates.yml markers flagged
 * `workspace: true`. To onboard a new workspace, drop a .propagates.yml at
 * its root with `workspace: true` (or use the CLI: `node cli.mjs init
 * <dir>`) and reload the watcher.
 *
 * Each record: { name, root, ledgerJsonl, ledgerMd, scanDirs }
 */
/**
 * How deep discovery walks below each root. Was reachable only as a function
 * argument defaulted to 2, so a tree nesting deeper than this author's was
 * invisible with no way to say otherwise. Env > file > the discovery default.
 */
export const MAX_DEPTH = (() => {
  const raw = process.env.PROPAGATE_MAX_DEPTH ?? CONFIG.maxDepth;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
})();

const _discovery = discoverWorkspacesSync(SEARCH_ROOTS, MAX_DEPTH);
export const WORKSPACES = _discovery.workspaces;

export const SEARCH_ROOTS_DIAGNOSTIC =
  _rootsDiagnostic !== "ok" ? _rootsDiagnostic : WORKSPACES.length === 0 ? "no-markers" : "ok";

/**
 * One sentence naming the state AND the action, so no caller has to invent
 * either. Callers render it; they do not re-derive it.
 */
export function searchRootsExplain(diag = SEARCH_ROOTS_DIAGNOSTIC) {
  const roots = SEARCH_ROOTS.join(", ");
  switch (diag) {
    case "roots-missing":
      return `configured search root does not exist: [${roots}] — set PROPAGATE_SEARCH_ROOTS, or run \`init\``;
    case "unconfigured":
      // Two DIFFERENT facts, and conflating them is what this branch exists to
      // avoid. No hub declared at all is a setup problem with a one-command fix;
      // a hub declared but empty is a wrong-path problem. Rendering both as
      // "the default [] does not exist" names neither.
      return HUB_ROOT
        ? `hub root ${HUB_ROOT} contains no workspace — check the path, or set PROPAGATE_SEARCH_ROOTS`
        : HUB_ROOT_DIAGNOSTIC;
    case "no-markers":
      return `search root exists but contains no workspace: [${roots}] — add a \`.propagates.yml\` with \`workspace: true\`, or run \`init <dir>\``;
    default:
      return `${WORKSPACES.length} workspace(s) discovered under [${roots}]`;
  }
}

/**
 * True when `.propagates.yml` markers exist on disk but none opted into
 * `workspace: true` — the exact failure mode of the 2026-08-10 discovery
 * bug (schema rejecting the field before markers used it, or every marker
 * un-flagged). Surfaced so `doctor`/`status` can warn instead of silently
 * reporting zero workspaces as if that were healthy.
 */
export const DISCOVERY_DEGRADED = _discovery.degraded;

/**
 * Partial-loss signal, distinct from DISCOVERY_DEGRADED (which only trips on
 * total collapse — markers seen but zero workspaces found). This is non-empty
 * when ONE marker among several is broken — corrupted YAML, a `workspace` key
 * present but not a strict boolean (e.g. `workspace: "true"`), or an
 * exception while building its workspace record — while the rest of
 * discovery still succeeds. Array of `{path, reason}`. `doctor()` and
 * `status --all --json` must both surface this as a real problem, not a log
 * line — see docs/DECISIONS.md 2026-08-10 "workspace roots become explicit."
 */
export const SUSPICIOUS_MARKERS = _discovery.suspiciousMarkers;

/**
 * Resolve $PROPAGATE_STATE_DIR into a usable absolute directory, given the
 * PURE candidate `stateDir()` (lib/core/paths.mjs) already computed —
 * env-resolved-or-default, no I/O. This is the IMPURE half: it may
 * `mkdirSync` the candidate into existence, and it degrades to the same
 * default `stateDir()` returns when unset, never a crash.
 *
 * N13/N14 (docs/ISSUES.md): PROPAGATE_SEARCH_ROOTS scopes discovery but used
 * to leave STATE_PATH/LOCK_PATH/HEARTBEAT_PATH/WATCHER_LOG and PLIST_PATH
 * fixed to production locations, so "point it at a temp tree" -- the
 * documented way to try the watcher safely -- silently corrupted the real
 * mtime baseline (N13) and, via `init`, the real plist's WatchPaths (N14).
 * PROPAGATE_STATE_DIR is the other half of that override: testing the
 * watcher requires setting BOTH PROPAGATE_SEARCH_ROOTS (what it looks at)
 * and PROPAGATE_STATE_DIR (where it remembers what it saw). Setting only one
 * is exactly how both incidents happened.
 *
 * MUST NOT throw. STATE.md's "known hazards" section records that a throw
 * here bricks the watcher, CLI and UI simultaneously -- so a bad value
 * (unwritable, or a path that is a file rather than a directory) degrades to
 * a logged warning and the default-location fallback, never a crash.
 */
function ensureStateDir(candidate) {
  const raw = process.env.PROPAGATE_STATE_DIR;
  // The DEFAULT, not null. Until 2026-08-20 this returned null and eight call sites
  // below fell back to SKILL_DIR — so state.json, the heartbeat and a 2.9 MB
  // watcher.log lived beside the code, in the one directory a marketplace update
  // replaces wholesale (N13/N14, which this file already warns about). Meanwhile
  // ~/.propagate ALREADY held the v2 state: events/, graph-index.db, monitor.log,
  // notified.jsonl. State was split across two homes with no rule saying which.
  //
  // GOTCHAS G12 ("a default that moves loses state silently") does not forbid this —
  // it requires the move not to lose anything. lib/setup.mjs migrateLegacyState() is
  // how that is discharged; the harm G12 names specifically, the live watcher losing
  // its mtime baseline, ended when the watcher was retired 2026-08-14.
  const DEFAULT = STATE_DIR_DEFAULT;
  if (!raw) return candidate; // candidate already equals DEFAULT when unset
  try {
    if (existsSync(candidate)) {
      if (!statSync(candidate).isDirectory()) {
        console.error(
          `propagate: PROPAGATE_STATE_DIR=${raw} exists and is not a directory -- falling back to default state location`,
        );
        return DEFAULT;
      }
    } else {
      mkdirSync(candidate, { recursive: true });
    }
    return candidate;
  } catch (err) {
    console.error(
      `propagate: PROPAGATE_STATE_DIR=${raw} is unusable (${err.message}) -- falling back to default state location`,
    );
    return DEFAULT;
  }
}

/**
 * `null` means "use the default locations". Non-null relocates state, lock,
 * heartbeat, watcher log, AND the plist (lib/plist.mjs) together -- see the
 * comment on ensureStateDir above. When this is `null`, every path below
 * must resolve byte-identically to what it resolved to before
 * PROPAGATE_STATE_DIR existed -- that is the regression guard against a
 * fifth incident (tests/config-state-dir.test.mjs).
 */
/**
 * Was PROPAGATE_STATE_DIR set by the caller, as opposed to defaulted?
 *
 * Needed because two different things keyed off `STATE_DIR !== null` and only one of
 * them meant "state". lib/plist.mjs put the plist in STATE_DIR when set, so a scoped
 * or test run could not disarm the real launchd job (N14). Once STATE_DIR gained a
 * real default that test became always-true, and the plist would have moved out of
 * ~/Library/LaunchAgents — where launchd actually looks — into ~/.propagate, where
 * nothing would ever load it. Caught by tests/config-state-dir.test.mjs, which is the
 * assertion that exists for precisely this.
 *
 * "Has a default" and "was overridden" are different questions. This is the second.
 */
export const STATE_DIR = ensureStateDir(stateDir());

export const STATE_DIR_EXPLICIT = (() => {
  const raw = process.env.PROPAGATE_STATE_DIR;
  if (!raw) return false;
  // SET is not the same fact as RESOLVED. An override that is a file, or a path that
  // cannot be created, degrades to the default — and a degraded override must not keep
  // redirecting the plist, or a typo in the env var would quietly move the launchd job
  // out of ~/Library/LaunchAgents.
  try {
    const abs = path.resolve(raw);
    return existsSync(abs) ? statSync(abs).isDirectory() : STATE_DIR === abs;
  } catch {
    return false;
  }
})();

/** State / lock / heartbeat paths (per-skill, not per-workspace). */
export const STATE_PATH = STATE_DIR ? path.join(STATE_DIR, "state.json") : path.join(SKILL_DIR, "state.json");
export const LOCK_PATH = STATE_DIR ? path.join(STATE_DIR, ".lock-target") : path.join(SKILL_DIR, ".lock-target");
export const HEARTBEAT_PATH = STATE_DIR ? path.join(STATE_DIR, "heartbeat") : path.join(SKILL_DIR, "heartbeat");
export const WATCHER_LOG = STATE_DIR ? path.join(STATE_DIR, "watcher.log") : path.join(SKILL_DIR, "watcher.log");
/**
 * `doctor`'s cache for the `claude mcp list` graph-integration probe
 * (docs/ISSUES.md N16). That shell-out measured at 17.8s of a ~19s doctor
 * run to report a WARNING that is known and deferred (TM-064) -- caching it
 * here, alongside the rest of doctor's per-run state, respects
 * PROPAGATE_STATE_DIR the same way STATE_PATH/HEARTBEAT_PATH do so a scoped
 * test run never reads or writes the production cache.
 */
export const GRAPH_MCP_CACHE_PATH = STATE_DIR
  ? path.join(STATE_DIR, "graph-mcp-cache.json")
  : path.join(SKILL_DIR, "graph-mcp-cache.json");

/** Race-guard window — re-read mtime after this delay to avoid mid-edit reads. */
export const MTIME_REVERIFY_DELAY_MS = 3000;

/**
 * Parent-level cross-repo ledger (federated cross edges write here, not
 * per-workspace) — moving to `<hub>/propagation/` alongside every other
 * ledger, per docs/DECISIONS.md "a propagation/ folder in every workspace,
 * including the hub". Basenames unchanged (PROPAGATION_CROSS_LEDGER.*,
 * already matched by `isLedger`).
 *
 * SAME CASCADE DISCIPLINE AS WORKSPACE LEDGERS (lib/core/discovery.mjs
 * makeWorkspaceRecord): prefer `<hub>/propagation/PROPAGATION_CROSS_LEDGER.jsonl`
 * ONLY IF that file already exists; otherwise fall back to the current root
 * path. A first version of this constant pointed unconditionally at
 * `propagation/` before any file existed there — that is not a relocation,
 * it is amnesia: the real file stays at the root path, `readLedger` treats
 * the new (nonexistent) location as empty rather than erroring, so `status
 * --cross` silently reported "0 open" for 8 real live rows instead of saying
 * it could not find the ledger (rule:discernment-checks §2 — "no result" and
 * "no result BECAUSE the file is missing" are different facts). Keying on
 * file existence — exactly the same rule the workspace cascade uses — means
 * this constant is inert until someone actually relocates the file, and
 * follows it automatically the moment they do. `existsSync` cannot throw, so
 * this cannot brick module load (STATE.md's standing hazard for this file).
 */
// NULL-SAFE, because these run at MODULE SCOPE. The comment above says
// "`existsSync` cannot throw, so this cannot brick module load" — true of
// existsSync, and false of the `path.join` on the same line. With no hub
// declared SEARCH_ROOTS is empty, `SEARCH_ROOTS[0]` is undefined, and
// path.join(undefined) throws ERR_INVALID_ARG_TYPE at import time: the exact
// standing hazard this file documents, reached through the one call the comment
// did not consider. Found by the unconfigured-machine test, not in production.
// THE CROSS-LEDGER BELONGS TO THE HUB, NOT TO WHICHEVER SEARCH ROOT SORTS FIRST.
//
// This read `SEARCH_ROOTS[0]` until 2026-09-30, and on this machine that is
// `Rupali/Experiments` — so the cross-repo ledger resolved to
// `Rupali/Experiments/PROPAGATION_CROSS_LEDGER.jsonl`, a file that has never
// existed, inside a GITIGNORED directory, while the real one at the hub's
// `propagation/` sat owned by nobody. `doctor` reported it as an unowned ledger
// whose rows are invisible to `status`/`reconcile`, and `freeze-ledger --cross
// --apply` (cli.mjs) would have written there.
//
// IT IS N101 IN A SECOND PLACE. `artifactPath()` had this exact bug for
// `ECOSYSTEM.md` and was fixed by taking `hubRoot` explicitly; the class was not
// swept. `searchRoots` is a DISCOVERY setting — ordered for the walk, not to name
// the tree — and two comments elsewhere already ASSERTED hub derivation while the
// code did not do it (`lib/edges/ledger.mjs`: "derived from the hub"; `cli.mjs`'s
// freeze branch: "shares the hub's propagation/ dir"). Both are now true.
//
// The `?? null` sentinel is preserved deliberately, per G24: an unconfigured
// machine must resolve to null and be refused loudly, never to a plausible wrong
// path. `readLedgerWithStats` is the single choke point that absorbs it.
/**
 * Which directory holds the cross-repo ledger.
 *
 * TAKES `roots` THOUGH IT DOES NOT USE IT, ON PURPOSE. The property under test is
 * "the hub wins over whichever search root sorts first", and a resolver that only
 * accepted `hubRoot` would make the violating input inexpressible — the test could
 * not pass a conflicting `roots[0]` and would assert nothing
 * (`rule:mutate-behind-the-fixture-builder`). `artifactPath()` in cli/rollup.mjs
 * has the same signature for the same reason, after N101.
 *
 * @param {{hubRoot: string|null, roots?: string[]}} opts
 * @returns {string|null} null on an unconfigured machine — G24's sentinel, kept.
 */
export function crossLedgerRoot({ hubRoot, roots = [] }) {
  // THREE-WAY, and the middle case is why the first version of this was wrong.
  // Preferring the hub fixes N117. Dropping the `roots[0]` fallback broke EIGHT
  // pre-existing tests, because `tests/portability/cross-ledger-cascade.test.mjs`
  // configures search roots and NO hub — which G24 says is every install predating
  // the `hubRoot` key. `artifactPath()` keeps the same fallback for the same reason
  // (`artifactPath({hubRoot: null, roots: [NESTED]})` resolves under NESTED), so this
  // mirrors it rather than inventing a stricter rule for one of two sibling paths.
  return hubRoot ?? roots[0] ?? null;
}

const _crossRoot = crossLedgerRoot({ hubRoot: HUB_ROOT, roots: SEARCH_ROOTS });
const _joinRoot = (...seg) => (_crossRoot ? path.join(_crossRoot, ...seg) : null);
const CROSS_LEDGER_ROOT_JSONL = _joinRoot("PROPAGATION_CROSS_LEDGER.jsonl");
const CROSS_LEDGER_ROOT_MD = _joinRoot("PROPAGATION_CROSS_LEDGER.md");
const CROSS_LEDGER_PROPAGATION_JSONL = _joinRoot("propagation", "PROPAGATION_CROSS_LEDGER.jsonl");
const CROSS_LEDGER_PROPAGATION_MD = _joinRoot("propagation", "PROPAGATION_CROSS_LEDGER.md");
const crossLedgerRelocated = Boolean(CROSS_LEDGER_PROPAGATION_JSONL) && existsSync(CROSS_LEDGER_PROPAGATION_JSONL);
export const CROSS_LEDGER_JSONL = crossLedgerRelocated ? CROSS_LEDGER_PROPAGATION_JSONL : CROSS_LEDGER_ROOT_JSONL;
export const CROSS_LEDGER_MD = crossLedgerRelocated ? CROSS_LEDGER_PROPAGATION_MD : CROSS_LEDGER_ROOT_MD;
/** Two-allowlist config + schema, kept in the skill dir (NOT a SEARCH_ROOT) to avoid discovery/feedback. */
/**
 * Cross-repo allowlist. User copy first, shipped copy as the seed.
 *
 * Lived only in SKILL_DIR, which has two problems: a marketplace update destroys
 * it (N13/N14), taking any local edit with it; and the shipped file carries this
 * author's three repo paths, so every other install inherits an allowlist naming
 * directories it does not have. STATE_DIR is the durable place for the edited
 * copy; `init` seeds it from the shipped one.
 */
/**
 * Where canonical rule files live (Phase 5).
 *
 * Defaults to `~/.claude/rules`, which on this machine is a symlink into
 * `~/Documents/GitHub/rules`. That symlink is deliberately NOT resolved or migrated:
 * absorbing the checker is additive and reversible, and moving 16 live rule files to
 * prove a point would be neither.
 */
export const RULES_DIR = (() => {
  const raw = process.env.PROPAGATE_RULES_DIR ?? CONFIG.rulesDir;
  if (typeof raw === "string" && raw.trim()) return expandHome(raw.trim());
  return CLAUDE_RULES; // the pure default, from lib/core/paths.mjs
})();

export const CROSS_ALLOW_PATH = (() => {
  const userCopy = path.join(CONFIG_ROOT, "cross-allow.yml");
  return existsSync(userCopy) ? userCopy : path.join(SKILL_DIR, "cross-allow.yml");
})();
export const CROSS_ALLOW_SHIPPED = path.join(SKILL_DIR, "cross-allow.yml");
export const CROSS_SCHEMA_PATH = path.join(SKILL_DIR, "propagates-cross.schema.json");
/**
 * Decision-trigger bootstrap cutoff (§4b/G6): DECISIONS.md entries dated BEFORE this
 * are seeded-as-processed silently on first run; entries on/after FIRE once. Matches the
 * decisions-check Affects-tag cutoff so we fire exactly the recent partner decisions.
 */
export const CROSS_TRIGGER_EPOCH = "2026-06-09";

/**
 * Code paths whose values are canonical-with a constitution-doc section.
 *
 * V2: this hardcoded list is deprecated. Per-workspace entries live in
 * `<workspace-root>/.code-canonical.yml` (loaded by lib/code-canonical.mjs).
 * The watcher merges per-workspace entries at scan time.
 *
 * Kept as an empty array for backwards-compat with any callers that
 * import CODE_CANONICAL. New entries should NOT be added here.
 */
export const CODE_CANONICAL = [];

// ─── moved from cli.mjs 2026-08-25 (#31 T2) — see the git log for why ───

export function shortPath(p) {
  if (!p) return "(none)";
  const root = SEARCH_ROOTS[0];
  return root && p.startsWith(root + "/") ? p.slice(root.length + 1) : p;
}

/**
 * The workspace whose root contains the current working directory, or null if
 * cwd is outside every known workspace. Lets `status` default to "this project"
 * instead of relaying every workspace's queue.
 */
export function currentWorkspace() {
  const cwd = process.cwd();
  // Nearest ancestor, not first match. A repo registered as its own workspace
  // also sits under a broader one (e.g. design-studio-portfolio inside the GitHub hub),
  // and `.find()` returned whichever was discovered first — so `status` run from
  // inside the repo relayed the hub's queue instead of the repo's. Longest
  // matching root wins, matching `findAllSidecarsRecursive`'s scoping.
  const matches = WORKSPACES.filter(
    (ws) => cwd === ws.root || cwd.startsWith(ws.root + path.sep),
  );
  if (matches.length === 0) return null;
  return matches.reduce((best, ws) => (ws.root.length > best.root.length ? ws : best));
}
