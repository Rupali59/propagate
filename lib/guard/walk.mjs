// lib/guard/walk.mjs — the simple commands of a Bash call, each with the directory it runs in (propagate#644). Follows
// `cd`, subshells, substitutions, `bash -c` and heredocs fed to a shell. A `cd` to a variable leaves the directory
// unknown (`at: null`), as the coordinator check does. NOT seen: `eval`, `xargs`, a script file, `ssh`.
import { homedir } from "node:os";
import path from "node:path";

import { ASSIGN, SHELLS, baseName, dirAfter, dropHeredocs, expandHome, programAt, shellHeredocs, shellOperand, shellSegments, skipFlags } from "../core/shell.mjs";

/** `word` as an absolute directory from `at`, or null when it cannot be known. */
export function resolveDir(at, word) {
  if (!word || /[$`]/.test(word)) return null;
  const p = expandHome(word);
  if (path.isAbsolute(p)) return path.resolve(p);
  return at ? path.resolve(at, p) : null;
}

/** `[{w, i, at, env}]`: the words, the index of the program word, its directory, and the assignments it runs under. */
export function simpleCommands(text, cwd, depth = 0, inherited = {}) {
  if (depth > 4) return [];
  const out = shellHeredocs(text).flatMap(({ body, before }) => simpleCommands(body, dirAfter(before, cwd ?? "/"), depth + 1, inherited));
  const exported = { ...inherited };
  let at = cwd;
  const outer = []; // the directory to return to when a `( ... )` subshell closes
  // redirects leave the words, so `git push > log` is still a bare push
  for (const raw of shellSegments(dropHeredocs(text), { redirects: true })) {
    for (let n = /^\(*/.exec(raw[0] ?? "")[0].length; n > 0; n--) outer.push(at);
    const w = raw.map((x) => x.replace(/^\(+|\)+$/g, "")).filter(Boolean);
    for (const body of raw.subs) out.push(...simpleCommands(body, at, depth + 1, exported));
    if (w[0] === "cd" || w[0] === "pushd") {
      const to = w.slice(1).find((a) => !a.startsWith("-") || a === "-");
      at = to === undefined ? homedir() : to === "-" ? null : resolveDir(at, to);
    } else if (w.length) {
      let i = programAt(w, 0);
      if (baseName(w[i] ?? "") === "sudo") i = programAt(w, skipFlags(w, i + 1, ["-u", "-g"]));
      const env = { ...exported };
      for (const a of w.slice(0, i).filter((x) => ASSIGN.test(x))) env[a.slice(0, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
      if (w[i] === "export") for (const a of w.slice(i + 1).filter((x) => ASSIGN.test(x))) exported[a.slice(0, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
      else if (i >= w.length) Object.assign(exported, env); // a bare assignment stays for the rest of the script
      else if (SHELLS.has(baseName(w[i])) && shellOperand(w, i).inline !== undefined) out.push(...simpleCommands(shellOperand(w, i).inline, at, depth + 1, env));
      else out.push({ w, i, at, env });
    }
    for (let n = /\)*$/.exec(raw.at(-1) ?? "")[0].length; n > 0 && outer.length; n--) at = outer.pop();
  }
  return out;
}
