/**
 * surface.mjs — the merged payload behind the one surface.
 *
 * These tests are organised around the three rules the module exists to
 * enforce, because each of them is a defect this repo has already paid for:
 *
 *   1. a zero over a zero denominator is NOT green          (N87)
 *   2. declared and expanded are different numbers          (§5, N85)
 *   3. a census states which question it answered           (N80)
 *
 * The fourth group is the one a curated list always gets wrong: a failing
 * section that is not on the list must still be rendered, or the curation
 * itself becomes a way for a failure to hide.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ratio,
  toneFor,
  sideOf,
  boundarySplit,
  ageBucket,
  buildEdgeRows,
  buildRegisterRows,
  buildHealthRows,
  buildGrid,
  buildSurface,
  buildChangedSummary,
  gotchaCensus,
  localDay,
  lastLocalDays,
  buildHealthSections,
  buildWorklist,
  buildLeverage,
  pathParts,
  buildVelocity,
  buildUsage,
  buildHeadroom,
} from "../../lib/report/surface.mjs";
import { dispositionByDay } from "../../lib/report/analytics.mjs";

const NOW = Date.parse("2026-09-17T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (d) => new Date(NOW - d * DAY).toISOString();

const queueOf = (items, over = { declared: 493, expanded: 1003 }) => ({
  items,
  summary: {
    total: items.length,
    byState: items.reduce((a, i) => ({ ...a, [i.state]: (a[i.state] ?? 0) + 1 }), {}),
    neverJudged: items.filter((i) => !i.last).length,
    judged: items.filter((i) => i.last).length,
    highNoise: items.filter((i) => (i.noiseRatio ?? 0) >= 0.5).length,
  },
  ...over,
});

const item = (o = {}) => ({
  edge_id: o.edge_id ?? "e1",
  state: o.state ?? "DRIFTED",
  sourceShort: "a/b.md",
  downstreamShort: "c/d.md",
  noiseRatio: o.noiseRatio ?? null,
  last: o.lastDays == null ? null : { ts: ago(o.lastDays), disposition: "no-change-needed" },
});

// ── RULE 1 · a zero over nothing is not a pass ─────────────────────────────

test("toneFor CANNOT return ok without a real denominator", { tags: ["unit"] }, () => {
  // The N87 defect as a type constraint: `0 actionable of 0 declared` rendered
  // green, so an unscanned tree and a clean tree were indistinguishable.
  assert.equal(toneFor(0, { denominator: 1003 }), "ok");
  assert.equal(toneFor(0, { denominator: 0 }), "unknown", "0 of 0 is not health");
  assert.equal(toneFor(0, { denominator: null }), "unknown");
  assert.equal(toneFor(0, {}), "unknown", "an omitted denominator is not an implicit pass");
});

test("COLOUR MUST BE EARNED — a non-zero count is neutral unless a threshold is named", { tags: ["unit"] }, () => {
  // It used to default to warnAt:1, so ANY non-zero count went amber. Measured
  // on the live tree that painted 6 of 9 rows amber, which means the colour was
  // answering "is this greater than zero" — the question the number beside it
  // already answers. The design's own read order asked for ONE coloured value.
  assert.equal(toneFor(87, { denominator: 117 }), "none", "a backlog is not an alarm");
  assert.equal(toneFor(350, { denominator: 487 }), "none");
  assert.equal(toneFor(1, { denominator: 10 }), "none", "even one");

  // A caller that NAMES a threshold still gets its colour.
  assert.equal(toneFor(10, { denominator: 48, warnAt: 1 }), "warn");
  assert.equal(toneFor(1, { denominator: 12, failAt: 1 }), "fail");

  // And zero is still worth seeing, because on this card it is rare.
  assert.equal(toneFor(0, { denominator: 10 }), "ok");
});

test("drift goes amber on OVERDUE work, not on having any", { tags: ["unit"] }, () => {
  const fresh = buildEdgeRows(queueOf([item({ lastDays: 1 }), item({ edge_id: "b", lastDays: 2 })]), { now: NOW })[0];
  assert.equal(fresh.tone, "none", "48 actionable with nothing stale is not an alarm");

  const stale = buildEdgeRows(queueOf([item({ lastDays: 40 }), item({ edge_id: "b", lastDays: 1 })]), { now: NOW })[0];
  assert.equal(stale.tone, "warn", "one edge unjudged for 40 days IS");
});

test("a register row is never coloured for merely having entries", { tags: ["unit"] }, () => {
  const rows = buildRegisterRows({ totals: { hot: { issues: 999 }, rotatable: { issues: 1 } } }, null);
  assert.equal(rows.find((r) => r.key === "issues").tone, "none");
});

test("gotchas are neutral, and amber ONLY when nothing in them can fire", { tags: ["unit"] }, () => {
  // Green asserted "this is good" because one entry had a trigger, which is not
  // an achievement. rule:every-project-carries-gotchas says most gotchas have no
  // mechanical trigger by design.
  const some = buildRegisterRows({}, { files: 10, entries: 89, triggered: 63, scope: "x" });
  assert.equal(some.find((r) => r.key === "gotchas").tone, "none");
  const none = buildRegisterRows({}, { files: 2, entries: 40, triggered: 0, scope: "x" });
  assert.equal(none.find((r) => r.key === "gotchas").tone, "warn", "a corpus that can never fire is documented and not delivered");
});

test("doctor's warns are COUNTED but not coloured; only a fail is", { tags: ["unit"] }, () => {
  // doctor grades 355 things `warn` tree-wide. Mirroring that onto this card
  // paints most of it amber and says nothing, so the count is printed and the
  // hue is withheld.
  const warnOnly = buildHealthRows(snap([sec("Delivery", { warn: 3 })])).find((r) => r.key === "Delivery");
  assert.equal(warnOnly.tone, "none");
  assert.equal(warnOnly.value, 3, "the number is still there");

  const failing = buildHealthRows(snap([sec("Discovery integrity", { fail: 1, pass: 11 })])).find((r) => r.key === "Discovery integrity");
  assert.equal(failing.tone, "fail");
});

test("exactly ONE thing is coloured red on a card with one failing check", { tags: ["unit"] }, () => {
  // The read order the design asked for and the implementation did not deliver.
  const s = buildSurface({
    queue: queueOf([item({ lastDays: 1 })]),
    snapshot: snap([sec("Delivery", { warn: 3 }), sec("Discovery integrity", { fail: 1, pass: 11 }), sec("Workspace: A", { warn: 40, pass: 5 })]),
    registers: { totals: { hot: { issues: 87, todos: 205 }, rotatable: { issues: 30, todos: 89 } } },
    gotchas: { files: 10, entries: 89, triggered: 63, scope: "x" },
    now: NOW,
  });
  const rows = s.groups.flatMap((g) => g.rows);
  assert.equal(rows.filter((r) => r.tone === "fail").length, 1, "one red");
  assert.ok(rows.filter((r) => r.tone === "warn").length <= 1, "at most one amber");
  assert.ok(rows.filter((r) => r.tone === "none").length >= 4, "and the rest quiet");
});

// ── the hub / workspace line ───────────────────────────────────────────────

test("sideOf puts contracts in the hub and everything else in its workspace", { tags: ["unit"] }, () => {
  // docs/HUB-AND-WORKSPACE.md: the hub owns contracts, workspaces own instances.
  const R = "/h/";
  assert.equal(sideOf("/h/rules/tool-priority.md", R), "hub");
  assert.equal(sideOf("/h/scripts/execution/ports.yml", R), "hub");
  assert.equal(sideOf("/h/.templates/PLAN.md", R), "hub");
  assert.equal(sideOf("/h/propagate/docs/REFERENCE.md", R), "hub", "propagate's docs are contracts, per the architecture note");
  assert.equal(sideOf("/h/CLAUDE.md", R), "hub", "a loose root file is found by walking up — that is the contract");
  assert.equal(sideOf("/h/the-consultancy/WorkTracker/STATE.md", R), "the-consultancy");
  assert.equal(sideOf("/h/propagate/lib/report/surface.mjs", R), "propagate", "code is an instance");
});

test("boundarySplit separates the edges that CROSS the line", { tags: ["unit"] }, () => {
  // A crossing edge is a contract that has not reached its instances — the
  // failure the two-way flow exists to catch, and previously indistinguishable
  // from a typo in one workspace's README.
  const R = "/h/";
  const e = (s, d) => ({ source: s, downstream: d });
  const b = boundarySplit([
    e("/h/rules/a.md", "/h/rules/b.md"),
    e("/h/rules/a.md", "/h/the-consultancy/CLAUDE.md"),
    e("/h/the-consultancy/x.md", "/h/the-consultancy/y.md"),
    e("/h/design-studio/x.md", "/h/design-studio/y.md"),
    e("/h/the-consultancy/p.md", "/h/the-consultancy/q.md"),
  ], R);
  assert.equal(b.hubInternal, 1);
  assert.equal(b.crossing, 1);
  assert.equal(b.workspaceLocal, 3);
  assert.deepEqual(b.byWorkspace, { "the-consultancy": 2, "design-studio": 1 });
});

test("the crossing count reaches the card", { tags: ["unit"] }, () => {
  const row = buildEdgeRows(
    { items: [{ edge_id: "a", state: "DRIFTED", source: "/h/rules/a.md", downstream: "/h/the-consultancy/b.md", last: null }],
      summary: { total: 1, byState: { DRIFTED: 1 } }, declared: 1, expanded: 1 },
    { now: NOW, root: "/h/" },
  )[0];
  assert.equal(row.boundary.crossing, 1);
  assert.ok(row.extra.some((e) => /cross hub/.test(e)), "and it is visible, not merely carried");
});

test("an empty queue over a real population is ok; over nothing it is unknown", { tags: ["unit"] }, () => {
  assert.equal(buildEdgeRows(queueOf([]))[0].tone, "ok");
  assert.equal(buildEdgeRows(queueOf([], { declared: 0, expanded: 0 }))[0].tone, "unknown");
});

test("the headline refuses to print 0 when nothing was scanned", { tags: ["unit"] }, () => {
  const clean = buildSurface({ queue: queueOf([]), now: NOW });
  assert.equal(clean.headline.value, 0);
  assert.equal(clean.headline.tone, "ok");

  const unscanned = buildSurface({ queue: queueOf([], { declared: 0, expanded: 0 }), now: NOW });
  assert.equal(unscanned.headline.value, null, "a bare 0 here is the lie");
  assert.equal(unscanned.headline.tone, "unknown");
  assert.match(unscanned.headline.label, /nothing scanned/);
});

test("ratio never divides by zero and never exceeds 1", { tags: ["unit"] }, () => {
  assert.equal(ratio(5, 0), null, "no bar and an empty bar must differ");
  assert.equal(ratio(5, null), null);
  assert.equal(ratio(2000, 1000), 1, "a bar cannot overflow its track");
  assert.equal(ratio(1, 4), 0.25);
});

// ── RULE 2 · declared and expanded are different numbers ───────────────────

test("declared and expanded are carried SEPARATELY, never conflated", { tags: ["unit"] }, () => {
  // `reconcile` reports stats.edges 493 and stats.expanded 1003. Three
  // renderers said "of 1003 declared" and all three were wrong (§5).
  const s = buildSurface({ queue: queueOf([item()]), now: NOW });
  assert.deepEqual(s.edges, { declared: 493, expanded: 1003 });
  assert.notEqual(s.edges.declared, s.edges.expanded, "the whole point");
});

test("the drift bar is measured against EXPANDED, the set the queue is drawn from", { tags: ["unit"] }, () => {
  const row = buildEdgeRows(queueOf([item(), item({ edge_id: "e2" })]))[0];
  assert.equal(row.ratio, 2 / 1003, "not 2/493 — the actionable set comes from expanded rows");
  assert.deepEqual(row.denominator, { declared: 493, expanded: 1003 });
});

// ── RULE 3 · a census states its scope ─────────────────────────────────────

test("gotchaCensus counts two DIFFERENT populations and names its scope", { tags: ["unit"] }, () => {
  // `parseEntries` skips any entry with no `**Trigger:**` line, so it returns a
  // strict subset of the `### ` headings. Reporting either as "the" gotcha
  // count without saying which is how N80 happened.
  const files = { "/w/docs/GOTCHAS.md": "### G1 x\n**Trigger:** `a`\n### G2 y\n### G3 z\n" };
  const deps = {
    sourcesFor: (r) => (r === "/w" ? ["/w/docs/GOTCHAS.md"] : []),
    parseEntries: () => ({ entries: [{ id: "G1" }], bad: [] }),
    readFileSync: (f) => files[f],
  };
  return gotchaCensus({ roots: ["/w"], deps }).then((c) => {
    assert.equal(c.entries, 3, "three ### headings");
    assert.equal(c.triggered, 1, "only one of them can ever fire");
    assert.equal(c.files, 1);
    assert.ok(c.scope, "a census with no stated scope is the N80 defect");
  });
});

test("a discovered-but-unreadable gotcha file is attributed, not swallowed", { tags: ["unit"] }, () => {
  const deps = {
    sourcesFor: () => ["/w/GOTCHAS.md"],
    parseEntries: () => ({ entries: [], bad: [] }),
    readFileSync: () => { throw new Error("EACCES"); },
  };
  return gotchaCensus({ roots: ["/w"], deps }).then((c) => {
    assert.equal(c.unreadable, 1, "'never there' and 'there but unreadable' are different facts");
    assert.equal(c.entries, 0);
  });
});

test("a gotcha file whose entries can never fire warns, rather than reading as stock", { tags: ["unit"] }, () => {
  const rows = buildRegisterRows({}, { files: 2, entries: 40, triggered: 0, scope: "x" });
  const g = rows.find((r) => r.key === "gotchas");
  assert.equal(g.tone, "warn", "40 entries, none deliverable — documented and not delivered");
  assert.equal(g.ratio, 1, "and the bar is FULL, because nothing in it can fire");
  const allFire = buildRegisterRows({}, { files: 1, entries: 10, triggered: 10, scope: "x" });
  assert.equal(allFire.find((r) => r.key === "gotchas").ratio, 0, "every entry deliverable is an EMPTY bar");
  assert.ok(g.extra.some((e) => /scope/.test(e)), "the scope travels with the number");
});

// ── the curated list must not be able to hide a failure ────────────────────

const snap = (sections, extra = {}) => ({
  ok: true,
  ageMs: 60_000,
  payload: { sections, problems: sections.reduce((a, s) => a + s.fail, 0), generatedAt: ago(0), ...extra },
});
const sec = (name, o = {}) => ({ name, pass: o.pass ?? 0, warn: o.warn ?? 0, fail: o.fail ?? 0, info: 0, note: 0, entries: [] });

test("a FAILING section outside the curated list still gets a row", { tags: ["unit"] }, () => {
  // A curated list that can hide a failure is the same defect one level up as a
  // population that excludes its own failures (N87).
  const rows = buildHealthRows(snap([sec("Delivery", { warn: 3 }), sec("Something Nobody Curated", { fail: 2, pass: 9 })]));
  const hidden = rows.find((r) => r.key === "Something Nobody Curated");
  assert.ok(hidden, "the failing section must appear even though nothing named it");
  assert.equal(hidden.tone, "fail");
});

test("a PASSING section outside the curated list is not rendered — that is just noise", { tags: ["unit"] }, () => {
  const rows = buildHealthRows(snap([sec("Delivery", { warn: 3 }), sec("Quiet", { pass: 4 })]));
  assert.equal(rows.find((r) => r.key === "Quiet"), undefined);
});

test("sixteen workspace sections collapse to one row that keeps the scale", { tags: ["unit"] }, () => {
  const ws = [sec("Workspace: A", { pass: 5 }), sec("Workspace: B", { warn: 7, pass: 2 }), sec("Workspace: C", { warn: 1 })];
  const row = buildHealthRows(snap(ws)).find((r) => r.key === "workspaces");
  assert.equal(row.value, 8, "the outstanding count, so the bar reads like every other bar");
  assert.equal(row.unit, "warn");
  assert.match(row.detail, /1 of 3 clean/, "the clean split is still legible");
});

test("EVERY bar on the card means 'how much is outstanding' — never the reverse", { tags: ["unit"] }, () => {
  // The first version measured the workspace row as the fraction CLEAN while
  // every other row measured the fraction OUTSTANDING, so one card carried two
  // opposite meanings for the same visual and a fuller bar was the better
  // result in one place and the worse result in the other.
  const s = buildSurface({
    queue: queueOf([item(), item({ edge_id: "e2" })]),
    snapshot: snap([sec("Delivery", { warn: 3 }), sec("Workspace: A", { pass: 9, warn: 1 })]),
    registers: { totals: { hot: { issues: 5 }, rotatable: { issues: 5 } } },
    gotchas: { files: 10, entries: 89, triggered: 63, scope: "workspace roots" },
    now: NOW,
  });
  const by = Object.fromEntries(s.groups.flatMap((g) => g.rows).map((r) => [r.key, r]));
  // THE ROW THIS TEST USED TO MISS. It was never populated here, so the gotcha
  // bar shipped measuring triggered/entries — a FULL bar for the GOOD result,
  // while every other full bar meant the bad one. Caught by reading the raw
  // payload, not by this test, which is why the row is now pinned explicitly.
  assert.equal(by.gotchas.ratio, 26 / 89, "the bar must show what CANNOT fire, not what can");
  assert.equal(by.Delivery.ratio, 1, "3 warn of 3 checks — entirely outstanding, full bar");
  assert.equal(by.workspaces.ratio, 0.1, "1 bad of 10 checks — nearly clean, near-empty bar");
  assert.equal(by.issues.ratio, 0.5);
  assert.ok(by.drift.ratio < 0.01, "2 of 1003");
  // The invariant, stated once: a bigger number is always a fuller bar.
  for (const r of Object.values(by)) {
    if (r.ratio == null || r.tone === "unknown") continue;
    if (r.ratio === 0) assert.equal(r.tone, "ok", `${r.key}: an empty bar must mean nothing outstanding`);
  }
});

test("a CLEAN section is labelled with what it has, not with the name of a problem", { tags: ["unit"] }, () => {
  // `Backlog  0 warn` labels a healthy row with a defect unit.
  const row = buildHealthRows(snap([sec("Backlog", { pass: 4 })])).find((r) => r.key === "Backlog");
  assert.equal(row.value, 4);
  assert.equal(row.unit, "pass");
  assert.equal(row.ratio, 0);
  assert.equal(row.tone, "ok");
});

test("the Instruction budget doctor section renders as its own health row, and a failing one is red (plan budget-2)", { tags: ["unit"] }, () => {
  const clean = buildHealthRows(snap([sec("Instruction budget", { pass: 1, info: 2 })])).find((r) => r.key === "Instruction budget");
  assert.ok(clean, "named in HEALTH_SECTIONS, so it renders even though it is not failing");
  assert.equal(clean.label, "Instruction budget");
  assert.equal(clean.unit, "pass");
  assert.equal(clean.tone, "ok");
  const failing = buildHealthRows(snap([sec("Instruction budget", { fail: 1, pass: 0 })])).find((r) => r.key === "Instruction budget");
  assert.equal(failing.unit, "fail");
  assert.equal(failing.tone, "fail");
  // Route rename 2026-10-15 (plan F11): /reference -> /health.
  assert.equal(failing.cta.route, "/health");
  assert.equal(buildHealthRows(snap([sec("Delivery", { pass: 1 })])).some((r) => r.key === "Instruction budget"), false, "no section, no row — never a fabricated one");
});

test("a MISSING snapshot renders as unknown carrying the reason — never as healthy", { tags: ["unit"] }, () => {
  const rows = buildHealthRows({ ok: false, reason: "doctor failed on its last run — git exploded" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tone, "unknown", "ok here would reproduce N87 in a new file");
  assert.match(rows[0].detail, /git exploded/, "the cause must reach the reader");
});

test("buildSurface reports snapshot failure at the top level too", { tags: ["unit"] }, () => {
  const s = buildSurface({ queue: queueOf([]), snapshot: { ok: false, reason: "no snapshot yet" }, now: NOW });
  assert.equal(s.snapshot.ok, false);
  assert.match(s.snapshot.reason, /no snapshot/);
  assert.equal(s.snapshot.problems, null, "not 0 — unknown");
});

// ── the grid: grouped by state, so colour is redundant ─────────────────────

test("the grid groups into counted runs — position carries the meaning, not hue", { tags: ["unit"] }, () => {
  // DECISION 2. Amber/red/violet on a 7px cell with no hover is unreadable for
  // ~8% of men; grouping puts the meaning in position instead.
  const g = buildGrid([
    item({ edge_id: "a", state: "REVERSED" }),
    item({ edge_id: "b", state: "DRIFTED" }),
    item({ edge_id: "c", state: "REVERSED" }),
  ], { now: NOW });
  assert.deepEqual(g.map((r) => [r.state, r.count]), [["DRIFTED", 1], ["REVERSED", 2]]);
  assert.equal(g.find((r) => r.state === "REVERSED").cells.length, 2);
});

test("an empty state produces NO run rather than a zero-width one", { tags: ["unit"] }, () => {
  const g = buildGrid([item({ state: "DRIFTED" })], { now: NOW });
  assert.equal(g.length, 1);
  assert.equal(g.every((r) => r.count > 0), true);
});

test("a state the grid has never heard of is still rendered", { tags: ["unit"] }, () => {
  const g = buildGrid([item({ state: "SOMETHING_NEW" })], { now: NOW });
  assert.equal(g.find((r) => r.state === "SOMETHING_NEW")?.count, 1, "an unknown state must not vanish");
});

// ── ages ───────────────────────────────────────────────────────────────────

test("never-judged is its OWN bucket, not folded into 'old'", { tags: ["unit"] }, () => {
  // Folding them loses the distinction between "nobody has looked" and
  // "somebody looked and deferred" — only one of those is a backlog.
  assert.equal(ageBucket(null), "never");
  assert.equal(ageBucket(0.5 * DAY), "today");
  assert.equal(ageBucket(3 * DAY), "week");
  assert.equal(ageBucket(20 * DAY), "stale");
});

test("age buckets are counted across the queue and surfaced as extras", { tags: ["unit"] }, () => {
  const row = buildEdgeRows(queueOf([
    item({ edge_id: "a", lastDays: 20 }),
    item({ edge_id: "b", lastDays: 20 }),
    item({ edge_id: "c", lastDays: 0 }),
    item({ edge_id: "d" }),
  ]), { now: NOW })[0];
  assert.equal(row.buckets.stale, 2);
  assert.equal(row.buckets.never, 1);
  assert.ok(row.extra.some((e) => /2 over 15 days/.test(e)));
});

// ── registers ──────────────────────────────────────────────────────────────

test("the four registers are FIRST-CLASS rows, not one summary line", { tags: ["unit"] }, () => {
  // Today they are one dim `·` line inside doctor, and the first draft of this
  // surface compressed that further to `Registers  ok` — 329 written-down items
  // rendered as a word.
  const rows = buildRegisterRows(
    { totals: { hot: { issues: 86, handovers: 38, todos: 205 }, rotatable: { issues: 30, handovers: 31, todos: 89 } } },
    { files: 11, entries: 158, triggered: 79, scope: "workspace roots" },
  );
  assert.deepEqual(rows.map((r) => r.key), ["issues", "handovers", "todos", "gotchas"]);
  assert.equal(rows[0].value, 86);
  assert.equal(rows[0].ratio, 86 / 116, "open against everything written in the file");
  assert.equal(rows.find((r) => r.key === "gotchas").value, 158);
});

test("every row routes to a control, and no row routes nowhere", { tags: ["unit"] }, () => {
  // The design review's finding: a CTA that opens a 2800-line markdown file has
  // relocated the problem, not solved it.
  const s = buildSurface({
    queue: queueOf([item()]),
    snapshot: snap([sec("Delivery", { warn: 3 })]),
    registers: { totals: { hot: { issues: 1 }, rotatable: {} } },
    gotchas: { files: 1, entries: 1, triggered: 1, scope: "x" },
    now: NOW,
  });
  const rows = s.groups.flatMap((g) => g.rows);
  assert.ok(rows.length >= 5);
  for (const r of rows) {
    assert.ok(r.cta?.route, `${r.key} must land somewhere`);
    assert.ok(r.cta.route.startsWith("/"), `${r.key} routes to a control, not a document`);
  }
});

test("every row declares whether it is live or from the snapshot", { tags: ["unit"] }, () => {
  // Staleness is per-row: the queue is 239ms and current, the health rows can be
  // hours old. A surface that does not say which is which invites acting on the
  // wrong one.
  const s = buildSurface({
    queue: queueOf([item()]),
    snapshot: snap([sec("Delivery", { warn: 1 })]),
    registers: { totals: { hot: { issues: 1 }, rotatable: {} } },
    now: NOW,
  });
  const rows = s.groups.flatMap((g) => g.rows);
  assert.ok(rows.every((r) => r.source === "live" || r.source === "snapshot"));
  assert.equal(rows.find((r) => r.key === "drift").source, "live");
  assert.equal(rows.find((r) => r.key === "Delivery").source, "snapshot");
});

// ── the headline counts READY, not actionable ──────────────────────────────

test("the headline reports READY once the fix-order join is present", { tags: ["unit"] }, () => {
  // 18 of 49 actionable edges have an unsettled ancestor and cli.mjs refuses
  // them with exit 3. "49 actionable" overstates the available work by 37% and
  // walks a person into a refusal the page could have predicted.
  const q = queueOf([
    { ...item({ edge_id: "r1" }), blocked: false },
    { ...item({ edge_id: "r2" }), blocked: false },
    { ...item({ edge_id: "b1" }), blocked: true },
  ]);
  const row = buildEdgeRows(q)[0];
  assert.equal(row.value, 2, "two unblocked, not three actionable");
  assert.equal(row.unit, "ready");
  assert.match(row.detail, /1 blocked/, "the other half is named, never dropped");
});

test("without the join it reports the actionable total and SAYS so", { tags: ["unit"] }, () => {
  // The fallback is deliberate. A payload predating the join cannot tell READY
  // from BLOCKED, and relabelling an unsplit number as "ready" would be the
  // count lying about what it counted (rule:discernment-checks §5). Every
  // fixture above this line exercises exactly this path, which is why none of
  // them changed when the headline did.
  const row = buildEdgeRows(queueOf([item({ edge_id: "a" }), item({ edge_id: "b" })]))[0];
  assert.equal(row.value, 2);
  assert.equal(row.unit, "actionable", "not 'ready' — it does not know which are ready");
  assert.doesNotMatch(row.detail ?? "", /blocked/, "and it claims nothing about blocking");
});

test("a partially-joined payload takes the honest fallback, not a wrong split", { tags: ["unit"] }, () => {
  // One row joined and one not is a join failure, not a 1-ready result.
  const row = buildEdgeRows(queueOf([
    { ...item({ edge_id: "a" }), blocked: false },
    item({ edge_id: "b" }),
  ]))[0];
  assert.equal(row.unit, "actionable");
  assert.equal(row.value, 2);
});

// ── the CHANGED badge — one number, not a re-fold ───────────────────────────

test("buildChangedSummary reads streamPayload's summary VERBATIM — no re-fold (G20)", { tags: ["unit"] }, () => {
  // The whole point: this function must not know how to fold events, only how
  // to read a fold someone else already did. Feeding it a summary with numbers
  // that could not come from a real fold (open > total) proves it never
  // recomputes anything from raw events — it has none to recompute from.
  const c = buildChangedSummary({ summary: { total: 3, open: 3, closed: 0 } });
  assert.equal(c.value, 3, "value is summary.total, untouched");
  assert.equal(c.tone, "none", "something is still open");
});

test("zero changed is a CLEAN result, not an unknown one — the inverse of toneFor's rule", { tags: ["unit"] }, () => {
  // toneFor's zero-denominator case means "nothing was scanned" (N87). Here a
  // total of 0 means the fold genuinely found nothing in the window, which is
  // a real, common answer and must read as ok, never as unknown.
  const c = buildChangedSummary({ summary: { total: 0, open: 0, closed: 0 } });
  assert.equal(c.value, 0);
  assert.equal(c.tone, "ok");
});

test("everything that changed is already closed — still ok, not neutral", { tags: ["unit"] }, () => {
  const c = buildChangedSummary({ summary: { total: 4, open: 0, closed: 4 } });
  assert.equal(c.value, 4);
  assert.equal(c.tone, "ok", "nothing open among what changed is a clean result");
});

test("a missing or erroring stream payload is UNKNOWN, never a bare zero", { tags: ["unit"] }, () => {
  // rule:discernment-checks §2 — "streamPayload could not run" and "it ran and
  // found nothing" must not collapse into the same rendered value.
  assert.deepEqual(buildChangedSummary(null), { value: null, label: "no stream", tone: "unknown" });
  assert.deepEqual(
    buildChangedSummary({ error: "ENOENT" }),
    { value: null, label: "stream error", tone: "unknown" },
  );
});

test("buildSurface wires changed at the TOP LEVEL, beside headline, not as a fourth group", { tags: ["unit"] }, () => {
  const withChanges = buildSurface({ queue: queueOf([]), changed: { summary: { total: 5, open: 2, closed: 3 } }, now: NOW });
  assert.equal(withChanges.changed.value, 5);
  assert.equal(withChanges.changed.tone, "none");
  assert.equal(
    withChanges.groups.some((g) => g.key === "changed"),
    false,
    "changed must not become a group — it is one number, not a table",
  );

  const noChanges = buildSurface({ queue: queueOf([]), now: NOW });
  assert.equal(noChanges.changed.tone, "unknown", "buildSurface must never silently omit the field when the caller passes nothing");
});

// ── widget data sections (W4): pure data, no geometry ──────────────────────

/** Run `fn` with the process time zone forced, restoring it after. */
function withTZ(tz, fn) {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
}

const blockedItem = (id, state, blockers, o = {}) => ({
  edge_id: id, state, sourceShort: `${id}-src`, downstreamShort: `${id}-dst`, noiseRatio: null,
  last: o.ts ? { ts: o.ts } : null,
  blocked: blockers.length > 0,
  blockedBy: blockers.map((b) => ({ edge_id: b, from: `/r/${b}-from.md`, to: `/r/${b}-to.md`, state: "DRIFTED" })),
});

test("toJudge counts a DIVERGED+blocked edge ONCE, from item flags (not ready - blocked)", { tags: ["unit"] }, () => {
  // 4 edges: A free DRIFTED, B free DIVERGED, C blocked DRIFTED, D blocked DIVERGED.
  // ready = 2 (A, B), blocked = 2 (C, D). The old formula `ready - blocked` = 0.
  // Correct: only A is unblocked AND not DIVERGED -> 1. D is both blocked and
  // DIVERGED and must be subtracted once, by whichever predicate catches it first.
  const items = [
    blockedItem("A", "DRIFTED", []),
    blockedItem("B", "DIVERGED", []),
    blockedItem("C", "DRIFTED", ["A"]),
    blockedItem("D", "DIVERGED", ["A"]),
  ];
  const w = buildWorklist(items);
  assert.equal(w.toJudge, 1);
  assert.deepEqual(w.byState, { DRIFTED: 2, REVERSED: 0, DIVERGED: 2, UNMATCHED: 0, other: 0 });
  assert.equal(w.total, 4);
  // The same through buildSurface, so the wiring is covered and not just the helper.
  assert.equal(buildSurface({ queue: queueOf(items), now: NOW }).worklist.toJudge, 1);
});

test("toJudge is null with a reason when the fix-order join is missing", { tags: ["unit"] }, () => {
  const w = buildWorklist([{ ...item(), blocked: null }]);
  assert.equal(w.toJudge, null, "an unjoined set cannot tell unblocked from blocked");
  assert.match(w.toJudgeReason, /join/);
});

test("the queue splits by action: toJudge + decide + blocked === total whenever the join is present", { tags: ["unit"] }, () => {
  // A free DRIFTED (judge), B free DIVERGED (pick a side), C blocked DRIFTED, D blocked DIVERGED,
  // E free REVERSED (judge), F free UNMATCHED (BROKEN: it leaves the split, as status files it —
  // counting it as judge made the widget say 102 where status said 101, 2026-11-04).
  // Every other item lands in exactly one part.
  const items = [
    blockedItem("A", "DRIFTED", []),
    blockedItem("B", "DIVERGED", []),
    blockedItem("C", "DRIFTED", ["A"]),
    blockedItem("D", "DIVERGED", ["A"]),
    blockedItem("E", "REVERSED", []),
    blockedItem("F", "UNMATCHED", []),
  ];
  const w = buildWorklist(items);
  assert.deepEqual([w.toJudge, w.decide, w.blocked], [2, 1, 2]);
  assert.equal(w.total, 5, "the broken UNMATCHED item is not part of the queue split");
  assert.equal(w.toJudge + w.decide + w.blocked, w.total, "the three parts must partition the queue");
  // A DIVERGED+blocked edge is counted ONCE, as blocked (never as a side to pick).
  assert.equal(w.decide, 1);
  // The same through buildSurface, so the wiring is covered and not just the helper.
  const surfaced = buildSurface({ queue: queueOf(items), now: NOW }).worklist;
  assert.equal(surfaced.toJudge + surfaced.decide + surfaced.blocked, surfaced.total);
});

test("decide and blocked are null (not 0) with toJudge when the fix-order join is missing", { tags: ["unit"] }, () => {
  const w = buildWorklist([{ ...item(), blocked: null }, { ...item(), blocked: false }]);
  assert.deepEqual([w.toJudge, w.decide, w.blocked], [null, null, null], "an unjoined set cannot be split by action");
  assert.equal(w.total, 2);
  assert.match(w.toJudgeReason, /join/);
});

test("ages bucket last.ts with ageBucket, sum to total, and keep never apart", { tags: ["unit"] }, () => {
  const now = Date.parse("2026-10-28T12:00:00Z");
  const ago = (days) => new Date(now - days * 86400000).toISOString();
  const items = [
    blockedItem("a", "DRIFTED", [], { ts: ago(0.2) }),   // today
    blockedItem("b", "DRIFTED", [], { ts: ago(3) }),     // week
    blockedItem("c", "DRIFTED", [], { ts: ago(10) }),    // fortnight
    blockedItem("d", "DRIFTED", [], { ts: ago(10) }),    // fortnight
    blockedItem("e", "DRIFTED", [], { ts: ago(40) }),    // stale
    blockedItem("f", "DRIFTED", []),                      // never
    blockedItem("g", "DRIFTED", [], { ts: "not a date" }), // unparseable counts as never, like the edges row
  ];
  const w = buildWorklist(items, { now });
  assert.deepEqual(w.ages, { never: 2, today: 1, week: 1, fortnight: 2, stale: 1 });
  assert.equal(Object.values(w.ages).reduce((a, b) => a + b, 0), w.total, "every item is in exactly one age bucket");
  // buildSurface passes its own `now` through; the edges row buckets the same field the same way.
  const surfaced = buildSurface({ queue: queueOf(items), now }).worklist.ages;
  assert.deepEqual(surfaced, w.ages);
  // inbox.mjs calls buildWorklist(items) with no options: still valid.
  assert.equal(buildWorklist(items).ages.never, 2);
  assert.deepEqual(buildWorklist([]).ages, { never: 0, today: 0, week: 0, fortnight: 0, stale: 0 });
});

test("velocity.idleDays counts the trailing run of zero-verdict days", { tags: ["unit"] }, () => {
  const day = (n, total) => ({ day: `2026-10-${String(n).padStart(2, "0")}`, total, noChange: 0, changed: total });
  const vel = (days) => buildVelocity({ charts: { dispositionsByDay: { error: null, windowDays: days.length, days, events: 0, noChangeEvents: 0, noChangeShareOfEvents: null } } });
  assert.equal(vel([day(24, 11), day(25, 3), day(26, 5), day(27, 2), day(28, 4)]).idleDays, 0, "a verdict today means 0 idle days");
  assert.equal(vel([day(24, 11), day(25, 0), day(26, 0), day(27, 0), day(28, 0)]).idleDays, 4, "the live shape: four idle days after a busy one");
  assert.equal(vel([day(24, 0), day(25, 3), day(26, 0), day(27, 0), day(28, 0)]).idleDays, 3, "an earlier gap does not count, only the trailing run");
  assert.equal(vel([day(24, 0), day(25, 0), day(26, 0)]).idleDays, 3, "all zeros: the whole window is idle");
  assert.equal(vel([day(24, 0), day(25, 7), day(26, 0)]).idleDays, 1);
  assert.equal(buildVelocity(undefined).idleDays, undefined, "an unknown velocity carries no idleDays: the widget says can't tell");
});

test("changed carries the stream window's start, or null - never an invented time", { tags: ["unit"] }, () => {
  const c = buildChangedSummary({ since: "2026-10-21T06:16:31.556Z", sinceSource: "default-7d", summary: { total: 36, open: 1, closed: 35 } });
  assert.equal(c.since, "2026-10-21T06:16:31.556Z");
  assert.equal(c.sinceSource, "default-7d");
  const none = buildChangedSummary({ summary: { total: 2, open: 0, closed: 2 } });
  assert.equal(none.since, null, "no window in the stream payload means null, so the widget says 'in the stream'");
  assert.equal(buildChangedSummary({ since: "", summary: { total: 1, open: 0, closed: 1 } }).since, null);
});

test("changed says 'cursor' only when a marked cursor was read; missing or corrupt is the 7-day default", { tags: ["unit"] }, () => {
  const base = { since: "2026-10-27T09:00:00.000Z", sinceSource: "given", summary: { total: 3, open: 1, closed: 2 } };
  assert.equal(buildChangedSummary({ ...base, cursorStatus: "ok" }).sinceSource, "cursor");
  // streamPayload labels ANY passed since as "given"; without the cursor status that would read
  // as a real last look. A missing cursor must say it is the default.
  assert.equal(buildChangedSummary({ ...base, cursorStatus: "missing" }).sinceSource, "default-7d");
  assert.equal(buildChangedSummary({ ...base, cursorStatus: "corrupt" }).sinceSource, "default-7d");
  assert.equal(buildChangedSummary(base).sinceSource, "given", "no cursor status: the payload's own label stands");
});

test("calendar buckets last.ts by LOCAL day: 2026-10-12T20:00Z is 10-13 in Asia/Kolkata", { tags: ["unit"] }, () => {
  const items = [
    blockedItem("a", "DRIFTED", [], { ts: "2026-10-12T20:00:00Z" }),
    blockedItem("b", "DRIFTED", [], { ts: "2026-10-13T01:00:00Z" }),
    blockedItem("c", "DRIFTED", [], { ts: "2026-10-12T05:00:00Z" }),
    blockedItem("d", "DRIFTED", []),
  ];
  const ist = withTZ("Asia/Kolkata", () => buildWorklist(items));
  assert.deepEqual(ist.calendar, [{ day: "2026-10-12", count: 1 }, { day: "2026-10-13", count: 2 }]);
  assert.equal(ist.never, 1, "an item with no last.ts is counted as never, not dropped");
  // The same instants in UTC land differently, so the test can tell local from UTC.
  const utc = withTZ("UTC", () => buildWorklist(items));
  assert.deepEqual(utc.calendar, [{ day: "2026-10-12", count: 2 }, { day: "2026-10-13", count: 1 }]);
  assert.equal(withTZ("Asia/Kolkata", () => localDay("2026-10-12T20:00:00Z")), "2026-10-13");
  assert.equal(localDay("not a date"), null);
});

test("velocity buckets events by local day and reports the share over EVENTS", { tags: ["unit"] }, () => {
  const ev = (ts, disposition) => ({ ts, disposition });
  const events = [
    ev("2026-10-12T20:00:00Z", "no-change-needed"), // 10-13 IST
    ev("2026-10-12T20:30:00Z", "propagated"),       // 10-13 IST
    ev("2026-10-13T02:00:00Z", "no-change-needed"), // 10-13 IST
    ev("2026-10-12T10:00:00Z", "no-change-needed"), // 10-12 IST
    ev("2026-01-01T00:00:00Z", "propagated"),       // outside the window
  ];
  const now = Date.parse("2026-10-13T06:00:00Z"); // 11:30 IST on 10-13
  const v = withTZ("Asia/Kolkata", () => dispositionByDay(events, { days: 14, now }));
  assert.equal(v.days.length, 14);
  assert.equal(v.days.at(-1).day, "2026-10-13");
  assert.deepEqual(v.days.at(-1), { day: "2026-10-13", total: 3, noChange: 2, changed: 1 });
  assert.deepEqual(v.days.at(-2), { day: "2026-10-12", total: 1, noChange: 1, changed: 0 });
  assert.equal(v.events, 4);
  assert.equal(v.noChangeShareOfEvents, 3 / 4);
  assert.equal(v.outsideWindow, 1);
  assert.equal(dispositionByDay([], { now }).noChangeShareOfEvents, null, "no events is null, not 0%");

  const surfaced = buildVelocity({ charts: { dispositionsByDay: { ...v, error: null } } });
  assert.equal(surfaced.status, "ok");
  assert.equal(surfaced.noChangeShareOfEvents, 3 / 4);
  assert.equal(buildVelocity({ charts: { dispositionsByDay: { error: "disk" } } }).status, "unknown");
  assert.equal(buildVelocity(undefined).status, "unknown");
});

test("lastLocalDays is 14 distinct consecutive local days ending today", { tags: ["unit"] }, () => {
  const d = withTZ("Asia/Kolkata", () => lastLocalDays(14, Date.parse("2026-10-12T20:00:00Z")));
  assert.equal(d.length, 14);
  assert.equal(d.at(-1), "2026-10-13");
  assert.equal(d[0], "2026-09-30");
  assert.equal(new Set(d).size, 14);
});

test("leverage: sole vs shared blockers decide freesNow; needAllRoots counts multi-blocker edges", { tags: ["unit"] }, () => {
  const items = [
    blockedItem("R1", "DRIFTED", []),                 // root, in the queue
    blockedItem("X1", "DRIFTED", ["R1"]),             // sole blocker R1
    blockedItem("X2", "DRIFTED", ["R1"]),             // sole blocker R1
    blockedItem("X3", "DRIFTED", ["R1", "OUT"]),      // shared: R1 + an out-of-queue root
    blockedItem("X4", "REVERSED", ["OUT", "OUT"]),    // duplicate listing of ONE blocker = still sole
    blockedItem("X5", "DIVERGED", ["OUT", "R1"]),     // shared
  ];
  const l = buildLeverage(items, { root: "/r/" });
  assert.equal(l.blocked, 5);
  assert.equal(l.needAllRoots, 2, "X3 and X5 have two distinct blockers; X4's duplicate is one");
  assert.equal(l.rootsTotal, 2);
  const r1 = l.roots.find((r) => r.edge_id === "R1");
  const out = l.roots.find((r) => r.edge_id === "OUT");
  assert.equal(r1.freesNow, 2, "R1 is the ONLY blocker of X1 and X2");
  assert.equal(r1.upstreamOf, 4, "R1 is listed by X1, X2, X3, X5");
  assert.equal(r1.inQueue, true);
  assert.equal(r1.source, "R1-src", "an in-queue root uses the queue's own short labels");
  assert.equal(out.freesNow, 1, "OUT is the only blocker of X4 alone");
  assert.equal(out.upstreamOf, 3);
  assert.equal(out.inQueue, false);
  assert.equal(out.source, "OUT-from.md", "an outside-queue root is labelled from its own path, with its edge_id");
  assert.deepEqual(l.roots.map((r) => r.edge_id), ["R1", "OUT"], "sorted by freesNow desc");
  assert.equal(l.bottleneck.file, "R1-to.md");
  assert.equal(l.bottleneck.blockedEdges, 4);
});

test("leverage: nothing blocked gives zeros AND a reason for the missing bottleneck", { tags: ["unit"] }, () => {
  const l = buildLeverage([blockedItem("A", "DRIFTED", [])]);
  assert.equal(l.blocked, 0);
  assert.deepEqual(l.roots, []);
  assert.equal(l.bottleneck, null);
  assert.equal(l.bottleneckReason, "nothing is blocked");
});

test("leverage keeps only the top 3 roots", { tags: ["unit"] }, () => {
  const items = ["a", "b", "c", "d"].flatMap((r) => [blockedItem(`x${r}`, "DRIFTED", [r])]);
  assert.equal(buildLeverage(items).roots.length, 3);
  assert.equal(buildLeverage(items).rootsTotal, 4);
});

// THE CASCADE (widget Leverage, direction A, 2026-10-15). segments + several + rest must equal
// blocked EXACTLY: the bar draws all three, so a miscount shows as a bar that lies about how much
// settling the top roots frees.
test("leverage cascade: top-root segments + several + rest add up to blocked, exactly", { tags: ["unit"] }, () => {
  const items = [
    ...["a", "a", "a", "b", "b", "c", "d"].map((r, i) => blockedItem(`s${i}`, "DRIFTED", [r])),
    blockedItem("m1", "DRIFTED", ["a", "b"]),
    blockedItem("m2", "DRIFTED", ["c", "d"]),
  ];
  const c = buildLeverage(items).cascade;
  assert.deepEqual(c.segments.map((x) => x.n), [3, 2, 1], "a frees 3, b 2, then c and d tie at 1 (c wins on id)");
  assert.equal(c.freed, 6);
  assert.equal(c.several, 2);
  assert.equal(c.rest, 1, "d's single edge is freed by a root beyond the top 3");
  assert.equal(c.segments.reduce((n, x) => n + x.n, 0) + c.several + c.rest, c.blocked);
  assert.equal(c.blocked, 9);
});

test("leverage cascade: nothing blocked is an empty cascade, not a NaN bar", { tags: ["unit"] }, () => {
  const c = buildLeverage([]).cascade;
  assert.deepEqual(c, { segments: [], freed: 0, several: 0, rest: 0, blocked: 0 });
});

test("pathParts keeps the whole file name and the first + immediate folder, so two ends tell apart", { tags: ["unit"] }, () => {
  assert.deepEqual(pathParts("/r/rules/conventions/CONTEXT-BUDGET.md", "/r"), { name: "CONTEXT-BUDGET.md", dir: "rules/conventions" });
  assert.deepEqual(pathParts("/r/astro-platform/astro/docs/conventions/CONTEXT-BUDGET.md", "/r/"), { name: "CONTEXT-BUDGET.md", dir: "astro-platform/\u2026/conventions" });
  assert.deepEqual(pathParts("/r/CLAUDE.md", "/r"), { name: "CLAUDE.md", dir: "hub" });
});

// Leverage with an INTERMEDIATE blocker (plan E6/F10, 2026-10-15). Chain:
// R (unblocked) holds I (blocked by R) holds E (blockedBy is TRANSITIVE: I and R).
// OUT is not in the queue. J needs two true roots (R and OUT) and flows into a
// file we can name. Settling I alone frees nothing, so I must not be a lever.
const chainItems = () => [
  blockedItem("R", "DRIFTED", []),
  blockedItem("I", "DRIFTED", ["R"]),
  blockedItem("E", "DRIFTED", ["I", "R"]),
  { ...blockedItem("J", "DRIFTED", ["R", "OUT"]), downstream: "/r/shared/target.md" },
  { ...blockedItem("K", "DRIFTED", ["OUT", "R"]), downstream: "/r/shared/target.md" },
  { ...blockedItem("L", "DRIFTED", ["R", "OUT"]), downstream: "/r/other/file.md" },
];

test("leverage: an intermediate blocker (in the queue AND blocked) is not a root", { tags: ["unit"] }, () => {
  const l = buildLeverage(chainItems(), { root: "/r/" });
  assert.ok(!l.allRoots.some((r) => r.edge_id === "I"), "I is blocked by R; settling it frees nothing yet");
  assert.deepEqual(l.allRoots.map((r) => r.edge_id).sort(), ["OUT", "R"]);
  assert.equal(l.rootsTotal, 2, "rootsTotal counts true roots only");
});

test("leverage: allRoots is every true root in roots' own order; roots stays the first 3", { tags: ["unit"] }, () => {
  // Five out-of-queue roots with distinct freesNow so the order is decided by the sort.
  const items = [
    ...["a", "b", "c", "d", "e"].map((r, i) => blockedItem(`x${r}`, "DRIFTED", [r])),
    blockedItem("x2", "DRIFTED", ["e"]), blockedItem("x3", "DRIFTED", ["e"]),
    blockedItem("x4", "DRIFTED", ["d"]),
  ];
  const l = buildLeverage(items);
  assert.equal(l.allRoots.length, 5);
  assert.equal(l.roots.length, 3, "the widget still reads exactly the top 3");
  assert.deepEqual(l.roots, l.allRoots.slice(0, 3), "roots IS the head of allRoots, same sort");
  assert.deepEqual(l.allRoots.map((r) => r.edge_id).slice(0, 2), ["e", "d"], "freesNow desc: e frees 3, d frees 2");
  assert.equal(l.rootsTotal, 5);
});

test("leverage: byFile groups JOINT blockers by the BLOCKED edge's downstream file", { tags: ["unit"] }, () => {
  const l = buildLeverage(chainItems(), { root: "/r/" });
  // J and K flow into shared/target.md; L into other/file.md. All three have two
  // true roots (R, OUT). E has one true root (I is intermediate) so it is NOT joint.
  assert.deepEqual(l.byFile, [
    { file: "shared/target.md", blockedEdges: 2, roots: ["OUT", "R"] },
    { file: "other/file.md", blockedEdges: 1, roots: ["OUT", "R"] },
  ]);
  // Keyed by the blocked edge's downstream, NOT the blocker's (that is `bottleneck`).
  assert.ok(!l.byFile.some((g) => g.file === "R-to.md" || g.file === "OUT-to.md"));
});

test("usage: no command records is none-recorded with a reason, never zeros", { tags: ["unit"] }, () => {
  // The 330+ legacy records carry no `command`; they are not usage.
  const legacy = [{ run_id: "x", ts: "2026-10-01T00:00:00Z", durationMs: 5 }];
  const u = buildUsage(legacy, { now: NOW });
  assert.equal(u.status, "none-recorded");
  assert.match(u.reason, /1 legacy record/);
  assert.equal("days" in u, false, "no day series that could read as 'nobody used it'");
  assert.equal(buildUsage([], { now: NOW }).status, "none-recorded");
  assert.equal(buildUsage(null, { now: NOW }).status, "unknown", "an unreadable store is not 'none recorded'");
});

test("usage: interactive by default, top 5, failures/refusals, origins shown separately", { tags: ["unit"] }, () => {
  const r = (command, o = {}) => ({ ts: ago(o.d ?? 0), command, outcome: o.outcome ?? "ok", origin: o.origin ?? "interactive" });
  const runs = [
    r("verify"), r("verify"), r("verify", { outcome: "refused" }), r("doctor", { outcome: "error" }),
    r("queue"), r("status"), r("graph"), r("rollup", { d: 1 }),
    r("surface", { origin: "widget" }), r("surface", { origin: "widget" }), r("doctor", { origin: "monitor" }),
    r("old", { d: 40 }),                      // outside the 14-day window
    { ts: ago(0), run_id: "legacy" },         // legacy: not usage
  ];
  const u = buildUsage(runs, { now: NOW });
  assert.equal(u.status, "ok");
  assert.equal(u.origin, "interactive");
  assert.equal(u.total, 8, "widget, monitor and out-of-window records are not interactive usage");
  assert.deepEqual(u.top[0], { command: "verify", count: 3 });
  assert.equal(u.top.length, 5);
  assert.equal(u.failures, 1);
  assert.equal(u.refusals, 1);
  assert.deepEqual(u.origins, { interactive: 8, widget: 2, monitor: 1 });
  assert.equal(u.days.length, 14);
  assert.equal(u.days.reduce((n, d) => n + d.count, 0), 8);
  assert.equal(buildUsage(runs, { now: NOW, origin: "all" }).total, 11);
});

test("health: an accepted finding is NOT a failure; unknown stays unknown", { tags: ["unit"] }, () => {
  const snap = {
    ok: true,
    payload: {
      sections: [
        { name: "Metrics", pass: 3, warn: 0, fail: 0, accepted: 2 },
        { name: "Discovery", pass: 4, warn: 0, fail: 1, accepted: 1 },
        { name: "Clean", pass: 5, warn: 1, fail: 0 },           // no `accepted` field at all (old snapshot)
        { name: "Notes only", pass: 0, warn: 0, fail: 0, info: 4 },
      ],
    },
  };
  const h = buildHealthSections(snap);
  const by = Object.fromEntries(h.sections.map((x) => [x.key, x]));
  assert.equal(by.Metrics.status, "accepted-only");
  assert.equal(by.Metrics.fail, 0, "accepted findings are not failures");
  assert.equal(by.Metrics.accepted, 2);
  assert.equal(by.Discovery.status, "fail", "a real failure wins over an accepted one");
  assert.equal(by.Clean.status, "ok");
  assert.equal(by.Clean.accepted, 0, "defaulted when the snapshot lacks it");
  assert.equal(by["Notes only"].status, "unknown", "nothing counted is not green (N87)");
  assert.deepEqual(Object.keys(by.Metrics), ["key", "label", "status", "fail", "accepted", "pass"]);
  const none = buildHealthSections({ ok: false, reason: "no snapshot yet" });
  assert.equal(none.ok, false);
  assert.equal(none.reason, "no snapshot yet");
});

test("headroom: read from the snapshot's instruction-budget line; thin only under 1,000", { tags: ["unit"] }, () => {
  const snapOf = (detail) => ({
    ok: true,
    payload: { sections: [{ name: "Instruction budget", entries: [{ kind: "info", label: "instruction budget", detail }] }] },
  });
  const thin = buildHeadroom(snapOf("worst unexcepted: astro-platform/astro-platform 144,765 / 145,000 (235 headroom) · biggest in chain: x"));
  assert.deepEqual(thin, { status: "ok", reason: null, directory: "astro-platform/astro-platform", total: 144765, limit: 145000, headroom: 235, thin: true });
  const roomy = buildHeadroom(snapOf("worst unexcepted: A/B 100,000 / 145,000 (45,000 headroom)"));
  assert.equal(roomy.thin, false);
  const over = buildHeadroom(snapOf("worst unexcepted: A/B 146,000 / 145,000 (+1,000 OVER)"));
  assert.equal(over.headroom, -1000);
  assert.equal(over.thin, true);
  assert.equal(buildHeadroom(snapOf("something else")).status, "unknown", "an unreadable line is unknown, not a guess");
  assert.equal(buildHeadroom({ ok: true, payload: { sections: [] } }).status, "unknown");
  assert.equal(buildHeadroom({ ok: false, reason: "no snapshot" }).reason, "no snapshot");
});

test("buildSurface carries every widget section alongside the existing fields", { tags: ["unit"] }, () => {
  const s = buildSurface({ queue: queueOf([]), now: NOW });
  for (const k of ["health", "worklist", "leverage", "velocity", "usage", "headroom", "groups", "grid", "headline", "changed", "snapshot", "edges"]) {
    assert.ok(k in s, `surface must carry ${k}`);
  }
  assert.equal(s.usage.status, "unknown", "no runs supplied is unknown, not zeros");
  assert.equal(s.velocity.status, "unknown");
});

test("#127 phase 1: the worklist carries parked and broken from the queue, null (never 0) when it does not", { tags: ["unit"] }, () => {
  const items = [blockedItem("A", "DRIFTED", [])];
  const withCounts = buildSurface({ queue: queueOf(items, { declared: 4, expanded: 4, parked: 10, broken: 2 }), now: NOW }).worklist;
  assert.equal(withCounts.parked, 10);
  assert.equal(withCounts.broken, 2);
  const without = buildSurface({ queue: queueOf(items), now: NOW }).worklist;
  assert.equal(without.parked, null, "no count in the queue is 'not measured', which must not read as none");
  assert.equal(without.broken, null);
});
