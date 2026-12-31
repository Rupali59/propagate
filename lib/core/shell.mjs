// lib/core/shell.mjs — the small shell reader the Bash guards share (moved from hooks/background-guard.mjs, propagate#641).
// Not a shell: it splits simple commands, removes quoting, drops heredoc bodies and, on request, reports output
// redirects. Node builtins only, because it loads on every Bash call.
import { homedir } from "node:os";
import path from "node:path";

export const stripQuotes = (s) => s.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, " ");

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

export const escapeOk = (command, id) => new RegExp(String.raw`#\s*${id}-ok:\s*\S`).test(command);

export const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
export const SHELLS = new Set(["bash", "sh", "zsh"]);
export const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{"]);
export const baseName = (w) => w.slice(w.lastIndexOf("/") + 1);
export const expandHome = (p) => (p.startsWith("~/") ? path.join(homedir(), p.slice(2)) : p);

/** The script of a whole-command `bash|sh|zsh -c '...'`, with the `'"'"'` idiom turned back into `'`; else null. */
export function bashDashC(command) {
  const m = /^\s*(?:bash|sh|zsh)\s+-[A-Za-z]*c\s+'([\s\S]*)'\s*$/.exec(command);
  return m ? m[1].replace(/'"'"'/g, "'") : null;
}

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
 * With `{redirects: true}` (propagate#641) an unquoted output redirect (`>`, `>>`, `>|`, `&>`, `N>`, `>& file`) leaves the
 * words and is listed in the segment's `redirects`; `>&N`, `>&-` and `>(...)` are not files. The substitution placeholder
 * is then `$`, so a caller can tell a target it cannot know from a literal one.
 */
export function shellSegments(text, { redirects = false } = {}) {
  const src = text.replace(/\\\r?\n/g, " ");
  const segs = [];
  let words = [], subs = [], out = [], word = null, quote = null, toFile = null;
  const endWord = () => {
    if (word !== null) {
      if (toFile) { out.push({ op: toFile, target: word }); toFile = null; }
      else words.push(word);
    }
    word = null;
  };
  const endSeg = () => { endWord(); toFile = null; if (words.length || out.length) segs.push(Object.assign(words, { subs, redirects: out })); words = []; subs = []; out = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const s = quote === "'" ? null : substitutionAt(src, i);
    if (s) { subs.push(s.body); word = (word ?? "") + (redirects ? "$" : "X"); i = s.end; }
    else if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < src.length) word += src[++i];
      else word += c;
    } else if (c === "'" || c === '"') { quote = c; word ??= ""; }
    else if (c === "\\" && i + 1 < src.length) word = (word ?? "") + src[++i];
    else if (c === "#" && word === null) { while (i + 1 < src.length && src[i + 1] !== "\n") i++; }
    else if (redirects && (c === ">" || (c === "&" && src[i + 1] === ">"))) {
      if (word !== null && /^\d+$/.test(word)) word = null; // the fd of `2>`
      endWord();
      if (c === "&") i++;
      if (src[i + 1] === ">" || src[i + 1] === "|") { i++; toFile = ">>"; }
      else if (src[i + 1] === "&") {
        i++;
        if (/[\d-]/.test(src[i + 1] ?? "")) { while (/[\d-]/.test(src[i + 1] ?? "")) i++; continue; }
        toFile = ">&";
      } else toFile = src[i + 1] === "(" ? null : ">";
    }
    else if (c === "\n" || c === ";" || c === "|" || (c === "&" && src[i + 1] === "&")) { endSeg(); if (c === "&") i++; }
    else if (c === " " || c === "\t") endWord();
    else word = (word ?? "") + c;
  }
  endSeg();
  return segs;
}

/** Skip flags from `i`; a flag named in `withArg` takes the next word too. */
export const skipFlags = (w, i, withArg = []) => {
  while (i < w.length && w[i].startsWith("-")) i += withArg.includes(w[i]) ? 2 : 1;
  return i;
};

/** The index of the program word after assignments, keywords and prefix wrappers (env, timeout, nice, doppler run --…). */
export function programAt(w, i) {
  for (;;) {
    if (i >= w.length) return i;
    const n = baseName(w[i]);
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

/** The script operand of a `bash|sh|zsh` call: `{inline}`, `{file}` or `{stdin: true}`. */
export function shellOperand(w, i) {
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
export function shellHeredocs(command) {
  const lines = String(command).split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const ids = [...lines[i].matchAll(/(?<!<)<<(?!<)-?\s*(?:'"'"'|['"])?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
    if (!ids.length) continue;
    const segs = shellSegments(lines[i]);
    const wrapped = segs.some((w) => baseName(w[programAt(w, 0)] ?? "") === "test-queue");
    const fed = !wrapped && segs.some((w) => { const p = programAt(w, 0); return SHELLS.has(baseName(w[p] ?? "")) && shellOperand(w, p).stdin === true; });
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

export const cdTarget = (w) => (w[0] === "cd" && w[1] ? w[1] : null);
/** The directory `text` has changed to by its end, following its `cd` commands. */
export const dirAfter = (text, cwd) => shellSegments(dropHeredocs(text)).reduce((at, w) => {
  const to = cdTarget(w.map((x) => x.replace(/^\(+/, "")));
  return to ? path.resolve(at, expandHome(to)) : at;
}, cwd);
