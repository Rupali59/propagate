/**
 * lib/report/day.mjs — `propagate day open` / `propagate day close` (propagate#240).
 *
 * day open  : read-only on GitHub (its local writes are the dispatch snapshot, items.json, propagate#265, and, from cli/day.mjs through `fetcher.graphql`, the broadcast index of propagate#267; that search is counted in graphqlCalls). Does the Ready supply on EVERY open board cover today's budget (cap minus use)?
 * day close : dry-run unless `apply`. Proposes promotions (Backlog -> Ready) and closure fixes (closed issue whose
 *             Status is not Done -> Done, Finished = closedAt's local date). With `apply` it writes ONLY those two
 *             kinds, batched, then reads every written item back by node id (gotcha G-S: item listings undercount).
 *             propagate#340 adds a third write, open items with no Status -> Backlog, and two read-only reports from
 *             local git (day-evidence.mjs): what each In progress item shows, and the candidates to close.
 *
 * The ONLY write path is `fetcher.write`, reached from exactly one place, behind `apply === true` and a non-empty
 * mutation list (rule:safety-flag-needs-a-test). Everything else goes through `fetcher.graphql`.
 *
 * A board is read through ITS OWN Status vocabulary. A board whose Status field lacks Backlog / Ready / In progress /
 * Done is named and skipped, never guessed. The read has a readiness floor: 0 open boards, or an item with no field
 * values, means the read has gone blind (a secondary rate limit fails GraphQL while points remain, and an empty read
 * looks like an empty board), never "nothing to do".
 *
 * Costs are WEEK-% POINTS. Calibrated Sizes use sprint-plan's calibrate/demand; the rest use a COUNT BASIS derived
 * each run (week-% consumed in 7 days / items Finished in 7 days), or the command exits 2 "cannot judge".
 */

import { mkdirSync, writeFileSync, renameSync, rmSync, readFileSync } from "node:fs";
import { classifyFailure, RETRY_DELAY_MS } from "./day-close-auto.mjs";
import { restBoardsToListing, wantedFieldIds, restItemToNode, restPatchFor, restReadBackValues } from "./day-rest.mjs";
import path from "node:path";
import { evidenceReader, evidenceLine, evidenceText, isCloseCandidate } from "./day-evidence.mjs";
import { stateDir } from "../core/paths.mjs";
import { checkGoals, goalsSummaryLine, appetiteEnd } from "./goals-check.mjs";
import { goalId } from "./goals.mjs";
import { renderWaiting } from "./waiting.mjs";
import { projectOf, since as sessionSince } from "../sessions/view.mjs";
import { MIN_RATE_LIMIT, estimateNeed, sampleChecks, deriveRatio, calibrate, cutList } from "./sprint-plan.mjs";

export const READY_TARGET = 3;
const CHUNK = 20; // aliased mutations / node reads per GraphQL request
const BOARDS_PER_QUERY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const SIZE_ORDER = ["XS", "S", "M", "L", "XL"];
export const BLOCK_LABEL = /block|question|decision|waiting|needs[-:]/i;
export const STATUS_NAMES = ["Backlog", "Ready", "In progress", "Done"];

const gqlString = (s) => JSON.stringify(String(s));
const fmt = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const key = (it) => `${it.repo ?? "?"}#${it.number}`;

class Blind extends Error {}

// ── the Done-when matcher ───────────────────────────────────────────────────

/** Remove fenced blocks and inline backtick spans: prose that DISCUSSES a marker must not count as stating one. */
export function stripCode(body) {
  return String(body ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/~~~[\s\S]*?(~~~|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/** A STATED condition: a heading / bold / bare line starting "Done when", or a sentence-initial "Done when". */
export function hasDoneWhen(body) {
  const t = stripCode(body);
  if (/^\s*(#+\s*)?[*_]*done when\b/im.test(t)) return true;
  return /(^|\.\s)done when\b/i.test(t);
}

// ── queries ─────────────────────────────────────────────────────────────────

export const DAY_LISTING_QUERY =
  "query{viewer{projectsV2(first:100){totalCount nodes{id number title closed fields(first:30){nodes{" +
  "... on ProjectV2SingleSelectField{id name options{id name}}" +
  "... on ProjectV2Field{id name dataType}}}}}}}";

const CONTENT =
  "state closedAt repository{nameWithOwner} milestone{title} labels(first:20){nodes{name}}";
const FV =
  "fieldValues(first:20){nodes{... on ProjectV2ItemFieldSingleSelectValue{name field{... on ProjectV2FieldCommon{name}}}" +
  "... on ProjectV2ItemFieldDateValue{date field{... on ProjectV2FieldCommon{name}}}" +
  "... on ProjectV2ItemFieldNumberValue{number field{... on ProjectV2FieldCommon{name}}}}}";
// One definition per fragment. A GraphQL document that DEFINES a fragment it does not spread is rejected by GitHub
// ("Fragment I was defined, but not used"): the paging query spreads only one, so it must carry only that one.
// Found live 2026-11-13 after bb58926; the fake fetcher in the tests does not validate GraphQL, so
// tests/unit/day.test.mjs asserts the defined-equals-used property on every query this module builds.
const FRAG = {
  I: `fragment I on ProjectV2Item{id content{... on Issue{number title ${CONTENT}}... on PullRequest{number title ${CONTENT}}} ${FV}}`,
  IB: `fragment IB on ProjectV2Item{id content{... on Issue{number title body ${CONTENT}}... on PullRequest{number title body ${CONTENT}}} ${FV}}`,
};
const FRAGMENTS = `${FRAG.I} ${FRAG.IB}`;

export const GROUPS = ["ready", "prog", "backlog", "done", "recent", "stale", "nostatus"];
/** Groups whose items may legitimately have no field values at all. */
const NO_FIELDS_OK = new Set(["stale", "nostatus"]);

/** Each group's Status filter and the fragment it selects; shared by the first read and every follow-up page. */
const groupSpec = (since) => ({
  ready: { q: "status:Ready", frag: "IB" },
  prog: { q: 'status:"In progress"', frag: "IB" },
  backlog: { q: "status:Backlog", frag: "IB" },
  done: { q: "status:Done", frag: "I" },
  recent: { q: `status:Done updated:>=${since}`, frag: "I" },
  stale: { q: "is:closed -status:Done", frag: "I" },
  nostatus: { q: "no:status is:open", frag: "I" },
});
export const PAGE_SIZE = 100;
/** Pages per group, the first included: 10 x 100 = 1,000 items. Past it the group stays in `truncated`. */
export const MAX_PAGES = 10;

/** One aliased block per board: the alias names are the contract the tests' fake fetcher also honours. */
export function dayDetailQuery(numbers, since) {
  const spec = groupSpec(since);
  const conn = (alias) =>
    `${alias}:items(first:${PAGE_SIZE},query:${gqlString(spec[alias].q)}){totalCount pageInfo{hasNextPage endCursor} nodes{...${spec[alias].frag}}}`;
  const blocks = numbers.map((n) => `b${n}:projectV2(number:${n}){number title ` + GROUPS.map(conn).join(" ") + "}").join(" ");
  return `query{viewer{${blocks}}} ${FRAGMENTS}`;
}

/** Follow-up page of one group: same filter, same fragment, `after` the previous page's cursor. */
export function dayPageQuery(number, group, since, cursor) {
  const { q, frag } = groupSpec(since)[group];
  return (
    `query{viewer{projectV2(number:${number}){items(first:${PAGE_SIZE},after:${gqlString(cursor)},query:${gqlString(q)}){` +
    `totalCount pageInfo{hasNextPage endCursor} nodes{...${frag}}}}}} ${FRAG[frag]}`
  );
}

/** One request: aliased updateProjectV2ItemFieldValue calls. Pure text, so a test can read exactly what is written. */
export function writeMutation(ops) {
  const body = ops
    .map(
      (o, i) =>
        `m${i}:updateProjectV2ItemFieldValue(input:{projectId:${gqlString(o.projectId)},itemId:${gqlString(o.itemId)},` +
        `fieldId:${gqlString(o.fieldId)},value:${o.value}}){projectV2Item{id}}`,
    )
    .join(" ");
  return `mutation{${body}}`;
}

/** Read-back: every written item by node id, never the board listing. */
export function readBackQuery(ids) {
  const blocks = ids.map((id, i) => `r${i}:node(id:${gqlString(id)}){... on ProjectV2Item{id ${FV}}}`).join(" ");
  return `query{${blocks}}`;
}

// ── boards ──────────────────────────────────────────────────────────────────

/** @returns {{boards: object[], skipped: {number:number,title:string,why:string}[], total:number}} open boards only */
export function normalizeDayListing(data) {
  const nodes = data?.viewer?.projectsV2?.nodes;
  if (!Array.isArray(nodes)) throw new Error("listing response had no viewer.projectsV2.nodes");
  const boards = [];
  const skipped = [];
  for (const b of nodes) {
    if (!b || b.closed) continue;
    const fields = (b.fields?.nodes ?? []).filter((f) => f && f.name);
    const status = fields.find((f) => f.name.toLowerCase() === "status" && Array.isArray(f.options));
    const opt = {};
    for (const want of STATUS_NAMES) {
      const o = status?.options.find((x) => String(x.name).toLowerCase() === want.toLowerCase());
      if (o) opt[want] = o.id;
    }
    const lacking = STATUS_NAMES.filter((s) => !opt[s]);
    if (lacking.length) {
      skipped.push({
        number: b.number,
        title: b.title,
        why: status ? `Status has no ${lacking.join(", ")} option (has ${status.options.map((o) => o.name).join(" / ")})` : "no Status field",
      });
      continue;
    }
    const finished = fields.find((f) => f.name.toLowerCase() === "finished" && f.dataType === "DATE");
    const hasGoalField = fields.some((f) => f.name.toLowerCase() === "goal");
    boards.push({ projectId: b.id, number: b.number, title: b.title, statusFieldId: status.id, statusOptions: opt, finishedFieldId: finished?.id ?? null, hasGoalField });
  }
  return { boards, skipped, total: data.viewer.projectsV2.totalCount ?? nodes.length };
}

// The no-field-values floor applies to the status-filtered groups only: an item with Status unset legitimately
// matches `is:closed -status:Done` and has no field values (found on a real project board).
function normalizeItem(node, board, requireFields = true) {
  const c = node?.content;
  if (!c || typeof c.number !== "number") return null;
  const fvs = node.fieldValues?.nodes;
  if (requireFields && (!Array.isArray(fvs) || fvs.filter((v) => v && v.field).length === 0)) {
    throw new Blind(`board ${board.number}: item ${c.repository?.nameWithOwner ?? "?"}#${c.number} came back with no field values`);
  }
  const it = {
    id: node.id,
    board: board.number,
    boardTitle: board.title,
    number: c.number,
    title: c.title ?? "",
    repo: c.repository?.nameWithOwner ?? null,
    labels: (c.labels?.nodes ?? []).map((l) => l.name),
    milestone: c.milestone?.title ?? null,
    state: c.state ?? "OPEN",
    closedAt: c.closedAt ?? null,
    body: c.body ?? "",
    // Every single-select name and number value by field name (propagate#264: goals check reads Goal, Priority, Model, Order).
    fields: {},
    status: null,
    size: null,
    itemType: null,
    finished: null,
    tokens: null,
    minutes: null,
  };
  for (const v of fvs ?? []) {
    const fname = v?.field?.name;
    if (fname && typeof v.name === "string") it.fields[fname] = v.name;
    else if (fname && typeof v.number === "number") it.fields[fname] = v.number;
    const name = String(v?.field?.name ?? "").toLowerCase();
    if (name === "status" && typeof v.name === "string") it.status = v.name;
    else if (name === "size" && typeof v.name === "string") it.size = v.name;
    else if (name === "item type" && typeof v.name === "string") it.itemType = v.name;
    else if (name === "finished" && typeof v.date === "string") it.finished = v.date;
    else if (name === "tokens" && typeof v.number === "number") it.tokens = v.number;
    else if (name === "minutes" && typeof v.number === "number") it.minutes = v.number;
  }
  return it;
}

const isClosed = (it) => it.state === "CLOSED" || it.state === "MERGED";
const statusIs = (it, name) => String(it.status ?? "").toLowerCase() === name.toLowerCase();

/** @returns {{byBoard: Map<number, object>, truncated: string[], pending: object[]}} each board: {ready, prog, backlog, done, recent, stale, nostatus} */
export function normalizeDayDetail(data, boards) {
  const byBoard = new Map();
  const truncated = [];
  const pending = []; // groups whose connection says hasNextPage: the pager continues from here
  for (const board of boards) {
    const b = data?.viewer?.[`b${board.number}`];
    if (!b) throw new Error(`detail response had no board ${board.number}`);
    const groups = {};
    for (const g of GROUPS) {
      const conn = b[g];
      if (!conn || !Array.isArray(conn.nodes)) throw new Error(`board ${board.number} returned no "${g}" connection`);
      groups[g] = conn.nodes.map((n) => normalizeItem(n, board, !NO_FIELDS_OK.has(g))).filter(Boolean);
      if ((conn.totalCount ?? 0) > conn.nodes.length) truncated.push(`board ${board.number} ${g}: ${conn.nodes.length} of ${conn.totalCount}`);
      if (conn.pageInfo?.hasNextPage === true && typeof conn.pageInfo.endCursor === "string") {
        pending.push({ board, group: g, cursor: conn.pageInfo.endCursor, read: conn.nodes.length, total: conn.totalCount ?? 0 });
      }
    }
    byBoard.set(board.number, groups);
  }
  return { byBoard, truncated, pending };
}

// ── promotion ───────────────────────────────────────────────────────────────

export function priorityRank(it) {
  for (const l of it.labels ?? []) {
    const m = /^(?:priority:)?P([0-3])$/i.exec(l);
    if (m) return Number(m[1]);
  }
  return 9;
}
const sizeRank = (it) => {
  const i = SIZE_ORDER.indexOf(String(it.size ?? "").toUpperCase());
  return i === -1 ? 99 : i;
};
/** Case-insensitive read of one board field from an item's `fields` map (as goals check does); undefined when unset or blank. */
export function fieldOf(it, name) {
  for (const [k, v] of Object.entries(it?.fields ?? {})) {
    if (k.toLowerCase() === name.toLowerCase()) return typeof v === "string" && v.trim() === "" ? undefined : v;
  }
  return undefined;
}
const priorityFieldRank = (it) => {
  const m = /^P([0-3])$/i.exec(String(fieldOf(it, "Priority") ?? ""));
  return m ? Number(m[1]) : 9;
};
const orderRank = (it) => {
  const v = fieldOf(it, "Order");
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : Infinity; // unordered items come after ordered ones
};
/** Order field ascending, then Priority field P0..P3, then the label rank (tie-breaker), then Size, then number. */
export const promotionOrder = (items) =>
  [...items].sort((a, b) => {
    const oa = orderRank(a);
    const ob = orderRank(b);
    if (oa !== ob) return oa < ob ? -1 : 1;
    return priorityFieldRank(a) - priorityFieldRank(b) || priorityRank(a) - priorityRank(b) || sizeRank(a) - sizeRank(b) || a.number - b.number;
  });

const blockedLabel = (it) => (it.labels ?? []).some((l) => BLOCK_LABEL.test(l));
const isEpic = (it) => String(it.itemType ?? "").toLowerCase() === "epic";

/** The active entries of parsed GOALS.md files (`parseGoalsFile`); an unread file contributes none. */
export function activeGoalEntries(goalFiles) {
  const out = [];
  for (const f of goalFiles ?? []) {
    if (!f || f.unread) continue;
    for (const e of f.entries ?? []) if (e.active) out.push(e);
  }
  return out;
}
export const activeGoalIds = (goalFiles) => new Set(activeGoalEntries(goalFiles).map(goalId));

/** Why an item's Goal does not permit promotion, or null. FAILS CLOSED: no active goal read refuses everything. */
export function goalGap(it, active) {
  if (!(active instanceof Set) || active.size === 0) return "no active goal was read";
  const g = fieldOf(it, "Goal");
  if (g === undefined) return "no Goal";
  const s = String(g);
  if (["parked", "idea"].includes(s.toLowerCase()) || !active.has(s)) return `Goal is ${s}, not an active goal`;
  return null;
}

/** Day-close rule 3, one item: why it is not promotable, or null when it is. `active` is the Set of active goal ids. */
export function promotionGap(it, active) {
  if (isClosed(it)) return "closed";
  if (!statusIs(it, "Backlog")) return `Status is ${it.status ?? "unset"}`;
  if (isEpic(it)) return "an Epic";
  if (blockedLabel(it)) return "carries a block/question/decision/waiting label";
  const gg = goalGap(it, active);
  if (gg) return gg;
  const missing = [];
  if (!it.size) missing.push("Size");
  if (!hasDoneWhen(it.body)) missing.push("Done when");
  return missing.length ? `missing ${missing.join(" and ")}` : null;
}

// ── shared: read the boards ─────────────────────────────────────────────────

export async function readBoards({ fetcher, now, count }) {
  const stop = (reason) => ({ stop: reason });
  let rl;
  try {
    rl = fetcher.rateLimit();
  } catch (e) {
    return stop(`could not read the GitHub rate limit: ${e.message}`);
  }
  if (!rl?.graphql || typeof rl.graphql.remaining !== "number") return stop("could not read the GitHub rate limit (no graphql.remaining)");
  if (rl.graphql.remaining < MIN_RATE_LIMIT) return stop(`GraphQL remaining ${rl.graphql.remaining} is below ${MIN_RATE_LIMIT}; refusing to start (nothing fetched)`);

  let listing;
  try {
    count();
    listing = normalizeDayListing(await fetcher.graphql(DAY_LISTING_QUERY));
  } catch (e) {
    return stop(`board listing failed: ${e.message}`);
  }
  const openCount = listing.boards.length + listing.skipped.length;
  if (openCount === 0) return stop("the read has gone blind: the listing returned 0 open boards (a secondary rate limit looks like this); not 'nothing to do'");
  if (listing.boards.length === 0) return stop(`no open board has the Backlog / Ready / In progress / Done Status vocabulary (${listing.skipped.length} skipped)`);

  const need = estimateNeed(listing.boards.length);
  if (rl.graphql.remaining < need) return stop(`GraphQL remaining ${rl.graphql.remaining} is below the ${need} estimated for ${listing.boards.length} boards; refusing to fetch items`);

  const since = ymd(new Date(now - 7 * DAY_MS));
  const byBoard = new Map();
  let truncated = [];
  const notes = [];
  const pending = [];
  try {
    for (let i = 0; i < listing.boards.length; i += BOARDS_PER_QUERY) {
      const chunk = listing.boards.slice(i, i + BOARDS_PER_QUERY);
      count();
      const d = normalizeDayDetail(await fetcher.graphql(dayDetailQuery(chunk.map((b) => b.number), since)), chunk);
      for (const [k, v] of d.byBoard) byBoard.set(k, v);
      truncated.push(...d.truncated);
      pending.push(...d.pending);
    }

    // Page every group the first read cut off. A low rate limit stops paging (never fails the read).
    let stopped = null;
    for (const p of pending) {
      const label = `board ${p.board.number} ${p.group}`;
      const was = `${label}: ${p.read} of ${p.total}`;
      const arr = byBoard.get(p.board.number)[p.group];
      let cursor = p.cursor;
      let read = p.read;
      let total = p.total;
      let more = true;
      let pages = 1;
      while (more && pages < MAX_PAGES && !stopped) {
        let remaining;
        try {
          remaining = fetcher.rateLimit()?.graphql?.remaining;
        } catch {
          remaining = undefined;
        }
        if (typeof remaining !== "number") stopped = "the GitHub rate limit could not be read";
        else if (remaining < MIN_RATE_LIMIT) stopped = `GraphQL remaining ${remaining} is below ${MIN_RATE_LIMIT}`;
        if (stopped) break;
        count();
        const items = (await fetcher.graphql(dayPageQuery(p.board.number, p.group, since, cursor)))?.viewer?.projectV2?.items;
        if (!items || !Array.isArray(items.nodes)) throw new Error(`${label}: a follow-up page returned no items`);
        arr.push(...items.nodes.map((n) => normalizeItem(n, p.board, !NO_FIELDS_OK.has(p.group))).filter(Boolean));
        read += items.nodes.length;
        total = items.totalCount ?? total;
        pages++;
        more = items.pageInfo?.hasNextPage === true && typeof items.pageInfo.endCursor === "string" && items.nodes.length > 0;
        cursor = items.pageInfo?.endCursor;
      }
      truncated = truncated.filter((t) => t !== was);
      if (total > read) truncated.push(`${label}: ${read} of ${total}`);
    }
    if (stopped) notes.push(`paging stopped: ${stopped}; the groups not fully read stay in the truncated list`);
  } catch (e) {
    if (e instanceof Blind) return stop(`the read has gone blind: ${e.message}`);
    return stop(`board item fetch failed: ${e.message}`);
  }
  return { rl, listing, byBoard, truncated, notes };
}

// ── the board read, kept for day close (propagate#339) ──────────────────────────────────────────────────────────────

/** What `day open` leaves for `day close`: the whole read, so close need not re-read every board. */
export function buildBoardRead(read, now) {
  return {
    generatedAt: new Date(now).toISOString(),
    listing: read.listing,
    byBoard: Object.fromEntries(read.byBoard),
    truncated: read.truncated ?? [],
  };
}

/** Atomic write to `<dir>/day/board-read.json`. Throws on failure; the caller turns that into a note. */
export function writeBoardRead(snapshot, dir = stateDir()) {
  const target = path.join(dir, "day", "board-read.json");
  const tmp = `${target}.${process.pid}.tmp`;
  mkdirSync(path.dirname(target), { recursive: true });
  try {
    writeFileSync(tmp, JSON.stringify(snapshot));
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return target;
}

/** Today's board read (same LOCAL date as `now`), or null: absent, malformed, or from another day. Never throws. */
export function readBoardRead(dir, now) {
  try {
    const s = JSON.parse(readFileSync(path.join(dir, "day", "board-read.json"), "utf8"));
    if (!s || typeof s.generatedAt !== "string" || !s.listing?.boards || !s.byBoard || typeof s.byBoard !== "object") return null;
    if (ymd(new Date(Date.parse(s.generatedAt))) !== ymd(new Date(now))) return null;
    return s;
  } catch {
    return null;
  }
}

/** A stored board read as readBoards' result. Only the rate limit is fetched (free), for the write budget. */
function readFromBoardRead(snap, fetcher) {
  let rl;
  try {
    rl = fetcher.rateLimit();
  } catch (e) {
    return { stop: `could not read the GitHub rate limit: ${e.message}` };
  }
  if (!rl?.graphql || typeof rl.graphql.remaining !== "number") return { stop: "could not read the GitHub rate limit (no graphql.remaining)" };
  return {
    rl,
    listing: snap.listing,
    byBoard: new Map(Object.entries(snap.byBoard).map(([k, v]) => [Number(k), v])),
    truncated: snap.truncated ?? [],
    notes: [`boards read from today's day open board read (${snap.generatedAt}): no board was re-read from GitHub`],
    via: "snapshot",
  };
}

/**
 * The same read through the Projects REST API (propagate#339). Items carry `restId`; boards carry `via: "rest"` and
 * `owner`, so a write op can be built as a PATCH. A group is built the way the GraphQL queries filter it: by Status,
 * and `stale` is closed with a Status other than Done.
 */
export async function readBoardsRest({ rest, now, count }) {
  const stop = (reason) => ({ stop: reason });
  try {
    count();
    const owner = (await rest.get("user")).login;
    const boards = await rest.get(`users/${owner}/projectsV2?per_page=100`, { paginate: true });
    const open = boards.filter((b) => !b.closed && !b.closed_at);
    if (open.length === 0) return stop("the REST read has gone blind: 0 open boards; not 'nothing to do'");
    const fieldsByBoard = new Map();
    for (const b of open) {
      count();
      fieldsByBoard.set(b.number, await rest.get(`users/${owner}/projectsV2/${b.number}/fields?per_page=100`, { paginate: true }));
    }
    const listing = normalizeDayListing(restBoardsToListing(open, fieldsByBoard));
    if (listing.boards.length === 0) return stop(`no open board has the Backlog / Ready / In progress / Done Status vocabulary (${listing.skipped.length} skipped)`);
    const since = new Date(now - 7 * DAY_MS).getTime();
    const byBoard = new Map();
    for (const board of listing.boards) {
      board.via = "rest";
      board.owner = owner;
      count();
      const ids = wantedFieldIds(fieldsByBoard.get(board.number)).join(",");
      const raw = await rest.get(`users/${owner}/projectsV2/${board.number}/items?per_page=100&fields=${ids}`, { paginate: true });
      const g = { ready: [], prog: [], backlog: [], done: [], recent: [], stale: [], nostatus: [] };
      for (const r of raw) {
        const node = restItemToNode(r);
        if (!node) continue;
        const it = normalizeItem(node, board, false);
        if (!it) continue;
        it.restId = node.restId;
        if (statusIs(it, "Ready")) g.ready.push(it);
        else if (statusIs(it, "In progress")) g.prog.push(it);
        else if (statusIs(it, "Backlog")) g.backlog.push(it);
        else if (statusIs(it, "Done")) {
          g.done.push(it);
          if (it.closedAt && Date.parse(it.closedAt) >= since) g.recent.push(it);
        }
        if (isClosed(it) && !statusIs(it, "Done")) g.stale.push(it);
        if (!it.status && !isClosed(it)) g.nostatus.push(it);
      }
      if (raw.length > 0 && Object.values(g).every((x) => x.length === 0)) return stop(`the REST read has gone blind: board ${board.number} returned ${raw.length} item(s) and none usable`);
      byBoard.set(board.number, g);
    }
    let remaining = Number.MAX_SAFE_INTEGER;
    try {
      remaining = (await rest.get("rate_limit"))?.resources?.core?.remaining ?? remaining;
    } catch {
      // the budget check then trusts the REST limit's own refusals
    }
    return { rl: { graphql: { remaining } }, listing, byBoard, truncated: [], notes: [], via: "rest", owner };
  } catch (e) {
    return stop(`REST board read failed: ${e.message}`);
  }
}

/** The shape `checkGoals` takes: each board's open Ready and In progress items, with the board's Goal-field presence. */
export function boardsForGoals(read) {
  return read.listing.boards.map((b) => {
    const g = read.byBoard.get(b.number);
    const mk = (status) => (it) => ({ ref: key(it), board: b.number, status, fields: it.fields ?? {}, doneWhen: hasDoneWhen(it.body) });
    return {
      number: b.number,
      title: b.title,
      hasGoalField: b.hasGoalField === true,
      // A group cut off at the paging cap was checked only in part; checkGoals says so rather than counting it clean.
      truncated: read.truncated.filter((t) => t.startsWith(`board ${b.number} ready:`) || t.startsWith(`board ${b.number} prog:`)),
      items: [...g.ready.filter((i) => !isClosed(i)).map(mk("Ready")), ...g.prog.filter((i) => !isClosed(i)).map(mk("In progress"))],
    };
  });
}

/**
 * The snapshot the dispatch hook reads (propagate#265): every item `day open` read, keyed by `owner/repo#n`.
 * Built from the read it already holds, so it costs no GraphQL call. An item on several boards keeps its first
 * entry. Pure; the write is `writeDaySnapshot`.
 */
export function buildDaySnapshot(read, now) {
  const items = {};
  for (const b of read.listing.boards) {
    const g = read.byBoard.get(b.number);
    if (!g) continue;
    // No-Status items stay out, as before propagate#340: the dispatch hook moves what it finds here.
    for (const it of Object.entries(g).filter(([k]) => k !== "nostatus").flatMap(([, v]) => v)) {
      if (!it.repo || typeof it.number !== "number") continue;
      const k = key(it);
      if (items[k]) continue;
      const model = fieldOf(it, "Model");
      const goal = fieldOf(it, "Goal");
      items[k] = {
        model: typeof model === "string" ? model : null,
        goal: typeof goal === "string" ? goal : null,
        status: it.status,
        projectId: b.projectId,
        itemId: it.id,
        statusFieldId: b.statusFieldId,
        inProgressOptionId: b.statusOptions["In progress"],
      };
    }
  }
  return { generatedAt: new Date(now).toISOString(), items };
}

/** Atomic write (temp file, then rename) to `<dir>/day/items.json`. Throws on failure; the caller turns that into a note. */
export function writeDaySnapshot(snapshot, dir = stateDir()) {
  const target = path.join(dir, "day", "items.json");
  const tmp = `${target}.${process.pid}.tmp`;
  mkdirSync(path.dirname(target), { recursive: true });
  try {
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2));
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return target;
}

const uniqueBy = (items, f) => [...new Map(items.map((i) => [f(i), i])).values()];

// ── day open ────────────────────────────────────────────────────────────────

/**
 * Week-% points consumed in the last 7 days: the sum of positive increments between consecutive ok:true samples.
 * A pair that spans a weekly reset has a negative increment and is skipped, so consumption before the reset still counts.
 */
export function weekPointsConsumed(rows, now) {
  const from = now - 7 * DAY_MS;
  const ok = (rows ?? [])
    .filter((r) => r?.ok === true && typeof r.week_pct === "number" && Date.parse(r.t) >= from && Date.parse(r.t) <= now)
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  if (ok.length < 2) return { missing: `${ok.length} ok:true sample(s) in 7 days; a span needs 2` };
  let pts = 0;
  for (let i = 1; i < ok.length; i++) {
    const d = ok[i].week_pct - ok[i - 1].week_pct;
    if (d > 0) pts += d;
  }
  if (pts <= 0) return { missing: "no week-% consumption measured in the 7-day sample span" };
  return { pts };
}

/** The count basis: points per finished item, derived each run. */
export function countBasis(rows, finishedItems, now) {
  const used = weekPointsConsumed(rows, now);
  if (used.missing) return { missing: `no sample span: ${used.missing}` };
  const from = ymd(new Date(now - 7 * DAY_MS));
  const today = ymd(new Date(now));
  const n = uniqueBy(finishedItems.filter((i) => i.finished && i.finished >= from && i.finished <= today), key).length;
  if (n === 0) return { missing: "no item has a Finished date in the last 7 days across the boards" };
  return { perItem: used.pts / n, pts: used.pts, n, label: `count basis (derived: ${fmt(used.pts)} pts / ${n} items, 7 d)` };
}

const GROUP_LABEL = { prog: "In progress", ready: "Ready", backlog: "Backlog", done: "Done" };

/**
 * propagate#240: one block per ACTIVE goal, from the boards already read (no GraphQL call is made here).
 * A group cut off at the paging cap is shown as "≥N", never as a total.
 */
function goalBlocks({ goalFiles, active, read, ready, prog, backlog, now }) {
  const cut = (g) => read.truncated.some((t) => new RegExp(`^board \\d+ ${g}:`).test(t));
  const done = uniqueBy([...read.byBoard.values()].flatMap((g) => g.done), (i) => i.id);
  const groups = { prog, ready, backlog, done };
  const today = new Date(now).toISOString().slice(0, 10);
  const underGoal = (it, id) => String(fieldOf(it, "Goal") ?? "") === id;
  const blocks = activeGoalEntries(goalFiles).map((e) => {
    const id = goalId(e);
    let appetite = { recorded: false };
    if (e.appetiteWeeks !== null && e.appetiteWeeks !== undefined && e.activeSince) {
      const end = appetiteEnd(e.activeSince, e.appetiteWeeks);
      const daysLeft = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
      appetite = { recorded: true, weeks: e.appetiteWeeks, since: e.activeSince, end, daysLeft };
    }
    const counts = {};
    for (const [g, items] of Object.entries(groups)) counts[g] = { n: items.filter((i) => underGoal(i, id)).length, atLeast: cut(g) };
    const readyByOrder = promotionOrder(ready.filter((i) => underGoal(i, id))).map((i) => ({
      order: fieldOf(i, "Order") ?? null,
      priority: fieldOf(i, "Priority") ?? null,
      model: fieldOf(i, "Model") ?? null,
      size: i.size ?? null,
      ref: key(i),
      title: i.title,
    }));
    return { id, title: e.title, appetite, counts, readyByOrder };
  });
  const notUnder = ready.filter((i) => !active.has(String(fieldOf(i, "Goal") ?? ""))).map((i) => ({ board: i.board, ref: key(i), title: i.title }));
  return { goalBlocks: blocks, readyNotUnderActiveGoal: notUnder };
}

/**
 * propagate#272 (DX9, ENG-D2): which live sessions work on each active goal. PURE: it takes the already-read sessions
 * and the goal blocks, and returns the blocks with a `sessions` field. It never reads anything and never touches the
 * exit code: sessions are information beside the capacity verdict.
 * @param {object[]} blocks goalBlocks
 * @param {{ok: true, view: {sessions: object[]}} | {ok: false, code?: string, what?: string}} input the reader's result
 * @param {number} now epoch ms
 */
export function attachSessions(blocks, input, now) {
  if (!input || input.ok !== true || !Array.isArray(input.view?.sessions)) {
    const error = { code: input?.code ?? "SESSION_READER_FAILED", what: input?.what ?? "the sessions reader returned nothing" };
    return blocks.map((b) => ({ ...b, sessions: { error } }));
  }
  const live = input.view.sessions.filter((s) => s.association);
  const covered = new Set(live.map((s) => s.association.item).filter(Boolean));
  return blocks.map((b) => {
    const mine = live.filter((s) => s.association.goal === b.id).map((s) => ({
      project: projectOf(s),
      item: s.association.item ?? null,
      state: s.state,
      since: sessionSince(s.startedAt, now),
    }));
    return { ...b, sessions: { live: mine, uncovered: b.readyByOrder.map((i) => i.ref).filter((ref) => !covered.has(ref)) } };
  });
}

const itemNo = (ref) => (typeof ref === "string" && ref.includes("#") ? `#${ref.split("#").pop()}` : "#-");

/** The sessions lines under one goal block; none when the reader failed (the one error line is printed once). */
export function sessionLines(sessions) {
  if (!sessions || sessions.error) return [];
  const L = sessions.live.length
    ? sessions.live.map((s) => `  sessions: ${s.project} · ${itemNo(s.item)} (${s.state}, ${s.since})`)
    : ["  sessions: none"];
  if (sessions.uncovered.length) L.push(`  no session: ${sessions.uncovered.map(itemNo).join(", ")}`);
  return L;
}

/**
 * @param {object} a
 * @param {object[]} a.sampleRows parsed samples
 * @param {number} a.now epoch ms
 * @param {{dailyCap: Function, dayUsed: Function}|null} a.widget
 * @param {object} a.fetcher {rateLimit, graphql}
 * @param {object[]} a.laneRows
 */
export async function buildDayOpen({ sampleRows, now, widget, widgetMissing, fetcher, laneRows, goalFiles = null, sessions = null }) {
  const res = { command: "day open", exit: 2, graphqlCalls: 0, notes: [] };
  const stop = (reason) => ({ ...res, exit: 2, reason });
  if (!widget) return stop(`could not compute (daily-cap source not configured: set PROPAGATE_USAGE_WIDGET_DIR, or integrations.usageWidgetDir in ~/.propagate/config.yml)${widgetMissing ? `: ${widgetMissing}` : ""}`);

  const pre = sampleChecks({ rows: sampleRows, now, widget });
  if (!pre.ok) return stop(pre.reason);
  const left = Math.max(0, pre.cap.cap - pre.usedPct);
  res.budget = { cap: pre.cap.cap, used: pre.usedPct, points: left, capBasis: pre.cap.basis, weekPct: pre.latest.week_pct };

  const read = await readBoards({ fetcher, now, count: () => res.graphqlCalls++ });
  if (read.stop) return stop(read.stop);
  res.skipped = read.listing.skipped;
  res.notes.push(...read.notes, ...read.truncated.map((t) => `truncated, not fully paged: ${t}`));
  // propagate#264: the goals summary comes from the boards this read already holds (no second GraphQL read).
  try {
    writeDaySnapshot(buildDaySnapshot(read, now));
  } catch (e) {
    res.notes.push(`dispatch snapshot not written (${e.message}): the dispatch hook will report "not checked"`);
  }
  // propagate#339: the same read, kept whole, so `day close` today need not re-read every board.
  try {
    writeBoardRead(buildBoardRead(read, now));
  } catch (e) {
    res.notes.push(`board read not kept (${e.message}): day close will read the boards itself`);
  }
  if (goalFiles) res.goals = checkGoals({ files: goalFiles, boards: boardsForGoals(read), now });

  const all = [...read.byBoard.values()];
  const ready = uniqueBy(all.flatMap((g) => g.ready).filter((i) => !isClosed(i)), (i) => i.id);
  const prog = all.flatMap((g) => g.prog).filter((i) => !isClosed(i));
  const doneItems = uniqueBy(all.flatMap((g) => [...g.done, ...g.recent]), (i) => i.id);
  const backlog = all.flatMap((g) => g.backlog);

  const ratio = deriveRatio(laneRows);
  const calibration = calibrate(doneItems, laneRows, ratio);
  const basis = countBasis(sampleRows, doneItems, now);
  res.basis = basis.missing ? { missing: basis.missing } : { label: basis.label, perItem: basis.perItem };

  const costOf = (it) => {
    const c = it.size ? calibration[it.size] : null;
    if (c?.status === "calibrated") return { points: c.pointsPerItem, how: "calibrated" };
    if (basis.perItem !== undefined) return { points: basis.perItem, how: "count" };
    return null;
  };

  const active = activeGoalIds(goalFiles);
  const priced = [];
  for (const it of ready) {
    const c = costOf(it);
    if (!c) return stop(`cannot judge: ${key(it)} has no calibrated Size and the count basis is not derivable (${basis.missing})`);
    priced.push({ ...it, points: c.points, how: c.how });
  }
  const supply = priced.reduce((a, i) => a + i.points, 0);
  res.supply = supply;
  res.readyTotal = ready.length;
  res.calibratedReady = priced.filter((i) => i.how === "calibrated").length;
  res.perBoard = read.listing.boards.map((b) => {
    const items = priced.filter((i) => i.board === b.number);
    return { number: b.number, title: b.title, ready: items.length, points: items.reduce((a, i) => a + i.points, 0) };
  });
  res.inProgress = prog.map((i) => ({ board: i.board, ref: key(i), title: i.title }));
  if (goalFiles) {
    Object.assign(res, goalBlocks({ goalFiles, active, read, ready, prog, backlog, now }));
    if (sessions) res.goalBlocks = attachSessions(res.goalBlocks, sessions, now);
  }
  res.readyNoSize = ready.filter((i) => !i.size).map((i) => ({ board: i.board, ref: key(i), title: i.title }));

  const budget = left;
  if (supply < budget) {
    const gap = budget - supply;
    const candidates = promotionOrder(backlog.filter((i) => promotionGap(i, active) === null));
    const fill = [];
    let got = 0;
    for (const it of candidates) {
      if (got >= gap) break;
      const c = costOf(it);
      fill.push({ board: it.board, ref: key(it), size: it.size, title: it.title, points: c ? c.points : null });
      if (!c) {
        if (fill.length >= 5) break;
        continue;
      }
      got += c.points;
    }
    res.fill = fill;
    return { ...res, exit: 1, verdict: "short", gap, reason: `short by ~${fmt(gap)} points: Ready supply ${fmt(supply)} against a budget of ${fmt(budget)}` };
  }
  if (supply > 2 * budget) {
    const cut = cutList(priced, budget);
    res.cut = { keptPoints: cut.keptPoints, items: cut.cut.map((i) => ({ board: i.board, ref: key(i), size: i.size, title: i.title, points: i.points })) };
    return { ...res, exit: 1, verdict: "over", reason: `over: Ready supply ${fmt(supply)} points is more than twice the budget of ${fmt(budget)}; ${cut.cut.length} item(s) will not fit` };
  }
  return { ...res, exit: 0, verdict: "enough", reason: `enough: Ready supply ${fmt(supply)} points against a budget of ${fmt(budget)}` };
}

export function renderDayOpen(r) {
  const L = ["propagate day open (read-only)"];
  if (r.budget) {
    const b = r.budget;
    L.push(`budget: ${fmt(b.points)} week-% points left today = cap ${fmt(b.cap)} - used ${fmt(b.used)}  (week at ${fmt(b.weekPct)}%)`, `  daily cap: ${b.capBasis}`);
  }
  if (r.inProgress?.length) {
    L.push(`carry-over: ${r.inProgress.length} In progress`);
    for (const i of r.inProgress) L.push(`  ${i.ref} (board ${i.board}) ${i.title}`);
  }
  if (r.perBoard) {
    L.push(`supply: ${r.readyTotal} Ready item(s) across ${r.perBoard.length} board(s) = ${fmt(r.supply)} points (calibrated ${r.calibratedReady}, rest on the count basis)`);
    for (const b of r.perBoard.filter((x) => x.ready > 0)) L.push(`  board ${b.number} ${b.title}: ${b.ready} Ready = ${fmt(b.points)} points`);
    if (r.basis) L.push(`  cost basis for uncalibrated items: ${r.basis.label ?? `not derivable: ${r.basis.missing}`}`);
  }
  if (r.readyNoSize?.length) {
    L.push(`Ready with no Size (${r.readyNoSize.length}):`);
    for (const i of r.readyNoSize) L.push(`  ${i.ref} (board ${i.board}) ${i.title}`);
  }
  if (r.fill) {
    L.push(`top promotable Backlog items that would fill the gap (${r.fill.length}):`);
    for (const i of r.fill) L.push(`  ${i.ref} [${i.size}] ${i.points === null ? "cost not derivable" : `~${fmt(i.points)} pts`}  ${i.title}`);
    if (!r.fill.length) L.push("  none: no Backlog item passes the promotion rule");
  }
  if (r.cut) {
    L.push(`will not fit (${r.cut.items.length}), kept ${fmt(r.cut.keptPoints)} points:`);
    for (const i of r.cut.items) L.push(`  ${i.ref} [${i.size ?? "no size"}] ~${fmt(i.points)} pts  ${i.title}`);
  }
  if (r.waiting) {
    L.push(`waiting on the maintainer: ${r.waiting.rows.length}${r.waiting.errors.length ? " (incomplete, a source failed)" : ""}`);
    for (const line of renderWaiting(r.waiting).slice(r.waiting.rows.length || r.waiting.errors.length ? 1 : 0)) L.push(`  ${line}`);
  }
  for (const s of r.skipped ?? []) L.push(`skipped board ${s.number} ${s.title}: ${s.why}`);
  for (const n of r.notes ?? []) L.push(`note: ${n}`);
  if (r.goalBlocks) {
    for (const g of r.goalBlocks) {
      const a = g.appetite;
      const when = a.recorded ? `appetite: ${a.weeks} weeks from ${a.since}, ${a.daysLeft >= 0 ? `${a.daysLeft} days left` : `${-a.daysLeft} days past`}` : "no appetite recorded";
      L.push(`${g.id} · ${g.title}   ${when}`);
      L.push("  " + Object.keys(GROUP_LABEL).map((k) => `${GROUP_LABEL[k]} ${g.counts[k].atLeast ? "≥" : ""}${g.counts[k].n}`).join(" · "));
      L.push("  Ready by Order:");
      for (const i of g.readyByOrder) L.push(`    ${i.order ?? "–"}  ${i.priority ?? "–"}  ${i.model ?? "–"}  ${i.size ?? "–"}  ${i.ref}  ${i.title}`);
      if (!g.readyByOrder.length) L.push("    none");
      L.push(...sessionLines(g.sessions));
    }
    const sErr = r.goalBlocks.find((g) => g.sessions?.error)?.sessions.error;
    if (sErr) L.push(`sessions: could not read (${sErr.code}: ${sErr.what})`);
    if (!r.goalBlocks.length) L.push("goals: no active goal to show");
    const n = r.readyNotUnderActiveGoal ?? [];
    L.push(`not under an active goal: ${n.length} Ready item(s)${n.length ? `: ${n.map((i) => i.ref).join(", ")}` : ""}`);
  }
  if (r.goals) L.push(goalsSummaryLine(r.goals));
  L.push(`GraphQL calls made by this command: ${r.graphqlCalls}`);
  L.push(r.exit === 2 ? `could not judge: ${r.reason}` : r.reason);
  return L;
}

// ── day close ───────────────────────────────────────────────────────────────

const localYmd = (iso) => ymd(new Date(iso));
/** Where to read one item back over REST: set only for a board read through the REST API. */
const restRef = (board, it) => (board.via === "rest" ? { owner: board.owner, board: board.number, itemId: it.restId, fields: [board.statusFieldId, board.finishedFieldId].filter((x) => x !== null && x !== undefined) } : null);
const field = (board, fieldId, valueLiteral, item, what, raw = {}) => ({
  projectId: board.projectId,
  fieldId,
  value: valueLiteral,
  itemId: item.id,
  ref: key(item),
  what,
  // The same write as a REST PATCH, when the board was read through the REST API (propagate#339).
  ...(board.via === "rest" ? { rest: { owner: board.owner, board: board.number, itemId: item.restId, fieldId, ...raw } } : {}),
});

/**
 * @param {object} a
 * @param {boolean} [a.apply]
 * @param {((r: object, mutations: string[]) => void)|null} [a.beforeWrite] called with exactly what will be written, before the first write
 */
export async function buildDayClose({ sampleRows, now, widget, fetcher, apply = false, beforeWrite = null, goalFiles = null, sleep = null, retryDelayMs = RETRY_DELAY_MS, boardRead = null, viaRest = false, carriedWrites = [], checkouts = null }) {
  const res = { command: "day close", exit: 2, graphqlCalls: 0, notes: [], applied: false, writes: [...carriedWrites] };
  // A refusal is classified (propagate#339): rate-limited, a 5xx, or a timeout/reset. Anything else has no `failure`.
  const stop = (reason, extra = {}) => {
    const failure = classifyFailure(reason);
    return { ...res, exit: 2, reason, ...(failure ? { failure } : {}), ...extra };
  };
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  /** Run `fn`; on a transient refusal wait once and run it again. The second failure is the caller's. */
  const attempt = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (!classifyFailure(e?.message)) throw e;
      res.retried = (res.retried ?? 0) + 1;
      await wait(retryDelayMs);
      return await fn();
    }
  };

  // FAIL CLOSED for promotions (propagate#240): an unread goal source never permits one. Rupali, 2026-11-13: "skip
  // with warning", so ONLY promotions are skipped (promotionGap refuses every item when `active` is empty), loudly;
  // closed -> Done and the cost gaps do not depend on goals and still run.
  const active = activeGoalIds(goalFiles);
  if (active.size === 0) {
    res.promotionsSkipped = "no active goal was read (GOALS.md missing, unreadable or with no active goal): no item is promoted";
    res.notes.push(`WARNING: promotions skipped: ${res.promotionsSkipped}`);
  }

  const count = () => res.graphqlCalls++;
  const readOnce = () => (viaRest ? readBoardsRest({ rest: fetcher.rest, now, count }) : boardRead ? Promise.resolve(readFromBoardRead(boardRead, fetcher)) : readBoards({ fetcher, now, count }));
  let read = await readOnce();
  if (read.stop && classifyFailure(read.stop)) {
    // A refusal waits and retries ONCE; the second refusal falls back to REST when there is a REST client, and is
    // recorded (never silent) when there is not or REST refuses too.
    res.retried = (res.retried ?? 0) + 1;
    await wait(retryDelayMs);
    read = await readOnce();
    if (read.stop && classifyFailure(read.stop) && !viaRest && fetcher.rest) {
      const graphqlWhy = read.stop;
      const viaRestRead = await readBoardsRest({ rest: fetcher.rest, now, count });
      if (viaRestRead.stop) return stop(`${graphqlWhy}; REST fallback also failed: ${viaRestRead.stop}`);
      read = viaRestRead;
      res.notes.push(`GraphQL refused (${graphqlWhy}): boards read through the Projects REST API instead`);
    }
  }
  if (read.stop) return stop(read.stop);
  res.readSource = read.via ?? "graphql";
  res.skipped = read.listing.skipped;
  res.notes.push(...read.notes, ...read.truncated.map((t) => `truncated, not fully paged: ${t}`));
  const today = ymd(new Date(now));

  const promote = [];
  const refused = [];
  const closeFix = [];
  const ops = [];
  const expect = new Map();
  const everything = [];
  const noStatus = [];
  const open = [];

  for (const board of read.listing.boards) {
    const g = read.byBoard.get(board.number);
    const items = uniqueBy([...g.ready, ...g.prog, ...g.backlog, ...g.done, ...g.recent, ...g.stale], (i) => i.id);
    everything.push(...items);
    if (!g.nostatus) res.notes.push(`board ${board.number}: (g) not checked, this board read has no no-Status group (re-run with --fresh)`);
    open.push(...[...items, ...(g.nostatus ?? [])].filter((i) => !isClosed(i)));
    // Both the server's filter and this one: an item that has a Status is never proposed.
    for (const it of (g.nostatus ?? []).filter((i) => !i.status && !isClosed(i))) {
      noStatus.push({ board: board.number, ref: key(it), title: it.title, itemId: it.id });
      ops.push(field(board, board.statusFieldId, `{singleSelectOptionId:${gqlString(board.statusOptions.Backlog)}}`, it, "Status -> Backlog", { option: board.statusOptions.Backlog }));
      expect.set(it.id, { ref: key(it), status: "Backlog", rest: restRef(board, it) });
    }

    const readyOpen = g.ready.filter((i) => !isClosed(i)).length;
    const slots = Math.max(0, READY_TARGET - readyOpen);
    const eligible = promotionOrder(g.backlog.filter((i) => promotionGap(i, active) === null));
    for (const it of eligible.slice(0, slots)) {
      promote.push({ board: board.number, ref: key(it), size: it.size, title: it.title });
      ops.push(field(board, board.statusFieldId, `{singleSelectOptionId:${gqlString(board.statusOptions.Ready)}}`, it, "Status -> Ready", { option: board.statusOptions.Ready }));
      expect.set(it.id, { ...(expect.get(it.id) ?? {}), ref: key(it), status: "Ready", rest: restRef(board, it) });
    }
    for (const it of g.backlog) {
      if (isClosed(it) || statusIs(it, "Backlog") === false || isEpic(it) || blockedLabel(it)) continue;
      const hasSize = Boolean(it.size);
      const hasDw = hasDoneWhen(it.body);
      // When promotions are skipped, every item would carry the same "no active goal was read" gap: one warning says
      // it, so refusals list only Size and Done when, as they did before goals existed.
      const gg = res.promotionsSkipped ? null : goalGap(it, active);
      // Size and Done when both stated and the Goal is fine = promotable (or slot-limited); neither stated and no goal
      // gap = not a candidate. A goal gap on an otherwise startable item is refused, naming the goal reason.
      if (hasSize === hasDw && !(hasSize && gg)) continue;
      const missing = hasSize === hasDw ? [] : [hasSize ? "Done when" : "Size"];
      if (gg) missing.push(gg);
      refused.push({ board: board.number, ref: key(it), title: it.title, missing: missing.join("; ") });
    }

    for (const it of items.filter((i) => isClosed(i) && !statusIs(i, "Done"))) {
      const fin = it.finished ? null : it.closedAt ? localYmd(it.closedAt) : null;
      closeFix.push({ board: board.number, ref: key(it), title: it.title, from: it.status ?? "no status", finished: fin });
      ops.push(field(board, board.statusFieldId, `{singleSelectOptionId:${gqlString(board.statusOptions.Done)}}`, it, "Status -> Done", { option: board.statusOptions.Done }));
      const e = { ref: key(it), status: "Done", rest: restRef(board, it) };
      if (fin && board.finishedFieldId) {
        ops.push(field(board, board.finishedFieldId, `{date:${gqlString(fin)}}`, it, `Finished = ${fin}`, { date: fin }));
        e.finished = fin;
      } else if (fin) res.notes.push(`board ${board.number} has no Finished date field; ${key(it)} gets Status only`);
      expect.set(it.id, e);
    }
  }

  const closedToday = uniqueBy(everything.filter((i) => isClosed(i) && i.closedAt && localYmd(i.closedAt) === today), key);
  const fixing = new Set(closeFix.map((c) => c.ref));
  const gaps = [];
  for (const it of closedToday) {
    const missing = [];
    if (!it.finished && !fixing.has(key(it))) missing.push("Finished");
    if (it.tokens === null) missing.push("Tokens");
    if (it.minutes === null) missing.push("Minutes");
    if (missing.length) gaps.push({ board: it.board, ref: key(it), title: it.title, missing });
  }
  const inProgress = uniqueBy(
    everything.filter((i) => statusIs(i, "In progress") && !isClosed(i)),
    (i) => i.id,
  );

  // propagate#340: local git only. No GitHub call, and nothing here is ever written to a board.
  const evidenceOf = evidenceReader({ checkouts, now });
  const candidates = [];
  const unchecked = [];
  for (const it of uniqueBy(open, key)) {
    const evidence = evidenceOf(it);
    if (evidence.state === "no checkout" || evidence.state === "could not check") unchecked.push({ board: it.board, ref: key(it), why: evidenceLine(evidence) });
    else if (isCloseCandidate(evidence)) candidates.push({ board: it.board, ref: key(it), title: it.title, status: it.status, evidence });
  }
  res.closeCandidates = candidates;
  res.closeUnchecked = unchecked;
  res.noStatus = noStatus;

  res.promote = promote;
  res.refused = refused;
  res.closeFix = closeFix;
  res.costGaps = gaps;
  res.inProgress = inProgress.map((i) => ({ board: i.board, ref: key(i), title: i.title, evidence: evidenceOf(i) }));
  res.operations = ops.map((o) => `${o.ref}: ${o.what}`);
  res.doneToday = closedToday.length;

  if (widget) {
    const pre = sampleChecks({ rows: sampleRows, now, widget });
    res.usage = pre.ok ? { used: pre.usedPct, cap: pre.cap.cap } : { missing: pre.reason };
  } else res.usage = { missing: "daily-cap source not configured (PROPAGATE_USAGE_WIDGET_DIR or config.yml integrations.usageWidgetDir)" };

  res.exit = 0;
  res.reason = apply ? "applied" : "dry-run: nothing written (pass --apply to write the promotions, closure fixes and no-Status items)";

  // A board read kept since `day open` can be hours old: a Status a person set since then must not be overwritten
  // with Backlog. Read those items again, by node id in batches, and write only the ones still without one.
  if (apply && read.via === "snapshot" && noStatus.length) {
    const unset = new Set();
    let failed = null;
    for (let i = 0; i < noStatus.length && !failed; i += CHUNK) {
      const part = noStatus.slice(i, i + CHUNK);
      res.graphqlCalls++;
      try {
        const data = await attempt(() => fetcher.graphql(readBackQuery(part.map((x) => x.itemId))));
        part.forEach((x, j) => {
          const vals = data?.[`r${j}`]?.fieldValues?.nodes;
          if (vals && !vals.some((v) => String(v?.field?.name ?? "").toLowerCase() === "status" && v.name)) unset.add(x.itemId);
        });
      } catch (e) {
        failed = e.message;
      }
    }
    const drop = new Set(noStatus.filter((x) => failed || !unset.has(x.itemId)).map((x) => x.itemId));
    if (drop.size) {
      for (let i = ops.length - 1; i >= 0; i--) if (drop.has(ops[i].itemId) && ops[i].what === "Status -> Backlog") ops.splice(i, 1);
      for (const id of drop) expect.delete(id);
      res.notes.push(failed
        ? `(g) not written: could not re-read the no-Status items before writing (${failed})`
        : `(g) ${drop.size} item(s) not written: they have a Status now, or could not be found`);
      res.noStatus = noStatus.filter((x) => !drop.has(x.itemId));
      res.operations = ops.map((o) => `${o.ref}: ${o.what}`);
    }
  }

  // The ONLY write path. Reached behind apply === true and a non-empty list.
  if (apply && ops.length) {
    const chunks = [];
    for (let i = 0; i < ops.length; i += CHUNK) chunks.push(ops.slice(i, i + CHUNK));
    const ids = [...expect.keys()];
    const readCalls = Math.ceil(ids.length / CHUNK);
    const needW = 5 * chunks.length + readCalls;
    if (read.rl.graphql.remaining - res.graphqlCalls < needW) {
      return stop(`--apply refused: GraphQL remaining ${read.rl.graphql.remaining} cannot cover about ${needW} request(s); nothing written`);
    }
    const rest = read.via === "rest";
    const describe = (chunk) => (rest ? chunk.map((o) => { const p = restPatchFor(o); return `PATCH ${p.path} ${JSON.stringify(p.body)}`; }).join(" ; ") : writeMutation(chunk));
    if (beforeWrite) beforeWrite(res, chunks.map(describe));
    const sendChunk = async (chunk) => {
      if (!rest) return fetcher.write(writeMutation(chunk));
      for (const o of chunk) {
        const p = restPatchFor(o);
        await fetcher.rest.patch(p.path, p.body);
      }
      return null;
    };
    for (const chunk of chunks) {
      res.graphqlCalls++;
      try {
        await attempt(() => sendChunk(chunk));
      } catch (e) {
        const writtenSoFar = res.writes.length;
        // GraphQL refused the writes twice: finish the run over REST (it re-plans, so what was already written is skipped).
        if (!rest && fetcher.rest && classifyFailure(e.message)) {
          const again = await buildDayClose({ sampleRows, now, widget, fetcher, apply, beforeWrite, goalFiles, sleep, retryDelayMs, viaRest: true, carriedWrites: res.writes, checkouts });
          again.notes = [...res.notes.filter((n) => !again.notes.includes(n)), `GraphQL refused the writes after ${writtenSoFar} of ${ops.length} (${e.message}): the rest were planned and written through the Projects REST API`, ...again.notes];
          again.graphqlCalls += res.graphqlCalls;
          return again;
        }
        return stop(`--apply failed after ${writtenSoFar} of ${ops.length} write(s): ${e.message}`, { applied: false, ...(writtenSoFar > 0 ? { partial: { written: writtenSoFar, total: ops.length } } : {}) });
      }
      res.writes.push(...chunk.map((o) => `${o.ref}: ${o.what}`));
    }
    res.applied = true;

    // Read every written item back by node id.
    const mismatches = [];
    let matched = 0;
    const verdict = (want, status, finished, found) => {
      const problems = [];
      if (!found) problems.push("node not found");
      else {
        if (status !== want.status) problems.push(`Status is ${status ?? "unset"}, wanted ${want.status}`);
        if (want.finished && finished !== want.finished) problems.push(`Finished is ${finished ?? "unset"}, wanted ${want.finished}`);
      }
      if (problems.length) mismatches.push({ ref: want.ref, problems });
      else matched++;
    };
    if (rest) {
      // Over REST each item is read back by its own id (there is no batched node read).
      for (const id of ids) {
        const want = expect.get(id);
        res.graphqlCalls++;
        let it;
        try {
          it = await attempt(() => fetcher.rest.get(`users/${want.rest.owner}/projectsV2/${want.rest.board}/items/${want.rest.itemId}?fields=${want.rest.fields.join(",")}`));
        } catch (e) {
          return stop(`read-back failed: ${e.message}`);
        }
        const v = restReadBackValues(it);
        verdict(want, v.status, v.finished, Boolean(it));
      }
    }
    for (let i = 0; !rest && i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      res.graphqlCalls++;
      let data;
      try {
        data = await attempt(() => fetcher.graphql(readBackQuery(part)));
      } catch (e) {
        return stop(`read-back failed: ${e.message}`);
      }
      part.forEach((id, j) => {
        const node = data?.[`r${j}`];
        const vals = node?.fieldValues?.nodes ?? [];
        const get = (n, prop) => vals.find((v) => String(v?.field?.name ?? "").toLowerCase() === n)?.[prop] ?? null;
        verdict(expect.get(id), get("status", "name"), get("finished", "date"), Boolean(node));
      });
    }
    res.readBack = { matched, total: ids.length, mismatches };
    if (mismatches.length) return { ...res, exit: 1, reason: `read-back mismatch on ${mismatches.length} of ${ids.length} item(s): ${mismatches.map((m) => m.ref).join(", ")}` };
    res.reason = `applied ${ops.length} write(s) in ${chunks.length} request(s); read-back MATCH ${matched}/${ids.length}`;
  }
  return res;
}

export function renderDayClose(r, { apply = false } = {}) {
  const L = [`propagate day close (${apply ? "--apply" : "dry-run"})`];
  if (r.promotionsSkipped) L.push(`WARNING: promotions skipped: ${r.promotionsSkipped}`);
  const NAMED = 10;
  const list = (title, rows, line) => {
    L.push(`${title} (${rows.length}):`);
    for (const x of rows.slice(0, NAMED)) L.push(`  ${line(x)}`);
    if (rows.length > NAMED) L.push(`  (+${rows.length - NAMED} more; --json lists all)`);
  };
  if (r.promote) {
    list("(a) promote Backlog -> Ready", r.promote, (x) => `${x.ref} [${x.size}] (board ${x.board}) ${x.title}`);
    list("(b) refused: Ready means startable", r.refused, (x) => `${x.ref} (board ${x.board}) missing ${x.missing}  ${x.title}`);
    list("(c) closed but Status not Done -> Done", r.closeFix, (x) => `${x.ref} (board ${x.board}) was ${x.from}${x.finished ? `, Finished = ${x.finished}` : ""}  ${x.title}`);
    list("(d) cost gaps, named and never filled", r.costGaps, (x) => `${x.ref} (board ${x.board}) missing ${x.missing.join(", ")}  ${x.title}`);
    // (e) and (f) are printed whole: the evidence is the point, and a cap would hide the item that needs a look.
    L.push(`(e) In progress: add a where-it-stopped comment or move back to Ready (no write) (${r.inProgress.length}):`);
    for (const x of r.inProgress) L.push(`  ${x.ref} (board ${x.board}) ${evidenceLine(x.evidence)}  ${x.title}`);
    L.push(`(f) candidate to close: landed, still open; never closed automatically (${r.closeCandidates.length}):`);
    for (const x of r.closeCandidates) L.push(`  ${x.ref} (board ${x.board}) on origin/HEAD ${x.evidence.landedCommit.sha}; ${evidenceText(x.evidence)}  ${x.title}`);
    if (r.closeUnchecked.length) {
      const why = new Map();
      for (const x of r.closeUnchecked) why.set(x.why, (why.get(x.why) ?? 0) + 1);
      L.push(`  not checked for (f): ${r.closeUnchecked.length} open item(s): ${[...why].map(([w, n]) => `${n} ${w}`).join("; ")}`);
    }
    list("(g) open with no Status -> Backlog", r.noStatus, (x) => `${x.ref} (board ${x.board}) ${x.title}`);
    const u = r.usage;
    L.push(`summary: ${r.doneToday} item(s) done today; usage ${u?.missing ? `not derivable (${u.missing})` : `${fmt(u.used)} used of cap ${fmt(u.cap)} week-% points`}`);
  }
  if (r.readBack) {
    L.push(`read-back by node id: ${r.readBack.mismatches.length ? `${r.readBack.mismatches.length} MISMATCH` : `MATCH ${r.readBack.matched}/${r.readBack.total}`}`);
    for (const m of r.readBack.mismatches) L.push(`  ${m.ref}: ${m.problems.join("; ")}`);
  }
  for (const s of r.skipped ?? []) L.push(`skipped board ${s.number} ${s.title}: ${s.why}`);
  for (const n of r.notes ?? []) L.push(`note: ${n}`);
  L.push(`GraphQL calls made by this command: ${r.graphqlCalls}`);
  L.push(r.exit === 2 ? `could not compute: ${r.reason}` : r.reason);
  return L;
}
