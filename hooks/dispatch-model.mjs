#!/usr/bin/env node
/**
 * PreToolUse (Agent|Task) — check a subagent dispatch against its issue's Model field, and move the item to
 * In progress (propagate#265 part 3, #214 part 2).
 *
 * WHY. `rule:model-routing` is a rule sessions follow, and 50 of 110 measured dispatches inherited the parent's
 * model. The board's Model field says what the item needs; this hook refuses a dispatch that disagrees, unless the
 * prompt states a reason. DECISIONS 2026-11-13 "an item's Model is decided by 'is it decided?'".
 *
 * NO GRAPHQL READ. `day open` writes `<stateDir>/day/items.json` (lib/report/day.mjs buildDaySnapshot), so a
 * dispatch costs no read. A missing, unreadable or not-from-today snapshot, an unnamed issue, or an item not on a
 * board is ALLOWED and SAID so ("not checked"), never passed silently (rule:discernment-checks §2).
 *
 * THE SERVED ISSUE (#346, #273). A prompt may cite many issues as reading material; only the one the dispatch serves is
 * checked, moved, overridden or associated. It comes from a marker line first: `issue: owner/repo#N`, or `issue: #N`
 * resolved against the one repo the prompt names. Without a marker the text is used only when it names exactly one
 * issue; with several the dispatch is refused and the marker asked for. Cited issues are never touched.
 *
 * AN OMITTED `model` IS A MISMATCH: the subagent would inherit the parent's model. It is an absent key in
 * tool_input (verified live 2026-08-28, see hooks/hooks.json rule-guard).
 *
 * THE ONE WRITE. On an allow, an item in Backlog or Ready is set to In progress (one updateProjectV2ItemFieldValue
 * through `gh api graphql`, 5 s timeout; PROPAGATE_GH_BIN overrides the binary for tests). A deny writes nothing; In
 * progress, In review and Done are never written. A failed write is reported and the dispatch is still allowed.
 * After a successful write the snapshot's status for that item is updated so a second dispatch does not write again.
 *
 * THE OTHER WRITE (#318). An allowed dispatch for a board item also associates the DISPATCHING session with that item's
 * goal and item (one `associate` line in `<stateDir>/sessions/assoc.jsonl`, rowKey `session:<session_id>`), so
 * `propagate sessions` and `day open` show it without anyone running `assoc`. A session that already has an
 * association on a DIFFERENT item is moved: newest wins (#442, which supersedes "never overwrites"); the same item is a no-op and it says it skipped. The hook cannot read `claude agents` (nothing
 * outside lib/sessions/live.mjs runs claude), which is why the key is the session id and not a row key; the sessions
 * view joins on `row.sessionId`.
 *
 * FAILS OPEN ON ITS OWN BUGS, LOUDLY: any exception allows the dispatch and says so in additionalContext.
 * Exit code is always 0.
 */
import { readFileSync, statfsSync, writeFileSync, renameSync, mkdirSync, appendFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { associateSession, existingAssociation, readSnapshot } from "../lib/sessions/assoc-write.mjs";
import { gitRootOf, readLaneChecks, LANE_CHECKS_FILE } from "../lib/lanes/lane-checks.mjs";
import { noWriteAgentTypes, normalizeAgentType } from "../lib/lanes/agent-types.mjs";
import { diskGuard } from "../lib/lanes/guards.mjs";
import { TEST_COMMAND, resolveUnits, quotaGuard, coresRefusal, admitCores, newHolder, writePending, sweepPending, findSessionAncestor, parentAlive, releaseCores } from "../lib/lanes/admission.mjs";

// Re-exported: tests and callers import these from here (they moved to lib/sessions/assoc-write.mjs, #442).
export { associateSession, existingAssociation };

export const MOVE_FROM = Object.freeze(["Backlog", "Ready"]);
const REPO = "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Issue refs named by a prompt, as `owner/repo#n`, in first-seen order and de-duplicated.
 * `owner/repo#n` and github.com/owner/repo/issues/n always count. A bare `#n` counts only when the prompt names
 * exactly one repository (an explicit ref or a github.com/owner/repo URL), because with two it is ambiguous.
 */
export function extractRefs(prompt) {
  const text = String(prompt ?? "");
  const refs = [];
  const repos = new Set();
  const add = (r) => {
    if (!refs.includes(r)) refs.push(r);
  };
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z0-9_./-])(${REPO})#(\\d+)\\b`, "g"))) {
    repos.add(m[1]);
    add(`${m[1]}#${m[2]}`);
  }
  for (const m of text.matchAll(new RegExp(`github\\.com/(${REPO})/issues/(\\d+)\\b`, "g"))) {
    repos.add(m[1]);
    add(`${m[1]}#${m[2]}`);
  }
  for (const m of text.matchAll(new RegExp(`github\\.com/(${REPO})(?![A-Za-z0-9_.-])`, "g"))) repos.add(m[1].replace(/\.git$/, ""));
  if (repos.size === 1) {
    const [only] = repos;
    for (const m of text.matchAll(/(?<![A-Za-z0-9_/#&])#(\d+)\b/g)) add(`${only}#${m[1]}`);
  }
  return refs;
}

/**
 * The explicit served-issue marker: a line `issue: owner/repo#N`, or `issue: #N` resolved against the one repo the
 * prompt names. @returns {{ref: string|null, problem?: string}|null} null when the prompt has no marker line.
 */
export function extractMarker(prompt) {
  const m = new RegExp(`^[ \\t]*issue:[ \\t]*(?:(${REPO})#(\\d+)|#(\\d+))[ \\t]*$`, "im").exec(String(prompt ?? ""));
  if (!m) return null;
  if (m[1]) return { ref: `${m[1]}#${m[2]}` };
  const repos = new Set(extractRefs(prompt).map((r) => r.slice(0, r.lastIndexOf("#"))));
  for (const u of String(prompt).matchAll(new RegExp(`github\\.com/(${REPO})(?![A-Za-z0-9_.-])`, "g"))) repos.add(u[1].replace(/\.git$/, ""));
  if (repos.size === 1) return { ref: `${[...repos][0]}#${m[3]}` };
  return { ref: null, problem: `\`issue: #${m[3]}\` has no repo: the prompt names ${repos.size} repositories, so write \`issue: owner/repo#${m[3]}\`` };
}

/**
 * LIVE SMOKE (#409). A code lane on the propagate repo must carry `live-smoke: <real-data command>` or
 * `live_smoke_reason: <why not>` in its brief, so its report pastes real output instead of a claim.
 * READ-ONLY agent types cannot write code and are exempt. Derived from agents/*.md: an agent whose `tools:`
 * frontmatter lists none of Edit, Write or NotebookEdit (Bash is allowed: a reviewer may run commands, not edit).
 * The built-ins below have no agent file here, so they are an explicit list; the harness defines them as read-only.
 */
// The no-write list lives in lib/lanes/agent-types.mjs, once: the guards and the live-lane registry all import it.
export const readOnlyAgentTypes = noWriteAgentTypes;

function liveSmokeDeny(input, prompt, ref) {
  if (!/\/propagate#\d+$/.test(ref)) return null;
  const type = String(input?.tool_input?.subagent_type ?? "general-purpose").replace(/^propagate:/, "");
  if (readOnlyAgentTypes().has(type)) return null;
  if (/^[ \t]*live-smoke:[ \t]*\S/im.test(prompt) || /^[ \t]*live_smoke_reason:[ \t]*\S/im.test(prompt)) return null;
  return (
    `${ref} is a propagate issue and this dispatch (${type}) can write code, but the brief has no live smoke (#409). ` +
    `Add a line \`live-smoke: <command that runs the change against real data>\` (the lane's report must paste its output), ` +
    `or \`live_smoke_reason: <why there is nothing to smoke>\`.`
  );
}

/**
 * LANE CHECKS (#453). When the repo the dispatch runs in (the git root above the payload's `cwd`) has a `.lane-checks`
 * file, a code lane must carry `lane-checks: <command it will run>` or `lane_checks_reason: <why not>`, so its report
 * proves it ran the repo's pre-report checks. Read-only agent types are exempt, as with live smoke. No `.lane-checks`,
 * no payload `cwd` or no served issue means there is nothing to enforce, and that is not an error. Gates never read the file.
 */
function laneChecksDeny(input, prompt, ref) {
  const cwd = input?.cwd;
  if (typeof cwd !== "string" || !cwd) return null;
  const root = gitRootOf(cwd);
  if (!root || readLaneChecks(root) === null) return null;
  const type = String(input?.tool_input?.subagent_type ?? "general-purpose").replace(/^propagate:/, "");
  if (readOnlyAgentTypes().has(type)) return null;
  if (/^[ \t]*lane-checks:[ \t]*\S/im.test(prompt) || /^[ \t]*lane_checks_reason:[ \t]*\S/im.test(prompt)) return null;
  return (
    `${ref} is served from a repo with a ${LANE_CHECKS_FILE} file and this dispatch (${type}) can write code, but the brief has no lane checks (#453). ` +
    `Add a line \`lane-checks: <the command the lane runs before it reports, e.g. propagate lane-checks>\` (the report must paste its output), ` +
    `or \`lane_checks_reason: <why there is nothing to check>\`.`
  );
}

/**
 * TEST TIMEOUT LINE (#533). A code lane whose brief names a test or suite command but carries no timeout guidance gets a
 * WARNING (never a deny). The harness moves a subagent's foreground command to the background at about 180 s and resumes the
 * lane when it completes; the failure that remains is a lane reporting early (it has ONE report). "Timeout guidance" is
 * `--max-run`, or the word `timeout` within 40 characters of a digit on the same line. Read-only agent types are exempt.
 */
const TIMEOUT_GUIDANCE = /--max-run\b|\btimeout\b[^\n]{0,40}\d|\d[^\n]{0,40}\btimeout\b/i;
export function timeoutNote(prompt, type) {
  if (readOnlyAgentTypes().has(type)) return null;
  if (!TEST_COMMAND.test(prompt) || TIMEOUT_GUIDANCE.test(prompt)) return null;
  return (
    "WARNING: the brief names a test or suite command but gives no timeout guidance (#533). Add a line: run tests in the foreground " +
    "with an explicit timeout of 600000 ms through `test-queue run --profile lane --max-run 540`; if the harness moves the command to " +
    "the background, wait for its completion notice, do not poll and do not report early (a lane has one report)."
  );
}

/**
 * GBRAIN CODE TOOLS (#524). A lane dispatch for a served issue (general-purpose or Explore) gets ONE line APPENDED TO ITS BRIEF: load
 * gbrain's code_def, code_refs and code_blast with ToolSearch and use them before grepping for a symbol or editing a function.
 * Never a refusal. A brief that already names `code_def`, `code_refs` or `code_blast` is left alone.
 */
export function gbrainNote(prompt, type) {
  if (type !== "general-purpose" && type !== "Explore") return null;
  if (/\bcode_(?:def|refs|blast)\b/.test(prompt)) return null;
  return "gbrain: load code_def, code_refs and code_blast with ToolSearch (select:mcp__gbrain__code_def,mcp__gbrain__code_refs,mcp__gbrain__code_blast) and use them before grepping for a symbol or editing a function (#524)";
}

const actualModel = (input) => {
  const m = input?.tool_input?.model;
  return typeof m === "string" && m.trim() ? m.trim().toLowerCase() : null;
};
const matches = (expected, actual) => actual !== null && actual.includes(expected);

/**
 * The pure decision.
 * @param {object} input the hook payload
 * @param {object|null} snapshot parsed items.json, or null when missing or unreadable
 * @param {Date} now
 * @returns {{refs: string[], deny?: string, notes: string[], overrides: object[], moves: object[]}}
 */
export function decide(input, snapshot, now = new Date(), guards = null) {
  const out = decideInner(input, snapshot, now, guards);
  if (out.deny) {
    out.admit = null; // a refused dispatch never asks for units
    out.promptLine = null; // and never rewrites the brief
  }
  return out;
}

function decideInner(input, snapshot, now, guards) {
  const out = { refs: [], notes: [], overrides: [], laneOverrides: [], moves: [], assoc: null, admit: null, promptLine: null };
  if (input?.tool_name !== "Agent" && input?.tool_name !== "Task") return out;
  const prompt = String(input?.tool_input?.prompt ?? "");
  // LANE-START GUARDS (#463, #529). `guards` is {statfs, limits, quota}: null skips them (the pure callers that predate them),
  // main() always passes it. Order: disk (code lanes only), then quota, then the declared units. A deny moves nothing and records
  // nothing. The core admission itself is a side effect, so decide() only REQUESTS it (`out.admit`); main() makes the call after
  // every other refusal has settled, so a refused dispatch never holds units.
  if (guards) {
    const noWrite = noWriteAgentTypes();
    const type = normalizeAgentType(input?.tool_input?.subagent_type);
    const readOnly = noWrite.has(type);
    if (!readOnly) {
      const disk = diskGuard({ dir: typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd(), statfs: guards.statfs, limits: guards.limits, prompt });
      if (disk.deny) {
        out.deny = disk.deny;
        return out;
      }
      if (disk.note) out.notes.push(disk.note);
    }
    const u = resolveUnits({ prompt, readOnly, type });
    out.notes.push(...u.notes);
    const reason = /^[ \t]*lane_cap_reason:[ \t]*(\S.*)$/im.exec(prompt)?.[1].trim() ?? null;
    if (reason) out.laneOverrides.push({ event: "lane_cap_reason", reason, units: u.units, subagent_type: input?.tool_input?.subagent_type ?? null });
    if (guards.quota !== undefined) {
      const quota = quotaGuard({ quota: guards.quota, units: u.units, overridden: reason });
      if (quota.deny) {
        out.deny = quota.deny;
        return out;
      }
      if (quota.note) out.notes.push(quota.note);
    }
    if (u.units >= 1) out.admit = { units: u.units, override: reason };
  }
  const tn = timeoutNote(prompt, normalizeAgentType(input?.tool_input?.subagent_type));
  if (tn) out.notes.push(tn);
  const marker = extractMarker(prompt);
  if (marker) {
    if (!marker.ref) {
      out.notes.push(`model not checked: ${marker.problem}`);
      return out;
    }
    out.refs = [marker.ref]; // the served issue; every other cited issue is reading material
    const g = gbrainNote(prompt, normalizeAgentType(input?.tool_input?.subagent_type));
    if (g) out.promptLine = g; // appended to the LANE's brief by main() through updatedInput (#524)
    const smoke = liveSmokeDeny(input, prompt, marker.ref);
    if (smoke) {
      out.deny = smoke;
      return out;
    }
    const laneChecks = laneChecksDeny(input, prompt, marker.ref);
    if (laneChecks) {
      out.deny = laneChecks;
      return out;
    }
  } else {
    out.refs = extractRefs(prompt);
    if (out.refs.length > 1) {
      out.deny =
        `this prompt names several issues (${out.refs.join(", ")}) and no served issue, so the hook will not guess which one it serves. ` +
        `Add a line \`issue: owner/repo#N\` naming the issue this dispatch serves.`;
      return out; // a deny moves nothing and records nothing
    }
  }
  if (!out.refs.length) return out;

  const gen = snapshot && typeof snapshot.generatedAt === "string" ? new Date(snapshot.generatedAt) : null;
  if (!gen || Number.isNaN(gen.getTime()) || ymd(gen) !== ymd(now) || typeof snapshot.items !== "object" || !snapshot.items) {
    out.notes.push("model not checked: no day snapshot from today (run propagate day open)");
    return out;
  }

  const actual = actualModel(input);
  const reason = /^\s*model_reason:[ \t]*(\S.*)$/im.exec(prompt)?.[1].trim() ?? null;
  const denied = [];
  const checked = [];
  for (const ref of out.refs) {
    const item = snapshot.items[ref];
    if (!item) {
      out.notes.push(`not checked: ${ref} is not on a board`);
      continue;
    }
    const expected = typeof item.model === "string" && item.model.trim() ? item.model.trim().toLowerCase() : null;
    if (!expected) {
      out.notes.push(`model not checked: ${ref} has no Model field`);
    } else if (!matches(expected, actual)) {
      if (reason) out.overrides.push({ ref, expected, actual, reason, subagent_type: input.tool_input?.subagent_type ?? null });
      else {
        denied.push(
          `${ref}'s Model is ${expected}; this dispatch ${actual ? `uses ${actual}` : "names no model, so the subagent would inherit the parent's"}. ` +
            `Pass model: "${expected}", or add a line \`model_reason: <why>\` to the prompt.`,
        );
        continue;
      }
    }
    checked.push([ref, item]);
  }
  if (denied.length) {
    out.deny = denied.join(" ");
    return out; // a deny moves nothing and records nothing
  }
  for (const [ref, item] of checked) {
    if (!out.assoc && typeof item.goal === "string" && /^G\d+$/.test(item.goal)) out.assoc = { item: ref, goal: item.goal };
    if (MOVE_FROM.includes(item.status) && item.projectId && item.itemId && item.statusFieldId && item.inProgressOptionId) {
      out.moves.push({ ref, projectId: item.projectId, itemId: item.itemId, statusFieldId: item.statusFieldId, optionId: item.inProgressOptionId });
    }
  }
  return out;
}

const q = (s) => JSON.stringify(String(s));

/** One Status -> In progress write. @returns {{ok: boolean, error?: string}} */
export function moveToInProgress(m, gh = process.env.PROPAGATE_GH_BIN || "gh") {
  const mutation =
    `mutation{updateProjectV2ItemFieldValue(input:{projectId:${q(m.projectId)},itemId:${q(m.itemId)},` +
    `fieldId:${q(m.statusFieldId)},value:{singleSelectOptionId:${q(m.optionId)}}}){projectV2Item{id}}}`;
  const r = spawnSync(gh, ["api", "graphql", "-f", `query=${mutation}`], { encoding: "utf8", timeout: 5000 });
  if (r.error) return { ok: false, error: r.error.code === "ETIMEDOUT" ? "timed out after 5 s" : r.error.code || r.error.message };
  if (r.status !== 0) return { ok: false, error: String(r.stderr || r.stdout).trim().split("\n")[0] || `gh exited ${r.status}` };
  try {
    const res = JSON.parse(r.stdout);
    if (res.errors?.length) return { ok: false, error: res.errors.map((e) => e.message).join("; ") };
  } catch {
    /* gh printed no JSON: exit 0 is the signal */
  }
  return { ok: true };
}

/** Atomic: temp file, then rename. */
function writeSnapshot(file, snapshot) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2));
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The guards' inputs, read once per dispatch: limits (config + env), statfs, and the quota reading (the samples through `day open`'s computation). */
async function laneGuards() {
  let config = {};
  try {
    config = (await import("../lib/core/config.mjs")).CONFIG ?? {};
  } catch {
    /* an unreadable config means the defaults, as everywhere */
  }
  const { laneLimits } = await import("../lib/lanes/guards.mjs");
  return { statfs: statfsSync, limits: laneLimits({ config }), quota: await readQuota() };
}

/** Quota from claude-usage-widget's samples: the SAME computation `day open` runs (loadWidget + sampleChecks). Never throws. */
async function readQuota() {
  try {
    const { INTEGRATIONS } = await import("../lib/core/config.mjs");
    const { samplesPath } = await import("../lib/core/costs.mjs");
    const { parseSamples } = await import("../lib/report/sprint-plan.mjs");
    const { loadWidget } = await import("../cli/sprint.mjs");
    const { quotaOf } = await import("../lib/lanes/admission.mjs");
    const w = await loadWidget(INTEGRATIONS.usageWidgetDir);
    let raw = "";
    let samplesNote = null;
    try {
      raw = readFileSync(samplesPath(), "utf8");
    } catch (e) {
      samplesNote = e?.code === "ENOENT" ? "no samples file" : `samples file unreadable (${e?.code || e})`;
    }
    return quotaOf({ rows: parseSamples(raw).rows, now: Date.now(), widget: w.widget, widgetMissing: w.missing, samplesNote });
  } catch (e) {
    return { state: "unknown", reason: `the quota reading failed (${e?.message ?? e})` };
  }
}

/**
 * The core admission, after decide() allowed the dispatch. Granted: the holder is written as pending, for lane-live to claim
 * at SubagentStart. Refused: a deny (unless `lane_cap_reason`, logged). Could not ask (no test-queue, unreadable cores): a
 * warning and the dispatch goes through UNADMITTED; it is never reported as free.
 * @returns {{deny?: string, note?: string}}
 */
export function admitDispatch({ d, input, state, admit = admitCores, find = findSessionAncestor, sweep = sweepPending }) {
  try {
    sweep(state);
  } catch {
    /* a failed sweep is not a reason to refuse a dispatch */
  }
  const holder = newHolder(input?.session_id);
  const parent = find();
  const r = admit({ units: d.admit.units, holder, pid: parent?.pid });
  if (r.state === "granted") {
    const w = writePending(state, { holder, session_id: input?.session_id, agent_type: input?.tool_input?.subagent_type, units: d.admit.units });
    return { note: `admitted ${d.admit.units} unit(s) as ${holder}${w.ok ? "" : ` (pending file not written: ${w.why}; the units are released only by the queue's pid reap)`}` };
  }
  if (r.state === "refused") {
    if (d.admit.override) return { note: `core admission overridden: ${r.text}; reason: ${d.admit.override}` };
    return { deny: coresRefusal({ units: d.admit.units, text: r.text }) };
  }
  return { note: `WARNING: could not check cores: ${r.text}; dispatch allowed UNADMITTED (never read as free)` };
}

/** Lanes whose parent session ended or whose TTL passed still hold units: give them back (idempotent). @returns {number} how many releases were attempted */
export function releaseExpired(lanes, release = releaseCores) {
  let n = 0;
  for (const l of lanes?.expired ?? []) {
    if (typeof l.holder === "string" && l.holder) {
      release({ holder: l.holder });
      n++;
    }
  }
  return n;
}

async function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    process.exit(0); // unreadable payload: not ours to judge, and a guard must not wedge the session
  }
  if (input?.tool_name !== "Agent" && input?.tool_name !== "Task") process.exit(0);
  const emit = (hookSpecificOutput) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...hookSpecificOutput } }));
  try {
    const { stateDir } = await import("../lib/core/paths.mjs");
    const dir = path.join(stateDir(), "day");
    const guards = await laneGuards();
    try {
      // #517: a lane whose parent session ended (or whose TTL passed) is expired, not counted, and gives its units back.
      const { liveLanes, liveDir } = await import("../lib/lanes/live.mjs");
      releaseExpired(liveLanes(liveDir(stateDir()), { parentAlive }));
    } catch {
      /* the reap is best effort; the queue's own pid reap is the backstop */
    }
    const file = path.join(dir, "items.json");
    const snapshot = readSnapshot(file);
    const d = decide(input, snapshot, new Date(), guards);
    if (!d.deny && d.admit) {
      const a = admitDispatch({ d, input, state: stateDir() });
      if (a.deny) d.deny = a.deny;
      else if (a.note) d.notes.push(a.note);
    }
    if (d.deny) {
      emit({ permissionDecision: "deny", permissionDecisionReason: `propagate dispatch-model: ${d.deny}` });
      process.exit(0);
    }
    const notes = [...d.notes];
    if (d.overrides.length) {
      mkdirSync(dir, { recursive: true });
      const ts = new Date().toISOString();
      appendFileSync(path.join(dir, "overrides.jsonl"), d.overrides.map((o) => JSON.stringify({ ts, ...o })).join("\n") + "\n");
      notes.push(`model override recorded for ${d.overrides.map((o) => o.ref).join(", ")}`);
    }
    if (d.laneOverrides.length) {
      mkdirSync(dir, { recursive: true });
      const ts = new Date().toISOString();
      appendFileSync(path.join(dir, "overrides.jsonl"), d.laneOverrides.map((o) => JSON.stringify({ ts, ...o })).join("\n") + "\n");
      notes.push("lane_cap_reason recorded (an emergency override, not the normal path: declare `units: N`)");
    }
    let changed = false;
    for (const m of d.moves) {
      const r = moveToInProgress(m);
      if (r.ok) {
        snapshot.items[m.ref].status = "In progress";
        changed = true;
        notes.push(`${m.ref} moved to In progress`);
      } else {
        notes.push(`could not move ${m.ref} to In progress (dispatch allowed): ${r.error}`);
      }
    }
    if (d.assoc) {
      try {
        const sid = typeof input.session_id === "string" ? input.session_id : "";
        const a = associateSession(sid, { ...d.assoc, source: "dispatch", signal: "dispatch" }, stateDir());
        notes.push(a.written ? `session associated with ${d.assoc.item} (${d.assoc.goal})${a.from ? `, moved from ${a.from}` : ""}` : `session not associated (${a.why})`);
      } catch (e) {
        notes.push(`session not associated (${e.message}); dispatch allowed`);
      }
    }
    if (changed) {
      try {
        writeSnapshot(file, snapshot);
      } catch (e) {
        notes.push(`snapshot status not updated (${e.message}): a second dispatch may write again`);
      }
    }
    // #524: the line goes to the LANE by rewriting tool_input.prompt. updatedInput REPLACES the whole input, so every other field
    // is carried through. permissionDecision is deliberately OMITTED: "allow" would auto-approve a call that might otherwise prompt,
    // and "ask" would force a prompt on calls that would not. Omitted, the normal permission flow decides (hooks docs, PreToolUse
    // decision control: "Combine with allow to auto-approve, or ask to show the modified input"; omission is the one that does neither).
    const out = {};
    if (d.promptLine) {
      out.updatedInput = { ...input.tool_input, prompt: `${String(input.tool_input?.prompt ?? "").replace(/\s+$/, "")}\n\n${d.promptLine}` };
      notes.push("gbrain code-tools line appended to the lane brief (#524)");
    }
    if (notes.length) out.additionalContext = `propagate dispatch-model: ${notes.join("; ")}`;
    if (Object.keys(out).length) emit(out);
  } catch (e) {
    emit({ additionalContext: `propagate dispatch-model: hook error, dispatch allowed UNCHECKED: ${e?.message ?? e}` });
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
