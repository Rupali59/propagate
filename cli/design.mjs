/**
 * design.mjs: `propagate design <sub>`, the design command group (propagate#528). Today: `design floor <owner/repo#pr>`.
 * `design deps` (#243) and the plan-approval check (#244) join this group later; their issues are linked from the PR.
 * Logic is lib/design/*.mjs; this file parses arguments, wires gh and prints. Read-only: it writes nothing.
 * Exit: 0 pass (or not a UI change), 1 a check failed, 2 it could not read or the arguments are wrong.
 */
import { makeGh } from "../lib/broadcast/gh.mjs";
import { readAndEvaluate } from "../lib/design/floor-read.mjs";

const USAGE = "design: usage: design floor <owner/repo#pr> [--json]";

export async function designCmd(args, inject = {}) {
  const out = inject.out ?? ((s) => console.log(s));
  const err = inject.err ?? ((s) => console.error(s));
  if (args[0] !== "floor") {
    err(USAGE);
    return 2;
  }
  const rest = args.slice(1);
  const json = rest.includes("--json");
  const pos = rest.filter((a) => a !== "--json");
  if (pos.length !== 1 || pos[0].startsWith("--")) {
    err(USAGE);
    return 2;
  }
  const res = readAndEvaluate({ gh: inject.gh ?? makeGh(), ref: pos[0] });
  if (json) out(JSON.stringify({ code: res.code, lines: res.lines, floor: res.result?.floor ?? null, ui_files: res.result?.uiFiles ?? [], failures: res.result?.failures ?? [], noted: res.result?.noted ?? [] }));
  else for (const l of res.lines) (res.code === 0 ? out : err)(l);
  return res.code;
}
