/**
 * glance-view.mjs: the panel's reader for `glance.json` and the groups it draws (propagate#571).
 *
 * PURE. No Node imports and no `import()`: the engine runs a plugin's hooks module in an environment with neither, and
 * the node tests import this file directly. The caller reads the file through `$.fs` and hands the outcome here.
 *
 * `parseGlance` is the THIRD copy of `readGlance` (lib/glance/store.mjs is the first, hooks/session-guide.mjs
 * `readGlanceCopy` the second). tests/unit/panel-glance-parity.test.mjs runs the valid, absent, malformed, newer and
 * stale fixtures through all three. Change one, change all three.
 */

export const SCHEMA_VERSION = 1;
export const STALE_AFTER_S_DEFAULT = 21600;
export const NEWER = "glance format newer than this reader";
/** Items shown per group under Details. */
export const DETAIL_MAX = 12;

/**
 * Where propagate keeps its state, the way lib/core/paths.mjs `stateDir()` decides it: an env value is resolved
 * (against `cwd` when relative), an empty or missing one is `<home>/.propagate`. Returns null when it cannot be told
 * (a relative value with no `cwd`, or no home): never a guess.
 */
export function resolveStateDir(envValue, home, cwd) {
  const raw = typeof envValue === "string" && envValue !== "" ? envValue : null;
  let base;
  if (raw === null) {
    if (typeof home !== "string" || !home.startsWith("/")) return null;
    base = `${home}/.propagate`;
  } else if (raw.startsWith("/")) {
    base = raw;
  } else {
    if (typeof cwd !== "string" || !cwd.startsWith("/")) return null;
    base = `${cwd}/${raw}`;
  }
  const out = [];
  for (const part of base.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

/** The text of a glance file to its value; THROWS exactly where lib/glance/store.mjs `readGlance` does. */
export function parseGlance(text) {
  const g = JSON.parse(text);
  if (!g || typeof g !== "object" || typeof g.schema_version !== "number") throw new Error("glance.json has no schema_version");
  if (g.schema_version > SCHEMA_VERSION) throw new Error(NEWER);
  if (typeof g.generatedAt !== "string" || Number.isNaN(Date.parse(g.generatedAt)) || !Array.isArray(g.items)) throw new Error("glance.json has no generatedAt / items");
  return g;
}

/**
 * A rejected `$.fs.read` to the outcome the view takes. The engine separates a missing file (the message names
 * ENOENT) from a refusal; only the first is "not set up". Anything else, or an error with no message, is a refusal.
 */
export function readOutcome(err) {
  const message = String(err && err.message ? err.message : err ?? "");
  if (/ENOENT/.test(message)) return { kind: "absent" };
  return { kind: "refused", reason: message || "the read was refused" };
}

const HEADLINES = {
  notset: "Not set up: the glance has not been computed yet",
  unavailable: "Could not check",
  newer: "Update propagate: the glance file is a newer format than this panel can read",
  blind: "propagate has nothing to read yet",
};

const ago = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
};
export { ago };

const GROUP_RANK = ["jobs", "checks", "links", "other"];

/**
 * The glance file's outcome to what the panel draws. Never throws. One of:
 *   notset      the file does not exist
 *   unavailable the read was refused, or the file is unparseable ("Could not check", never "all clear")
 *   newer       the file's schema is ahead of this reader
 *   stale       older than its own `stale_after_s`: every item is demoted to unknown, no groups
 *   blind       the glance's own verdict is `blind`
 *   ok          the groups
 * @param {{kind:"absent"}|{kind:"refused",reason:string}|{kind:"text",text:string}} read
 */
export function glanceView(read, now, opts = {}) {
  if (!read || read.kind === "absent") return { state: "notset", headline: HEADLINES.notset, groups: [] };
  if (read.kind === "refused") return { state: "unavailable", headline: HEADLINES.unavailable, detail: read.reason, groups: [] };
  if (read.kind !== "text") return { state: "unavailable", headline: HEADLINES.unavailable, detail: "the read gave no result", groups: [] };
  let g;
  try {
    g = parseGlance(read.text);
  } catch (e) {
    return e && e.message === NEWER
      ? { state: "newer", headline: HEADLINES.newer, groups: [] }
      : { state: "unavailable", headline: HEADLINES.unavailable, detail: String(e && e.message ? e.message : e), groups: [] };
  }
  const ageMs = now - Date.parse(g.generatedAt);
  const limitS = typeof g.stale_after_s === "number" && g.stale_after_s > 0 ? g.stale_after_s : STALE_AFTER_S_DEFAULT;
  if (ageMs > limitS * 1000) {
    return { state: "stale", headline: `Last checked ${ago(ageMs)}: older than propagate's own limit. Everything is unknown until it is rechecked`, ageMs, generatedAt: g.generatedAt, groups: [] };
  }
  if (g.verdict === "blind") return { state: "blind", headline: HEADLINES.blind, ageMs, generatedAt: g.generatedAt, groups: [] };

  const items = g.items.filter((i) => i && typeof i === "object");
  const acked = items.filter((i) => i.ack && i.verdict !== "working").length;
  const open = items.filter((i) => !i.ack && i.verdict !== "working");
  const needs = open.filter((i) => i.verdict === "needs_you");
  const unknown = open.filter((i) => i.verdict === "broken" && i.flag === "unknown");
  const broken = open.filter((i) => i.verdict === "broken" && i.flag !== "unknown");
  const cmd = opts.cmd ?? ((args) => `propagate ${args}`);
  const groups = [];
  if (needs.length) {
    groups.push({
      key: "needs_you", level: "needs_you", title: `${needs.length} ${needs.length === 1 ? "thing needs" : "things need"} you`, items: needs,
      prompt: `These need me: ${needs.slice(0, DETAIL_MAX).map((i) => `${i.subject}: ${i.what}${i.fix && i.fix.text ? ` (${i.fix.text})` : ""}`).join("; ")}. Explain what each is and propose the next step. Change nothing before I approve.`,
    });
  }
  const pick = (signal) => broken.filter((i) => (signal === "other" ? !["jobs", "doctor", "edges"].includes(i.signal) : i.signal === ({ jobs: "jobs", checks: "doctor", links: "edges" })[signal]));
  const linkCount = (its) => {
    const n = its.map((i) => (typeof i.count === "number" ? i.count : Number((String(i.what).match(/^\d+/) || [])[0]))).filter((n) => Number.isFinite(n) && n > 0);
    return n.length ? n.reduce((a, b) => a + b, 0) : its.length;
  };
  const spec = {
    jobs: (its) => ({ title: `${its.length} scheduled ${its.length === 1 ? "job is" : "jobs are"} failing`, prompt: `Run \`${cmd("doctor --full")}\`. For each failing scheduled job, find the cause and propose a fix. Change nothing before I approve.` }),
    checks: (its) => ({ title: `${its.length} of propagate's own ${its.length === 1 ? "check fails" : "checks fail"}`, prompt: `Run \`${cmd("doctor --full")}\`. For each failing check, find the cause and propose a fix. Change nothing before I approve.` }),
    links: (its) => ({ title: `${linkCount(its)} links could not be checked`, prompt: `Run \`${cmd("status")}\` and group the broken links by reason. Propose a fix per group. Change nothing before I approve.` }),
    other: (its) => ({ title: `${its.length} other ${its.length === 1 ? "problem" : "problems"}`, prompt: `Run \`${cmd("glance")}\` and explain each broken item. Change nothing before I approve.` }),
  };
  for (const key of GROUP_RANK) {
    const its = pick(key);
    if (its.length) groups.push({ key, level: "broken", items: its, ...spec[key](its) });
  }
  if (unknown.length) {
    groups.push({
      key: "unknown", level: "unknown", title: `${unknown.length} can't be told`, items: unknown,
      prompt: `Run \`${cmd("glance")}\`. For each item that cannot be told, find why propagate could not read it. Change nothing before I approve.`,
    });
  }
  for (const gr of groups) {
    gr.shown = gr.items.slice(0, DETAIL_MAX);
    gr.more = Math.max(0, gr.items.length - DETAIL_MAX);
  }
  return {
    state: "ok", headline: groups.length ? `${groups.length} ${groups.length === 1 ? "group needs" : "groups need"} a look` : "Nothing is broken",
    ageMs, generatedAt: g.generatedAt, groups, acked, working: items.filter((i) => i.verdict === "working").length,
    needsYouIds: needs.map((i) => String(i.id)),
    needsYou: needs.length, broken: broken.length + unknown.length,
  };
}

/**
 * The line pinned under the prompt. At most `maxCols` characters (default 80: it must draw in a narrow terminal).
 * Nothing wrong reads as nothing wrong; a state we cannot read never reads as fine.
 */
export function statusLine(view, maxCols = 80) {
  let text;
  switch (view.state) {
    case "ok": {
      const parts = [];
      if (view.needsYou) parts.push(`${view.needsYou} need you`);
      if (view.broken) parts.push(`${view.broken} broken`);
      text = parts.length ? `propagate: ${parts.join(" · ")}` : "propagate: all clear";
      break;
    }
    case "notset": text = "propagate: not set up"; break;
    case "unavailable": text = "propagate: could not check"; break;
    case "newer": text = "propagate: update the plugin"; break;
    case "stale": text = "propagate: out of date, state unknown"; break;
    case "blind": text = "propagate: nothing to read yet"; break;
    default: text = "propagate: could not check";
  }
  return text.length <= maxCols ? text : `${text.slice(0, Math.max(0, maxCols - 1))}…`;
}

/**
 * Needs-you ids not yet toasted, and the list to remember next. The remembered list is the CURRENT ids only, so it
 * cannot grow without bound and an item that comes back later toasts again.
 */
export function toastPlan(currentIds, toasted) {
  const seen = new Set(Array.isArray(toasted) ? toasted : []);
  const fresh = currentIds.filter((id) => !seen.has(id));
  return { fresh, next: [...currentIds] };
}
