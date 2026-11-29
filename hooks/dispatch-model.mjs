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
import { diskGuard, capGuard } from "../lib/lanes/guards.mjs";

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
  const out = { refs: [], notes: [], overrides: [], moves: [], assoc: null };
  if (input?.tool_name !== "Agent" && input?.tool_name !== "Task") return out;
  const prompt = String(input?.tool_input?.prompt ?? "");
  // LANE-START GUARDS (#463), code lanes only. `guards` is {statfs, lanes, limits}: null skips them (the pure callers that
  // predate them), main() always passes it. Disk first, then the cap; a deny moves nothing and records nothing.
  if (guards) {
    const noWrite = noWriteAgentTypes();
    if (!noWrite.has(normalizeAgentType(input?.tool_input?.subagent_type))) {
      const disk = diskGuard({ dir: typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd(), statfs: guards.statfs, limits: guards.limits, prompt });
      if (disk.deny) {
        out.deny = disk.deny;
        return out;
      }
      if (disk.note) out.notes.push(disk.note);
      const cap = capGuard({ lanes: guards.lanes, limits: guards.limits, prompt, noWrite });
      if (cap.deny) {
        out.deny = cap.deny;
        return out;
      }
      if (cap.note) out.notes.push(cap.note);
    }
  }
  const marker = extractMarker(prompt);
  if (marker) {
    if (!marker.ref) {
      out.notes.push(`model not checked: ${marker.problem}`);
      return out;
    }
    out.refs = [marker.ref]; // the served issue; every other cited issue is reading material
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

/** The guards' inputs, read once per dispatch: limits (config + env), statfs, and the live registry. */
async function laneGuards(state) {
  let config = {};
  try {
    config = (await import("../lib/core/config.mjs")).CONFIG ?? {};
  } catch {
    /* an unreadable config means the defaults, as everywhere */
  }
  const { laneLimits } = await import("../lib/lanes/guards.mjs");
  const { liveLanes, liveDir } = await import("../lib/lanes/live.mjs");
  return { statfs: statfsSync, limits: laneLimits({ config }), lanes: liveLanes(liveDir(state)) };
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
    const guards = await laneGuards(stateDir());
    const file = path.join(dir, "items.json");
    const snapshot = readSnapshot(file);
    const d = decide(input, snapshot, new Date(), guards);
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
    if (notes.length) emit({ additionalContext: `propagate dispatch-model: ${notes.join("; ")}` });
  } catch (e) {
    emit({ additionalContext: `propagate dispatch-model: hook error, dispatch allowed UNCHECKED: ${e?.message ?? e}` });
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
