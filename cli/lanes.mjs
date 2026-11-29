/**
 * `propagate lane-checks [--repo <dir>] [--json]` (propagate#453): run the repo's `.lane-checks`, the checks a lane
 * must run before it reports. Format and exit codes: lib/lanes/lane-checks.mjs. 0 pass, 1 a check failed, 2 could
 * not run (no file, an empty list, a missing path, a command that cannot start).
 */
import path from "node:path";

import { gitRootOf, runLaneChecks } from "../lib/lanes/lane-checks.mjs";

const USAGE = "usage: propagate lane-checks [--repo <dir>] [--json]";

/** @param {string[]} args argv after `lane-checks` @returns {Promise<number>} */
export async function laneChecksCmd(args, inject = {}) {
  const out = inject.out ?? ((s) => console.log(s));
  const err = inject.err ?? ((s) => console.error(s));
  let repo = null;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--json") json = true;
    else if (args[i] === "--repo" && args[i + 1] && !args[i + 1].startsWith("--")) repo = args[++i];
    else { err(`lane-checks: unknown argument ${args[i]}\n${USAGE}`); return 2; }
  }
  const root = gitRootOf(path.resolve(repo ?? process.cwd()));
  if (!root) { err(`lane-checks: ${repo ?? process.cwd()} is not inside a git repo`); return 2; }
  const r = runLaneChecks(root);
  if (json) { out(JSON.stringify({ root, ...r }, null, 2)); return r.exit; }
  if (r.reason) err(`lane-checks: ${r.reason}`);
  for (const e of r.entries) {
    out(`${e.status === "pass" ? "PASS" : e.status === "fail" ? "FAIL" : "ERROR"}  ${e.entry}${e.detail ? `\n      ${e.detail.replace(/\n/g, "\n      ")}` : ""}`);
  }
  if (!r.reason) out(`lane-checks: ${r.entries.filter((e) => e.status === "pass").length}/${r.entries.length} passed (exit ${r.exit})`);
  return r.exit;
}

/**
 * `propagate lanes live [--json]` (propagate#463): the live-lane registry `hooks/lane-live.mjs` keeps. Lists every
 * running lane (heavy or not, marked), and entries past the TTL as expired. Read-only. Exit 0; 2 when the registry
 * could not be read (a missing directory included: it says the hook has not run, which is not "no lanes").
 */
export async function lanesCmd(args, inject = {}) {
  const out = inject.out ?? ((s) => console.log(s));
  const err = inject.err ?? ((s) => console.error(s));
  const USAGE_LIVE = "usage: propagate lanes live [--json]";
  if (args[0] !== "live") { err(`lanes: ${args[0] ? `unknown subcommand ${args[0]}` : "needs a subcommand"}\n${USAGE_LIVE}`); return 2; }
  let json = false;
  for (const a of args.slice(1)) {
    if (a === "--json") json = true;
    else { err(`lanes live: unknown argument ${a}\n${USAGE_LIVE}`); return 2; }
  }
  const { liveLanes, liveDir, ageText } = await import("../lib/lanes/live.mjs");
  const { noWriteAgentTypes, isHeavyAgentType } = await import("../lib/lanes/agent-types.mjs");
  let dir = inject.dir;
  if (!dir) dir = liveDir((await import("../lib/core/paths.mjs")).stateDir());
  const r = liveLanes(dir, { now: inject.now ?? Date.now() });
  if (r.error) {
    if (json) out(JSON.stringify({ dir, error: r.error }, null, 2)); else err(`lanes live: ${r.error}`);
    return 2;
  }
  const noWrite = noWriteAgentTypes();
  const rows = (list, state) => list.map((l) => ({ ...l, state, heavy: isHeavyAgentType(l.agent_type, noWrite) }));
  const all = [...rows(r.live, "live"), ...rows(r.expired, "expired")];
  if (json) { out(JSON.stringify({ dir, live: rows(r.live, "live"), expired: rows(r.expired, "expired"), unreadable: r.unreadable }, null, 2)); return 0; }
  for (const l of all) out(`${l.state.padEnd(7)} ${l.heavy ? "heavy" : "light"}  ${l.agent_type || "unknown"}  ${l.agent_id}  ${ageText(l.ageMs)}${l.session_id ? `  session ${l.session_id.slice(0, 8)}` : ""}`);
  out(`lanes live: ${r.live.length} live (${r.live.filter((l) => isHeavyAgentType(l.agent_type, noWrite)).length} heavy), ${r.expired.length} expired${r.unreadable.length ? `, ${r.unreadable.length} unreadable: ${r.unreadable.join(", ")}` : ""}`);
  return 0;
}
