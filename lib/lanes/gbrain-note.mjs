/**
 * GBRAIN CODE TOOLS (#524, moved to SubagentStart by #556). A general-purpose or Explore lane gets ONE line of context at its
 * start: load gbrain's code_def, code_refs and code_blast with ToolSearch and use them before grepping for a symbol or editing a
 * function. Never a refusal, and never a rewrite of the Agent call: auto mode refuses a hook-rewritten input (#556).
 *
 * The brief is NOT available at SubagentStart (the payload carries agent_id and agent_type, not the prompt), so the old rule
 * "skip when the brief already names code_def" cannot apply: a lane whose brief names the tools gets the line too.
 */
export function gbrainLine(type) {
  const t = String(type || "general-purpose").replace(/^propagate:/, "");
  if (t !== "general-purpose" && t !== "Explore") return null;
  return "gbrain: load code_def, code_refs and code_blast with ToolSearch (select:mcp__gbrain__code_def,mcp__gbrain__code_refs,mcp__gbrain__code_blast) and use them before grepping for a symbol or editing a function (#524)";
}
