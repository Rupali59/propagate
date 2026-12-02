/**
 * lib/rules/trigger-coverage.mjs — can every triggered rule actually reach its hook? (propagate#543)
 *
 * `rule-guard --selftest` proves each rule's `trigger:` matches its own `fires_on:`. It never asked whether the hook is REGISTERED
 * for that tool call: `rule:doppler-holds-config` declared a Bash trigger while hooks.json admitted only `Bash(*vercel*)`, so the
 * rule loaded, passed its selftest, and could never fire. This check closes that gap: for each rule with a `trigger:`, some
 * hooks.json registration of rule-guard must admit its `fires_on` through BOTH the matcher (tool name) and the `if` condition.
 *
 * The tool is read off the `fires_on` shape, the same normalisation `subjectOf` in hooks/rule-guard.mjs applies: `Agent …` is an
 * Agent dispatch, `ExitPlanMode …` the plan-approval proxy, anything else a Bash command. An `if` on a non-Bash registration is
 * not evaluated, so it is treated as NOT admitting (a conservative failure, never a silent pass).
 *
 * FLOOR: with no triggered rule the scan is blind, not clean, and that is reported as a problem.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadTriggeredRules } from "../../hooks/rule-guard.mjs";

export const HOOKS_JSON = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "hooks.json");

/** A Claude Code permission glob (`*` = anything) as an anchored regex. */
function globToRegExp(glob) {
  return new RegExp(`^${glob.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s");
}

export function toolOf(firesOn) {
  if (/^Agent /.test(firesOn)) return "Agent";
  if (/^ExitPlanMode\b/.test(firesOn)) return "ExitPlanMode";
  return "Bash";
}

/** Every PreToolUse registration of rule-guard: `{matcher, if}`. */
export function ruleGuardRegistrations(manifest) {
  const out = [];
  for (const group of manifest?.hooks?.PreToolUse ?? []) {
    for (const h of group.hooks ?? []) {
      if (/\/rule-guard\.mjs/.test(h.command ?? "")) out.push({ matcher: group.matcher ?? "", if: h.if ?? null });
    }
  }
  return out;
}

export function admits(reg, tool, subject) {
  const matcher = reg.matcher;
  if (matcher && matcher !== "*" && !new RegExp(`^(?:${matcher})$`).test(tool)) return false;
  if (!reg.if) return true;
  const m = /^(\w+)\((.*)\)$/s.exec(reg.if);
  if (!m || m[1] !== tool || tool !== "Bash") return false;
  return globToRegExp(m[2]).test(subject);
}

/**
 * @returns {{count: number, problems: string[]}}
 */
export function triggerCoverage({ rulesDir, hooksFile = HOOKS_JSON } = {}) {
  const problems = [];
  const { entries, unreadable } = loadTriggeredRules(rulesDir);
  if (unreadable) problems.push(`rules dir unreadable — ${unreadable}`);
  if (entries.length === 0) {
    problems.push("coverage scan found 0 triggered rules — the scan has gone blind, it has not found nothing");
    return { count: 0, problems };
  }
  let regs;
  try {
    regs = ruleGuardRegistrations(JSON.parse(readFileSync(hooksFile, "utf8")));
  } catch (e) {
    problems.push(`hooks.json unreadable — ${e.message}`);
    return { count: entries.length, problems };
  }
  if (regs.length === 0) problems.push("hooks.json registers rule-guard on no PreToolUse matcher — no triggered rule can fire");
  for (const e of entries) {
    if (!e.firesOn) continue; // the selftest already reports a missing fires_on
    const tool = toolOf(e.firesOn);
    if (!regs.some((r) => admits(r, tool, e.firesOn))) {
      problems.push(`${e.id}: no hooks.json registration admits its fires_on (${tool}: ${JSON.stringify(e.firesOn)}) — the rule loads and can never fire`);
    }
  }
  return { count: entries.length, problems };
}
