/**
 * lib/gotchas/parse.mjs — reading GOTCHAS files, and judging whether their
 * entries can actually fire.
 *
 * WHY THIS IS IN `lib/` AND NOT IN THE HOOK. It used to live inside
 * `hooks/gotcha-guard.mjs`, which made it unreachable from anything else. The
 * first attempt at a gotchas census therefore imported the HOOK from `lib/` —
 * the only `lib -> hooks` edge in the repo, and backwards: hooks are entry
 * points the harness calls, `lib/` is the shared core, and every other hook
 * here already depends downward (`hooks/load-rules.mjs` -> `lib/rules/`).
 *
 * `hooks/doc-authority.mjs` records what the wrong direction costs: it "exited
 * 0 on every edit from 2026-08-20 to 2026-08-22 because lib/ was reorganised
 * into subdirectories and the old flat paths threw — indistinguishable from
 * 'not installed', so nothing reported it."
 *
 * ONE PARSER, DELIBERATELY. The hook and the reconcile/census path must agree
 * about how many entries a file has and which of them are live, because that
 * count is what the census reports. Two parsers would drift, and the drift
 * would look like a finding.
 *
 * Consumers:
 *   hooks/gotcha-guard.mjs   delivers a matching hazard at the moment of risk
 *   the reconcile/doctor path  reports presence AND trigger-liveness
 */

import { readFileSync, existsSync, appendFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";

// N54: a relocation signpost is not an inert gotchas file. One predicate, one
// place — the same one `backlog` uses for the STATE.md case (N56).
import { isPointerStubText } from "../migrate/workspace.mjs";
import { CLAUDE_GOTCHAS_GLOBAL, CLAUDE_GOTCHA_GUARD_LOG } from "../core/paths.mjs";
import { unread } from "../core/unread.mjs";

export const HOME = os.homedir();

/**
 * Overridable so the mutation checks can prove this guard is able to fail
 * without editing the live index — same reasoning as propagate's
 * PROPAGATE_STATE_DIR, and for the same reason: a check you can only exercise
 * by breaking production is a check nobody exercises.
 *
 * The registry default (lib/core/paths.mjs) is the FALLBACK, not a
 * replacement — GOTCHA_GUARD_GLOBAL/GOTCHA_GUARD_LOG still win when set, same
 * precedence as before the migration.
 */
export const GLOBAL_INDEX = process.env.GOTCHA_GUARD_GLOBAL || CLAUDE_GOTCHAS_GLOBAL;
export const LOG = process.env.GOTCHA_GUARD_LOG || CLAUDE_GOTCHA_GUARD_LOG;

/** Stop the upward walk here; tests point it at a fixture tree. */
export const CEILING = process.env.GOTCHA_GUARD_CEILING || HOME;

// ---------------------------------------------------------------------------
// logging — so "never fired" and "never ran" are different facts
// ---------------------------------------------------------------------------

export function logLine(msg) {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* logging must never be the thing that breaks the guard */
  }
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

/** A line that opens an entry's remedy. The one definition: the parser, remedyOf() and the selftest share it. */
export const isRemedyStart = (l) => /^\*\*(Instead|Do|Fix|Use)\b/i.test(String(l).trim());

/** Cap, in chars, on the remedy the compact render shows. */
export const REMEDY_CAP = 250;

/**
 * The remedy of an entry: its first paragraph that starts with `isRemedyStart`, or null.
 *
 * A paragraph ends at a blank line, or at the next `**Label:**` line (entries routinely run
 * `**Instead:** ...` straight into `**Cost:** ...` with no blank between). Capped at REMEDY_CAP
 * chars and cut on whole lines, with `…` appended when anything was cut; a single first line longer
 * than the cap is cut at a word boundary instead, since there is no earlier line to stop at.
 *
 * @param {{rawBody?: string}} entry
 * @returns {string|null}
 */
export function remedyOf(entry) {
  const lines = String(entry?.rawBody ?? "").split("\n");
  const start = lines.findIndex(isRemedyStart);
  if (start === -1) return null;
  const para = [lines[start].trim()];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || /^\*\*[^*]+:\*\*/.test(l)) break;
    para.push(l);
  }
  const full = para.join("\n");
  if (full.length <= REMEDY_CAP) return full;
  const kept = [];
  let len = 0;
  for (const l of para) {
    const add = l.length + (kept.length ? 1 : 0);
    if (len + add > REMEDY_CAP - 1) break; // leave room for the ellipsis
    kept.push(l);
    len += add;
  }
  if (kept.length === 0) {
    const cut = para[0].slice(0, REMEDY_CAP - 1);
    const sp = cut.lastIndexOf(" ");
    kept.push(sp > 40 ? cut.slice(0, sp) : cut);
  }
  return kept.join("\n") + "…";
}

/** The four dispositions an entry's `**Status:**` line may carry (propagate#216). */
export const STATUS_STATES = ["live", "resolved", "superseded", "retired"];

/**
 * The disposition of an entry: `{state, ref}` from its `**Status:**` line, or null when it has none
 * (null = untriaged, the field the `gotchas.untriaged` ratchet counts).
 *
 *   **Status:** live
 *   **Status:** resolved — <commit, issue or file:line that removed the hazard>
 *   **Status:** superseded by <id>
 *   **Status:** retired 2026-11-09 — <why it can no longer bite>
 *
 * `ref` is the text after the em dash, `by`, or the date ("" for `live`). A first word outside
 * STATUS_STATES gives `state: "unknown"` with the raw value as `ref`: it is not triaged, and
 * selftestWarnings names it. Reads `rawBody` (a parsed entry) or `text` (an untriggered block).
 *
 * @param {{rawBody?: string, text?: string}} entry
 * @returns {{state: string, ref: string}|null}
 */
export function statusOf(entry) {
  const src = String(entry?.rawBody ?? entry?.text ?? "");
  const m = src.match(/^\s*\*\*Status:\*\*[ \t]*(.*)$/m);
  if (!m) return null;
  const raw = m[1].trim();
  const word = (raw.match(/^[A-Za-z]+/) || [""])[0].toLowerCase();
  if (!STATUS_STATES.includes(word)) return { state: "unknown", ref: raw };
  let rest = raw.slice(word.length).trim();
  rest = rest.replace(/^by\b\s*/i, "").replace(/^\d{4}-\d{2}-\d{2}\s*/, "").replace(/^[—–-]+\s*/, "");
  return { state: word, ref: rest.trim() };
}

/** States the guard does not deliver: the hazard is gone or the entry points at its replacement. */
export const SILENT_STATES = ["superseded", "retired"];

/**
 * EVERY `### ` entry in a register's text, triggered or not, with its Status. parseEntries() only
 * returns entries that carry a **Trigger:**, which is a small fraction; the triage debt is over all
 * of them. `text` is the entry's exact text, so a caller can hash it to dedupe copies.
 *
 * @param {string} text
 * @returns {{id: string, text: string, status: {state: string, ref: string}|null}[]}
 */
export function allEntries(text) {
  const out = [];
  for (const block of String(text).split(/\n(?=### )/)) {
    const m = block.match(/^### (\S+)/);
    if (!m) continue;
    out.push({ id: m[1], text: block, status: statusOf({ text: block }) });
  }
  return out;
}

/**
 * The `gotchas.untriaged` count (propagate#216) over a set of register files PLUS the guard's own
 * global index (`globalIndex`, default GLOBAL_INDEX): the most-delivered register is not under any
 * docs/ or propagation/state/ path, so the doctor census cannot find it and it is added here
 * explicitly. Registers are deduped by file content and entries by their text, so the symlink
 * `~/.claude/gotchas-global.md` and its target count once.
 *
 * Returns `{count, registers, reason}`: `count` is null, never 0, when a register is unreadable
 * (`reason` says which). Finding few or no registers is NOT null: a fresh machine has none and 0
 * is the true count. There is deliberately no fixed floor, because a number tuned to one machine
 * fails every other (rule:derive-dont-curate); the caller owns "the walk did not run". A global index that
 * does not exist is not an error (a fresh machine has none) and is simply not counted.
 *
 * @param {string[]} files
 * @param {{globalIndex?: string}} [opts]
 * @returns {{count: number|null, registers: number, reason: string|null}}
 */
export function untriagedGauge(files, { globalIndex = GLOBAL_INDEX } = {}) {
  const regs = new Set();
  const ents = new Map();
  const unreadable = [];
  const list = [...files];
  if (globalIndex && existsSync(globalIndex)) list.push(globalIndex);
  for (const f of list) {
    try {
      const body = readFileSync(f, "utf8");
      const fk = createHash("sha1").update(body).digest("hex");
      if (regs.has(fk)) continue;
      regs.add(fk);
      for (const e of allEntries(body)) {
        const k = createHash("sha1").update(e.text.trim()).digest("hex");
        if (!ents.has(k)) ents.set(k, e.status === null);
      }
    } catch (err) {
      unreadable.push(`${f}: ${err.code || err.message}`);
    }
  }
  if (unreadable.length) {
    return { count: null, registers: regs.size, reason: `${unreadable.length} register(s) unreadable (first: ${unreadable[0]})` };
  }
  return { count: [...ents.values()].filter(Boolean).length, registers: regs.size, reason: null };
}

/**
 * Extract triggered entries from one GOTCHAS-style file.
 *
 * An entry is a `### ` heading and everything up to the next `##`. Only entries
 * carrying a **Trigger:** line participate — silence for the rest is correct,
 * since most gotchas have no mechanical trigger and inventing one would fire
 * them constantly.
 *
 * @returns {{entries: object[], bad: {source: string, pattern: string, error: string}[]}}
 */
export function parseEntries(file) {
  const bad = [];
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    // #408: an unreadable register is not a register with no triggers. Callers read `.entries` and are unchanged.
    return { entries: [], bad, ...unread(`unreadable: ${file}: ${err?.code || err?.message}`) };
  }
  const out = [];
  // Split on ### headings, keeping the heading with its block.
  const blocks = text.split(/\n(?=### )/);
  for (const block of blocks) {
    const m = block.match(/^### (.+)/);
    if (!m) continue;
    const trig = block.match(/\*\*Trigger:\*\*\s*`([^`]+)`/);
    if (!trig) continue;
    // An optional literal that this entry's trigger MUST match. See selftest:
    // synthesising a matching string from a regex does not work in general
    // (stripping metachars from `^\s*(grep|rg|ugrep)\s` yields "xgreprgugrepx",
    // which matches nothing), and a probe that fails for the wrong reason is
    // no better than one that cannot fail.
    const fires = block.match(/\*\*Fires on:\*\*\s*`([^`]+)`/);
    let re;
    try {
      re = new RegExp(trig[1], "i");
    } catch (err) {
      // A malformed trigger regex must not take the guard down, and must not
      // vanish either.
      //
      // Reported, not merely logged. A regex that fails to compile drops its
      // entry, and an entry that silently stops firing while the probe stays
      // green is precisely the G1 failure this guard exists to prevent — the
      // first version of this code logged it and reported "✓ the guard can
      // fire" with one fewer hazard than the file declares.
      logLine(`bad-trigger ${file} :: ${trig[1]}`);
      bad.push({ source: file, pattern: trig[1], error: String(err && err.message) });
      continue;
    }
    // Body: the lines that carry the hazard and its cost, trigger line removed.
    // Body, with the REMEDY guaranteed present.
    //
    // The first version did `.slice(0, 6)`, which cut G-A mid-sentence and
    // dropped its `**Instead:**` line entirely — so the guard delivered the
    // hazard and the cost but not what to do, which is the only actionable part.
    // A truncation that removes the remedy is worse than no truncation: it
    // spends the interruption and withholds the payoff.
    const lines = block
      .replace(/^### .+\n/, "")
      .replace(/\*\*Trigger:\*\*.*\n?/, "")
      .replace(/\*\*Fires on:\*\*.*\n?/, "")
      .split("\n")
      .filter((l) => l.trim());
    // The remedy is a BLOCK, not a line. Markdown wraps, so `**Instead:** …`
    // routinely spans two or three lines; filtering line-by-line put the
    // continuation of G-G's remedy *above* its own heading and dropped half of
    // G-A's. Everything from the first remedy marker to the end of the entry
    // belongs together, in order.
    const cut = lines.findIndex(isRemedyStart);
    const rest = cut === -1 ? lines : lines.slice(0, cut);
    const remedy = cut === -1 ? [] : lines.slice(cut);

    const KEEP = 8;
    const kept = rest.slice(0, KEEP);
    if (rest.length > KEEP) kept.push(`… (${rest.length - KEEP} more line(s) — see the entry)`);
    const body = [...kept, ...remedy].join("\n");
    // `rawBody` keeps the blank lines `body` drops: remedyOf() needs paragraph boundaries, and
    // reconstructing them from the filtered `body` would fold the next paragraph into the remedy.
    const rawBody = block
      .replace(/^### .+\n?/, "")
      .replace(/\*\*Trigger:\*\*.*\n?/, "")
      .replace(/\*\*Fires on:\*\*.*\n?/, "");
    const title = m[1].trim();
    out.push({ id: title.split(/\s/)[0], title, trigger: re, firesOn: fires ? fires[1] : null, body, rawBody, source: file });
  }
  return { entries: out, bad };
}

/**
 * A project's own directory under `<ancestor>/propagation/state/`, or null.
 *
 * Exact match first — one `existsSync`, which is the overwhelmingly common case
 * and keeps this cheap on a hot path. The case-insensitive `readdirSync` is a
 * FALLBACK only, and only when `propagation/state` exists at all.
 *
 * That fallback is not defensive padding: `Motherboard/` is the repo directory
 * and `propagation/state/motherboard/` is its project directory. macOS matches
 * those two case-insensitively and hides the mismatch entirely, so an
 * exact-match-only resolver passes every test on this machine and silently
 * delivers nothing on Linux.
 */
function stateDirFor(ancestor, projectName) {
  if (!projectName) return null;
  const stateRoot = path.join(ancestor, "propagation", "state");
  const exact = path.join(stateRoot, projectName);
  if (existsSync(exact)) return exact;
  if (!existsSync(stateRoot)) return null;
  try {
    const want = projectName.toLowerCase();
    for (const name of readdirSync(stateRoot)) {
      if (name.toLowerCase() === want) return path.join(stateRoot, name);
    }
  } catch {
    /* unreadable state dir is not the editor's problem — fall through to null */
  }
  return null;
}

/**
 * State directories under `<ancestor>/propagation/state/` whose sidecar says the
 * project lives at or above `startAbs`. The case `stateDirFor` cannot reach.
 *
 * `stateDirFor` keys a project by the child directory the walk came up from, which
 * is right for `<ws>/<project>/` and wrong for anything deeper. Found 2026-10-06:
 * `Rupali/Experiments/astro-platform/Poker` asks the workspace for `state/Experiments/`, so
 * `state/Poker/GOTCHAS.md` was never read and every trigger in it was documented
 * and never delivered. The sidecar already records the answer
 * (`repo_root: Experiments/astro-platform/Poker`), so read that rather than guess.
 *
 * Matched by PATH SEGMENT (`path.relative`), never by string prefix, or
 * `Experiments/astro-platform/Poker2` would receive Poker's hazards. A `repo_root` that is
 * absolute or contains `..` is ignored: a sidecar is data, and it must not let one
 * state directory claim a directory outside its own workspace.
 *
 * The one top-level `repo_root:` line is read with a regex instead of the `yaml`
 * package on purpose. This runs on every Bash / Edit / Write the hook sees, and the
 * sidecar schema keeps `repo_root` a plain top-level scalar.
 */
const REPO_ROOT_RE = /^repo_root:[ \t]*["']?([^"'#\r\n]*?)["']?[ \t]*(?:#.*)?$/m;
function nestedStateDirsFor(ancestor, startAbs) {
  const stateRoot = path.join(ancestor, "propagation", "state");
  if (startAbs === ancestor || !existsSync(stateRoot)) return [];
  const out = [];
  let names;
  try {
    names = readdirSync(stateRoot);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === "workspace") continue;
    const sidecar = path.join(stateRoot, name, ".sidecar.yml");
    if (!existsSync(sidecar)) continue;
    let rel;
    try {
      rel = (REPO_ROOT_RE.exec(readFileSync(sidecar, "utf8")) || [])[1]?.trim();
    } catch {
      continue;
    }
    if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) continue;
    const fromProject = path.relative(path.resolve(ancestor, rel), startAbs);
    if (fromProject === "" || (!fromProject.startsWith("..") && !path.isAbsolute(fromProject))) {
      out.push(path.join(stateRoot, name));
    }
  }
  return out;
}

/**
 * Every GOTCHAS file governing `startDir`, nearest first, plus the global index.
 *
 * TWO LAYOUTS, BOTH LIVE. The legacy one is `<repo>/docs/GOTCHAS.md`. The current
 * one puts a project's files in its WORKSPACE — `<ws>/propagation/state/<project>/`
 * — alongside the `STATE.md` and `DECISIONS.md` that moved there 2026-08-21.
 * Both resolve, because the migration is partial by design: 2 of 9 files can move
 * today and the rest are blocked on their workspace gaining a `propagation/state/`.
 * A resolver that understood only one layout would drop half the tree's hazards.
 *
 * ORDER IS THE CONTRACT. `render()` truncates to MAX_SHOWN, so position decides
 * which hazard a person actually reads. Within one ancestor:
 *
 *   1. propagation/state/<child>/   the project you are standing in — most specific
 *   2. docs/GOTCHAS.md, GOTCHAS.md  this ancestor's own, legacy location
 *   3. propagation/state/workspace/ this ancestor's own, current location
 *
 * `child` is the directory we ascended FROM, which is how a workspace knows which
 * of its projects you are in without reading any sidecar.
 */
export function sourcesFor(startDir) {
  const found = [];
  // POINTER STUBS GO LAST. Since 2026-10-19 (propagate #12) a public repo keeps a signpost at its
  // old `propagation/state/workspace/GOTCHAS.md` while the real file sits in the private hub, and
  // the signpost is the NEARER ancestor — so "nearest first" put an inert file ahead of the one
  // that carries the hazards, and `render()` truncates by position. A stub still belongs in the
  // list (the census counts stubs separately from files with no triggers, N54), but it has no
  // entries to rank, so it is appended after every real source. Size-gated before the read: a
  // pointer stub is at most 40 lines, and this runs on every Bash/Edit/Write call.
  const stubs = [];
  let dir = path.resolve(startDir);
  let child = null;
  const root = path.parse(dir).root;
  const isStub = (p) => {
    try {
      return statSync(p).size < 4096 && isPointerStubText(readFileSync(p, "utf8"));
    } catch {
      return false;
    }
  };
  const push = (p) => {
    if (!p || !existsSync(p) || found.includes(p) || stubs.includes(p)) return;
    (isStub(p) ? stubs : found).push(p);
  };
  for (;;) {
    // 1 — the project directory belonging to the child we came from.
    const projState = stateDirFor(dir, child && path.basename(child));
    if (projState) push(path.join(projState, "GOTCHAS.md"));
    // 1b — a project nested deeper than one level, found by its sidecar's repo_root.
    for (const d of nestedStateDirsFor(dir, path.resolve(startDir))) push(path.join(d, "GOTCHAS.md"));
    // 2 — this directory's own, legacy location.
    for (const rel of [path.join("docs", "GOTCHAS.md"), "GOTCHAS.md"]) push(path.join(dir, rel));
    // 3 — this directory's own, current location.
    push(path.join(dir, "propagation", "state", "workspace", "GOTCHAS.md"));
    if (dir === root || dir === CEILING) break;
    child = dir;
    dir = path.dirname(dir);
  }
  found.push(...stubs);
  if (existsSync(GLOBAL_INDEX)) found.push(GLOBAL_INDEX);
  return found;
}

/**
 * Split a source list into pointer stubs and live files. One definition, shared by the probe
 * below and by `--selftest`'s "is there anything to test at all" question, so the two cannot
 * disagree about what a stub is (isPointerStubText is the only predicate).
 * @param {string[]} sources
 * @returns {{stubs: string[], live: string[]}}
 */
export function partitionStubs(sources) {
  const stubs = sources.filter((s) => {
    try {
      return isPointerStubText(readFileSync(s, "utf8"));
    } catch {
      return false; // unreadable is its own problem, reported elsewhere
    }
  });
  return { stubs, live: sources.filter((s) => !stubs.includes(s)) };
}

/**
 * The pure half of the probe: given a set of GOTCHAS files, what is wrong?
 *
 * Split out of `selftest()` so the gotchas CENSUS can apply the same
 * validation to each repo it discovers. The probe only ever looked at the
 * sources above `cwd` — 2 files here — so "the guard can fire" was a claim
 * about this directory, not about the tree. Counting files without checking
 * their entries can fire is the same defect one level up, so the census reuses
 * THIS function rather than reimplementing the rules and drifting from them.
 *
 * Returns problems; never prints, never exits.
 */
/**
 * Could the guard ever be HANDED this string? — N45.
 *
 * `subjectOf` (hooks/gotcha-guard.mjs) passes the matcher exactly two kinds of
 * string: `input.command` for Bash, and `input.file_path` for Edit / Write /
 * NotebookEdit. It never passes the CONTENT being written. So a trigger
 * describing a code pattern matches its own example perfectly and can still
 * never fire, because no tool call delivers that example as a subject.
 *
 * Returns "command" | "path" | null. Null is the finding.
 *
 * HEURISTIC, AND DELIBERATELY NARROW. The alternative — "a Bash command can be
 * any string, so anything is reachable" — is technically true and useless: it
 * would clear all three known-dead entries. What is being asked is not "is this
 * string possible" but "is this string the KIND of thing a subject is", and the
 * `Fires on:` literal is the author's own declaration of that.
 */
export function deliverableAs(literal) {
  const s = String(literal ?? "").trim();
  if (!s) return null;

  // A path: one token, and either rooted/nested or carrying an extension.
  // `app/(site)/layout.tsx` and `tests/watcher/events.test.mjs` qualify;
  // `unstable_cache` does not.
  if (!/\s/.test(s) && (s.includes("/") || /\.[a-z0-9]+$/i.test(s))) return "path";

  // A command: a plausible program token, followed by an argument — or a token
  // that is itself a path (`./script.sh`). The trailing-argument requirement is
  // what keeps a bare identifier like `unstable_cache` from passing as a
  // command it will never be.
  const [head] = s.split(/\s+/);
  const headIsProgramLike = /^[A-Za-z_.~/][\w.\-/~]*$/.test(head);
  if (headIsProgramLike && (/\s/.test(s) || head.includes("/") || head.includes("."))) return "command";

  // A SHELL ASSIGNMENT IS A COMMAND LINE. `FOO=1 cmd args`, but also plain
  // `n=$(git cherry ... )` and `amodels="${6:-{}}"` — all three are things an
  // agent types into Bash, so all three are deliverable as `input.command`.
  //
  // This clause exists because the first version of the check did not have it
  // and produced TWO FALSE POSITIVES out of three findings on the real tree,
  // declaring two live entries dead. A wrong "this is dead" is worse than a
  // missed one: it invites deleting a trigger that works.
  if (/^[A-Za-z_][\w]*=/.test(s)) return "command";

  return null;
}

export function selftestProblems(sources) {
  const problems = [];

  if (sources.length === 0) problems.push("no GOTCHAS source found — the guard can never fire here");

  const parsed = sources.map(parseEntries);
  const entries = parsed.flatMap((r) => r.entries);
  const bad = parsed.flatMap((r) => r.bad);

  for (const b of bad) {
    problems.push(
      `${b.source.replace(HOME, "~")} — trigger \`${b.pattern}\` does not compile (${b.error}), so that entry ` +
        `is silently absent from every match. A dropped hazard must never leave the probe green.`,
    );
  }

  // A POINTER STUB IS NOT AN INERT GOTCHAS FILE. This is N54, and it is N56's
  // failure one register over: the 2026-08-21/24 relocations left a 14-line
  // signpost at every old path, and a signpost has no entries because it has no
  // hazards — not because its hazards lack triggers.
  //
  // Measured 2026-09-01: all FOUR files this probe called inert were stubs —
  // Motherboard/docs, publishing/docs, design-studio/design-studio-job-radar/docs and
  // astro-practice/docs/gemstone-storefront/shopify. Every one of those
  // projects has a POPULATED GOTCHAS.md at its new path (Motherboard 14 entries /
  // 11 triggers, design-studio 23/7, PPK 29/4, publishing 3/2). So the headline "4 inert"
  // described a migration that had already succeeded, and acting on it would mean
  // writing triggers into signposts.
  //
  // `backlog` learned this for STATE.md when N56 was fixed by calling
  // `isPointerStubText` in the `state-live-sections` path. Same predicate, same
  // reason, applied here. Counted and reported separately — never silently
  // dropped, because "N stubs skipped" and "N files with no triggers" are
  // different facts and only one of them is a defect.
  const { stubs, live } = partitionStubs(sources);

  if (entries.length === 0 && live.length > 0) {
    problems.push(
      `${live.length} live source file(s) found but 0 carry a **Trigger:** line — ` +
        `the guard would run forever and never fire, which reads as "no hazards"` +
        (stubs.length > 0 ? ` (${stubs.length} pointer stub(s) skipped, not counted as inert)` : ""),
    );
  }

  // Per-entry proof that the trigger can fire, using the literal the entry
  // itself declares. This is the G1 discipline applied once per hazard rather
  // than once for the file: a single synthesised sample only ever proves that
  // *one* regex works, and the first version of this probe did not even manage
  // that — it stripped metachars off `^\s*(grep|rg|ugrep)\s` into
  // "xgreprgugrepx" and reported the matcher broken when the matcher was fine.
  //
  // An entry with no **Fires on:** is reported, not silently tolerated: it is
  // an untested trigger, which is the thing this whole file exists to prevent.
  for (const e of entries) {
    if (!e.firesOn) {
      problems.push(`${e.title} — has a **Trigger:** but no **Fires on:** literal, so nothing proves it can fire`);
      continue;
    }
    // Reachability BEFORE match-ability: a trigger that matches an example the
    // guard is never handed is dead however well the regex works, and reporting
    // only the regex would call it healthy.
    if (deliverableAs(e.firesOn) === null) {
      problems.push(
        `${e.title} — its **Fires on:** literal (${JSON.stringify(e.firesOn)}) is UNREACHABLE: it is ` +
          `neither a file path nor a command, and those are the only subjects the guard is ever handed ` +
          `(Bash \`command\`, Edit/Write \`file_path\` — never file CONTENT). No tool call can deliver ` +
          `it, so this entry can never fire. Rewrite the trigger against the path or command that ` +
          `introduces the hazard, or drop the **Trigger:** line and let it be an ordinary entry.`,
      );
      continue;
    }
    if (!e.trigger.test(e.firesOn)) {
      problems.push(
        `${e.title} — its own **Fires on:** literal (${JSON.stringify(e.firesOn)}) does NOT match its trigger ` +
          `${e.trigger}. Either the regex is wrong or the example is; this entry would never fire.`,
      );
    }
  }

  // The converse of "can it fire": no single trigger may match EVERY declared
  // example. One that does is not a hazard filter, it is an always-on banner —
  // and a guard that fires on everything is one nobody reads (G23).
  //
  // Checked PER TRIGGER, not "do all entries match this example". The first
  // version asked the latter and let a `.` trigger through, because only two of
  // four entries happened to match the sample it was given.
  const examples = entries.map((e) => e.firesOn).filter(Boolean);
  if (examples.length > 1) {
    for (const e of entries) {
      if (examples.every((x) => e.trigger.test(x))) {
        problems.push(
          `${e.title} — its trigger ${e.trigger} matches all ${examples.length} declared examples. ` +
            `That is an always-on banner, not a hazard filter.`,
        );
      }
    }
  }

  return problems;
}

/**
 * Things worth fixing that do NOT make the probe red. Kept apart from selftestProblems on purpose:
 * that function's contract is "any item here is a failing probe", and `--selftest` must stay green on
 * registers that already carry these (propagate's own GOTCHAS has G58 and G87 twice each).
 *
 *   - a duplicate id within ONE source: a pointer `<source>#<id>` then names two entries
 *   - a triggered entry with no remedy: it cannot be rendered compactly, so every hit pays the full body
 *
 * @param {string[]} sources
 * @returns {string[]}
 */
export function selftestWarnings(sources) {
  const warnings = [];
  for (const source of sources) {
    const { entries } = parseEntries(source);
    const where = source.replace(HOME, "~");
    const seen = new Map();
    for (const e of entries) seen.set(e.id, (seen.get(e.id) || 0) + 1);
    for (const [id, n] of seen) {
      if (n > 1) warnings.push(`${where} — id ${id} appears ${n} times; \`${where}#${id}\` names more than one entry`);
    }
    for (const e of entries) {
      const st = statusOf(e);
      if (st && st.state === "unknown") {
        warnings.push(`${where} — ${e.id} has an unknown **Status:** value "${st.ref}"; use one of ${STATUS_STATES.join(" | ")}`);
      }
    }
    for (const e of entries) {
      if (remedyOf(e) === null) {
        warnings.push(`${where} — ${e.id} is triggered but has no **Instead:**/**Do:**/**Fix:**/**Use:** remedy, so every hit delivers its full body`);
      }
    }
  }
  return warnings;
}

/**
 * #408: readers declared here are checked by tests/unit/blind-readers.test.mjs. `hostile(h)` returns the argument
 * list for an input the reader must NOT recognise (h: {dir, junk, junkText}: a directory, a garbage file, its text);
 * the reader must answer with an unread result (lib/core/unread.mjs `isUnread`) or throw, never a bare 0 or `ok`.
 */
export const READER = {
  parseEntries: { hostile: (h) => [h.dir] },
  untriagedGauge: { hostile: (h) => [[h.dir], { globalIndex: null }] },
};
