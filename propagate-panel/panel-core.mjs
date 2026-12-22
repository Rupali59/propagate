/**
 * panel-core.mjs: the panel's decisions that are not drawing (propagate#571). PURE: no Node imports, no `import()`.
 *
 * It finds propagate's `cli.mjs` from the plugin records, forms the commands the buttons fill, reads the output of
 * `surface --json`, and decides when the shared cache is fresh. The panel WRITES NOTHING itself: every command here is
 * text for the person to read and send.
 */

export const CACHE_VERSION = 1;
/** `surface --json` runs at most this often (shared across sessions through `$.store`). */
export const CACHE_MAX_AGE_MS = 5 * 60 * 1000;
export const SURFACE_TIMEOUT_MS = 60 * 1000;
/** A payload over this is not cached; each session computes its own (N6). */
export const CACHE_MAX_BYTES = 1024 * 1024;

const cmpVersion = (a, b) => {
  const pa = String(a).split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

/**
 * Every enabled propagate install, best first. `installed` is the parsed installed_plugins.json, `enabled` the
 * `enabledPlugins` map of settings.json (only an explicit `false` disables). `ownKey` is this panel's own record key
 * (`propagate-panel@<marketplace>`) when it has one. The order: an entry from the panel's own marketplace first, then
 * the highest version. EVERY entry of every record is considered, never the first (a record holds one per scope).
 * @returns {{key:string, version:string, root:string, ownMarketplace:boolean}[]} possibly empty
 */
export function propagateInstalls(installed, enabled, ownKey) {
  const plugins = installed && typeof installed === "object" && installed.plugins && typeof installed.plugins === "object" ? installed.plugins : installed;
  if (!plugins || typeof plugins !== "object") return [];
  const own = typeof ownKey === "string" && ownKey.includes("@") ? ownKey.slice(ownKey.indexOf("@") + 1) : null;
  const out = [];
  for (const [key, entries] of Object.entries(plugins)) {
    if (key.slice(0, key.indexOf("@") < 0 ? key.length : key.indexOf("@")) !== "propagate") continue;
    if (enabled && typeof enabled === "object" && enabled[key] === false) continue;
    for (const e of Array.isArray(entries) ? entries : []) {
      if (!e || typeof e.installPath !== "string" || !e.installPath.startsWith("/")) continue;
      out.push({ key, version: String(e.version ?? "0"), root: e.installPath.replace(/\/+$/, ""), ownMarketplace: own !== null && key === `propagate@${own}` });
    }
  }
  return out.sort((a, b) => Number(b.ownMarketplace) - Number(a.ownMarketplace) || cmpVersion(b.version, a.version));
}

/** The panel's own record key, found by the plugin root: the entry whose install path is that root. */
export function ownKeyOf(installed, root) {
  const plugins = installed && typeof installed === "object" && installed.plugins && typeof installed.plugins === "object" ? installed.plugins : installed;
  if (!plugins || typeof plugins !== "object" || typeof root !== "string") return null;
  for (const [key, entries] of Object.entries(plugins)) {
    if (!key.startsWith("propagate-panel@")) continue;
    if ((Array.isArray(entries) ? entries : []).some((e) => e && typeof e.installPath === "string" && e.installPath.replace(/\/+$/, "") === root.replace(/\/+$/, ""))) return key;
  }
  return null;
}

/** Single-quote a word for a shell unless it is plainly safe. */
export function shq(word) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${String(word).replace(/'/g, `'\\''`)}'`;
}

/**
 * The command text for propagate. There is no `propagate` on PATH, so with a resolved `cli.mjs` it is `node <cli> …`;
 * without one it is the bare name, which is only text for the person to read.
 */
export function cmdFor(cliPath) {
  return (args) => (cliPath ? `node ${shq(cliPath)} ${args}` : `propagate ${args}`);
}

/** A shell command for the prompt box is filled with a leading `!` (N4); a request to the agent is not. */
export const shellFill = (command) => `!${command}`;

export const ackCommand = (cmd, id) => cmd(`glance ack ${shq(String(id))}`);

/** `help surface` output lists the flag once stage 2 lands; until then the button stays hidden. */
export const supportsMarkSeen = (helpText) => typeof helpText === "string" && /(^|\s)--mark-seen(\s|$|=)/.test(helpText);

/** The "Mark seen" command, with the payload's own time (never the clock). null when the time is not a plain ISO stamp. */
export function markSeenCommand(cmd, generatedAt) {
  return typeof generatedAt === "string" && /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/.test(generatedAt) ? cmd(`surface --mark-seen ${generatedAt}`) : null;
}

/** The outcome of `$.process.run`, or its rejection, as the panel's result. Never blank. */
export function parseSurface(run) {
  if (!run || typeof run !== "object") return { ok: false, reason: "surface could not be started" };
  if (run.exitCode !== 0) {
    const line = String(run.stderr || "").split("\n").map((s) => s.trim()).find(Boolean);
    return { ok: false, reason: `surface exited ${run.exitCode}${line ? `: ${line}` : ""}` };
  }
  if (run.isStdoutTruncated) return { ok: false, reason: "surface output was cut off" };
  let payload;
  try {
    payload = JSON.parse(run.stdout);
  } catch {
    return { ok: false, reason: "surface printed something that is not JSON" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { ok: false, reason: "surface printed something that is not an object" };
  return { ok: true, payload };
}

/** What a rejected `$.process.run` says: a timeout and a start failure are different facts. */
export const surfaceFailure = (err) => ({ ok: false, reason: `surface did not run: ${String(err && err.message ? err.message : err ?? "unknown").split("\n")[0]}` });

export const cacheKey = (stateDir) => `surface:v${CACHE_VERSION}:${stateDir}`;

/** The cache entry to write, or null when the payload is too big to share. */
export function cacheEntry(payload, now) {
  let text;
  try { text = JSON.stringify(payload); } catch { return null; }
  if (text === undefined || text.length > CACHE_MAX_BYTES) return null;
  return { v: CACHE_VERSION, at: now, payload };
}

/** `fresh` serves the cached payload; `refresh` runs surface; a malformed or future-dated entry is `refresh`. */
export function cacheVerdict(entry, now, maxAge = CACHE_MAX_AGE_MS) {
  if (!entry || typeof entry !== "object" || entry.v !== CACHE_VERSION || typeof entry.at !== "number" || !entry.payload) return "refresh";
  const age = now - entry.at;
  return age >= 0 && age < maxAge ? "fresh" : "refresh";
}

/** What the panel says when the fill did not land: the text to copy, with the reason when the engine gave one. */
export function fillFallback(result, text) {
  if (result && result.isFilled) return null;
  const why = result && result.refusal === "dialog" ? "a dialog has the keys" : result && result.refusal === "no_composer" ? "this session has no prompt box" : "the prompt box did not take it";
  return { why, text };
}
