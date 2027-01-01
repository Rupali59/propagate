// lib/core/launch.mjs — what a package-manager call launches (moved from hooks/background-guard.mjs, propagate#645, so the
// instance check reads commands the same way the test-runner rule does). Node builtins only.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { baseName, expandHome, skipFlags } from "./shell.mjs";

/** After a launcher (npx, npm exec, pnpm [exec|dlx], yarn, bunx, bun x): the index of what it launches, else null. */
export function launched(w, i) {
  const n = baseName(w[i]);
  if (n === "npx" || n === "bunx") return skipFlags(w, i + 1, ["-p", "--package"]);
  if (n === "npm" && (w[i + 1] === "exec" || w[i + 1] === "x")) return skipFlags(w, i + 2, ["-p", "--package", "-w", "--workspace"]);
  if (n === "bun" && w[i + 1] === "x") return skipFlags(w, i + 2);
  if (n === "pnpm" || n === "yarn") {
    let j = skipFlags(w, i + 1, ["-C", "--dir", "--cwd", "--filter", "-F"]);
    if (w[j] === "exec" || w[j] === "dlx" || (n === "yarn" && w[j] === "run")) j = skipFlags(w, j + 1);
    return j;
  }
  return null;
}

/** The `package.json` script a `npm|pnpm|yarn|bun` call would run, as `{body, dir}`, or null (anything unresolved fails open). */
export function packageScript(w, i, at) {
  const pm = baseName(w[i]);
  if (!["npm", "pnpm", "yarn", "bun"].includes(pm)) return null;
  let dir = at, workspace = null;
  const pos = [];
  for (let j = i + 1; j < w.length && w[j] !== "--"; j++) {
    const [flag, inline] = w[j].split(/=(.*)/s);
    const value = () => inline ?? w[++j] ?? "";
    if (["--prefix", "-C", "--dir", "--cwd"].includes(flag)) dir = path.resolve(dir, expandHome(value()));
    else if (flag === "--workspace" || flag === "--filter" || flag === "-F" || (flag === "-w" && pm === "npm")) workspace = value();
    else if (!w[j].startsWith("-")) pos.push(w[j]);
  }
  let name = null;
  if (pos[0] === "run" || pos[0] === "run-script") name = pos[1];
  else if (pm !== "bun" && (pos[0] === "t" || pos[0] === "tst")) name = "test";
  else if (pm === "npm") name = pos[0] === "test" ? "test" : null;
  else if (pm !== "bun" && !["exec", "dlx", "x"].includes(pos[0])) name = pos[0];
  if (!name) return null;
  if (workspace !== null) {
    dir = path.resolve(dir, workspace);
    if (!existsSync(path.join(dir, "package.json"))) return null;
  }
  try {
    for (let n = 0; n < 40; n++) {
      const f = path.join(dir, "package.json");
      if (existsSync(f)) {
        const body = JSON.parse(readFileSync(f, "utf8")).scripts?.[name];
        return typeof body === "string" ? { body, dir } : null;
      }
      const up = path.dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
  } catch { /* unreadable package.json: fail open */ }
  return null;
}
