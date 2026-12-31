/**
 * Is this hook payload from a subagent (or in-process teammate)? The discriminator is `agent_id`, NOT `agent_type`:
 * `agent_type` is also present in a main session started with `--agent` (hooks docs, "Common input fields").
 */
export const isSubagent = (input) => typeof input?.agent_id === "string" && input.agent_id.length > 0;
