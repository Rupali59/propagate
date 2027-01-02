/**
 * lib/guard/result.mjs — one result contract and one serializer for the Bash PreToolUse guards (propagate#659).
 *
 *   GuardResult = { decision?: "deny"|"ask", reason?, hook, context?, systemMessage?, appends?: Array<() => void> }
 *
 * `reason` and `context` are the FINAL text: a guard's prefix (`propagate broadcast-gate: …`) is added by that guard's
 * adapter, never here. `appends` are log writes the caller runs; they are never serialized. `allow`, `defer` and
 * `continue: false` cannot be expressed: `merge` and `serialize` throw on them.
 *
 * NODE BUILTINS ONLY: every guard and the dispatcher share this file, so it is the shared point of failure.
 */
import { writeSync } from "node:fs";

/** Context and systemMessage join in this order, unknown hooks first, so the gotcha text is always last. */
export const CONTEXT_ORDER = Object.freeze(["background-guard", "rule-guard", "gotcha-guard"]);

function check(result) {
  const d = result.decision;
  if (d !== undefined && d !== null && d !== "deny" && d !== "ask") throw new Error(`guard result: decision ${JSON.stringify(d)} cannot be expressed`);
  if ("continue" in result) throw new Error("guard result: `continue` cannot be expressed");
  return result;
}

/** The stdout of one result: "" when it says nothing. No cap: Claude Code moves an oversized string to a file itself. */
export function serialize(result) {
  if (!result) return "";
  const { decision, reason, context, systemMessage } = check(result);
  const specific = decision || context;
  if (!specific && !systemMessage) return "";
  return JSON.stringify({
    ...(systemMessage ? { systemMessage } : {}),
    ...(specific
      ? {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            ...(decision ? { permissionDecision: decision, permissionDecisionReason: reason } : {}),
            ...(context ? { additionalContext: context } : {}),
          },
        }
      : {}),
  });
}

/**
 * Several results, given in table order, as one. Any deny wins and carries ONLY the deny reasons: context and
 * systemMessage are dropped, because the command does not run. Otherwise any ask wins and keeps both.
 */
export function merge(results) {
  const all = results.filter(Boolean).map(check);
  const appends = all.flatMap((r) => r.appends ?? []);
  const reasons = (decision) => all.filter((r) => r.decision === decision).map((r) => r.reason).join("\n\n");
  if (all.some((r) => r.decision === "deny")) return { hook: "bash-pre", decision: "deny", reason: reasons("deny"), appends };
  const ranked = all.toSorted((a, b) => CONTEXT_ORDER.indexOf(a.hook) - CONTEXT_ORDER.indexOf(b.hook));
  const join = (key) => ranked.map((r) => r[key]).filter(Boolean).join("\n");
  const context = join("context");
  const systemMessage = join("systemMessage");
  return {
    hook: "bash-pre",
    ...(all.some((r) => r.decision === "ask") ? { decision: "ask", reason: reasons("ask") } : {}),
    ...(context ? { context } : {}),
    ...(systemMessage ? { systemMessage } : {}),
    appends,
  };
}

/** Write all of `text` to `fd`: stdout to a pipe can take part of it, or answer EAGAIN. */
export function writeAll(fd, text, write = writeSync) {
  const buf = Buffer.from(text);
  let at = 0;
  while (at < buf.length) {
    try {
      at += write(fd, buf, at, buf.length - at);
    } catch (e) {
      if (e.code !== "EAGAIN") throw e;
    }
  }
}
