/**
 * lib/lanes/admission.mjs — lane admission by declared cost (propagate#529, session-management eng review 2: R2, R3, D1.2, D1.7, D5).
 *
 * A dispatch brief declares `units: N` (0 read-only or docs, 1-2 targeted tests, 4 a full suite). Three dimensions admit it:
 *   disk   — guards.mjs diskGuard, unchanged.
 *   quota  — claude-usage-widget's samples, through the SAME computation `day open` uses (sprint-plan.mjs sampleChecks plus the
 *            widget's dailyCap/dayUsed). Over today's cap denies units >= 1 and warns for units 0. A sample older than 6 h, or any
 *            part of the computation that cannot run, is "could not check quota": a warning, never a silent pass.
 *   cores  — the hub test-queue owns core units: `test-queue admit --units N --kind lane --holder <id>`. A missing binary is
 *            "could not check cores": a warning, never "free". units 0 takes no admission.
 * The pure decisions live here; the side effects (the admit call, the pending-holder file) are done by hooks/dispatch-model.mjs
 * main(), after decide() has settled every other refusal, so a refused dispatch never holds units.
 *
 * LIVENESS OF A LANE'S PARENT (#517). A live-lane entry records the parent Claude process's pid and its `/tmp/cc-socks/<pid>.sock`
 * socket at SubagentStart (found by walking the hook's ancestors to the first process that owns a socket). Same method as the
 * session roles' isHeld (lib/sessions/roles-read.mjs): process.kill(pid, 0) succeeds AND the socket exists. A lane whose parent
 * fails that is expired ("parent session ended"), never counted, and its units are released. An entry written before this change
 * has no parent fields and falls back to the registry's TTL.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { sampleChecks } from "../report/sprint-plan.mjs";

export const SOCK_DIR = "/tmp/cc-socks";
export const WAIT_HINT = (n) => `run \`propagate lanes wait --free ${n}\` with run_in_background and you will be woken when units free`;

/** Agent types that declare nothing get this many units: read-only types 0, every other type 2. */
export const DEFAULT_UNITS = Object.freeze({ readOnly: 0, code: 2 });
export const MAX_UNITS = 16;

/** A brief's `units: N` line. @returns {{units: number|null, bad?: string}} null units when the line is absent. */
export function parseUnits(prompt) {
  const m = /^[ \t]*units:[ \t]*(\S.*?)[ \t]*$/im.exec(String(prompt ?? ""));
  if (!m) return { units: null };
  if (!/^\d+$/.test(m[1]) || Number(m[1]) > MAX_UNITS) return { units: null, bad: `\`units: ${m[1]}\` is not a whole number from 0 to ${MAX_UNITS}` };
  return { units: Number(m[1]) };
}

/** Test commands a brief names. A `units: 0` claim sitting beside one of these contradicts itself. */
export const TEST_COMMAND = /\b(?:npm (?:run )?test|node --test|vitest|pytest|test-queue run)\b/i;

/**
 * TEST TIMEOUT LINE (#533). A brief that names a test command but carries no timeout guidance gets a hook WARNING. "Timeout guidance" is
 * `--max-run`, or the word `timeout` within 40 characters of a digit on the same line. The text lives here so the hook that warns and the
 * brief builder that writes the line share one sentence.
 */
export const TIMEOUT_GUIDANCE = /--max-run\b|\btimeout\b[^\n]{0,40}\d|\d[^\n]{0,40}\btimeout\b/i;
export const TIMEOUT_GUIDANCE_TEXT =
  "run tests in the foreground " +
  "with an explicit timeout of 600000 ms through `test-queue run --profile lane --max-run 540`; if the harness moves the command to " +
  "the background, wait for its completion notice, do not poll and do not report early (a lane has one report).";

/**
 * Units, defaults and warnings for one dispatch (pure).
 * @param {{prompt: string, readOnly: boolean, type: string}} a
 * @returns {{units: number, declared: boolean, notes: string[]}}
 */
export function resolveUnits({ prompt, readOnly, type }) {
  const notes = [];
  const { units: declared, bad } = parseUnits(prompt);
  if (bad) notes.push(`WARNING: ${bad}; treated as not declared`);
  let units = declared;
  if (units === null) {
    units = readOnly ? DEFAULT_UNITS.readOnly : DEFAULT_UNITS.code;
    notes.push(`WARNING: the brief has no \`units: N\` line, so ${type} defaults to units: ${units}; declare it (0 read-only or docs, 1-2 targeted tests, 4 full suite)`);
  } else if (units === 0 && TEST_COMMAND.test(String(prompt))) {
    notes.push("WARNING: the brief says `units: 0` but names test commands (npm test, node --test, vitest, pytest or test-queue run); a lane that runs tests needs units of 1 or more");
  }
  return { units, declared: declared !== null, notes };
}

/**
 * Quota, read once per dispatch: the latest samples through the SAME computation `day open` uses.
 * @param {{rows: object[], now: number, widget: object|null, widgetMissing?: string, samplesNote?: string|null}} a
 * @returns {{state: "ok", used: number, cap: number} | {state: "over", used: number, cap: number} | {state: "unknown", reason: string}}
 */
export function quotaOf({ rows, now, widget, widgetMissing, samplesNote }, check = sampleChecks) {
  if (!widget) return { state: "unknown", reason: `daily-cap source not configured${widgetMissing ? ` (${widgetMissing})` : ""}` };
  if (samplesNote) return { state: "unknown", reason: samplesNote };
  const pre = check({ rows, now, widget });
  if (!pre.ok) return { state: "unknown", reason: pre.reason };
  return { state: pre.usedPct >= pre.cap.cap ? "over" : "ok", used: pre.usedPct, cap: pre.cap.cap };
}

/** Quota's verdict for one dispatch. @returns {{deny?: string, note?: string}} */
export function quotaGuard({ quota, units, overridden }) {
  if (!quota) return { note: "quota not checked: no reading was supplied, dispatch allowed" };
  if (quota.state === "unknown") return { note: `WARNING: could not check quota: ${quota.reason}; dispatch allowed UNCHECKED` };
  if (quota.state === "ok") return {};
  const msg = `quota is over today's cap (${quota.used} of ${quota.cap} week-% points used)`;
  if (units === 0) return { note: `WARNING: ${msg}; this lane declares units: 0, so it runs` };
  if (overridden) return { note: `quota guard overridden: ${msg}, reason: ${overridden}` };
  return {
    deny:
      `${msg}, and this lane declares units: ${units} (#529). Heavy dispatches wait for the next day; a read-only lane with \`units: 0\` still runs. ` +
      `(\`propagate lanes wait\` frees cores, not quota.) To start anyway, add a line \`lane_cap_reason: <why>\` to the prompt.`,
  };
}

// ── the test-queue (cores) ──────────────────────────────────────────────────────────────────────────────────────────

export const queueBin = (env = process.env) => env.PROPAGATE_TEST_QUEUE_BIN || "test-queue";

/** @returns {{state: "granted"|"refused"|"unknown", text: string}} */
export function admitCores({ units, holder, pid, bin = queueBin(), run = spawnSync }) {
  const args = ["admit", "--units", String(units), "--kind", "lane", "--holder", holder, ...(pid ? ["--pid", String(pid)] : [])];
  const r = run(bin, args, { encoding: "utf8", timeout: 5000 });
  if (r.error) return { state: "unknown", text: r.error.code === "ENOENT" ? `\`${bin}\` is not installed` : `\`${bin}\` could not run (${r.error.code || r.error.message})` };
  const text = String(r.stdout || r.stderr || "").trim().split("\n").filter(Boolean).pop() ?? "";
  if (r.status === 0) return { state: "granted", text };
  if (r.status === 1) return { state: "refused", text };
  return { state: "unknown", text: text || `\`${bin}\` exited ${r.status}` };
}

/** Gives a holder's units back. Releasing an unknown holder is not an error. @returns {{ok: boolean, text: string}} */
export function releaseCores({ holder, bin = queueBin(), run = spawnSync }) {
  const r = run(bin, ["release", "--holder", holder], { encoding: "utf8", timeout: 5000 });
  if (r.error) return { ok: false, text: `\`${bin}\` could not run (${r.error.code || r.error.message})` };
  return { ok: r.status === 0, text: String(r.stdout || r.stderr || "").trim() };
}

/** The refusal text for a core admission, with the wait command. */
export function coresRefusal({ units, text }) {
  return `not enough free cores for units: ${units}: ${text || "test-queue refused"} (#529). ${WAIT_HINT(units)}, or add a line \`lane_cap_reason: <why>\` to the prompt (an emergency override, logged).`;
}

// ── the parent session of a lane (#517) ─────────────────────────────────────────────────────────────────────────────

const ppidOfDefault = (pid) => {
  const r = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
  const n = Number(String(r.stdout || "").trim());
  return r.status === 0 && Number.isInteger(n) && n > 1 ? n : null;
};

/**
 * The Claude process above a hook: the nearest ancestor that owns `/tmp/cc-socks/<pid>.sock`. null when none is found.
 * @returns {{pid: number, socket: string}|null}
 */
export function findSessionAncestor(startPid = process.ppid, { ppidOf = ppidOfDefault, exists = existsSync, sockDir = SOCK_DIR, max = 8 } = {}) {
  let pid = startPid;
  for (let i = 0; i < max && Number.isInteger(pid) && pid > 1; i++) {
    const socket = path.join(sockDir, `${pid}.sock`);
    if (exists(socket)) return { pid, socket };
    pid = ppidOf(pid);
  }
  return null;
}

const aliveDefault = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/** Is the lane's parent session still there? Entries with no parent record are judged by the registry's TTL alone (true here). */
export function parentAlive(entry, { alive = aliveDefault, exists = existsSync } = {}) {
  if (typeof entry?.parent_pid !== "number") return true;
  if (typeof entry.parent_socket === "string" && entry.parent_socket && !exists(entry.parent_socket)) return false;
  return alive(entry.parent_pid);
}

// ── pending holders: admitted at dispatch, claimed at SubagentStart (same session, same agent type) ──────────────────────────────────────────────────

export const pendingDir = (stateDir) => path.join(stateDir, "lanes", "pending");
export const newHolder = (sessionId, now = Date.now()) => `lane-${String(sessionId || "nosession").replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "nosession"}-${now.toString(36)}`;
const normType = (t) => String(t || "general-purpose").replace(/^propagate:/, "");
const holderOk = (h) => typeof h === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(h);

export function writePending(stateDir, p, now = Date.now()) {
  if (!holderOk(p.holder)) return { ok: false, why: "unsafe holder id" };
  const dir = pendingDir(stateDir);
  const file = path.join(dir, `${p.holder}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, JSON.stringify({ holder: p.holder, session_id: String(p.session_id ?? ""), agent_type: normType(p.agent_type), units: p.units, ts: now }));
    renameSync(tmp, file);
    return { ok: true };
  } catch (e) {
    rmSync(tmp, { force: true });
    return { ok: false, why: e.message };
  }
}

/** All pending holders, oldest first. */
export function readPending(stateDir) {
  let names;
  try {
    names = readdirSync(pendingDir(stateDir)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const e = JSON.parse(readFileSync(path.join(pendingDir(stateDir), n), "utf8"));
      if (holderOk(e?.holder) && Number.isFinite(e.ts)) out.push(e);
    } catch {
      /* an unreadable pending file is skipped; the queue's pid reap is the backstop */
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** SubagentStart: take the oldest pending holder of this session, removing the file. @returns {string|null} the holder */
export function claimPending(stateDir, sessionId, agentType, now = Date.now(), maxAgeMs = 10 * 60000) {
  const mine = readPending(stateDir).find((e) => e.session_id === String(sessionId ?? "") && e.agent_type === normType(agentType) && now - e.ts <= maxAgeMs);
  if (!mine) return null;
  rmSync(path.join(pendingDir(stateDir), `${mine.holder}.json`), { force: true });
  return mine.holder;
}

/** Pending holders nobody claimed (the dispatch never started a lane): release their units and drop them. @returns {string[]} the holders swept */
export function sweepPending(stateDir, { now = Date.now(), maxAgeMs = 15 * 60000, release = releaseCores } = {}) {
  const swept = [];
  for (const e of readPending(stateDir)) {
    if (now - e.ts <= maxAgeMs) continue;
    release({ holder: e.holder });
    rmSync(path.join(pendingDir(stateDir), `${e.holder}.json`), { force: true });
    swept.push(e.holder);
  }
  return swept;
}

export { holderOk };
