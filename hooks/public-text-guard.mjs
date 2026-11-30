#!/usr/bin/env node
/**
 * PreToolUse (Bash): refuses text that names a mapped identity or a /Users/ path when it is headed for a PUBLIC repo (propagate#481).
 *
 * WHY A HOOK. The code-side leak checks (the public-build scrub, the lane brief's grep) never read what a session types into
 * `gh issue comment`, `gh pr create` or an issue body. On 2026-11-29 a cost comment on #460 named a client project and its
 * issue numbers; only the auto-mode classifier caught it. Global gotcha G-AR was the stopgap.
 *
 * WHAT IT CATCHES: `gh issue create|comment|edit|close --comment` and `gh pr create|comment|edit`. The repo is `-R`/`--repo`,
 * else the payload cwd's remote. Public or private comes from `gh api repos/o/r --jq .private`, cached 24h in
 * `<state>/public-repos.json`. It scans --title, --body, --comment, --body-file (read relative to the payload cwd) and any heredoc
 * in the segment, against the real names (the KEYS) of `<state>/identity-map.json`, case-insensitive and word-bounded, and
 * against `/Users/<name>` paths.
 *
 * ON A HIT: deny, naming the field and the term. The term is in the deny text, which goes only to the session, never to GitHub.
 * ESCAPE: a `# public-ok: <why>` comment, reason non-empty.
 * SAME-COMMAND BODY FILE (#500): PreToolUse runs before the command, so a `--body-file f` that a heredoc earlier in the same
 * command writes (`cat > f <<EOF`, `cat <<EOF > f`, `tee f <<EOF`) does not exist yet. Its text is read from the command and scanned
 * as the file would be. A body file that is missing and written by no heredoc is DENIED ("write the body file in an earlier call").
 * FAILS OPEN, OUT LOUD: no identity map, an unreadable map, a failed visibility read, `--body-file -` (stdin) or a body file that
 * exists but cannot be read allow with an additionalContext WARNING. A private repo allows silently. A bug here exits 0 with no output.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dropHeredocs } from "./background-guard.mjs";
import { stateDir as pathsStateDir } from "../lib/core/paths.mjs";

const TTL_MS = 24 * 3600 * 1000;
// The state dir comes from lib/core/paths.mjs, never a literal here (#489, path-registry-literals). `env` stays a
// parameter so tests can point it at a temp dir.
const stateDir = (env = process.env) => env.PROPAGATE_STATE_DIR || pathsStateDir();
const escaped = (command) => /#\s*public-ok:\s*\S/.test(command);

/** Split on shell operators outside quotes. */
function segments(text) {
  const out = [];
  let cur = "", q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      cur += c;
      if (c === "\\" && q === '"') cur += text[++i] ?? "";
      else if (c === q) q = null;
    } else if (c === "'" || c === '"') { q = c; cur += c; }
    else if (c === "\n" || c === ";" || c === "|" || c === "&") { out.push(cur); cur = ""; if ((c === "|" || c === "&") && text[i + 1] === c) i++; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Quote-aware tokens; a quoted token loses its quotes. An unquoted `#` token starts a shell comment and ends the list (#500). */
function tokens(seg) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/gs;
  let m;
  while ((m = re.exec(seg))) {
    if (m[1] === undefined && m[2] === undefined && m[3].startsWith("#")) break;
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

/** Heredoc bodies in the command, in order. */
export function heredocBodies(command) {
  const lines = String(command).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    for (const m of [...lines[i].matchAll(/<<-?\s*(?:'"'"'|['"])?([A-Za-z_][A-Za-z0-9_]*)(?:'"'"'|['"])?/g)]) {
      let j = i + 1;
      const body = [];
      while (j < lines.length && lines[j].trim() !== m[1]) body.push(lines[j++]);
      out.push(body.join("\n"));
      i = j;
    }
  }
  return out;
}

/**
 * Files a heredoc in the command writes: Map of the path as written -> {text, append}. Recognised on the heredoc's own line:
 * `cat > f <<EOF`, `cat <<EOF > f`, `cat >> f <<EOF`, `tee [-a] f <<EOF`. (#500)
 */
export function heredocWrites(command) {
  const lines = String(command).split("\n");
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    const hd = /<<-?\s*(?:'"'"'|['"])?([A-Za-z_][A-Za-z0-9_]*)(?:'"'"'|['"])?/.exec(lines[i]);
    if (!hd) continue;
    let j = i + 1;
    const body = [];
    while (j < lines.length && lines[j].trim() !== hd[1]) body.push(lines[j++]);
    const line = lines[i];
    const redir = /(?<![<>&\d])(>>?)\s*(["']?)([^\s"'|;&<>]+)\2/.exec(line);
    const tee = /\btee\s+((?:-\w+\s+)*)(["']?)([^\s"'|;&<>-][^\s"'|;&<>]*)\2/.exec(line);
    if (tee) out.set(tee[3], { text: body.join("\n"), append: /-\w*a/.test(tee[1]) });
    else if (redir) out.set(redir[3], { text: body.join("\n"), append: redir[1] === ">>" });
    i = j;
  }
  return out;
}

const TARGET = /^gh\s+(?:(issue)\s+(create|comment|edit|close)|(pr)\s+(create|comment|edit))\b/;

/** The public-text targets in a command: [{args, tokens, hasHeredoc}]. */
export function targets(command) {
  const text = dropHeredocs(command);
  const out = [];
  for (const seg of segments(text)) {
    const s = seg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/, "");
    const m = TARGET.exec(s);
    if (!m) continue;
    const t = tokens(s);
    if (m[1] === "issue" && m[2] === "close" && !t.some((x) => x === "--comment" || x === "-c" || /^--comment=/.test(x))) continue;
    out.push({ seg: s, tokens: t });
  }
  return out;
}

const flagValues = (t, names) => {
  const vals = [];
  for (let i = 0; i < t.length; i++) {
    for (const n of names) {
      if (t[i] === n && i + 1 < t.length) vals.push(t[i + 1]);
      else if (n.startsWith("--") && t[i].startsWith(n + "=")) vals.push(t[i].slice(n.length + 1));
    }
  }
  return vals;
};

function repoFrom(t) {
  const v = flagValues(t, ["-R", "--repo"])[0];
  return v && /^[\w.-]+\/[\w.-]+$/.test(v) ? v : null;
}

export function loadMap(env = process.env) {
  const p = path.join(stateDir(env), "identity-map.json");
  if (!existsSync(p)) return { error: `no identity map at ${p}` };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    const names = raw && typeof raw === "object" && Object.prototype.hasOwnProperty.call(raw, "names") ? raw.names : raw;
    const terms = Object.keys(names && typeof names === "object" ? names : {}).filter((k) => k.trim().length >= 3);
    if (!terms.length) return { error: `identity map ${p} holds no names` };
    return { terms };
  } catch (e) {
    return { error: `identity map ${p} is unreadable (${String(e?.message ?? e).split("\n")[0]})` };
  }
}

/** Default visibility reader: cached `gh api repos/o/r --jq .private`. Returns true when PRIVATE; throws on failure. */
export function ghPrivate(repo, env = process.env, now = Date.now()) {
  const file = path.join(stateDir(env), "public-repos.json");
  let cache = {};
  try { cache = JSON.parse(readFileSync(file, "utf8")) || {}; } catch { /* no cache yet */ }
  const hit = cache[repo];
  if (hit && typeof hit.private === "boolean" && now - hit.at < TTL_MS) return hit.private;
  const bin = env.PROPAGATE_GH_BIN || "gh";
  let out;
  try {
    out = String(execFileSync(bin, ["api", `repos/${repo}`, "--jq", ".private"], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] })).trim();
  } catch (e) {
    if (e?.code === "ENOENT") throw new Error(`\`${bin}\` is not installed`);
    throw new Error(String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0] || "gh api failed");
  }
  if (out !== "true" && out !== "false") throw new Error(`unexpected answer "${out.slice(0, 40)}"`);
  const priv = out === "true";
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...cache, [repo]: { private: priv, at: now } }));
  } catch { /* cache is an optimisation */ }
  return priv;
}

function repoFromCwd(cwd, env = process.env) {
  const bin = env.PROPAGATE_GH_BIN || "gh";
  try {
    return String(execFileSync(bin, ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: cwd || undefined, encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] })).trim();
  } catch (e) {
    throw new Error(`cannot tell which repository this is (${String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0]})`);
  }
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Scan [{field,text}] for the terms and /Users/ paths. Returns [{field, term}]. */
export function scan(fields, terms) {
  const hits = [];
  for (const { field, text } of fields) {
    for (const term of terms) {
      if (new RegExp(`(?<![A-Za-z0-9])${escRe(term)}(?![A-Za-z0-9])`, "i").test(text)) hits.push({ field, term });
    }
    const p = /\/Users\/[A-Za-z0-9._-]+/.exec(text);
    if (p) hits.push({ field, term: p[0] });
  }
  return hits;
}

/**
 * @param {object} input the PreToolUse payload
 * @param {{isPrivate?: Function, repoOfCwd?: Function, readFile?: Function, map?: object, env?: object}} [o] all injectable
 * @returns {{deny: boolean, reason?: string, warn?: string}}
 */
export function decide(input, { isPrivate, repoOfCwd, readFile = (p) => readFileSync(p, "utf8"), map, env = process.env } = {}) {
  if (input?.tool_name !== "Bash") return { deny: false };
  const command = String(input.tool_input?.command ?? "");
  if (!/\bgh\b/.test(command)) return { deny: false };
  const found = targets(command);
  if (!found.length) return { deny: false };
  if (escaped(dropHeredocs(command))) return { deny: false };
  const priv = isPrivate ?? ((r) => ghPrivate(r, env));
  const cwdRepo = repoOfCwd ?? ((cwd) => repoFromCwd(cwd, env));
  const m = map ?? loadMap(env);
  const bodies = heredocBodies(command);
  const writes = heredocWrites(command);
  const cwd = input.cwd || ".";
  const written = new Map([...writes].map(([f, w]) => [path.resolve(cwd, f), w]));

  const denials = [];
  const refusals = [];
  const warns = [];
  for (const t of found) {
    let repo;
    try {
      repo = repoFrom(t.tokens) ?? cwdRepo(input.cwd);
      if (priv(repo)) continue;
    } catch (e) {
      warns.push(`visibility read failed (${e?.message ?? e}); the text was NOT checked for names`);
      continue;
    }
    if (m.error) { warns.push(`${m.error}; text for public repo ${repo} was NOT checked for names`); continue; }
    const fields = [];
    for (const [field, flags] of [["title", ["--title", "-t"]], ["body", ["--body", "-b"]], ["comment", ["--comment", "-c"]]]) {
      for (const v of flagValues(t.tokens, flags)) fields.push({ field, text: v });
    }
    if (t.seg.includes("<<")) bodies.forEach((b, i) => fields.push({ field: `heredoc ${i + 1}`, text: b }));
    for (const f of flagValues(t.tokens, ["--body-file", "-F"])) {
      if (f === "-") { warns.push("--body-file - reads stdin, which this hook cannot see; that text was NOT checked"); continue; }
      const abs = path.resolve(cwd, f);
      const w = written.get(abs);
      if (w) {
        fields.push({ field: `body-file ${f}`, text: w.text });
        if (!w.append) continue;
      }
      try { fields.push({ field: `body-file ${f}`, text: readFile(abs) }); }
      catch (e) {
        if (w) continue; // appended to a file that does not exist yet: the heredoc text is all of it
        if (e?.code === "ENOENT") refusals.push(`--body-file ${f} does not exist yet and no heredoc in this command writes it, so it cannot be checked: write the body file in an earlier call, then post, so it can be checked`);
        else warns.push(`--body-file ${f} could not be read (${String(e?.message ?? e).split("\n")[0]}); it was NOT checked`);
      }
    }
    for (const h of scan(fields, m.terms)) denials.push(`${repo} is public and its ${h.field} contains "${h.term}"`);
  }
  if (refusals.length && !denials.length) return { deny: true, reason: [...new Set(refusals)].join(" | ") };
  if (denials.length) return { deny: true, reason: `${[...new Set(denials)].join(" | ")}. Reword it without the name, or add a \`# public-ok: <why>\` comment (global gotcha G-AR)` };
  if (warns.length) return { deny: false, warn: warns.join(" | ") };
  return { deny: false };
}

export function respond(input, o = {}, write = (s) => process.stdout.write(s)) {
  const d = decide(input, o);
  if (d.deny) write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `propagate public-text-guard: ${d.reason}.` } }));
  else if (d.warn) write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `propagate public-text-guard WARNING: ${d.warn}.` } }));
  return d;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    respond(JSON.parse(readFileSync(0, "utf8") || "{}"));
  } catch {
    // unreadable payload or a bug here: not ours to judge
  }
  process.exit(0);
}
