/**
 * surface-view.mjs: `surface --json` as the blocks the panel draws (propagate#571).
 *
 * PURE: no Node imports, no `import()`. It is a port of the Swift queue panel's model (the widget repo's
 * `Sources/PropagateQueue/Queue*Model*.swift`), so the panel shows what that panel shows from the same payload.
 * The Swift section list is pinned as tests/fixtures/swift-queue-sections.json; tests/unit/panel-surface-parity.test.mjs
 * holds each Swift section to a block here. Every gap is "can't tell — why", never a zero.
 */

/** The panel's blocks, in the order they are drawn. Each Swift section id maps to exactly one of these. */
export const BLOCKS = Object.freeze(["changed", "queue", "keeping", "start", "health", "foot"]);

const cant = (why) => ({ kind: "cantTell", why });
const num = (n) => (typeof n === "number" && Number.isFinite(n) ? n : null);
const count = (n) => (num(n) === null ? "?" : String(n));
const base = (p) => (typeof p === "string" ? p.slice(p.lastIndexOf("/") + 1) : "");

export function ago(ms) {
  if (num(ms) === null) return "unknown time";
  const m = Math.round(ms / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function shortDate(iso) {
  const t = Date.parse(iso);
  if (typeof iso !== "string" || Number.isNaN(t)) return null;
  const d = new Date(t);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function changedBlock(c) {
  const n = num(c && c.value);
  if (n === null) return { kind: "pill", text: "changes: can’t tell", tone: "unknown" };
  const since = shortDate(c.since);
  let text;
  if (since === null) text = `${n} changed in the stream`;
  else if (c.sinceSource === "cursor") text = `${n} changed since you looked (${since})`;
  else if (c.sinceSource === "default-7d") text = `${n} changed in 7 days`;
  else text = `${n} changed since ${since}`;
  return { kind: "pill", text, tone: c.tone === "none" ? "neutral" : "accent" };
}

const STATE_LABEL = { DRIFTED: "drifted", REVERSED: "reversed", DIVERGED: "both sides", UNMATCHED: "unmatched", other: "other" };

export function queueBlock(wl) {
  if (!wl || typeof wl !== "object") return cant("missing from the payload");
  const toJudge = num(wl.toJudge);
  const hero = toJudge === null ? { kind: "cantTell", why: `how many to judge: ${wl.toJudgeReason || "unknown"}` } : { kind: "number", value: toJudge };
  const raw = [["to judge", wl.toJudge], ["pick a side", wl.decide], ["blocked", wl.blocked]];
  let split;
  if (raw.every(([, v]) => num(v) !== null && v >= 0)) {
    const parts = raw.filter(([, v]) => v > 0).map(([label, v]) => ({ label, value: String(v) }));
    split = parts.length ? { kind: "parts", parts } : wl.total === 0 ? { kind: "empty" } : cant("the split by action needs the fix-order join");
  } else if (wl.total === 0) {
    split = { kind: "empty" };
  } else {
    split = cant("the split by action needs the fix-order join");
  }
  const offQueue = [];
  if (num(wl.parked) !== null) offQueue.push({ label: "parked", value: String(wl.parked) });
  if (num(wl.broken) !== null) offQueue.push({ label: "broken", value: String(wl.broken) });
  let ages = null;
  const a = wl.ages;
  if (a && typeof a === "object") {
    ages = [];
    if ((a.today ?? 0) > 0) ages.push({ label: "today", value: String(a.today) });
    ages.push({ label: "≤7d", value: count(a.week) }, { label: "≤15d", value: count(a.fortnight) }, { label: "over 15d", value: count(a.stale), old: (a.stale ?? 0) > 0 }, { label: "never", value: count(a.never) });
  }
  const by = wl.byState && typeof wl.byState === "object" ? wl.byState : null;
  const keys = ["DRIFTED", "REVERSED", "DIVERGED", "UNMATCHED", ...(by && (by.other ?? 0) > 0 ? ["other"] : [])];
  const states = keys.map((k) => ({ label: STATE_LABEL[k] || k, value: count(by ? by[k] : null) }));
  return { kind: "data", hero, of: `of ${count(wl.total)} in queue`, split, offQueue, ages, states };
}

export function keepingBlock(v) {
  if (!v || typeof v !== "object") return cant("verdict history: missing from the payload");
  if (v.status && v.status !== "ok") return cant(`verdict history: ${v.reason || v.status}`);
  const days = (Array.isArray(v.days) ? v.days : []).map((d) => Math.max(0, num(d && d.total) ?? 0));
  if (num(v.idleDays) !== null && v.idleDays >= 2) return { kind: "line", text: `nothing judged in ${v.idleDays} days`, idle: true, days };
  return { kind: "line", text: `${count(v.events)} judged in ${count(v.windowDays)} days`, idle: false, days };
}

/** One bar per day, drawn with block characters scaled to the busiest day. */
export function bars(days) {
  const top = Math.max(0, ...days);
  const glyphs = "▁▂▃▄▅▆▇█";
  return days.map((d) => (top === 0 ? "▁" : glyphs[Math.min(glyphs.length - 1, Math.round((d / top) * (glyphs.length - 1)))])).join("");
}

export function startBlock(lev) {
  if (!lev || typeof lev !== "object") return cant("missing from the payload");
  const cas = lev.cascade;
  if (!cas || typeof cas !== "object") return cant("this propagate sends no cascade (older version)");
  if (cas.blocked === 0) return { kind: "none" };
  const roots = (Array.isArray(lev.roots) ? lev.roots : []).filter((r) => (r && r.freesNow) > 0).map((r) => {
    const sp = r.sourceParts || { name: base(r.source), dir: "" };
    const dp = r.downstreamParts || { name: base(r.downstream), dir: "" };
    return {
      id: r.edge_id,
      title: `${sp.name || ""}${dp.name !== sp.name ? ` → ${dp.name || ""}` : ""}`,
      dirs: `${sp.dir || ""}/ → ${dp.dir || ""}/`,
      nums: `${r.inQueue === true ? "" : "never verified · "}settling it frees ${count(r.freesNow)} blocked`,
    };
  });
  return { kind: "rows", rows: roots, note: roots.length ? null : "no single edge frees a blocked one on its own" };
}

const DEFS = [
  { label: "Delivery", names: ["Delivery"] },
  { label: "Discovery", names: ["Discovery integrity"] },
  { label: "Backlog", names: ["Backlog"] },
  { label: "Budget", names: ["Instruction budget"] },
  { label: "Workspaces", names: [], prefix: "Workspace: " },
  { label: "Metrics", names: ["Metrics"] },
  { label: "Registers", names: ["Registers"] },
  { label: "Cross-repo", names: ["Cross-repo"] },
];
const RANK = { fail: 3, "accepted-only": 2, ok: 1, unknown: 0 };

/** Eight named pills rolled up from the doctor snapshot's sections, worst status first, as the Swift panel does. */
export function healthBlock(hl) {
  if (!hl || typeof hl !== "object") return cant("health: missing from the payload");
  if (hl.ok === false) return cant(`health: ${hl.reason || "no doctor snapshot"}`);
  const sections = Array.isArray(hl.sections) ? hl.sections : [];
  const claimed = new Set();
  const pills = DEFS.map((d) => {
    const mine = sections.filter((s) => { const k = (s && s.key) || ""; return d.prefix ? k.startsWith(d.prefix) : d.names.includes(k); });
    for (const s of mine) claimed.add((s && s.key) || "");
    if (!mine.length) return { label: d.label, status: "unknown", fail: 0, accepted: 0, reason: "no such section in the doctor snapshot" };
    let status = "unknown";
    for (const s of mine) if ((RANK[s.status] ?? 0) > RANK[status]) status = s.status;
    return {
      label: d.label, status, fail: mine.reduce((a, s) => a + (s.fail || 0), 0), accepted: mine.reduce((a, s) => a + (s.accepted || 0), 0),
      reason: status === "unknown" ? "the section recorded no checks" : null,
    };
  });
  const other = sections.filter((s) => s && s.status === "fail" && !claimed.has(s.key || "")).map((s) => s.key || "?");
  const failing = pills.filter((p) => p.status === "fail");
  const unknown = pills.filter((p) => p.status === "unknown");
  return { kind: "summary", clean: !failing.length && !unknown.length && !other.length, failing, otherFailing: other, unknown, accepted: pills.filter((p) => p.status === "accepted-only").length, pills };
}

const PAYLOAD_STALE_MS = 900000;
const DOCTOR_STALE_MS = 3600000;

export function footBlock(s, now) {
  const hr = s.headroom;
  let headroom = null;
  let headroomCantTell = false;
  if (!hr || typeof hr !== "object") { headroom = "can’t tell — instruction headroom: missing from the payload"; headroomCantTell = true; }
  else if (hr.status && hr.status !== "ok") { headroom = `can’t tell — instruction headroom: ${hr.reason || hr.status}`; headroomCantTell = true; }
  else if (hr.thin === true && num(hr.headroom) !== null) {
    headroom = `${base(hr.directory)}: ${hr.headroom >= 0 ? `${hr.headroom} chars of instruction budget left` : `${-hr.headroom} chars OVER the instruction budget`}`;
  }
  const t = Date.parse(s.generatedAt);
  const age = Number.isNaN(t) ? null : now - t;
  const snap = s.snapshot;
  const doctor = snap && snap.ok === true
    ? { text: `doctor ${ago(snap.ageMs)}`, stale: (snap.ageMs ?? 0) > DOCTOR_STALE_MS }
    : { text: `doctor: can’t tell — ${(snap && snap.reason) || "no snapshot"}`, stale: false };
  return { kind: "foot", headroom, headroomCantTell, updated: { text: `updated ${ago(age)}`, stale: age === null || age > PAYLOAD_STALE_MS }, doctor };
}

/** The whole payload to blocks. A payload that is not an object is one "can't tell", never an empty card. */
export function surfaceView(payload, now) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { state: "unavailable", reason: "the payload was not an object", blocks: {} };
  if (payload.error) return { state: "unavailable", reason: String(payload.error), blocks: {} };
  return {
    state: "ok", generatedAt: typeof payload.generatedAt === "string" ? payload.generatedAt : null,
    blocks: {
      changed: changedBlock(payload.changed), queue: queueBlock(payload.worklist), keeping: keepingBlock(payload.velocity),
      start: startBlock(payload.leverage), health: healthBlock(payload.health), foot: footBlock(payload, now),
    },
  };
}

const chips = (list) => list.map((c) => `${c.value} ${c.label}`).join(" · ");
const GAP = (why) => ({ text: `can’t tell — ${why}`, tone: "unknown" });

/**
 * The view to text lines, one entry per block in BLOCKS order: `{ key, title, lines: [{ text, tone }], rows? }`.
 * The tones are `plain`, `dim`, `warn`, `bad`, `good`, `unknown`; the .tsx maps them to colours and draws nothing else,
 * so what a block says is tested here and not in a render.
 */
export function blockLines(view) {
  if (view.state !== "ok") return [{ key: "unavailable", title: "propagate", lines: [GAP(view.reason || "the payload was not usable")] }];
  const b = view.blocks;
  const out = [];
  // A block the view did not produce is left out (and the parity test names it), never a crash.
  const blank = { kind: "cantTell", why: "this block was not produced" };
  for (const k of BLOCKS) if (b[k] === undefined) b[k] = k === "changed" ? { text: "", tone: "unknown", omitted: true } : k === "foot" ? { omitted: true, headroom: null, updated: { text: "", stale: false }, doctor: { text: "", stale: false } } : { ...blank, omitted: true };
  out.push({ key: "changed", title: "Changed", lines: [{ text: b.changed.text, tone: b.changed.tone === "accent" ? "warn" : b.changed.tone === "unknown" ? "unknown" : "dim" }] });

  const q = b.queue;
  const ql = [];
  if (q.kind === "cantTell") ql.push(GAP(q.why));
  else {
    ql.push(q.hero.kind === "number" ? { text: `${q.hero.value} to judge ${q.of}`, tone: "plain" } : GAP(q.hero.why));
    if (q.split.kind === "parts") ql.push({ text: chips(q.split.parts), tone: "plain" });
    else if (q.split.kind === "cantTell") ql.push(GAP(q.split.why));
    else ql.push({ text: "the queue is empty", tone: "good" });
    if (q.offQueue.length) ql.push({ text: `off the queue: ${chips(q.offQueue)}`, tone: "dim" });
    if (q.ages) ql.push({ text: `waiting: ${q.ages.map((a) => `${a.value} ${a.label}`).join(" · ")}`, tone: q.ages.some((a) => a.old) ? "warn" : "dim" });
    else ql.push(GAP("this propagate sends no queue ages (older version)"));
    ql.push({ text: chips(q.states), tone: "dim" });
  }
  out.push({ key: "queue", title: "Queue", lines: ql });

  const k = b.keeping;
  out.push({ key: "keeping", title: "Keeping up", lines: k.kind === "cantTell" ? [GAP(k.why)] : [{ text: k.text, tone: k.idle ? "warn" : "plain" }, { text: bars(k.days), tone: "dim" }] });

  const s = b.start;
  const sl = [];
  let rows;
  if (s.kind === "cantTell") sl.push(GAP(s.why));
  else if (s.kind === "none") sl.push({ text: "nothing is blocked", tone: "good" });
  else {
    rows = s.rows.slice(0, 3);
    if (!rows.length) sl.push({ text: s.note, tone: "dim" });
    for (const r of rows) sl.push({ text: `${r.title}  ${r.nums}`, tone: "plain" }, { text: r.dirs, tone: "dim" });
  }
  out.push({ key: "start", title: "Start here", lines: sl, ...(rows && rows.length ? { rows } : {}) });

  const h = b.health;
  const hl = [];
  if (h.kind === "cantTell") hl.push(GAP(h.why));
  else {
    if (h.clean) hl.push({ text: "health ok", tone: "good" });
    for (const p of h.failing) hl.push({ text: `${p.label} ${p.fail} fail`, tone: "bad" });
    if (h.otherFailing.length) hl.push({ text: `${h.otherFailing.join(", ")} failing`, tone: "bad" });
    for (const p of h.unknown) hl.push(GAP(`${p.label}: ${p.reason || "unknown"}`));
    if (h.accepted > 0) hl.push({ text: `${h.accepted} accepted`, tone: "dim" });
  }
  out.push({ key: "health", title: "Health", lines: hl });

  const f = b.foot;
  const fl = [];
  if (f.headroom) fl.push(f.headroomCantTell ? GAP(f.headroom.replace(/^can’t tell — /, "")) : { text: f.headroom, tone: "warn" });
  fl.push({ text: f.updated.text, tone: f.updated.stale ? "warn" : "dim" }, { text: f.doctor.text, tone: f.doctor.stale ? "warn" : "dim" });
  out.push({ key: "foot", title: "Freshness", lines: fl });
  return out.filter((blk) => !view.blocks[blk.key].omitted);
}
