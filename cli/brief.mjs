/**
 * `propagate brief <owner/repo#N> --repo <dir> --tasks <file> ...` (propagate#153): print a lane brief the dispatch hook accepts.
 * Read-only: the brief goes to stdout, advice and notes to stderr. Exit 0 printed, 1 refused (nothing on stdout), 2 could not run.
 * The builder and its rules: lib/lanes/brief.mjs.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { buildBrief, PREAMBLE_SCHEMA } from "../lib/lanes/brief.mjs";
import { AGENTS_DIR, noWriteAgentTypes } from "../lib/lanes/agent-types.mjs";
import { gitRootOf, readLaneChecks } from "../lib/lanes/lane-checks.mjs";
import { hubStateDir } from "../lib/core/hub-state.mjs";

const USAGE =
  'usage: propagate brief <owner/repo#N> --repo <dir> --tasks <file> [--agent-type <t>] [--units <n>] [--owner <tag>] [--type <conventional type>] [--slug <words>] [--plan <path>] [--live-smoke "<cmd>" | --live-smoke-reason "<why>"] [--model-reason "<why>"] [--attempt <n>] [--json] | --schema';

const VALUE_FLAGS = {
  "--repo": "repo", "--tasks": "tasksFile", "--agent-type": "agentType", "--units": "units", "--owner": "owner", "--type": "type",
  "--slug": "slug", "--plan": "plan", "--live-smoke": "liveSmoke", "--live-smoke-reason": "liveSmokeReason", "--model-reason": "modelReason", "--attempt": "attempt",
};

/** @param {string[]} args argv after `brief` @returns {Promise<number>} */
export async function briefCmd(args, inject = {}) {
  const out = inject.out ?? ((s) => process.stdout.write(s));
  const err = inject.err ?? ((s) => console.error(s));
  const o = {};
  let json = false;
  let schema = false;
  let ref = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") json = true;
    else if (a === "--schema") schema = true;
    else if (Object.hasOwn(VALUE_FLAGS, a) && args[i + 1] !== undefined) o[VALUE_FLAGS[a]] = args[++i];
    else if (!a.startsWith("--") && ref === null) ref = a;
    else { err(`brief: unknown or incomplete argument ${a}\n${USAGE}`); return 2; }
  }
  if (schema) { out(`${PREAMBLE_SCHEMA}\n`); return 0; }
  if (ref === null) { err(`brief: an issue (owner/repo#N) is required\n${USAGE}`); return 2; }
  const { HUB_ROOT } = await import("../lib/core/config.mjs");
  const { stateDir } = await import("../lib/core/paths.mjs");
  const io = inject.io ?? {
    readFile: (p) => readFileSync(p, "utf8"),
    exists: (p) => existsSync(p),
    run: spawnSync,
    noWrite: () => noWriteAgentTypes(),
    hubStateDir,
    readLaneChecks,
    now: () => new Date(),
  };
  const r = buildBrief(
    { ...o, ref, hubRoot: inject.hubRoot !== undefined ? inject.hubRoot : HUB_ROOT, stateDir: inject.stateDir ?? stateDir(), cwdRoot: inject.cwdRoot !== undefined ? inject.cwdRoot : gitRootOf(process.cwd()), ghBin: process.env.PROPAGATE_GH_BIN || "gh", agentsDir: AGENTS_DIR },
    io,
  );
  for (const line of r.stderr) err(line);
  if (r.exit !== 0) return r.exit;
  out(json ? `${JSON.stringify({ brief: r.brief, advice: r.advice, notes: r.stderr, files: r.files }, null, 2)}\n` : r.brief);
  return 0;
}
