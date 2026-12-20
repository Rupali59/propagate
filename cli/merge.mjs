/**
 * merge.mjs — `propagate merge batch [gate|land] ...` (#510). Logic is lib/merge/batch.mjs; this file parses
 * arguments, wires gh, git and test-queue, and prints. Exit: 0 ok, 1 refused or red, 2 could not run.
 */
import { spawnSync } from "node:child_process";

import { makeGh } from "../lib/broadcast/gh.mjs";
import { stateDir as defaultStateDir } from "../lib/core/paths.mjs";
import { queueDir } from "../lib/report/test-queue.mjs";
import { defaultRun, primaryOf } from "../lib/worktrees/harness.mjs";
import { parseGithubRemote } from "../lib/tasks/plan.mjs";
import { build, dryRun, gate, land } from "../lib/merge/batch.mjs";

const USAGE = "merge: usage: merge batch <pr>... [--apply] [--json] | merge batch gate <id> [--profile <p>] [--suite <cmd>] | merge batch land <id> [--apply]";
const VALUE_FLAGS = ["--profile", "--suite", "--repo"];

function parse(argv) {
  const vals = {};
  const pos = [];
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply" || a === "--json") flags.add(a);
    else if (VALUE_FLAGS.includes(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return { error: USAGE };
      vals[a] = v;
      i++;
    } else if (a.startsWith("--")) return { error: USAGE };
    else pos.push(a);
  }
  return { vals, pos, flags };
}

/** The default queue runner: `test-queue run --profile <p> -- <suite>` in the batch worktree, output to our stderr. */
function defaultRunQueue({ cwd, profile, suite }) {
  const r = spawnSync("test-queue", ["run", "--profile", profile, "--", ...suite], { cwd, stdio: ["ignore", 2, 2], timeout: 3600000 });
  return { exit: r.status ?? 1 };
}

export async function mergeCmd(args, inject = {}) {
  const out = inject.out ?? ((s) => console.log(s));
  const err = inject.err ?? ((s) => console.error(s));
  if (args[0] !== "batch") {
    err(USAGE);
    return 2;
  }
  const sub = args[1] === "gate" || args[1] === "land" ? args[1] : null;
  const p = parse(args.slice(sub ? 2 : 1));
  if (p.error) {
    err(p.error);
    return 2;
  }
  const run = inject.run ?? defaultRun;
  const gh = inject.gh ?? makeGh();
  const cwd = inject.cwd ?? process.cwd();
  let root;
  try {
    root = inject.root ?? primaryOf(run, cwd);
  } catch (e) {
    err(`merge batch: ${e.message}`);
    return 2;
  }
  const stateDir = inject.stateDir ?? defaultStateDir();
  const remote = run("git", ["-C", root, "remote", "get-url", "origin"], { capture: true });
  const repo = p.vals["--repo"] ?? inject.repo ?? (remote.status === 0 ? parseGithubRemote(remote.out) : null);
  if (!repo) {
    err("merge batch: could not tell which GitHub repo origin is (give --repo owner/name)");
    return 2;
  }
  let res;
  if (sub === "gate") {
    if (p.pos.length !== 1) {
      err(USAGE);
      return 2;
    }
    const suite = p.vals["--suite"] ? p.vals["--suite"].split(/\s+/).filter(Boolean) : ["npm", "test"];
    res = gate({ run, stateDir, queueDirPath: inject.queueDir ?? queueDir(), id: p.pos[0], profile: p.vals["--profile"] ?? "full", suite, runQueue: inject.runQueue ?? defaultRunQueue });
  } else if (sub === "land") {
    if (p.pos.length !== 1) {
      err(USAGE);
      return 2;
    }
    res = land({ gh, run, root, stateDir, id: p.pos[0], apply: p.flags.has("--apply"), sleep: inject.sleep, clock: inject.clock });
  } else {
    const prs = p.pos.map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
    if (!prs.length || prs.some(Number.isNaN)) {
      err(USAGE);
      return 2;
    }
    res = p.flags.has("--apply") ? build({ gh, run, root, repo, prs, stateDir, session: inject.session ?? "session" }) : dryRun({ gh, run, root, repo, prs });
  }
  if (p.flags.has("--json")) out(JSON.stringify({ code: res.code, lines: res.lines }));
  else for (const l of res.lines) (res.code === 0 ? out : err)(l);
  return res.code;
}
