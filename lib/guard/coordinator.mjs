/**
 * The coordinator rule (propagate#641): a MAIN session plans, reviews and merges; code is written by dispatched lanes.
 * `coordinatorEdit` judges Edit|Write|NotebookEdit (hooks/coordinator-guard.mjs: ask), `coordinatorBash` judges a Bash
 * command (inside hooks/background-guard.mjs: deny). Both assume the caller already returned for a subagent.
 *
 * GUARDED: a code file (CODE_EXT, or a config that executes) inside a git checkout or worktree, or under
 * ~/.claude/dev-mods. NOT guarded: docs, data files, the session scratchpad, anything outside a checkout, a background
 * session that `sessions new` created, and a repo with a `.coordinator-off` file whose first line gives the reason.
 *
 * NOT SEEN by the Bash reader: a program the session runs (a generator, a formatter, a script file), `eval`, `xargs`,
 * `find -exec`, `rm -r <dir>`, a target holding `$VAR` or a substitution, `git checkout`/`restore` with no source ref,
 * MCP file tools. `[[ a > b.js ]]` reads as a redirect. An inline interpreter is judged by text: a write call plus a
 * quoted code path anywhere in it.
 *
 * Node builtins only, and nothing is read until a code target exists: the Bash half runs on every command.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { stateDir } from "../core/paths.mjs";
import { SHELLS, baseName, cdTarget, dirAfter, dropHeredocs, escapeOk, expandHome, programAt, shellHeredocs, shellOperand, shellSegments, skipFlags } from "../core/shell.mjs";

const CODE_EXT = /\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts|py|go|rs|dart|sh|bash|zsh|css|scss|html|vue|svelte|sql|swift|kt|java|rb|php|c|h|cpp|m|lua|pl|astro|tf|ipynb|plist)$/i;
const CODE_NAME = new Set(["package.json", "hooks.json", "Makefile", "Dockerfile", "pyproject.toml", "Cargo.toml"]);

/** Is this path a code file, or a config that executes? By name only; where it sits is judged by `place`. */
export function isCodePath(p) {
  const name = path.basename(p);
  return CODE_EXT.test(name) || CODE_NAME.has(name) || /(?:^|\/)\.githooks\/[^/]+$/.test(p) || /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(p);
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

export function gitRoot(p) {
  let d = p;
  for (let n = 0; n < 60; n++) {
    if (existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/** The parent of `git rev-parse --git-common-dir`, read from the worktree's `.git` file (no spawn). */
export function mainCheckout(root) {
  try {
    const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(path.join(root, ".git"), "utf8"))?.[1].trim();
    if (!gitdir) return null;
    const dir = path.resolve(root, gitdir);
    return path.dirname(path.resolve(dir, readFileSync(path.join(dir, "commondir"), "utf8").trim()));
  } catch {
    return null; // a plain checkout: `.git` is a directory
  }
}

function optedOut(root) {
  return [root, mainCheckout(root)].some((d) => {
    if (!d) return false;
    try { return readFileSync(path.join(d, ".coordinator-off"), "utf8").split("\n")[0].trim().length > 0; } catch { return false; }
  });
}

const isScratchpad = (p) => /\/claude-[^/]*\/(?:.*\/)?scratchpad(?:\/|$)/.test(p);

/**
 * Where a target sits: `{rel, off}` when it is guarded ground (`off`: the repo opted out), else null. `rel` is relative
 * to the checkout or the dev-mods directory, never absolute.
 */
function place(abs) {
  if (isScratchpad(abs)) return null;
  const mods = path.join(homedir(), ".claude", "dev-mods");
  if (abs.startsWith(mods + path.sep)) return { rel: path.relative(mods, abs), off: false };
  const root = gitRoot(abs);
  return root ? { rel: path.relative(root, abs) || ".", off: optedOut(root) } : null;
}

/** Was this session started by `sessions new` (spare quota too)? Those are not the foreground work. */
export function isBackgroundSession(sessionId, stateDirPath) {
  if (!sessionId) return false;
  let text;
  try {
    text = readFileSync(path.join(stateDirPath, "sessions", "assoc.jsonl"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
  const created = new Set();
  const linked = [];
  for (const line of text.split("\n")) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (typeof ev?.rowKey !== "string") continue;
    if (ev.event === "created") created.add(ev.rowKey);
    else if (ev.event === "associate" && ev.row?.sessionId === sessionId) linked.push(ev.rowKey);
  }
  if (linked.some((k) => created.has(k))) return true;
  // `created` carries no session id. Its row key is `background:<id>:<pid>`, and <id> is the session id's first block.
  return [...created].some((k) => {
    const id = k.split(":")[1];
    return /^[0-9a-f]{8}$/.test(id ?? "") && sessionId.startsWith(`${id}-`);
  });
}

const HOW = "a main session coordinates and a lane writes the code (rule:model-routing, rule:delegation-criteria). Brief one: propagate brief <owner/repo#N> --repo <dir> --tasks <file> --units N";

/** Does this `package.json` edit change what runs? Falls back to the text when the result cannot be parsed. */
function touchesScripts(file, ti) {
  const oldS = String(ti.old_string ?? ""), newS = String(ti.new_string ?? "");
  if (oldS.includes('"scripts"') || newS.includes('"scripts"')) return true;
  try {
    const before = readFileSync(file, "utf8");
    const after = ti.replace_all ? before.split(oldS).join(newS) : before.replace(oldS, () => newS);
    const scripts = (t) => JSON.stringify(JSON.parse(t).scripts ?? null);
    return scripts(before) !== scripts(after);
  } catch {
    return false;
  }
}

/** @returns {{action: "ask"|"allow-escape", reason?: string, rel: string}|null} null: nothing to say. */
export function coordinatorEdit(input, { stateDirPath = stateDir() } = {}) {
  if (!["Edit", "Write", "NotebookEdit"].includes(input?.tool_name)) return null;
  const ti = input.tool_input ?? {};
  const f = ti.file_path ?? ti.notebook_path;
  if (!f) return null;
  const abs = path.resolve(input.cwd || process.cwd(), expandHome(f));
  if (!isCodePath(abs)) return null;
  if (input.tool_name === "Edit" && path.basename(abs) === "package.json" && !touchesScripts(abs, ti)) return null;
  const at = place(abs);
  if (!at || isBackgroundSession(input.session_id, stateDirPath)) return null;
  if (at.off) return { action: "allow-escape", rel: at.rel, why: "repo opt-out" };
  return { action: "ask", rel: at.rel, reason: `${at.rel} is a code file: ${HOW}. Approve only for an exception; a repo with no lanes can add .coordinator-off (first line: why).` };
}

// ── Bash ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A word as an absolute path, or null when it cannot be known (a variable, a substitution, an unknown cwd). */
function resolveWord(at, word) {
  if (!word || /[$`]/.test(word)) return null;
  const p = expandHome(word);
  if (path.isAbsolute(p)) return path.resolve(p);
  return at ? path.resolve(at, p) : null;
}

/** Positional words, skipping flags; a flag named in `withValue` takes the next word. Everything after `--` is kept. */
function positionals(args, withValue = []) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return out.concat(args.slice(i + 1).filter(Boolean));
    if (withValue.includes(a)) i++;
    else if (a && !(a.startsWith("-") && a.length > 1)) out.push(a);
  }
  return out;
}

const valueOf = (args, names) => {
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s);
    if (names.includes(flag)) return inline ?? args[i + 1] ?? "";
  }
  return null;
};

/** cp, mv, install, rsync and `git mv`. `force`: judged guarded by what it moves, not by the destination's name. */
function copyWrites(name, args, at) {
  if (name === "rsync" && args.some((a) => a === "--dry-run" || /^-[A-Za-z]*n/.test(a))) return [];
  if (name === "install" && args.includes("-d")) return [];
  const withValue = { install: ["-m", "-o", "-g"], rsync: ["-e", "--exclude", "--include", "--filter", "-f", "--rsync-path", "--exclude-from"] }[name] ?? [];
  const into = name === "rsync" ? null : valueOf(args, ["-t", "--target-directory"]);
  const words = positionals(args, into === null ? withValue : [...withValue, "-t", "--target-directory"]);
  const dest = into ?? words.pop();
  if (!dest || !words.length || (name === "rsync" && /^[^/]*:/.test(dest))) return [];
  const destAbs = resolveWord(at, dest);
  const intoDir = into !== null || words.length > 1 || dest.endsWith("/") || (destAbs !== null && isDir(destAbs));
  const out = [];
  for (const s of words) {
    const src = resolveWord(at, s);
    const directory = s.endsWith("/") || (src !== null && isDir(src));
    const code = isCodePath(src ?? s);
    const final = destAbs === null ? null : intoDir ? path.join(destAbs, path.basename(s)) : destAbs;
    if (final && (directory || code || isCodePath(final))) out.push({ path: final, force: true });
    if (name === "mv" && src && (code || directory)) out.push({ path: src, force: true });
  }
  return out;
}

function gitWrites(args, at) {
  let base_ = at, i = 0;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    if (args[i] === "-C") base_ = resolveWord(base_, args[++i]);
    else if (["-c", "--namespace", "--config-env"].includes(args[i])) i++;
  }
  const sub = args[i], rest = args.slice(i + 1);
  const has = (...f) => rest.some((a) => f.includes(a));
  const whole = base_ ? [{ path: base_, force: true }] : [];
  const paths = (words) => words.map((w) => {
    const p = resolveWord(base_, w);
    return p && { path: p, force: isDir(p) };
  }).filter(Boolean);
  if (sub === "apply") return has("--check", "--stat", "--numstat", "--summary") ? [] : whole;
  if (sub === "am" || sub === "cherry-pick") return has("--abort", "--quit") ? [] : whole;
  if (sub === "rm") return has("--cached", "-n", "--dry-run") ? [] : paths(positionals(rest));
  if (sub === "mv") return has("-n", "--dry-run") ? [] : copyWrites("mv", rest, base_);
  if (sub === "checkout") {
    const dd = rest.indexOf("--");
    return dd >= 0 && positionals(rest.slice(0, dd), ["-b", "-B"]).length ? paths(rest.slice(dd + 1)) : [];
  }
  if (sub === "restore") {
    if (!rest.some((a) => /^(?:--source(?:=|$)|-s)/.test(a)) || (has("--staged", "-S") && !has("--worktree", "-W"))) return [];
    return paths(positionals(rest, ["--source", "-s"]));
  }
  return [];
}

const WRITE_CALL = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|cpSync|renameSync|rename|unlink|unlinkSync|rmSync|truncateSync|write_text|write_bytes)\b|\.write(?:lines)?\s*\(|\bopen\s*\([^\n]*?,\s*(?:mode\s*=\s*)?["'][rbt+]*[wax]|\b(?:shutil\.(?:copy\w*|move)|os\.(?:rename|replace|remove|unlink))\b|\bFile\.(?:write|delete|rename)\b/;

/** An inline or heredoc script: its quoted code paths, when it also holds a write call. */
function inlineWrites(code, at) {
  if (!WRITE_CALL.test(String(code).replace(/\b(?:process|sys)\.std(?:out|err)\.write\b/g, ""))) return [];
  return [...String(code).matchAll(/(?=["'`]([^"'`\s]+)["'`])/g)]
    .map((m) => resolveWord(at, m[1]))
    .filter((p) => p && isCodePath(p))
    .map((p) => ({ path: p }));
}

const INTERPRETER = /^(?:python[\d.]*|node|perl|ruby)$/;

/** Heredoc bodies that python, node, perl or ruby reads as its script (`python3 - <<EOF`, `cat <<EOF | node`). */
function interpreterHeredocs(command) {
  const lines = String(command).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const ids = [...lines[i].matchAll(/(?<!<)<<(?!<)-?\s*(?:'"'"'|['"])?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
    if (!ids.length) continue;
    const fed = shellSegments(lines[i]).some((w) => {
      const p = programAt(w, 0);
      if (!INTERPRETER.test(baseName(w[p] ?? ""))) return false;
      const first = w.slice(p + 1).find((a) => !a.startsWith("<") && !(a.startsWith("-") && a.length > 1));
      return first === undefined || first === "-" || ids.includes(first);
    });
    for (const id of ids) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== id) j++;
      if (j >= lines.length) return out;
      if (fed) out.push({ body: lines.slice(i + 1, j).join("\n"), before: lines.slice(0, i + 1).join("\n") });
      i = j;
    }
  }
  return out;
}

/** The files one simple command writes, redirects aside. */
function programWrites(w, at, depth) {
  let i = programAt(w, 0);
  if (baseName(w[i] ?? "") === "sudo") i = programAt(w, skipFlags(w, i + 1, ["-u", "-g"]));
  if (i >= w.length) return [];
  const name = baseName(w[i]), args = w.slice(i + 1);
  const files = (words) => words.map((x) => resolveWord(at, x)).filter(Boolean).map((p) => ({ path: p }));

  if (SHELLS.has(name)) {
    const op = shellOperand(w, i);
    return op.inline !== undefined ? bashWrites(op.inline, at, depth + 1) : [];
  }
  if (name === "sed" || name === "gsed") {
    if (!args.some((a) => /^-[A-Za-z]*i|^--in-place/.test(a))) return [];
    const scripted = args.some((a) => a === "-e" || a === "-f" || a.startsWith("--expression"));
    return files(positionals(args, ["-e", "-f"]).slice(scripted ? 0 : 1));
  }
  if ((name === "perl" || name === "ruby") && args.some((a) => /^-[pnlaswW0]*i/.test(a))) {
    return files(positionals(args, args.filter((a) => /^-[A-Za-z]*e$/.test(a))));
  }
  if (name === "node" || /^python[\d.]*$/.test(name)) {
    const flags = name === "node" ? /^(?:-e|-p|-pe|--eval|--print)$/ : /^-[A-Za-z]*c$/;
    for (let j = 0; j < args.length && args[j].startsWith("-") && args[j] !== "-"; j++) {
      const [flag, inline] = args[j].split(/=(.*)/s);
      if (flags.test(flag)) return inlineWrites(inline ?? args[j + 1] ?? "", at);
    }
    return [];
  }
  if (name === "tee") return files(positionals(args));
  if (["cp", "mv", "install", "rsync"].includes(name)) return copyWrites(name, args, at);
  if (name === "rm") return files(positionals(args));
  if (name === "ln") {
    if (!args.some((a) => /^-[A-Za-z]*f|^--force$/.test(a))) return [];
    const words = positionals(args);
    return words.length > 1 ? files([words.at(-1)]) : files(words.map((x) => path.basename(x)));
  }
  if (name === "dd") return files(args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3)));
  if (name === "truncate") return files(positionals(args, ["-s", "-r", "--size", "--reference"]));
  if (name === "patch") return args.includes("--dry-run") || args.includes("--check") || !at ? [] : [{ path: at, force: true }];
  if (name === "git") return gitWrites(args, at);
  return [];
}

/** Every file this script writes, as `{path, force?}` with an absolute path. */
export function bashWrites(text, cwd, depth = 0) {
  if (depth > 4) return [];
  const found = [
    ...shellHeredocs(text).flatMap(({ body, before }) => bashWrites(body, dirAfter(before, cwd), depth + 1)),
    ...interpreterHeredocs(text).flatMap(({ body, before }) => inlineWrites(body, dirAfter(before, cwd))),
  ];
  let at = cwd;
  const outer = []; // the directory to return to when a `( ... )` subshell closes
  for (const raw of shellSegments(dropHeredocs(text), { redirects: true })) {
    for (let n = /^\(*/.exec(raw[0] ?? "")[0].length; n > 0; n--) outer.push(at);
    const w = raw.map((x) => x.replace(/^\(+|\)+$/g, "")).filter((x, k) => x || raw[k] === "");
    for (const body of raw.subs) found.push(...bashWrites(body, at, depth + 1));
    for (const r of raw.redirects) {
      const p = resolveWord(at, r.target.replace(/\)+$/, ""));
      if (p) found.push({ path: p });
    }
    if (w[0] === "cd") {
      const to = cdTarget(w);
      at = to === null ? homedir() : to === "-" ? null : resolveWord(at, to);
    } else found.push(...programWrites(w, at, depth));
    for (let n = /\)*$/.exec(raw.at(-1) ?? "")[0].length; n > 0 && outer.length; n--) at = outer.pop();
  }
  return found;
}

/** The reason an escape gives, with paths removed and cut short: the log holds no path and no command. */
const whyOf = (command) => (/#\s*coordinator-ok:\s*([^\n]*)/.exec(command)?.[1] ?? "").replace(/\S*\/\S*/g, "<path>").trim().slice(0, 120);

/**
 * @returns {{deny: boolean, reason?: string, extra: object}|null} null: nothing to say. FAILS OPEN with one error row.
 */
export function coordinatorBash(input, { stateDirPath = stateDir() } = {}) {
  try {
    const command = String(input?.tool_input?.command ?? "");
    const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const hits = bashWrites(command, cwd)
      .filter((t) => t.force || isCodePath(t.path))
      .map((t) => place(t.path))
      .filter(Boolean);
    if (!hits.length || isBackgroundSession(input.session_id, stateDirPath)) return null;
    const hit = hits.find((h) => !h.off);
    if (!hit) return { deny: false, extra: { tool: "Bash", target: hits[0].rel, why: "repo opt-out" } };
    const bare = dropHeredocs(command);
    if (escapeOk(bare, "coordinator")) return { deny: false, extra: { tool: "Bash", target: hit.rel, why: whyOf(bare) } };
    return { deny: true, extra: { tool: "Bash", target: hit.rel }, reason: `this command writes code (${hit.rel}): ${HOW}. For one deliberate exception (a verification mutation) add \`# coordinator-ok: <why>\`; a repo with no lanes can add .coordinator-off` };
  } catch (e) {
    logCoordinatorError(stateDirPath, e);
    return null;
  }
}

/**
 * One error row in the hook-errors file the broadcast hooks use (`logHookError`'s pattern, not its module: this one loads
 * on every Bash call). The error's code or name only, because a message can carry a path.
 */
export function logCoordinatorError(dir, e, hook = "coordinator-guard") {
  try {
    const d = path.join(dir, "broadcast");
    mkdirSync(d, { recursive: true });
    appendFileSync(path.join(d, "hook-errors.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), hook, error: String(e?.code ?? e?.name ?? "error") })}\n`);
  } catch {
    // nothing more to do
  }
}
