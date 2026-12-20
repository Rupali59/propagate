#!/usr/bin/env node
/**
 * PreToolUse + PostToolUse (Bash) — an issue is created WITH its board fields, not filled in later (propagate#460).
 *
 * WHY A HOOK. `gh issue create` makes an issue on no board and `gh project item-add` adds one with every field empty;
 * nothing set Size, Priority, Status, Goal or Model at creation. Measured 2026-11-28/29: 2,766 empty-field items filled by
 * hand, 11 issues on no board, then #470 the same way. close-guard (#280) checks cost fields, and only at close.
 *
 * PRE (`gh issue create`): if the repo is linked to a board, the body (`--body`, `--body-file`, or a heredoc in the command)
 * must carry `size: <XS|S|M|L|XL>` and `priority: <P0|P1|P2|P3>`. A missing one DENIES, naming the line and the format.
 * `gh project item-add` is allowed here: the item does not exist yet, so its fields cannot be read; POST handles it.
 * A repo with no linked board is allowed with one note. Escape: a `# fields-ok: <why>` comment, reason non-empty.
 *
 * A command may hold several creates: PRE checks each `gh issue create` segment alone (flags never cross segments) and denies naming
 * the one that lacks the lines; POST boards every issue URL printed, one failure warning without stopping the rest (#482).
 *
 * POST: after a `gh issue create` that printed an issue URL, add the issue to every linked board and set Status=Backlog,
 * Size, Priority, Goal (a `goal:` line the boardDefaults list allows, else Parked) and Model (boardDefaults.defaultModel,
 * else left empty and named) in one PATCH per board, over the Projects REST API (lib/board/fields.mjs). After a
 * `gh project item-add` it fills that item's EMPTY rule fields the same way; Size and Priority are named as missing.
 *
 * ROLE WARNING (propagate#530, warn only): a `gh issue create -R <owner>/propagate` from a session that does not hold the live
 * coordinator role for propagate warns, naming the coordinator to message (or the vacant line). Silent in the coordinator, and
 * silent when no coordinator was ever recorded. It never denies: the board-field check below is the only deny.
 *
 * FAILS OPEN, OUT LOUD. A failed board read or write allows the command and writes an additionalContext WARNING naming the
 * failure and `propagate board fill --board <n> --apply`, the repair. It never allows silently (rule:discernment-checks
 * section 2), and a failed linkedBoards read is NOT read as "no board". A bug in this hook exits 0 with no output.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { dropHeredocs } from "./background-guard.mjs";
import { stateDir } from "../lib/core/paths.mjs";
import { claimFor, isHeld, readRoles } from "../lib/sessions/roles-read.mjs";
import { addItem, defaultGh, ghJson, linkedBoards, listItems, readFields, setFields } from "../lib/board/fields.mjs";
import { isMain } from "../lib/core/is-main.mjs";

export const SIZES = Object.freeze(["XS", "S", "M", "L", "XL"]);
export const PRIORITIES = Object.freeze(["P0", "P1", "P2", "P3"]);

const stripQuotes = (s) => s.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, " ");
const escaped = (command) => /#\s*fields-ok:\s*\S/.test(command);
const ISSUE_URL = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/;
const ISSUE_URLS = new RegExp(ISSUE_URL.source, "g");

/**
 * The command split into simple commands at `&&`, `||`, `;`, `|` and newlines that sit outside quotes, as close-guard splits it.
 * A heredoc body is kept inside its segment (it is where a body's `size:` line lives) and is never scanned for quotes or separators.
 */
export function segments(command) {
  const src = String(command);
  const out = [];
  let cur = "";
  let q = null;
  const heredocs = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      cur += c;
      if (c === "\\" && q === '"' && i + 1 < src.length) cur += src[++i];
      else if (c === q) q = null;
    } else if (c === "'" || c === '"') { q = c; cur += c; }
    else if (c === "\n") {
      cur += c;
      if (heredocs.length) {
        // consume lines up to the terminator of each pending heredoc, verbatim
        for (const id of heredocs.splice(0)) {
          let j = i + 1;
          while (j < src.length) {
            let e = src.indexOf("\n", j); if (e < 0) e = src.length;
            const line = src.slice(j, e);
            cur += line + (e < src.length ? "\n" : "");
            j = e + 1;
            if (line.trim() === id) break;
          }
          i = j - 1;
        }
      } else { out.push(cur.slice(0, -1)); cur = ""; }
    } else if ((c === "&" && src[i + 1] === "&") || (c === "|" && src[i + 1] === "|")) { out.push(cur); cur = ""; i++; }
    else if (c === ";" || c === "|") { out.push(cur); cur = ""; }
    else {
      cur += c;
      const m = c === "<" && src[i + 1] === "<" ? /^<<-?\s*(?:'"'"'|['"])?([A-Za-z_][A-Za-z0-9_]*)/.exec(src.slice(i, i + 80)) : null;
      if (m) { heredocs.push(m[1]); cur += src.slice(i + 1, i + m[0].length); i += m[0].length - 1; }
    }
  }
  out.push(cur);
  return out;
}

/**
 * The bodies of command substitutions that sit outside quotes: `$( ... )` and backticks (propagate#495). Heredoc bodies are dropped
 * before scanning, so text inside one never opens a quote. A substitution inside double quotes is body text, not a command, and is skipped.
 */
function substitutions(seg) {
  const src = dropHeredocs(seg);
  const out = [];
  let q = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = null;
    } else if (c === "'" || c === '"') q = c;
    else if (c === "$" && src[i + 1] === "(") {
      let depth = 1, j = i + 2, iq = null;
      for (; j < src.length && depth; j++) {
        const d = src[j];
        if (iq) { if (d === "\\" && iq === '"') j++; else if (d === iq) iq = null; }
        else if (d === "'" || d === '"') iq = d;
        else if (d === "(") depth++;
        else if (d === ")") depth--;
      }
      out.push(src.slice(i + 2, depth ? j : j - 1));
      i = j - 1;
    } else if (c === "`") {
      const k = src.indexOf("`", i + 1);
      if (k < 0) break;
      out.push(src.slice(i + 1, k));
      i = k;
    }
  }
  return out;
}

/** `segments`, plus the segments of every command substitution inside them, recursively. The outer segment stays: `--body-file $(pwd)/b.md` is still one create. */
function expandedSegments(command) {
  return segments(command).flatMap((seg) => [seg, ...substitutions(seg).flatMap(expandedSegments)]);
}

/** The create targets: [{kind:"issue-create", args, text} | {kind:"item-add", args, text}]. `text` is the segment as written, quotes and heredoc kept. */
export function targets(command) {
  const out = [];
  for (const seg of expandedSegments(command)) {
    const s = stripQuotes(dropHeredocs(seg)).trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/, "");
    let m = /^gh\s+issue\s+create\b(.*)$/.exec(s);
    if (m) out.push({ kind: "issue-create", args: m[1], text: seg });
    m = /^gh\s+project\s+item-add\b(.*)$/.exec(s);
    if (m) out.push({ kind: "item-add", args: m[1], text: seg });
  }
  return out;
}

/**
 * The size/priority/goal a text carries. A field is a whole line (`size: S`), or the first line of a `--body "` argument; the LAST such line
 * wins, because the real lines end the body and an example quoted earlier must not set the field (propagate#495). Fenced blocks and `>` quotes are
 * examples and are never read. Pure.
 */
export function linesOf(text) {
  const t = String(text).replace(/```[\s\S]*?```/g, "\n").replace(/^[ \t]*>.*$/gm, "");
  const line = (key, val) => new RegExp(`(?:^|(?:--body|-b)[=\\s]+["'])[ \\t]*${key}:[ \\t]*(${val})[ \\t]*(?:["']|\\r?$)`, "gim");
  const last = (re) => [...t.matchAll(re)].at(-1)?.[1] ?? null;
  return {
    size: last(line("size", "XS|S|M|L|XL"))?.toUpperCase() ?? null,
    priority: last(line("priority", "P[0-3]"))?.toUpperCase() ?? null,
    goal: last(line("goal", "[^\\n\"'`]+?"))?.trim() || null,
  };
}

const repoFlag = (args) => /(?:^|\s)(?:-R|--repo)[=\s]+([\w.-]+\/[\w.-]+)/.exec(args)?.[1] ?? null;

function repoFromCwd(cwd) {
  try {
    const url = String(execFileSync("git", ["-C", cwd || ".", "remote", "get-url", "origin"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] })).trim();
    const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url);
    if (m) return m[1];
    throw new Error(`origin is not a github.com remote (${url})`);
  } catch (e) {
    throw new Error(`cannot tell which repository this is (${String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0]})`);
  }
}

/** The text the body can live in: the whole command (covers `--body`, heredocs) plus a `--body-file` read from disk. */
function bodyText(command, cwd, readFile) {
  let text = command;
  const f = /(?:--body-file|(?:^|\s)-F)[=\s]+("[^"]+"|'[^']+'|\S+)/.exec(command)?.[1]?.replace(/^["']|["']$/g, "");
  if (f && /[$`]/.test(f)) return { text, unexpanded: true, warn: `--body-file ${f} cannot read an unexpanded path (the shell expands $ and backticks after this hook reads the command), so the lines are not checked` };
  if (f && f !== "-") {
    try { text += "\n" + readFile(path.resolve(cwd || ".", f)); } catch (e) { return { text, warn: `--body-file ${f} could not be read (${String(e?.message ?? e).split("\n")[0]})` }; }
  } else if (f === "-") return { text, warn: "--body-file - reads stdin, which this hook cannot see" };
  return { text };
}

/**
 * The role warning for one create, or null. `roles` is roles-read.readRoles() (null: none recorded); a repo other than
 * `propagate` is not this guard's concern.
 */
export function roleWarning(repo, sessionId, roles, io) {
  if (!repo || repo.split("/")[1] !== "propagate" || !roles) return null;
  const c = claimFor(roles, "coordinator", "propagate");
  if (!c) return null;
  const held = isHeld(c, io);
  if (held && c.sessionId === sessionId) return null;
  const scope = c.scope.join(" + ");
  if (held) return `this session is not the coordinator for ${scope}; ${c.name || "the coordinator"} is (live). Send the finding to it with SendMessage (MSG <id> … EOM, rule:session-handshake) instead of filing on ${repo} yourself`;
  return `No live coordinator for ${scope}: file on the hub board (${repo} is the coordinator's)`;
}

const defaultApi = () => ({ linkedBoards, readFields, addItem, setFields, listItems, ghJson, repoFromCwd, readFile: (p) => readFileSync(p, "utf8") });

/**
 * PRE. Pure but for the injected `api`.
 * @param {object} input the PreToolUse payload
 * @param {{api?: object, env?: object}} [o]
 * @returns {{deny: boolean, reason?: string, warn?: string, note?: string}}
 */
export function decide(input, { api = defaultApi(), env = process.env, stateDirPath, roleIo } = {}) {
  if (input?.tool_name !== "Bash") return { deny: false };
  const command = String(input.tool_input?.command ?? "");
  if (!/\bgh\b/.test(command)) return { deny: false };
  const creates = targets(command).filter((t) => t.kind === "issue-create");
  if (!creates.length) return { deny: false };
  const denies = [];
  const warns = [];
  const notes = [];
  let cwdRepo = null;
  let roles = null;
  try {
    roles = readRoles(stateDirPath ?? stateDir());
  } catch (e) {
    warns.push(`roles.json could not be read (${e?.message ?? e}), so the coordinator check was skipped`);
  }
  for (const create of creates) {
    const w = roleWarning(repoFlag(create.args), input.session_id, roles, roleIo);
    if (w && !warns.includes(w)) warns.push(w);
  }
  // `# fields-ok` escapes the board-field check only; the coordinator warning above still applies.
  if (escaped(dropHeredocs(command))) return warns.length ? { deny: false, warn: warns.join("; ") } : { deny: false };
  creates.forEach((create, i) => {
    const title = /(?:--title|(?:^|\s)-t)[=\s]+("(?:\\.|[^"\\])*"|'[^']*'|\S+)/.exec(create.text)?.[1]?.replace(/^["']|["']$/g, "");
    const label = creates.length > 1 ? ` (create ${i + 1}${title ? `, --title ${title}` : ""})` : "";
    try {
      const repo = repoFlag(create.args) ?? (cwdRepo ??= (api.repoFromCwd ?? repoFromCwd)(input.cwd));
      const [owner, name] = repo.split("/");
      const gh = defaultGh(env);
      const linked = api.linkedBoards(owner, name, { gh });
      if (linked.error) { warns.push(`the boards linked to ${repo} could not be read (${linked.error}); the body${label} was NOT checked for size: and priority:`); return; }
      if (!linked.boards.length) { notes.push(`${repo} is linked to no board, so size: and priority: are not required`); return; }
      const { text, warn, unexpanded } = bodyText(create.text, input.cwd, api.readFile ?? ((p) => readFileSync(p, "utf8")));
      const l = linesOf(text);
      const missing = [];
      if (!l.size) missing.push(`size: <${SIZES.join("|")}>`);
      if (!l.priority) missing.push(`priority: <${PRIORITIES.join("|")}>`);
      if (missing.length && !unexpanded) denies.push(`${repo} is on a board and the issue body${label} lacks ${missing.map((m) => `a \`${m}\` line`).join(" and ")}. Put each on its own line in the body (a \`goal: <name>\` line is optional)`);
      if (warn) warns.push(warn);
    } catch (e) {
      warns.push(`the create${label} was NOT checked for size: and priority: (${e?.message ?? e})`);
    }
  });
  if (denies.length) return { deny: true, reason: `${denies.join("; ")}. To create anyway add a \`# fields-ok: <why>\` comment${warns.length ? `. Also: ${warns.join("; ")}` : ""}` };
  if (warns.length) return { deny: false, warn: warns.join("; ") };
  if (notes.length) return { deny: false, note: [...new Set(notes)].join("; ") };
  return { deny: false };
}

function stdoutOf(r) {
  if (typeof r === "string") return r;
  if (typeof r?.persistedOutputPath === "string") { try { return readFileSync(r.persistedOutputPath, "utf8"); } catch { /* use stdout */ } }
  return typeof r?.stdout === "string" ? r.stdout : "";
}

const repair = (n) => `repair: \`propagate board fill --board ${n} --apply\``;
const isEmpty = (v) => v === null || v === undefined || v === "";

/** The values to write for one item, and the fields that stay empty with the reason. Pure. */
function valuesFor({ lines, defaults, defaultsReason, board, itemType, body, closed = false, have = {}, fields }) {
  const want = {};
  const empty = [];
  const put = (name, v) => { if (!Object.hasOwn(fields, name)) { empty.push(`${name} (board ${board} has no ${name} field)`); return; } if (isEmpty(have[name])) want[name] = v; };
  put("Status", closed ? "Done" : "Backlog");
  const size = lines.size ?? have.Size ?? null;
  if (lines.size) put("Size", lines.size); else if (isEmpty(have.Size)) empty.push("Size (no size: line)");
  if (lines.priority) put("Priority", lines.priority); else if (isEmpty(have.Priority)) empty.push("Priority (no priority: line)");
  let goals = null;
  try { const g = defaults?.goalsFor?.(board); goals = Array.isArray(g) ? g : null; } catch { goals = null; }
  put("Goal", lines.goal && goals?.includes(lines.goal) ? lines.goal : "Parked");
  if (Object.hasOwn(fields, "Model") && isEmpty(have.Model)) {
    let m = null;
    if (size && defaults) { try { m = defaults.defaultModel(itemType, size, body); } catch { m = null; } }
    if (isEmpty(m)) empty.push(`Model (${!size ? "no Size" : (defaultsReason ?? "boardDefaults returned no model")})`);
    else want.Model = m;
  }
  return { want, empty };
}

async function loadDefaults(o) {
  if (o.defaults !== undefined) return { defaults: o.defaults, reason: o.defaultsReason ?? (o.defaults ? null : "boardDefaults not configured") };
  const { loadBoardDefaults } = await import("../lib/board/fill.mjs");
  const file = o.env?.PROPAGATE_BOARD_DEFAULTS ?? (await import("../lib/core/config.mjs")).INTEGRATIONS.boardDefaults;
  const r = await loadBoardDefaults(file);
  return { defaults: r.defaults ?? null, reason: r.reason ?? null };
}

const summary = (b, set, empty) => `board ${b}: set ${Object.entries(set).map(([k, v]) => `${k}=${v}`).join(", ") || "nothing"}${empty.length ? `; left empty: ${empty.join(", ")}` : ""}`;

/**
 * POST. Never throws: every failure becomes a warning that names the repair.
 * @returns {Promise<{context?: string}>}
 */
export async function settle(input, o = {}) {
  const env = o.env ?? process.env;
  const api = { ...defaultApi(), ...(o.api ?? {}) };
  try {
    if (input?.tool_name !== "Bash") return {};
    const command = String(input.tool_input?.command ?? "");
    if (!/\bgh\b/.test(command)) return {};
    const all = targets(command);
    const creates = all.filter((t) => t.kind === "issue-create");
    const found = creates[0] ?? all[0];
    if (!found) return {};
    const out = stdoutOf(input.tool_response);
    const gh = o.gh ?? defaultGh(env);
    const io = { gh, ...(o.sleep ? { sleep: o.sleep } : {}) };
    const { defaults, reason } = await loadDefaults({ ...o, env });
    const parts = [];
    let warned = false;

    if (found.kind === "issue-create") {
      // every created issue is boarded: a command may hold several creates, and one failure must not stop the others
      const seen = new Set();
      const urls = [...out.matchAll(ISSUE_URLS)].filter((m) => !seen.has(m[0]) && seen.add(m[0]));
      if (!urls.length) return {};
      const linkedCache = new Map();
      urls.forEach((m, idx) => {
        const [, owner, name, num] = m;
        const repo = `${owner}/${name}`;
        const lines = [];
        const warns = [];
        try {
          if (!linkedCache.has(repo)) linkedCache.set(repo, api.linkedBoards(owner, name, io));
          const linked = linkedCache.get(repo);
          if (linked.error) { warns.push(`${repo}#${num} was created but the boards linked to ${repo} could not be read (${linked.error}), so it was NOT added to a board; run \`propagate board fill --all --apply\` once it is linked`); return; }
          if (!linked.boards.length) return;
          let issue;
          try { issue = api.ghJson(["api", `repos/${repo}/issues/${num}`], { ...io, label: `read ${repo}#${num}` }); } catch (e) {
            warns.push(`${repo}#${num} was created but could not be read (${e.message}), so it was NOT added to a board; ${linked.boards.map((b) => repair(b.number)).join("; ")}`);
            return;
          }
          // the create segment that printed this URL, when the counts line up; the whole command only for a lone create
          // else the one create naming this URL's repo (-R), so a failed create among several cannot shift the match (#495)
          const byRepo = creates.filter((c) => repoFlag(c.args) === repo);
          const seg = creates.length === urls.length ? creates[idx].text : (byRepo.length === 1 ? byRepo[0].text : (urls.length === 1 ? command : ""));
          const body = `${issue?.body ?? ""}\n${seg}`;
          const l = linesOf(body);
          for (const b of linked.boards) {
            const bo = b.owner ?? owner;
            let added = false;
            try {
              const fields = api.readFields(bo, b.number, io);
              const itemId = api.addItem(bo, b.number, issue.id, io);
              added = true;
              const { want, empty } = valuesFor({ lines: l, defaults, defaultsReason: reason, board: b.number, itemType: issue?.type?.name ?? null, body, closed: false, fields });
              api.setFields(bo, b.number, itemId, want, { ...io, fields });
              lines.push(summary(b.number, want, empty));
            } catch (e) {
              warns.push(`board ${b.number}: ${added ? "the issue was added but its fields were NOT all set" : "the issue was NOT added"} (${e.message}); ${repair(b.number)}`);
            }
          }
        } catch (e) {
          warns.push(`${repo}#${num} was NOT boarded (${e?.message ?? e}); run \`propagate board fill --all --apply\``);
        } finally {
          if (lines.length) parts.push(`${repo}#${num}: ${lines.join(" | ")}`);
          if (warns.length) { warned = true; parts.push(`WARNING ${repo}#${num}: ${warns.join(" | ")}`); }
        }
      });
    } else {
      const url = ISSUE_URL.exec(out) ?? ISSUE_URL.exec(command);
      if (!url) return { context: "propagate create-guard WARNING: no issue URL in `gh project item-add`, so its fields were NOT set; run `propagate board fill --board <n> --apply`." };
      const [, owner, name, num] = url;
      const repo = `${owner}/${name}`;
      const n = Number(/(?:^|\s)(\d+)(?=\s|$)/.exec(stripQuotes(found.args))?.[1]);
      const bo = /--owner[=\s]+["']?([\w.-]+)/.exec(found.args)?.[1] ?? owner;
      if (!Number.isInteger(n)) return { context: "propagate create-guard WARNING: could not read the board number from `gh project item-add`, so the item's fields were NOT set; run `propagate board fill --all --apply`." };
      const lines = [];
      const warns = [];
      try {
        const fields = api.readFields(bo, n, io);
        const ids = ["Status", "Size", "Priority", "Goal", "Model"].filter((f) => fields[f]).map((f) => fields[f].id);
        const item = api.listItems(bo, n, { fieldIds: ids, ...io }).find((it) => it.repo === repo && String(it.number) === num);
        if (!item) throw new Error(`${repo}#${num} is not on board ${n} after the add`);
        const { want, empty } = valuesFor({ lines: linesOf(item.body ?? ""), defaults, defaultsReason: reason, board: n, itemType: item.values["Item type"] ?? null, body: item.body ?? "", closed: item.state === "closed", have: item.values, fields });
        api.setFields(bo, n, item.id, want, { ...io, fields });
        lines.push(summary(n, want, empty));
      } catch (e) {
        warns.push(`board ${n}: the item's empty fields were NOT filled (${e.message}); ${repair(n)}`);
      }
      if (lines.length) parts.push(`${repo}#${num}: ${lines.join(" | ")}`);
      if (warns.length) { warned = true; parts.push(`WARNING ${repo}#${num}: ${warns.join(" | ")}`); }
    }
    return parts.length ? { context: `propagate create-guard${warned ? " WARNING" : ""}: ${parts.join(" || ")}.` } : {};
  } catch (e) {
    return { context: `propagate create-guard WARNING: the board fields were NOT set (${e?.message ?? e}); run \`propagate board fill --all --apply\`.` };
  }
}

/**
 * The PostToolUse step runs with `async: true` in hooks.json (Claude Code docs, hooks "Run hooks in the background"), so it no longer holds the
 * session's turn (propagate#580). An async hook's output is delivered on the next turn, but a session that ends first (or a `-p` run, which cancels
 * running async hooks) would lose a failure, so a WARNING is also recorded here and the next PreToolUse create surfaces it once.
 */
const failuresFile = (dir) => path.join(dir ?? stateDir(), "create-guard-failures.jsonl");

export function recordFailure(context, dir) {
  try {
    const f = failuresFile(dir);
    mkdirSync(path.dirname(f), { recursive: true });
    appendFileSync(f, JSON.stringify({ ts: new Date().toISOString(), context }) + "\n");
  } catch { /* the context is still written to stdout */ }
}

/** Failures recorded by earlier PostToolUse runs, read and cleared. */
export function takeFailures(dir) {
  const f = failuresFile(dir);
  let text;
  try { text = readFileSync(f, "utf8"); } catch { return []; }
  try { rmSync(f, { force: true }); } catch { /* read once more next time */ }
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l).context; } catch { return null; } }).filter(Boolean);
}

/** Branch on `hook_event_name`, write the hook output. */
export async function respond(input, o = {}, write = (s) => process.stdout.write(s)) {
  if (input?.hook_event_name === "PostToolUse") {
    const r = await settle(input, o);
    if (r.context && / WARNING/.test(r.context.slice(0, 40))) recordFailure(r.context, o.stateDirPath);
    if (r.context) write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: r.context } }));
    return r;
  }
  const d = decide(input, o);
  if (/\bgh\b/.test(String(input?.tool_input?.command ?? ""))) {
    const pending = takeFailures(o.stateDirPath);
    if (pending.length) d.warn = [d.warn, `an earlier board write failed: ${pending.join(" ")}`].filter(Boolean).join("; ");
  }
  if (d.deny) write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `propagate create-guard: ${d.reason}.` } }));
  else if (d.warn) write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `propagate create-guard WARNING: ${d.warn}.` } }));
  else if (d.note) write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `propagate create-guard: ${d.note}.` } }));
  return d;
}

if (isMain(import.meta.url)) {
  try {
    await respond(JSON.parse(readFileSync(0, "utf8") || "{}"));
  } catch {
    // unreadable payload or a bug here: not ours to judge
  }
  process.exit(0);
}
