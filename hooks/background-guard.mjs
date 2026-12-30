#!/usr/bin/env node
/**
 * PreToolUse (Bash) — enforces rule:background-long-runs and rule:delegation-criteria §3 (propagate#224).
 *
 * WHY A HOOK. The rule was flouted "nearly every session" (Rupali, 2026-11-15) on commands that looked short: a
 * foreground `timeout: 500000` journey, a slow `doctor`, and `npm test > log &`, whose shell `&` hides the job from the
 * harness so no completion notice ever arrives. Prose failed four times; this is the mechanical check.
 *
 * MAIN SESSION VS SUBAGENT. The discriminator is `agent_id`, NOT `agent_type`. Hooks docs, "Common input fields"
 * (https://code.claude.com/docs/en/hooks, fetched 2026-11-15):
 *   agent_id:   "Unique identifier for the subagent or in-process teammate the hook fires in."
 *   agent_type: "Present when the session uses `--agent` or the hook fires inside a subagent."
 * `agent_type` also appears in a main session started with `--agent`, so keying on it would exempt that session.
 * VERIFIED: the two doc lines above. INFERRED, not captured: that `agent_id` is absent in a main session. propagate
 * logs no PreToolUse payload, so no real one was read; the docs imply the absence and do not state it.
 *
 * THE FOUR RULES (a Bash call is judged in this order)
 *   2. Any session: a shell `&` that backgrounds a command, or `nohup`. Deny: use run_in_background.
 *   3. Subagent with run_in_background true. Deny: a backgrounded subagent has ended, not paused.
 *   1. Main session, not run_in_background, and timeout >= 120000 or the command matches HEAVY. Deny: re-run in the
 *      background.
 *   5. Subagent running `test-queue run --profile gate|full`. Deny: gates run only in the main session (#428).
 *   4. Subagents are exempt from rule 1 (they must stay foreground, with a timeout).
 * TEST QUEUE (#428): `test-queue run --profile gate|full` and `scripts/test.sh|tool/test.sh gate|full` are HEAVY; lane
 * profiles are not.
 *
 * BARE TEST RUNNERS (propagate#633). A test run outside `test-queue run` is a deny (rule `bare-runner`), main session and
 * subagent, judged after the gate checks and before the timeout and HEAVY checks, so the first deny names the final form.
 * ACTIVE only when `test-queue` is on PATH and neither `CI` nor `TEST_QUEUE_HELD` is set; no repo marker is needed.
 * Scanned: the command, `bash -c` scripts, heredocs fed to a shell, `bash <file>` and `./<file>.sh` under 64 KB, and a
 * package script whose body is itself a bare runner. NOT seen: a program that calls a runner internally, git hooks,
 * `next build`, dev servers, turbo. Opt out per repo with `.test-queue-off` at the git root (first line: the reason).
 * Escape: `# tq-ok: <why>`, main session only. Both pass-throughs are logged as `allow-escape`. G56 still fires first.
 * Not a background `&`: `&&`, `2>&1`, `>&2`, `&>`, and anything inside quotes.
 *
 * THE TWO ENFORCED GOTCHAS (propagate#410). G56 and G72 used to be warnings in gotcha-guard.mjs; a warning was read and
 * the command run anyway, so both are denies here (gotcha-guard skips them now). Any session, main or subagent.
 *   G72: `git push` after a `git commit` / `node --test` / `npm test` step whose failure would not stop it. Unsafe: a `;`
 *        or newline after the step (unless `set -e` / `set -o errexit` came BEFORE it), or an `&&` that follows a pipe
 *        (unless `set -o pipefail` came before). Safe: a plain `&&` chain, `|| exit N` on the step.
 *   G56: `node --test` where the cwd or a path argument sits in a propagate checkout (nearest package.json `name` is
 *        "claude-propagate"; read from disk, never a hard-coded path) without a NON-EMPTY PROPAGATE_STATE_DIR in the same
 *        command (an empty one falls back to the production store, lib/core/paths.mjs).
 *   pgrep-loop (propagate#559): `pgrep -f` inside an `until`/`while` condition never ends (it matches its own shell).
 *   Escape: a `# G72-ok: <reason>`, `# G56-ok: <reason>` or `# pgrep-ok: <reason>` comment, reason non-empty.
 *   Heredoc bodies (`$(cat <<'EOF' ... EOF)`, `-F - <<EOF`) are dropped before parsing, so a commit message holding a
 *   newline or `;` cannot trigger. VERIFIED by tests: both denies and the allows. INFERRED: the payload carries `cwd`
 *   (hooks docs "Common input fields"); absent, process.cwd() is used.
 *
 * FAILS OPEN. An unreadable payload, or any bug here, exits 0 silently: a guard must not wedge the session.
 *
 * THE GUARD LOG (propagate#294). One row per `deny`, per `allow-bg` (a backgrounded main-session call that rule 1
 * would have denied in the foreground) and per `allow-escape` (a bare runner let through by `# tq-ok:` or
 * `.test-queue-off`), appended to `$PROPAGATE_STATE_DIR/guard/YYYY-MM.jsonl` (UTC month of `ts`):
 *   {ts, session, event, rule, label, program, command_hash, timeout_ms}
 * NEVER COMMAND TEXT. `label` comes from the fixed HEAVY or network table (or `&`/`nohup`), `program` is the bare first
 * word after every NAME=value prefix, and `command_hash` is 16 hex of the sha256 of the whitespace-normalised command. A
 * `SECRET=x npm test` or a `Bearer` header therefore never reaches disk.
 * ORDER: the decision goes to stdout FIRST, then the append runs in its own try. A failed append never changes the
 * decision. `mkdirSync` runs only on that logging path, so an install without `guard/` gets it on its first logged event.
 * The hook never prunes: `lib/guard/log.mjs` does, from the CLI (`day open`).
 */
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { stateDir as defaultStateDir } from "../lib/core/paths.mjs";
import { isMain } from "../lib/core/is-main.mjs";

export const TIMEOUT_MS = 120000;

const START = String.raw`^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`; // optional VAR=x prefixes
// propagate#300: `propagate` by any path whose basename is exactly `propagate` (`/abs/bin/propagate`, `./bin/propagate`).
// The basename must end at whitespace, so `/x/propagate-notes.sh` is not matched.
const PROPAGATE = String.raw`(?:(?:\S*/)?propagate\s+|node\s+\S*cli\.mjs\s+)`;
const escapeRe = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * DERIVED: every COMMANDS entry marked `network: true` (it reaches GitHub, so it takes minutes). A new network command
 * is covered by marking it in lib/core/commands.mjs; nothing here is edited (propagate#224, rule:derive-dont-curate).
 * `offline` flags (backlog --offline) exempt a call. The test asserts a floor and that every module calling gh is marked.
 */
export const networkFrom = (commands) => Object.freeze(
  Object.entries(commands)
    .filter(([, c]) => c.network === true)
    .map(([name, c]) => {
      const off = (c.offline ?? []).map(escapeRe);
      const guard = off.length ? String.raw`(?!.*(?:${off.join("|")})(?:\s|$))` : "";
      const words = name.split(" ").map(escapeRe).join(String.raw`\s+`);
      // propagate#434: the LONGEST registered name wins. A longer registered command that extends this one (`waiting gate-pass`
      // under `waiting`) is its own entry, so its class comes from that entry; a pattern matching only the parent made it network.
      const longer = Object.keys(commands).filter((k) => k.startsWith(name + " ")).map((k) => k.slice(name.length + 1).split(" ").map(escapeRe).join(String.raw`\s+`));
      const ext = longer.length ? String.raw`(?!\s+(?:${longer.join("|")})(?:\s|$))` : "";
      return {
        label: `${name} (reaches GitHub)`,
        re: new RegExp(START + PROPAGATE + words + String.raw`(?=\s|$)` + ext + guard),
        example: `propagate ${name}`,
        ...(c.gate === true ? { gate: true } : {}),
      };
    }),
);

/**
 * LAZY: the hook runs on every Bash call and importing COMMANDS cost ~57 ms, so it is imported only when the command text
 * could name a propagate command. `load` is injectable so a test can prove a plain command never triggers it.
 */
const NAMES_PROPAGATE = /\b(?:propagate|cli\.mjs)\b/;
let cached;
const defaultLoad = async () => (await import("../lib/core/commands.mjs")).COMMANDS;
export async function networkPatterns(load = defaultLoad) {
  if (load === defaultLoad) return (cached ??= networkFrom(await load()));
  return networkFrom(await load());
}

// propagate#428 (E3). A GATE run is `test-queue run --profile gate|full` (the profile may sit anywhere after `run`, as
// `--profile gate` or `--profile=gate`) or a project's wrapper `scripts/test.sh gate|full` / `tool/test.sh gate|full`.
// Lane profiles are NOT heavy: they stay foreground, in a main session and in a subagent.
const TEST_QUEUE_GATE = String.raw`(?:${PROPAGATE})?(?:\S*/)?test-queue\s+run\b(?=.*--profile[=\s]+(?:gate|full)\b)`;
const gateRunRe = new RegExp(START + TEST_QUEUE_GATE);

/**
 * The EXPLICIT EXCEPTIONS: heavy commands that are not a network `propagate` subcommand, so COMMANDS cannot express
 * them. `example` is a command that must match, so a test can iterate the list and assert the floor.
 */
const EXCEPTIONS = [
  { label: "npm test", re: new RegExp(START + String.raw`npm\s+(?:run\s+)?test(?:\s|$)`), example: "npm test" },
  { label: "npm run test:record", re: new RegExp(START + String.raw`npm\s+run\s+test:record\b`), example: "npm run test:record" },
  { label: "release --check", re: new RegExp(START + PROPAGATE + String.raw`release\b.*--check\b`), example: "node cli.mjs release --check" },
  { label: "doctor (without --quick)", re: new RegExp(START + PROPAGATE + String.raw`doctor\b(?!.*--quick)`), example: "propagate doctor" },
  { label: "test-queue run (gate/full profile)", re: gateRunRe, example: "test-queue run --profile gate -- npm test", gate: true },
  { label: "test.sh gate/full wrapper", re: new RegExp(START + String.raw`(?:(?:bash|sh)\s+)?(?:\S*/)?(?:scripts|tool)/test\.sh\s+(?:gate|full)\b`), example: "scripts/test.sh gate" },
  { label: "make-public --check", re: new RegExp(START + String.raw`.*\bmake-public\b.*--check\b`), example: "node cli.mjs make-public repo --check" },
];

/** The literal exceptions only; the derived network patterns come from `networkPatterns()`. */
export const HEAVY = Object.freeze(EXCEPTIONS);

const stripQuotes = (s) => s.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, " ");

/** A shell `&` that backgrounds, or nohup. Quotes, `&&`, `2>&1`, `>&2` and `&>` are removed first. */
function shellBackground(command) {
  // A heredoc body is ONE literal argument, so an `&` in it ("Elevation & shape") backgrounds nothing (propagate#420).
  // `$&` is a regex or sed match reference, never a background: a background `&` follows whitespace, `;`, `)` or the
  // end of a command word, never a `$`. Unquoted `$&` is stripped for that reason; a quoted one is already gone.
  const bare = stripQuotes(dropHeredocs(command))
    .replace(/\$&/g, " ")
    .replace(/&&/g, " ")
    .replace(/\d*>&\d*-?/g, " ")
    .replace(/&>>?/g, " ");
  if (/(^|[\s;|&(])nohup(\s|$)/.test(bare)) return "nohup";
  return bare.includes("&") ? "&" : null;
}


// ── propagate#410: G72 and G56 as denies ─────────────────────────────────────────────────────────────────────────────
const PROPAGATE_PKG_NAME = "claude-propagate"; // package.json `name`: the real field, so a rename is a one-line change here

/** Heredoc bodies and terminators removed: the body is ONE argument, whatever it contains (newlines, `;`, `&&`). */
export function dropHeredocs(command) {
  const lines = String(command).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    // the delimiter may be written plain, 'EOF', "EOF", or with the idiom `'"'"'EOF'"'"'` (a quoted delimiter inside bash -c '...')
    const m = [...lines[i].matchAll(/(?<!<)<<(?!<)-?\s*(?:'"'"'|['"])?([A-Za-z_][A-Za-z0-9_]*)(?:'"'"'|['"])?/g)].map((x) => x[1]);
    out.push(lines[i]);
    if (!m.length) continue;
    for (const id of m) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== id) j++;
      if (j >= lines.length) return out.join("\n"); // unterminated: leave the rest as written
      i = j; // body and terminator are consumed
      // a continuation line that only closes the substitution or chains on (`)" && git push`) belongs on the opener's line
      if (i + 1 < lines.length && /^\s*(?:\)|&&|\|\||\|)/.test(lines[i + 1])) { out[out.length - 1] += " " + lines[i + 1]; i++; }
    }
  }
  return out.join("\n");
}

const escapeOk = (command, id) => new RegExp(String.raw`#\s*${id}-ok:\s*\S`).test(command);
// propagate#633: a step may be wrapped (`test-queue run … -- npm test`), and its failure still has to stop the push.
const STEP = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:\S*\/)?test-queue\s+run\b.*?--\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?(?:git\s+(?:-C\s+\S+\s+)?commit\b|node\s+(?:\S+\s+)*?--test\b|npm\s+(?:run\s+)?test\b)/;
const PUSH = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*git\s+(?:-C\s+\S+\s+)?push\b/;
const ERREXIT = /^\s*set\s+(?:.*\s)?(?:-[A-Za-z]*e[A-Za-z]*|-o\s+errexit)(?:\s|$)/;
const PIPEFAIL = /^\s*set\s+(?:.*\s)?-[A-Za-z]*o\s+pipefail(?:\s|$)/;

/** G72. Returns a reason or null. `bare` is the heredoc-free, quote-free command. */
function g72(bare) {
  const parts = bare.split(/(&&|\|\||;|\n|\|)/); // [seg, sep, seg, sep, ...]
  let errexit = false, pipefail = false, pending = null;
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i], before = i > 0 ? parts[i - 1] : "";
    if (!seg.trim()) continue;
    if (ERREXIT.test(seg)) errexit = true;
    if (/^\s*set\s+(?:.*\s)?-[A-Za-z]*e[A-Za-z]*o\s+pipefail/.test(seg) || PIPEFAIL.test(seg)) pipefail = true;
    if (before === "||" && /^\s*(?:exit|return)\b/.test(seg)) { pending = null; continue; }
    if (pending && before) {
      if (before === ";" || before === "\n") { if (!pending.errexit) pending.semi = true; }
      else if (before === "|") pending.pipe = true;
      else if (before === "||") pending.orElse = true;
    }
    if (PUSH.test(seg)) {
      if (pending && ((pending.pipe && !pending.pipefail) || pending.semi || pending.orElse)) {
        const sep = pending.semi ? "';'/newline" : pending.orElse ? "'||'" : "&& after a pipe";
        return pending.semi || pending.orElse
          ? `G72: a push after a ${sep} runs even if the commit/test failed; chain with && or start with set -e (escape: # G72-ok: why)`
          : `G72: '&&' after a pipe tests the LAST command's status, so the push runs on a red test; add set -o pipefail first (escape: # G72-ok: why)`;
      }
      pending = null;
    } else if (STEP.test(seg)) pending = { errexit, pipefail, semi: false, pipe: false, orElse: false };
  }
  return null;
}

// propagate#559: `pgrep -f` in an until/while condition. The loop's own shell carries the pattern in its command line, so
// `pgrep -f` always finds it and the loop never ends. The condition is the text from the keyword to the first `;` or
// newline (the `do`). `-x` (exact name) in the same flag cluster does not match the loop's shell, so it is allowed.
const PGREP_F = /\b(?:until|while)\b[^;\n]*?\bpgrep\s+(?:-[A-Za-z]+\s+)*?(?:-[A-Za-z]*f[A-Za-z]*|--full)(?=\s|$)/;
/** G-pgrep. Returns a reason or null. `bare` is the heredoc-free, quote-free command. */
function pgrepLoop(bare) {
  const m = PGREP_F.exec(bare);
  if (!m || /\bpgrep\s+(?:-[A-Za-z]+\s+)*?-[A-Za-z]*x/.test(m[0])) return null;
  return "pgrep-loop: `pgrep -f` in an until/while condition matches the loop's own shell, so the loop never ends; wait for the harness completion notice, or `while kill -0 $PID`, or `pgrep -x <exact name>` (escape: # pgrep-ok: why)";
}

/** The nearest package.json `name` at or above `p` (an existing file's directory, or the nearest existing ancestor). */
function packageName(p) {
  let d = p;
  for (let n = 0; n < 40; n++) {
    try {
      const f = path.join(d, "package.json");
      if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8")).name ?? null;
    } catch { return null; }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}
const dirOf = (p) => { try { return statSync(p).isDirectory() ? p : path.dirname(p); } catch { return path.dirname(p); } };

/** G56. Returns a reason or null. */
function g56(raw, bare, cwd) {
  if (!/(^|[\s;&|(])node\s+(?:\S+\s+)*?--test\b/.test(bare)) return null;
  const set = /PROPAGATE_STATE_DIR=(?:"([^"]*)"|'([^']*)'|(\S*))/.exec(raw);
  if (set && (set[1] ?? set[2] ?? set[3] ?? "").length > 0) return null;
  let at = cwd;
  const roots = new Set();
  for (const seg of bare.split(/&&|\|\||;|\n|\|/)) {
    const cd = /^\s*cd\s+(\S+)/.exec(seg);
    if (cd) { at = path.resolve(at, cd[1]); continue; }
    if (!/node\s+(?:\S+\s+)*?--test\b/.test(seg)) continue;
    roots.add(at);
    for (const t of seg.split(/\s+/).slice(1)) if (t && !t.startsWith("-") && /[\/.]/.test(t) && !t.includes("=")) roots.add(path.resolve(at, t));
  }
  for (const r of roots) {
    if (packageName(dirOf(r)) === PROPAGATE_PKG_NAME) {
      return `G56: node --test in a propagate checkout writes the PRODUCTION ledger unless PROPAGATE_STATE_DIR is set to a non-empty temp dir; use scripts/queued-test.sh <test files> (escape: # G56-ok: why)`;
    }
  }
  return null;
}

/** The script of a whole-command `bash|sh|zsh -c '...'`, with the `'"'"'` idiom turned back into `'`; else null. */
function bashDashC(command) {
  const m = /^\s*(?:bash|sh|zsh)\s+-[A-Za-z]*c\s+'([\s\S]*)'\s*$/.exec(command);
  return m ? m[1].replace(/'"'"'/g, "'") : null;
}

/** The two enforced gotchas. FAILS OPEN: any exception allows. @returns {{rule: string, reason: string}|null} */
export function gotchaDeny(input) {
  try {
    const raw = dropHeredocs(String(input?.tool_input?.command ?? ""));
    const bare = stripQuotes(raw);
    const inner = bashDashC(raw);
    const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    if (!escapeOk(raw, "G72")) {
      // the script of `bash -c '...'` is judged as a script: its own `set -e` guards its own push (propagate#420)
      const r = g72(bare) ?? (inner === null ? null : g72(stripQuotes(dropHeredocs(inner))));
      if (r) return { rule: "g72", reason: r };
    }
    if (!escapeOk(raw, "pgrep")) {
      const r = pgrepLoop(bare) ?? (inner === null ? null : pgrepLoop(stripQuotes(dropHeredocs(inner))));
      if (r) return { rule: "pgrep-loop", reason: r };
    }
    if (!escapeOk(raw, "G56")) { const r = g56(raw, bare, cwd); if (r) return { rule: "g56", reason: r }; }
  } catch {
    // fail open: not ours to judge
  }
  return null;
}

// ── propagate#633: a test runner outside `test-queue run` is a deny ────────────────────────────────────────────────
const SCRIPT_MAX_BYTES = 64 * 1024;
// node flags whose value is the NEXT word, so it is not mistaken for the script path
const NODE_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "-C", "--conditions", "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern", "--test-concurrency", "--test-timeout", "--test-shard"]);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(["bash", "sh", "zsh"]);
const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{"]);
const READ_ONLY_FLAGS = new Set(["--version", "--help", "--list", "--listTests"]);
const base = (w) => w.slice(w.lastIndexOf("/") + 1);
const expandHome = (p) => (p.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p);

/** The body of a substitution opening at `src[i]` (`$(` or a backtick) and the index of its closer; null if unclosed. */
function substitutionAt(src, i) {
  if (src[i] === "`") {
    for (let j = i + 1; j < src.length; j++) {
      if (src[j] === "\\") j++;
      else if (src[j] === "`") return { body: src.slice(i + 1, j), end: j };
    }
    return null;
  }
  if (src[i] !== "$" || src[i + 1] !== "(") return null;
  let open = 1, quote = null;
  for (let j = i + 2; j < src.length; j++) {
    const c = src[j];
    if (c === "\\" && quote !== "'") j++;
    else if (quote) { if (c === quote) quote = null; }
    else if (c === "'" || c === '"') quote = c;
    else if (c === "(") open++;
    else if (c === ")" && --open === 0) return { body: src.slice(i + 2, j), end: j };
  }
  return null;
}

/**
 * The simple commands of a script, each as its words with the quoting removed. Splits on unquoted `;`, newline, `|`,
 * `&&` and `||`; drops comments. A `$(...)` or backtick substitution outside single quotes becomes a placeholder word
 * (so `X=$(mktemp -d) node` stays one assignment) and its body is kept in the segment's `subs`.
 */
function shellSegments(text) {
  const src = text.replace(/\\\r?\n/g, " ");
  const segs = [];
  let words = [], subs = [], word = null, quote = null;
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const endSeg = () => { endWord(); if (words.length) segs.push(Object.assign(words, { subs })); words = []; subs = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const s = quote === "'" ? null : substitutionAt(src, i);
    if (s) { subs.push(s.body); word = (word ?? "") + "X"; i = s.end; }
    else if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < src.length) word += src[++i];
      else word += c;
    } else if (c === "'" || c === '"') { quote = c; word ??= ""; }
    else if (c === "\\" && i + 1 < src.length) word = (word ?? "") + src[++i];
    else if (c === "#" && word === null) { while (i + 1 < src.length && src[i + 1] !== "\n") i++; }
    else if (c === "\n" || c === ";" || c === "|" || (c === "&" && src[i + 1] === "&")) { endSeg(); if (c === "&") i++; }
    else if (c === " " || c === "\t") endWord();
    else word = (word ?? "") + c;
  }
  endSeg();
  return segs;
}

/** Skip flags from `i`; a flag named in `withArg` takes the next word too. */
const skipFlags = (w, i, withArg = []) => {
  while (i < w.length && w[i].startsWith("-")) i += withArg.includes(w[i]) ? 2 : 1;
  return i;
};

/** The index of the program word after assignments, keywords and prefix wrappers (env, timeout, nice, doppler run --…). */
function programAt(w, i) {
  for (;;) {
    if (i >= w.length) return i;
    const n = base(w[i]);
    if (ASSIGN.test(w[i]) || KEYWORDS.has(w[i])) i++;
    else if (n === "env") i = skipFlags(w, i + 1, ["-u", "-C", "--unset", "--chdir"]);
    else if (n === "time") i = skipFlags(w, i + 1);
    else if ((n === "command" || n === "exec") && !w[i + 1]?.startsWith("-")) i++;
    else if (n === "timeout") i = skipFlags(w, i + 1, ["-k", "-s", "--kill-after", "--signal"]) + 1;
    else if (n === "nice") i = skipFlags(w, i + 1, ["-n", "--adjustment"]);
    else if (n === "caffeinate") i = skipFlags(w, i + 1, ["-t", "-w"]);
    else if (n === "cross-env") i++;
    else if ((n === "doppler" && w[i + 1] === "run") || n === "dotenv") {
      const dd = w.indexOf("--", i);
      if (dd < 0) return i;
      i = dd + 1;
    } else return i;
  }
}

/** After a launcher (npx, npm exec, pnpm [exec|dlx], yarn, bunx, bun x): the index of what it launches, else null. */
function launched(w, i) {
  const n = base(w[i]);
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

/** Is `w[i…]` a test run by a known runner (read-only calls excluded)? */
function isRunner(w, i) {
  const name = base(w[i] ?? "").replace(/(?<=.)@.*$/, "").replace(/[<>].*$/, "");
  const args = w.slice(i + 1);
  if (args.some((a) => READ_ONLY_FLAGS.has(a)) || args[0] === "list") return false;
  if (name === "vitest" || name === "jest") return true;
  if (name === "playwright") return args[0] === "test";
  if (name === "node") return nodeTests(w, i);
  if (name === "bun") return args[0] === "test";
  const first = args.find((a) => !a.startsWith("-"));
  if (name === "flutter") return first === "test" || first === "drive";
  return name === "dart" && first === "test";
}

/**
 * `--test` counts only before node's script path: after it, the flag is the script's own. One exception: a script that
 * is handed a `node ... --test` command to run (a guard wrapper).
 */
function nodeTests(w, i) {
  for (let j = i + 1; j < w.length && w[j] !== "--"; j++) {
    if (w[j] === "--test") return true;
    if (NODE_VALUE_FLAGS.has(w[j])) j++;
    else if (!w[j].startsWith("-")) return w.some((x, k) => k > j && base(x) === "node" && nodeTests(w, k));
  }
  return false;
}

/** The `package.json` script a `npm|pnpm|yarn|bun` call would run, as `{body, dir}`, or null (anything unresolved fails open). */
function packageScript(w, i, at) {
  const pm = base(w[i]);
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

/** The script operand of a `bash|sh|zsh` call: `{inline}`, `{file}` or `{stdin: true}`. */
function shellOperand(w, i) {
  // a here-string is the script only when the shell reads stdin
  const here = (k) => (w[k]?.startsWith("<<<") ? { inline: w[k].slice(3) || (w[k + 1] ?? "") } : null);
  let j = i + 1;
  for (; j < w.length && /^-./.test(w[j]); j++) {
    if (/^-[A-Za-z]*c$/.test(w[j])) return { inline: w[j + 1] ?? "" };
    if (/^-[A-Za-z]*n[A-Za-z]*$/.test(w[j])) return {}; // syntax check only
    if (/^-[A-Za-z]*s$/.test(w[j])) return here(j + 1) ?? { stdin: true };
  }
  if (j >= w.length) return { stdin: true };
  if (here(j)) return here(j);
  if (w[j] === "<" && w[j + 1]) return { file: w[j + 1] };
  return w[j].startsWith("<") || w[j] === "-" ? { stdin: true } : { file: w[j] };
}

/** Heredoc bodies that a shell reads as its script (`bash <<EOF`, `bash -s <<EOF`, `cat <<EOF | sh`). */
function shellHeredocs(command) {
  const lines = String(command).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const ids = [...lines[i].matchAll(/(?<!<)<<(?!<)-?\s*(?:'"'"'|['"])?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
    if (!ids.length) continue;
    const segs = shellSegments(lines[i]);
    const wrapped = segs.some((w) => base(w[programAt(w, 0)] ?? "") === "test-queue");
    const fed = !wrapped && segs.some((w) => { const p = programAt(w, 0); return SHELLS.has(base(w[p] ?? "")) && shellOperand(w, p).stdin === true; });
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

const cdTarget = (w) => (w[0] === "cd" && w[1] ? w[1] : null);
/** The directory `text` has changed to by its end, following its `cd` commands. */
const dirAfter = (text, cwd) => shellSegments(dropHeredocs(text)).reduce((at, w) => {
  const to = cdTarget(w.map((x) => x.replace(/^\(+/, "")));
  return to ? path.resolve(at, expandHome(to)) : at;
}, cwd);

/** The test runs of the shell script at `file`, unless it names test-queue. A read error fails open. */
function scriptFileRuns(file, at, depth) {
  try {
    const f = path.resolve(at, expandHome(file));
    const st = statSync(f);
    if (!st.isFile() || st.size >= SCRIPT_MAX_BYTES) return [];
    const text = readFileSync(f, "utf8");
    return text.includes("test-queue") ? [] : bareRuns(text, at, { depth: depth + 1, files: false, scripts: 0 });
  } catch {
    return [];
  }
}

/**
 * The test runs of this script that are outside `test-queue run`, each as the directory it runs in. `files` reads script
 * files; `scripts` is how many package-script levels may still be followed (the called one, and one nested `run`).
 */
function bareRuns(text, cwd, { depth = 0, files = true, scripts = 2 } = {}) {
  if (depth > 4) return [];
  const opts = { depth: depth + 1, files, scripts };
  const found = shellHeredocs(text).flatMap(({ body, before }) => bareRuns(body, dirAfter(before, cwd), opts));
  let at = cwd;
  const outer = []; // the directory to return to when a `( ... )` subshell closes
  for (const raw of shellSegments(dropHeredocs(text))) {
    for (let n = /^\(*/.exec(raw[0])[0].length; n > 0; n--) outer.push(at);
    const w = raw.map((x) => x.replace(/^\(+|\)+$/g, "")).filter(Boolean);
    for (const body of raw.subs) found.push(...bareRuns(body, at, opts));
    const to = cdTarget(w);
    if (to) at = path.resolve(at, expandHome(to));
    else found.push(...segmentRuns(w, at, opts));
    for (let n = /\)*$/.exec(raw.at(-1))[0].length; n > 0 && outer.length; n--) at = outer.pop();
  }
  return found;
}

/** `bareRuns` for one simple command. */
function segmentRuns(w, at, opts) {
  const { depth, files, scripts } = opts;
  let i = programAt(w, 0);
  if (i >= w.length) return [];
  // the ONE exemption: the segment itself is `test-queue run`; naming test-queue anywhere else is not one
  if (base(w[i]) === "test-queue" && w[i + 1] === "run") return [];
  for (let n = 0; n < 6 && i < w.length; n++) {
    if (isRunner(w, i)) return [at];
    if (SHELLS.has(base(w[i]))) {
      const op = shellOperand(w, i);
      if (op.inline !== undefined) return bareRuns(op.inline, at, opts);
      return op.file && files ? scriptFileRuns(op.file, at, depth) : [];
    }
    if (files && w[i].includes("/") && w[i].endsWith(".sh")) return scriptFileRuns(w[i], at, depth);
    if (scripts > 0 && !w.slice(i + 1).some((a) => READ_ONLY_FLAGS.has(a))) {
      const script = packageScript(w, i, at);
      if (script) return bareRuns(script.body, script.dir, { depth: depth + 1, files: false, scripts: scripts - 1 });
    }
    const next = launched(w, i);
    if (next === null) break;
    i = programAt(w, next);
  }
  return [];
}

const shimCache = new Map();
/** Is `test-queue` an executable on this PATH? One scan per PATH value, no spawn. */
function queueOnPath(PATH = "") {
  if (!shimCache.has(PATH)) {
    shimCache.set(PATH, PATH.split(path.delimiter).some((d) => {
      if (!d) return false;
      try { accessSync(path.join(d, "test-queue"), constants.X_OK); return true; } catch { return false; }
    }));
  }
  return shimCache.get(PATH);
}

/** `.test-queue-off` at the git root of `dir`, with a reason on its first line. Unreadable or empty: not opted out. */
function optedOut(dir) {
  try {
    let d = path.resolve(dir);
    for (let n = 0; n < 40; n++) {
      if (existsSync(path.join(d, ".git"))) return readFileSync(path.join(d, ".test-queue-off"), "utf8").split("\n")[0].trim().length > 0;
      const up = path.dirname(d);
      if (up === d) return false;
      d = up;
    }
  } catch { /* no file, or unreadable */ }
  return false;
}

function bareRunnerReason(command, dir, isSub) {
  let how;
  if (packageName(dir) === PROPAGATE_PKG_NAME) how = "in propagate use scripts/queued-test.sh <test files> (--profile gate with run_in_background: true for the full suite, main session only)";
  else if (isSub) how = "re-run as test-queue run --profile lane --max-run 540 -- <cmd>";
  else how = "re-run a targeted test as test-queue run --profile lane -- <cmd>, or a full run as test-queue run --profile gate -- <cmd> with run_in_background: true";
  const hunt = /--repeat-each\b/.test(command) ? "; to hunt a flaky test, repeat ONE spec with --workers=2 -x" : "";
  const escape = isSub ? "" : "; escape: # tq-ok: why";
  return `a test run outside test-queue collides with other runs (propagate#633): ${how}${hunt}. This hook cannot see a script or program that calls a runner internally, a pre-push hook, next build or dev servers: queue those yourself (repo opt-out: .test-queue-off with a reason${escape})`;
}

/** `{deny}` or `{escaped: true}` for a bare runner, else null. FAILS OPEN on any error. */
function bareRunner(input, command, isSub, env) {
  try {
    if (env.CI || env.TEST_QUEUE_HELD) return null;
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const raw = String(command);
    const runs = bareRuns(raw, cwd);
    if (!runs.length || !queueOnPath(env.PATH)) return null;
    const dir = runs.find((d) => !optedOut(d)); // each run is judged against the repo it runs in
    if (dir === undefined || (!isSub && escapeOk(dropHeredocs(raw), "tq"))) return { escaped: true };
    return { deny: bareRunnerReason(raw, dir, isSub) };
  } catch {
    return null;
  }
}

const segmentsOf = (command) => stripQuotes(command).split(/&&|\|\||;|\||\n/).map((s) => s.trim());
const heavyMatch = async (command, load) => {
  const segs = segmentsOf(command);
  const hit = (list) => list.find((h) => segs.some((s) => h.re.test(s)));
  return hit(HEAVY) ?? (NAMES_PROPAGATE.test(command) ? hit(await networkPatterns(load)) : undefined);
};

/**
 * The full judgement: the decision plus what the log needs. `event` is "deny", "allow-bg", "allow-escape" or null
 * (nothing to log); `rule` is timeout | heavy | shell-bg | sub-bg | bare-runner and the gotcha and sub-gate rules;
 * `escaped` marks an allow-bg call that was also let through as a bare runner; `label` is a fixed-table label or null. Never any command text.
 * @returns {Promise<{deny: boolean, reason?: string, event: string|null, rule?: string, label?: string|null, escaped?: boolean}>}
 */
export async function judge(input, load = defaultLoad, env = process.env) {
  if (input?.tool_name !== "Bash") return { deny: false, event: null };
  const ti = input.tool_input ?? {};
  const command = String(ti.command ?? "");
  const bg = ti.run_in_background === true;
  const isSub = typeof input.agent_id === "string" && input.agent_id.length > 0;

  const sh = shellBackground(command);
  if (sh) return { deny: true, event: "deny", rule: "shell-bg", label: sh, reason: `a shell \`${sh}\` backgrounds the command out of the harness's sight: use run_in_background, not \`${sh}\`; a shell \`&\` gets no completion notice` };

  const gd = gotchaDeny(input);
  if (gd) return { deny: true, event: "deny", rule: gd.rule, label: null, reason: gd.reason };

  // propagate#428: gates run in the coordinator's main session only, so two subagents never queue for the same lock
  if (isSub && segmentsOf(command).some((x) => gateRunRe.test(x))) return { deny: true, event: "deny", rule: "sub-gate", label: null, reason: "gates run only in the coordinator's main session (#428); a subagent runs a lane profile" };

  // propagate#510: a registered command marked `gate: true` (merge batch gate, merge batch land) is main-session only too
  if (isSub && NAMES_PROPAGATE.test(command)) {
    const g = (await networkPatterns(load)).filter((h) => h.gate === true).find((h) => segmentsOf(command).some((x) => h.re.test(x)));
    if (g) return { deny: true, event: "deny", rule: "sub-gate", label: g.label, reason: `\`${g.label}\` runs only in the coordinator's main session (#510); a subagent never gates or lands` };
  }

  const tq = bareRunner(input, command, isSub, env);
  if (tq?.deny) return { deny: true, event: "deny", rule: "bare-runner", label: null, reason: tq.deny };
  const rest = await judgeLongRun(input, command, bg, isSub, load);
  if (!tq?.escaped || rest.deny) return rest;
  return rest.event ? { ...rest, escaped: true } : { deny: false, event: "allow-escape", rule: "bare-runner", label: null };
}

/** Rules 3 and 1: a backgrounded subagent, then the main session's foreground timeout and HEAVY list. */
async function judgeLongRun(input, command, bg, isSub, load) {
  const ti = input.tool_input ?? {};
  if (isSub && bg) return { deny: true, event: "deny", rule: "sub-bg", label: null, reason: "a subagent runs long commands in the FOREGROUND with an explicit timeout; a backgrounded subagent command has ended, not paused, because its completion notice routes to the parent (rule:delegation-criteria §3)" };

  if (!isSub) {
    // A backgrounded call is matched too (still lazy behind NAMES_PROPAGATE), so the log can show the rule being followed.
    const event = bg ? "allow-bg" : "deny";
    const timeout = Number(ti.timeout);
    if (timeout >= TIMEOUT_MS) {
      const r = { event, rule: "timeout", label: null };
      return bg ? { deny: false, ...r } : { deny: true, ...r, reason: `a foreground timeout of ${timeout} ms (>= ${TIMEOUT_MS}) holds the turn: re-run with run_in_background: true (rule:background-long-runs)` };
    }
    const h = await heavyMatch(command, load);
    if (h) {
      const r = { event, rule: "heavy", label: h.label };
      return bg ? { deny: false, ...r } : { deny: true, ...r, reason: `\`${h.label}\` takes minutes: re-run with run_in_background: true and keep working; the harness re-invokes you on exit (rule:background-long-runs)` };
    }
  }
  return { deny: false, event: null };
}

/** @returns {Promise<{deny: boolean, reason?: string}>} the decision only, the shape this hook has always returned. */
export async function decide(input, load = defaultLoad, env = process.env) {
  const j = await judge(input, load, env);
  return j.deny ? { deny: true, reason: j.reason } : { deny: false };
}

/**
 * The bare program: the BASENAME of the first word after every NAME=value token, kept only if it is a plain name.
 * Never a value, and never a path: `/home/<name>/bin/x` would carry a home directory and a username into the log.
 */
export function programOf(command) {
  const words = String(command ?? "").trim().split(/\s+/).filter(Boolean);
  const first = words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
  const base = first?.slice(first.lastIndexOf("/") + 1);
  return base && /^[\w.-]{1,32}$/.test(base) ? base : null;
}

/** One log row. The only derivatives of the command text are its program name and a truncated hash. */
export function guardRow(input, j, now = new Date()) {
  const ti = input?.tool_input ?? {};
  const command = String(ti.command ?? "");
  const timeout = Number(ti.timeout);
  return {
    ts: now.toISOString(),
    session: typeof input?.session_id === "string" ? input.session_id : null,
    event: j.event,
    rule: j.rule,
    label: j.label ?? null,
    program: programOf(command),
    command_hash: createHash("sha256").update(command.trim().replace(/\s+/g, " ")).digest("hex").slice(0, 16),
    timeout_ms: Number.isFinite(timeout) ? timeout : null,
  };
}

/** ONE write per row (O_APPEND keeps a whole write intact). The directory is created here, on the first logged event. */
export function appendGuardRow(row, dir = defaultStateDir()) {
  const d = path.join(dir, "guard");
  mkdirSync(d, { recursive: true });
  appendFileSync(path.join(d, `${row.ts.slice(0, 7)}.jsonl`), JSON.stringify(row) + "\n");
}

const denyJson = (reason) => JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: `propagate background-guard: ${reason}.`,
  },
});

/**
 * Decide, write the decision, THEN log. The order is the contract: the append is attempted only after the deny is on
 * stdout, in its own try, so a full disk or an unwritable state dir can never turn a deny into an allow.
 * Every dependency is injectable for the tests; the defaults are the real stdout, the real append and the clock.
 */
export async function respond(input, { load = defaultLoad, write = (s) => process.stdout.write(s), append = appendGuardRow, stateDir, now = () => new Date(), env = process.env } = {}) {
  const j = await judge(input, load, env);
  if (j.deny) write(denyJson(j.reason));
  if (j.event) {
    try {
      append(guardRow(input, j, now()), stateDir ?? defaultStateDir());
      if (j.escaped) append(guardRow(input, { event: "allow-escape", rule: "bare-runner", label: null }, now()), stateDir ?? defaultStateDir());
    } catch {
      // the log is evidence, never a gate: a failed append leaves the decision as written
    }
  }
  return j;
}

if (isMain(import.meta.url)) {
  try {
    const input = JSON.parse(readFileSync(0, "utf8") || "{}");
    await respond(input);
  } catch {
    // unreadable payload or a bug here: not ours to judge
  }
  process.exit(0);
}
