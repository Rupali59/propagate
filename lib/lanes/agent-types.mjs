/**
 * lib/lanes/agent-types.mjs — which subagent types can write code (propagate#409, #453, #463).
 *
 * ONE LIST, imported by every guard that asks "is this a code lane?": dispatch-model's live-smoke, lane-checks, disk and
 * cap guards, and the live-lane registry's heavy count. READ-ONLY means an agent whose `tools:` frontmatter lists none of
 * Edit, Write or NotebookEdit (Bash is allowed: a reviewer may run commands, not edit), plus the harness built-ins
 * below, which have no agent file here and are defined read-only by the harness. HEAVY is the complement: not in this set.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUILTIN_READ_ONLY = Object.freeze(["Explore", "Plan"]);
const WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"];
export const AGENTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "agents");

/** @returns {Set<string>} the agent types that cannot edit files */
export function noWriteAgentTypes(dir = AGENTS_DIR) {
  const names = new Set(BUILTIN_READ_ONLY);
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md"));
  } catch {
    return names; // no agents dir: only the built-ins are known read-only
  }
  for (const f of files) {
    try {
      const fm = /^---\n([\s\S]*?)\n---/.exec(readFileSync(path.join(dir, f), "utf8"))?.[1] ?? "";
      const name = /^name:[ \t]*(\S+)/m.exec(fm)?.[1];
      const tools = /^tools:[ \t]*(.+)$/m.exec(fm)?.[1];
      if (name && tools && !WRITE_TOOLS.some((t) => new RegExp(`\\b${t}\\b`).test(tools))) names.add(name);
    } catch {
      /* an unreadable agent file is not exempt */
    }
  }
  return names;
}

/** The type as the hooks compare it: `propagate:` prefix dropped, a missing type is the general-purpose default. */
export const normalizeAgentType = (t) => String(t || "general-purpose").replace(/^propagate:/, "");

/** A code lane: not in the no-write set. */
export function isHeavyAgentType(type, noWrite = noWriteAgentTypes()) {
  return !noWrite.has(normalizeAgentType(type));
}
