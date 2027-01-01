// lib/guard/branch.mjs — names a new branch that does not follow the convention (propagate#646). WARN ONLY: it adds
// context and logs a row, and never decides; whether to deny waits on what the rows show. A branch that already exists
// is not checked. `.branch-names` at a repo's root (line 1 the reason, then one allowed prefix per line) adds that
// repo's own prefixes. Runs inside hooks/background-guard.mjs. Builtins only.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { conforms, createdBranch } from "../core/branch-names.mjs";
import { baseName, dropHeredocs, escapeOk } from "../core/shell.mjs";
import { gitRoot, logCoordinatorError } from "./coordinator.mjs";
import { resolveDir, simpleCommands } from "./walk.mjs";

function declared(root) {
  try {
    return readFileSync(path.join(root, ".branch-names"), "utf8").split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  } catch {
    return [];
  }
}

/** Whether `name` is already a local or remote-tracking branch of the repo at `dir`. */
function exists(dir, name) {
  const out = execFileSync("git", ["-C", dir, "for-each-ref", "--count=1", "--format=%(refname)", `refs/heads/${name}`, `refs/remotes/*/${name}`],
    { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
  return out.trim() !== "";
}

export function branchCheck(input, { stateDirPath } = {}) {
  const none = { decision: null, rule: "branch-name", extra: {}, rows: [] };
  const row = (event, extra = {}) => ({ event, rule: "branch-name", extra });
  try {
    const command = String(input?.tool_input?.command ?? "");
    const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const bad = [];
    for (const c of simpleCommands(command, cwd)) {
      if (baseName(c.w[c.i]) !== "git") continue;
      const made = createdBranch(c.w.slice(c.i + 1));
      if (!made || /[$`*]/.test(made.name) || conforms(made.name)) continue;
      const dir = made.dirs.reduce(resolveDir, c.at);
      const root = dir ? gitRoot(dir) : null;
      if (!root || declared(root).some((p) => made.name.startsWith(p)) || exists(root, made.name)) continue;
      bad.push(made.name);
    }
    if (!bad.length) return none;
    if (escapeOk(dropHeredocs(command), "branch")) return { ...none, rows: [row("allow-escape")] };
    return {
      ...none,
      rows: [row("warn", { why: "branch name does not follow the convention" })],
      context: `branch ${bad.map((n) => `\`${n}\``).join(", ")} does not follow <type>/<issue>-<slug> (rule:branch-and-worktree-names). `
        + "Create it with scripts/worktree-new.sh, which takes only conforming names, or rename it with `git branch -m`. "
        + "A repo with its own prefixes lists them in .branch-names at its root. (escape: # branch-ok: why)",
    };
  } catch (e) {
    logCoordinatorError(stateDirPath, e, "branch-name");
    return { ...none, rows: [row("blind", { why: "error" })] };
  }
}
