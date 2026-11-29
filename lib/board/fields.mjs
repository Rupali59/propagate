/**
 * One REST layer over a user-owned GitHub Project (v2) board's fields and items (propagate#460).
 *
 * WHY REST. On 2026-11-29 GraphQL's secondary rate limit blocked board writes for over 15 minutes while the Projects REST
 * API (`/users/{owner}/projectsV2/{n}/fields|items`) kept working. So reads and writes here are REST; GraphQL is used only
 * by `linkedBoards`, which asks which boards a repo is linked to (REST has no such read).
 *
 * EVERYTHING GOES THROUGH AN INJECTABLE RUNNER `gh(args, {input}) -> {status, stdout, stderr}`; the default runs
 * `${PROPAGATE_GH_BIN:-gh}`, which is how tests stub it. A 502 or 504 is retried 3 times with backoff (140 of about 2,250
 * writes hit one on 2026-11-28); any other failure, and the last 502, throws a GhError that names the call.
 *
 * WRITES RESOLVE BY NAME AND REFUSE BY NAME. A value the board does not have (an option name, or a field) is a
 * FieldRefusal that lists what the board does have, and nothing is sent: it never writes a near value.
 *
 * ABSENCE IS NEVER A ZERO (rule:discernment-checks section 2). `linkedBoards` returns `{error}` on failure, never `[]`.
 */
import { spawnSync } from "node:child_process";

export const RETRY_STATUSES = Object.freeze([502, 504]);
export const MAX_RETRIES = 3;

/** A gh call that failed. `attempts` counts every try, retries included. */
export class GhError extends Error {
  constructor(message, { call, stderr = "", httpStatus = null, attempts = 1 } = {}) {
    super(message);
    this.name = "GhError";
    this.call = call;
    this.stderr = stderr;
    this.httpStatus = httpStatus;
    this.attempts = attempts;
  }
}

/** A value the board does not have. Carries what it does have. Nothing was written. */
export class FieldRefusal extends Error {
  constructor(message, { board, field, value, available } = {}) {
    super(message);
    this.name = "FieldRefusal";
    this.board = board;
    this.field = field;
    this.value = value;
    this.available = available;
  }
}

/** The real runner: `${PROPAGATE_GH_BIN:-gh}`, stdin passed through for `--input -`. */
export function defaultGh(env = process.env) {
  const bin = env.PROPAGATE_GH_BIN || "gh";
  return (args, { input } = {}) => {
    const r = spawnSync(bin, args, { encoding: "utf8", input, timeout: 120000, maxBuffer: 256 * 1024 * 1024 });
    if (r.error) return { status: 127, stdout: "", stderr: r.error.code === "ENOENT" ? `\`${bin}\` is not installed` : String(r.error.message) };
    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

/** Blocking sleep; tests inject a no-op. */
export function defaultSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const httpStatusOf = (stderr) => {
  const m = /\(HTTP (\d{3})\)|\bHTTP\/[\d.]+ (\d{3})\b|\bHTTP (\d{3})\b/.exec(stderr);
  return m ? Number(m[1] ?? m[2] ?? m[3]) : null;
};

/**
 * Run one `gh api` call with 502/504 retry. Returns the parsed JSON, or null for an empty body.
 * @param {string[]} args argv after the binary
 * @param {{gh?: Function, input?: string, sleep?: Function, label?: string}} [o]
 */
export function ghJson(args, { gh = defaultGh(), input, sleep = defaultSleep, label } = {}) {
  const call = label ?? `gh ${args.slice(0, 4).join(" ")}`;
  let last = null;
  for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
    const r = gh(args, { input });
    if (r.status === 0) {
      const body = String(r.stdout ?? "").trim();
      if (!body) return null;
      try { return JSON.parse(body); } catch { throw new GhError(`${call}: the answer was not JSON`, { call, stderr: body.slice(0, 200), attempts: attempt }); }
    }
    last = { stderr: String(r.stderr ?? "").trim(), httpStatus: httpStatusOf(String(r.stderr ?? "")) };
    if (!RETRY_STATUSES.includes(last.httpStatus) || attempt > MAX_RETRIES) {
      const why = last.stderr.split("\n")[0] || `exit ${r.status}`;
      throw new GhError(`${call} failed after ${attempt} attempt${attempt === 1 ? "" : "s"}: ${why}`, { call, stderr: last.stderr, httpStatus: last.httpStatus, attempts: attempt });
    }
    sleep(250 * 2 ** (attempt - 1));
  }
  throw new GhError(`${call} failed`, { call }); // unreachable; the loop returns or throws
}

const nameOf = (n) => (n && typeof n === "object" ? (n.raw ?? n.html ?? null) : n ?? null);

/**
 * The board's fields, derived from the board and never from a curated table.
 * @returns {Record<string, {id: number, type: string, options: Record<string, string>}>} by field name
 */
export function readFields(owner, n, opts = {}) {
  const rows = ghJson(["api", `/users/${owner}/projectsV2/${n}/fields?per_page=50`], { ...opts, label: `read fields of board ${n}` });
  if (!Array.isArray(rows)) throw new GhError(`read fields of board ${n}: the answer was not a list`, { call: "fields" });
  const out = {};
  for (const f of rows) {
    if (!f || typeof f.name !== "string") continue;
    const options = {};
    for (const o of f.options ?? []) { const nm = nameOf(o.name); if (nm != null) options[nm] = o.id; }
    out[f.name] = { id: f.id, type: f.data_type, options };
  }
  if (!Object.keys(out).length) throw new GhError(`read fields of board ${n}: the answer named no field; the read has gone blind, it has not found a board with none`, { call: "fields" });
  return out;
}

/** Add an issue (by its numeric REST id, not its node id) to the board. Returns the new item's id. */
export function addItem(owner, n, issueRestId, opts = {}) {
  const body = JSON.stringify({ type: "Issue", id: Number(issueRestId) });
  const r = ghJson(["api", "-X", "POST", `/users/${owner}/projectsV2/${n}/items`, "--input", "-"], { ...opts, input: body, label: `add item to board ${n}` });
  return r?.id ?? null;
}

/**
 * Resolve `{Name: value}` against the board's fields into the PATCH body. Pure. Throws FieldRefusal and sends nothing.
 * A single-select value is an option NAME; a number or a date passes through.
 */
export function resolveValues(board, fields, values) {
  const out = [];
  for (const [name, value] of Object.entries(values)) {
    const f = fields[name];
    if (!f) throw new FieldRefusal(`board ${board} has no field "${name}"; it has: ${Object.keys(fields).join(", ")}`, { board, field: name, value, available: Object.keys(fields) });
    if (f.type === "single_select") {
      const id = f.options[String(value)];
      if (id === undefined) throw new FieldRefusal(`board ${board} field ${name} has no option "${value}"; its options are: ${Object.keys(f.options).join(", ")}`, { board, field: name, value, available: Object.keys(f.options) });
      out.push({ id: f.id, value: id });
    } else if (f.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) throw new FieldRefusal(`board ${board} field ${name} takes a number, got ${JSON.stringify(value)}`, { board, field: name, value, available: [] });
      out.push({ id: f.id, value });
    } else if (f.type === "date") {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) throw new FieldRefusal(`board ${board} field ${name} takes a YYYY-MM-DD date, got ${JSON.stringify(value)}`, { board, field: name, value, available: [] });
      out.push({ id: f.id, value });
    } else {
      throw new FieldRefusal(`board ${board} field ${name} has type ${f.type}, which this layer does not write`, { board, field: name, value, available: [] });
    }
  }
  return out;
}

/**
 * Set several fields on one item in ONE PATCH. Every value is resolved before anything is sent, so a bad name writes nothing.
 * @param {{fields?: object}} [opts] `fields`: the readFields map, to avoid a second read
 */
export function setFields(owner, n, itemId, values, opts = {}) {
  const fields = opts.fields ?? readFields(owner, n, opts);
  const resolved = resolveValues(n, fields, values);
  if (!resolved.length) return { written: 0 };
  ghJson(["api", "-X", "PATCH", `/users/${owner}/projectsV2/${n}/items/${itemId}`, "--input", "-"], { ...opts, input: JSON.stringify({ fields: resolved }), label: `set fields on item ${itemId} of board ${n}` });
  return { written: resolved.length };
}

const valueOf = (f) => {
  const v = f?.value;
  if (v === null || v === undefined) return null;
  if (typeof v === "object") return nameOf(v.name) ?? v.raw ?? null;
  return v;
};

/** One REST item, flattened: {id, issueId, number, repo, state, contentType, body, values{Name -> name|number|date|null}}. */
export function normalizeItem(raw) {
  const c = raw?.content ?? {};
  const values = {};
  for (const f of raw?.fields ?? []) if (f?.name) values[f.name] = valueOf(f);
  const repo = typeof c.repository_url === "string" ? c.repository_url.replace(/^.*\/repos\//, "") : null;
  return { id: raw?.id ?? null, issueId: c.id ?? null, number: c.number ?? null, repo, state: c.state ?? null, contentType: raw?.content_type ?? null, body: c.body ?? "", title: c.title ?? "", values };
}

/**
 * Every item on the board, paginated by gh (`--paginate --slurp` follows the Link header).
 * @param {{q?: string, fieldIds?: number[]}} [o] `fieldIds`: the numeric ids of the fields to include (REST lists only the title otherwise)
 */
export function listItems(owner, n, { q, fieldIds = [], ...opts } = {}) {
  const query = ["per_page=100", ...fieldIds.map((id) => `fields[]=${id}`), ...(q ? [`q=${encodeURIComponent(q)}`] : [])].join("&");
  const pages = ghJson(["api", "--paginate", "--slurp", `/users/${owner}/projectsV2/${n}/items?${query}`], { ...opts, label: `list items of board ${n}` });
  if (!Array.isArray(pages)) throw new GhError(`list items of board ${n}: the answer was not a list`, { call: "items" });
  const flat = pages.length && Array.isArray(pages[0]) ? pages.flat() : pages;
  return flat.map(normalizeItem);
}

/** The owner's boards (numbers and titles), open ones only. */
export function listBoards(owner, opts = {}) {
  const pages = ghJson(["api", "--paginate", "--slurp", `/users/${owner}/projectsV2?per_page=100`], { ...opts, label: `list boards of ${owner}` });
  if (!Array.isArray(pages)) throw new GhError(`list boards of ${owner}: the answer was not a list`, { call: "boards" });
  const flat = pages.length && Array.isArray(pages[0]) ? pages.flat() : pages;
  return flat.filter((b) => b && !b.closed_at && typeof b.number === "number").map((b) => ({ number: b.number, title: b.title ?? "" }));
}

const LINKED_QUERY = "query($o:String!,$r:String!){repository(owner:$o,name:$r){projectsV2(first:20){nodes{number title closed owner{... on User{login} ... on Organization{login}}}}}}";

/**
 * The boards a repo is linked to (GraphQL; the only read REST cannot do).
 * @returns {{boards: {number: number, title: string, owner: string|null}[]}|{error: string}} never a bare `[]` on failure
 */
export function linkedBoards(owner, repo, opts = {}) {
  try {
    const r = ghJson(["api", "graphql", "-f", `query=${LINKED_QUERY}`, "-f", `o=${owner}`, "-f", `r=${repo}`], { ...opts, label: `read boards linked to ${owner}/${repo}` });
    if (r?.errors?.length) return { error: String(r.errors[0]?.message ?? "graphql error") };
    const nodes = r?.data?.repository?.projectsV2?.nodes;
    if (!Array.isArray(nodes)) return { error: `no projectsV2 in the answer for ${owner}/${repo}` };
    return { boards: nodes.filter((b) => b && !b.closed).map((b) => ({ number: b.number, title: b.title ?? "", owner: b.owner?.login ?? null })) };
  } catch (e) {
    return { error: e instanceof GhError ? e.message : String(e?.message ?? e) };
  }
}
