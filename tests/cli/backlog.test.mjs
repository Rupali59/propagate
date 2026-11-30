/**
 * lib/backlog.mjs — the backlog aggregate view (task brief Component 2).
 * READ-ONLY. Tests use a temp dir tree, never the real workspace, and never
 * assert that a file was written.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  discoverBacklogFiles,
  parseStateLiveSections,
  parseTodoLikeFile,
  extractPriority,
  dedupeItems,
  backlog, closedSectionLines, proposedSectionLines, backlogDefects } from "../../lib/report/backlog.mjs";

function tmp(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

// ─────────────────────────────────────────────────────────────────────────
// STATE.md live sections
// ─────────────────────────────────────────────────────────────────────────

test("parseStateLiveSections extracts H3 items under a Now section, ignores unrelated sections", { tags: ["unit"] }, () => {
  const text = [
    "# STATE",
    "",
    "## Now (in flight)",
    "",
    "### First item",
    "body text",
    "",
    "### Second item",
    "more body",
    "",
    "## Some other section",
    "### not counted",
  ].join("\n");
  const { items } = parseStateLiveSections(text, "/fake/STATE.md");
  assert.deepEqual(items.map((i) => i.text), ["First item", "Second item"]);
  assert.equal(items[0].line, 5);
});

test("parseStateLiveSections falls back to top-level bullets when a section has no subheadings", { tags: ["unit"] }, () => {
  const text = ["## Pending", "", "- item one", "- item two", "  - nested, not counted separately", "## Next", "- next item"].join("\n");
  const { items } = parseStateLiveSections(text, "/fake/STATE.md");
  const pending = items.filter((i) => i.section === "Pending");
  assert.deepEqual(pending.map((i) => i.text), ["item one", "item two"]);
  const next = items.filter((i) => i.section === "Next");
  assert.deepEqual(next.map((i) => i.text), ["next item"]);
});

test("parseStateLiveSections matches Now/Active/Pending/Next case-insensitively with trailing qualifiers", { tags: ["unit"] }, () => {
  const text = ["## ACTIVE initiatives (cross-project)", "### one"].join("\n");
  const { items } = parseStateLiveSections(text, "/fake/STATE.md");
  assert.equal(items.length, 1);
});

// ─────────────────────────────────────────────────────────────────────────
// TODOS.md — checkbox / id-keyed / stub / unrecognised
// ─────────────────────────────────────────────────────────────────────────

test("parseTodoLikeFile recognises checkbox format and counts open vs closed", { tags: ["unit"] }, () => {
  const text = ["# TODOS", "- [ ] open one", "- [x] done one", "- [ ] open two"].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.format, "checkbox");
  assert.equal(r.parsed, 3);
  assert.equal(r.open, 2);
  assert.equal(r.closed, 1);
  assert.equal(r.unparsed, null);
});

test("parseTodoLikeFile recognises ID-keyed prose headings and excludes closed items", { tags: ["unit"] }, () => {
  const text = [
    "# TODOS",
    "### YV-004 · Build sub-project A",
    "body",
    "### YV-005 · ~~Old thing~~",
    "**Completed:** 2026-06-01",
    "### MI-012 done already",
  ].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.format, "id-keyed");
  assert.equal(r.parsed, 3);
  assert.deepEqual(r.items.map((i) => i.id), ["YV-004"]);
});

test("parseTodoLikeFile recognises the bullet-style ID-keyed variant (- **TM-010** — ...), distinct from the heading variant", { tags: ["unit"] }, () => {
  const text = [
    "# TODOS",
    "## Cross-cutting",
    "- **TM-010** — Public read-only API at api.astro-instrument.org (V2)",
    "- ~~**TM-018** — Reconcile BUILD.md~~ — **Closed 2026-06-20.** done",
    "- **TM-030** — Claim approved handles across platforms",
  ].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.format, "id-keyed");
  assert.equal(r.parsed, 3);
  assert.deepEqual(r.items.map((i) => i.id), ["TM-010", "TM-030"]);
});

test("parseTodoLikeFile classifies an explicit 'none open' file as a stub, not unparsed", { tags: ["unit"] }, () => {
  const text = "# TODOS\n\nCross-cutting register.\n\n_None open — see STATE.md \"Pending\" for current work._\n";
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.stub, true);
  assert.equal(r.parsed, 0);
  assert.equal(r.unparsed, null);
});

test("a LONG register that merely mentions 'no open' in prose is NOT a stub", { tags: ["unit"] }, () => {
  // Measured 2026-08-25 on propagate's own ISSUES.md: 63 id-keyed entries, and
  // the words "no open" appear twice in prose at :906 and :933. The stub branch
  // was `STUB_EXPLICIT_RE.test(text) || length < 220` — an OR — so the phrase
  // anywhere at any size declared the whole file a stub with open:0.
  //
  // Reporting a full register as "0 open" is worse than failing to find it: a
  // parser gap becomes a confident false negative.
  const body = ["# Issues", "", "### N1 · a real thing", "x".repeat(600), "", "there is no open question here", ""].join("\n");
  const r = parseTodoLikeFile(body, "/tmp/ISSUES.md");
  assert.notEqual(r.format, "stub", "a 600+ char register must not be a stub because of a prose mention");
  assert.ok(r.open >= 1, "its real entry must survive");
});

test("a SHORT file declaring 'none open' is still a stub — the marker keeps working", { tags: ["unit"] }, () => {
  const r = parseTodoLikeFile("# TODOS\n\nnone open\n", "/tmp/TODOS.md");
  assert.equal(r.format, "stub");
  assert.equal(r.open, 0);
});

test("parseTodoLikeFile recognises DASHLESS leading ids (### N1 ·), not only TM-010 style", { tags: ["unit"] }, () => {
  // ID_HEADING_RE requires 2-6 letters, a dash, 2-4 digits. propagate numbers
  // its register N1..N50 plus A/B/C/E/G prefixes — 63 entries, every one
  // invisible until ID_HEADING_LEADING_RE was added.
  const body = [
    "# Issues",
    "",
    "### N1 · first thing — **S1**",
    "### A2 · second thing — **S2**",
    "### B3 · done thing — **RESOLVED 2026-08-13**",
  ].join("\n");
  const r = parseTodoLikeFile(body, "/tmp/ISSUES.md");
  assert.equal(r.format, "id-keyed");
  assert.equal(r.parsed, 3, "all three headings are entries");
  assert.equal(r.open, 2, "the RESOLVED one is closed, not open");
});

test("the dashless id must be ANCHORED — an id inside heading prose is not an item", { tags: ["unit"] }, () => {
  // The safety margin on a weak fingerprint. `N1` is far less distinctive than
  // `TM-010`, so an unanchored version would promote ordinary headings into
  // backlog items. These three must NOT parse as id-keyed.
  for (const heading of ["## V2 roadmap and beyond", "### Fix S1 before shipping", "## Notes on N1 and friends"]) {
    const r = parseTodoLikeFile(`# Doc\n\n${heading}\n${"y".repeat(400)}\n`, "/tmp/TODOS.md");
    assert.notEqual(r.format, "id-keyed", `"${heading}" must not be read as an ID-keyed item`);
  }
  // ...but a genuine leading id at the same depth must.
  const ok = parseTodoLikeFile(`# Doc\n\n## V2 · a real entry\n${"y".repeat(400)}\n`, "/tmp/TODOS.md");
  assert.equal(ok.format, "id-keyed", "a leading id IS an item, even when short");
});

test("parseTodoLikeFile never reports parsed:0 for a file with real content it cannot classify", { tags: ["unit"] }, () => {
  const paragraph = "This file discusses ongoing architecture concerns in long-form prose without any checkbox or ID markers. ".repeat(5);
  const r = parseTodoLikeFile(paragraph, "/fake/TODOS.md");
  assert.equal(r.format, "unrecognised");
  assert.equal(r.parsed, null, "must not silently report 0 — that reads as 'nothing open'");
  assert.match(r.unparsed, /format not recognised/);
});

test("parseTodoLikeFile: a genuinely tiny file with no items is a stub, not unparsed", { tags: ["unit"] }, () => {
  const r = parseTodoLikeFile("# TODOS\n", "/fake/TODOS.md");
  assert.equal(r.stub, true);
  assert.equal(r.parsed, 0);
});

// ─────────────────────────────────────────────────────────────────────────
// Priority extraction
// ─────────────────────────────────────────────────────────────────────────

test("extractPriority reads a P0-P3 token, never invents one", { tags: ["unit"] }, () => {
  assert.equal(extractPriority("**Priority:** P1 — unblocks the rest"), 1);
  assert.equal(extractPriority("no priority mentioned here"), null);
});

// ─────────────────────────────────────────────────────────────────────────
// Dedup — exact match only
// ─────────────────────────────────────────────────────────────────────────

test("dedupeItems merges only byte-identical (normalized) text, reports the merge count", { tags: ["unit"] }, () => {
  const items = [
    { file: "a/STATE.md", line: 1, text: "Fix the login bug" },
    { file: "a/TODOS.md", line: 5, text: "fix the login bug" }, // same, different case
    { file: "b/STATE.md", line: 2, text: "Fix the login bug entirely differently worded" },
  ];
  const { items: out, mergedCount } = dedupeItems(items);
  assert.equal(out.length, 2);
  assert.equal(mergedCount, 1);
  const merged = out.find((i) => i.sources.length === 2);
  assert.ok(merged, "the two identical-text items must share one entry with two sources");
});

test("dedupeItems does NOT merge similar-but-not-identical text (no fuzzy matching)", { tags: ["unit"] }, () => {
  const items = [
    { file: "a", line: 1, text: "Paginate PRs in the daily runner" },
    { file: "b", line: 2, text: "Paginate PRs/issues in the daily runner" },
  ];
  const { items: out, mergedCount } = dedupeItems(items);
  assert.equal(out.length, 2);
  assert.equal(mergedCount, 0);
});

// ─────────────────────────────────────────────────────────────────────────
// Discovery + full backlog() over a synthetic tree
// ─────────────────────────────────────────────────────────────────────────

test("discoverBacklogFiles finds STATE.md, TODOS.md, docs/ISSUES.md across a tree, bounded by depth/budget", { tags: ["unit"] }, () => {
  const root = tmp("backlog-disc-");
  try {
    const projA = path.join(root, "ProjA");
    mkdirSync(path.join(projA, "docs"), { recursive: true });
    writeFileSync(path.join(projA, "STATE.md"), "# STATE\n");
    writeFileSync(path.join(projA, "TODOS.md"), "# TODOS\n");
    writeFileSync(path.join(projA, "docs", "ISSUES.md"), "# ISSUES\n");

    const found = discoverBacklogFiles({ searchRoots: [root] });
    assert.equal(found.stateMd.length, 1);
    assert.equal(found.todosMd.length, 1);
    assert.equal(found.issuesMd.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("discoverBacklogFiles finds ISSUES.md as a SIBLING of STATE.md — the v3 layout, not just docs/", { tags: ["unit"] }, () => {
  // THE REGRESSION THIS PINS. The v3 move (2026-08-22/23) relocated ISSUES.md
  // to propagation/state/<project>/ISSUES.md, beside STATE.md. This reader
  // still checked only `<dir>/docs/ISSUES.md`, so on 2026-08-25 `backlog`
  // printed "0 docs/ISSUES.md discovered" while the tree's ONLY ISSUES.md --
  // propagate's own, 43 open entries -- sat in a directory the walk was
  // already visiting (it collected STATE.md from beside it).
  //
  // Zero is the dangerous output here: it reads as "no issues exist" rather
  // than "I looked where they are not" (rule:discernment-checks §6).
  const root = tmp("backlog-v3-issues-");
  try {
    const ws = path.join(root, "Workspace", "propagation", "state", "workspace");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "STATE.md"), "# STATE\n");
    writeFileSync(path.join(ws, "ISSUES.md"), "# ISSUES\n\n### N1 · a thing\n");

    const found = discoverBacklogFiles({ searchRoots: [root] });
    assert.equal(
      found.issuesMd.length,
      1,
      "ISSUES.md beside STATE.md must be discovered — checking only docs/ISSUES.md is the pre-v3 pattern",
    );
    assert.ok(found.issuesMd[0].endsWith(path.join("workspace", "ISSUES.md")));
    // The walk reaching the directory is the premise of the bug report, so
    // assert it rather than assume it: if this fails the cause is traversal,
    // not the path pattern, and the fix above is aimed at the wrong thing.
    assert.equal(found.stateMd.length, 1, "the walk must reach that directory at all");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("discoverBacklogFiles still finds the LEGACY docs/ISSUES.md — unmigrated workspaces must not lose their issues", { tags: ["unit"] }, () => {
  // Both paths are kept deliberately. Swapping rather than adding would move
  // the blind spot instead of removing it.
  const root = tmp("backlog-legacy-issues-");
  try {
    const proj = path.join(root, "Old");
    mkdirSync(path.join(proj, "docs"), { recursive: true });
    writeFileSync(path.join(proj, "docs", "ISSUES.md"), "# ISSUES\n");
    const found = discoverBacklogFiles({ searchRoots: [root] });
    assert.equal(found.issuesMd.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a project carrying BOTH layouts reports two files, never one silently dropped", { tags: ["unit"] }, () => {
  const root = tmp("backlog-both-issues-");
  try {
    const proj = path.join(root, "Both");
    mkdirSync(path.join(proj, "docs"), { recursive: true });
    writeFileSync(path.join(proj, "docs", "ISSUES.md"), "# legacy\n");
    writeFileSync(path.join(proj, "ISSUES.md"), "# current\n");
    const found = discoverBacklogFiles({ searchRoots: [root] });
    assert.equal(found.issuesMd.length, 2, "mid-migration both exist; collapsing them hides one");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("backlog(): end-to-end over a synthetic tree with mixed formats reports parsed/unparsed/stub per file and a deduped ranked list", { tags: ["unit"] }, () => {
  const root = tmp("backlog-e2e-");
  try {
    const alpha = path.join(root, "Alpha");
    mkdirSync(alpha, { recursive: true });
    writeFileSync(
      path.join(alpha, "STATE.md"),
      ["## Now (in flight)", "", "### Ship the login page", "body"].join("\n"),
    );
    writeFileSync(
      path.join(alpha, "TODOS.md"),
      ["# TODOS", "- [ ] Ship the login page", "- [x] done thing"].join("\n"),
    );

    const beta = path.join(root, "Beta");
    mkdirSync(beta, { recursive: true });
    const longProse = "Deferred architectural notes in long-form prose with no recognised markers whatsoever. ".repeat(4);
    writeFileSync(path.join(beta, "TODOS.md"), longProse);

    const gamma = path.join(root, "Gamma");
    mkdirSync(gamma, { recursive: true });
    writeFileSync(path.join(gamma, "TODOS.md"), "# TODOS\n\n_None open._\n");

    const result = backlog({ searchRoots: [root] });

    assert.equal(result.totals.todoFilesRead, 3);
    assert.equal(result.totals.unparsedFiles, 1);
    assert.equal(result.totals.unparsedFileList[0].file, path.join(beta, "TODOS.md"));
    assert.equal(result.totals.stubFiles, 1);

    // "Ship the login page" appears in both STATE.md and TODOS.md -- exact
    // text match after normalization -- so it should be merged into one row.
    assert.equal(result.mergedCount, 1);
    const shipItem = result.ranked.find((i) => /ship the login page/i.test(i.text));
    assert.ok(shipItem);
    assert.equal(shipItem.sources.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("backlog(): never touches disk for writes — the input tree is byte-identical after a full run", { tags: ["unit"] }, () => {
  const root = tmp("backlog-readonly-");
  try {
    const p = path.join(root, "Solo");
    mkdirSync(p, { recursive: true });
    const original = "# TODOS\n- [ ] one thing\n";
    writeFileSync(path.join(p, "TODOS.md"), original);
    backlog({ searchRoots: [root] });
    assert.equal(readFileSync(path.join(p, "TODOS.md"), "utf8"), original);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// --- closed sections (added 2026-08-14) ------------------------------------
// `astro-platform/TODOS.md:56` is "## Archived directly (resolved / done /
// cancelled — no cherry-pick needed)" and its body says the rows under it were
// "already closed ... but stayed in TODOS.md as historical rows." Nine of them
// were reported as OPEN backlog: item-level matching missed "CANCELLED" and
// "resolved", both absent from CLOSED_MARKERS_RE until this fix.
test("items under a closed-declaring heading are closed, whatever their own text says", { tags: ["unit"] }, () => {
  const text = [
    "# TODOS",
    "## Cross-cutting",
    "- **TM-010** — Public read-only API (V2)",
    "## Archived directly (resolved / done / cancelled)",
    "- **TM-044** — Prashna feature CANCELLED 2026-06-09",
    "- **TM-087** — Hotjar DNT-compliance resolved (PR #58)",
    "## Orphan",
    "- **TM-099** — still open",
  ].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.format, "id-keyed");
  assert.equal(r.parsed, 4);
  assert.equal(r.open, 2, "only TM-010 and TM-099 are open");
  assert.deepEqual(r.items.map((i) => i.id).sort(), ["TM-010", "TM-099"]);
});

test("a closed section ends at the next same-or-shallower heading", { tags: ["unit"] }, () => {
  // Otherwise everything after the first archived section reads as closed —
  // an under-reporting backlog, which is the same defect facing the other way.
  const lines = ["# T", "## Archived", "- **A-1** — x", "### Sub of archived", "- **A-2** — y", "## Live", "- **B-1** — z"];
  const closed = closedSectionLines(lines);
  assert.ok(closed.has(3) && closed.has(5), "both archived items are inside the section");
  assert.ok(!closed.has(7), "the item under ## Live must NOT be closed");
});

test("checkbox files respect closed sections too", { tags: ["unit"] }, () => {
  const text = ["# T", "## Done in 2026-06", "- [ ] shipped thing", "## Now", "- [ ] real thing"].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.open, 1, "an unchecked box under a 'Done' heading is not open work");
});

test("the backlog COMMAND renders handovers — collecting them is not delivering them", { tags: ["unit"] }, () => {
  // The defect this pins is not a wrong value, it is an unread one. Handovers
  // were parsed from 2026-08-22 and rendered nowhere until 2026-08-25: present
  // in `--json`, absent from the command every human actually runs. A source
  // that is collected and never shown delivers what one that was never built
  // delivers (rule:enforcement-watches-itself: "grep for the callers of what you
  // just built").
  //
  // Asserting on the RENDERER's source rather than on captured stdout keeps this
  // free of the real filesystem — `backlog()` walks SEARCH_ROOTS, so a stdout
  // test would depend on the machine it runs on.
  const cli = readFileSync(new URL("../../cli.mjs", import.meta.url), "utf8");
  const body = cli.slice(cli.indexOf("async function backlogCmd"));
  const cmd = body.slice(0, body.indexOf("\nasync function ", 1));
  assert.ok(
    /result\.handovers/.test(cmd),
    "backlogCmd must read result.handovers — it collected them and printed nothing for three days",
  );
  assert.ok(/unscoped|handovers/i.test(cmd), "and must label them for a reader");
});

test("handovers reach the backlog result with per-file sections", { tags: ["unit"] }, () => {
  // The data contract the renderer above depends on. If this shape changes the
  // renderer goes quiet, which is the original failure returning by a new door.
  const root = tmp("backlog-handover-");
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(
      path.join(root, "HANDOVERS.md"),
      ["# Handovers", "", "## 2026-08-25 · a thing to hand over", "body text", ""].join("\n"),
    );
    const r = backlog({ searchRoots: [root] });
    assert.ok(r.handovers, "result must carry a handovers block");
    assert.equal(r.handovers.files.length, 1);
    assert.ok(r.handovers.files[0].sections.length >= 1, "its dated section must be found");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("a migration POINTER STUB is its own format, not 'unparsed'", { tags: ["unit"] }, () => {
  // Measured 2026-08-25: 14 of the tree's 23 TODOS.md were migration stubs, and
  // every one rendered RED as "format not recognised" — 14 of 23 files reported
  // broken while working exactly as designed.
  //
  // The cost is not cosmetic. `unparsed` is a real defect signal ("content I
  // could not read"); drowning it in 14 false positives trains the reader to
  // skip the list, which is how the genuinely unreadable file goes unnoticed.
  // After this change the red list is 3 files, and all three are real.
  const stub = [
    "# TODOS.md — moved",
    "",
    "This is a **pointer stub**, not the state. The file now lives at `propagation/state/workspace/TODOS.md`",
    "in the `Motherboard` workspace, with `.sidecar.yml` beside it.",
    "",
    "Do not edit this file. Edit the target.",
  ].join("\n");
  const r = parseTodoLikeFile(stub, "/tmp/TODOS.md");
  assert.equal(r.format, "pointer-stub");
  assert.equal(r.unparsed, null, "a stub is not an unreadable file");
  assert.equal(r.open, 0, "0 open is correct — the real file is discovered separately and counted there");
  assert.match(r.stubReason, /propagation\/state\/workspace\/TODOS\.md/, "it must name where the state went");
});

test("pointer-stub is DISTINCT from the 'none open' stub — they assert different things", { tags: ["unit"] }, () => {
  // `stub` says nothing is open HERE. `pointer-stub` says the state is
  // somewhere ELSE and is counted there. Collapsing them would lose the target.
  const none = parseTodoLikeFile("# TODOS\n\nnone open\n", "/tmp/a.md");
  const ptr = parseTodoLikeFile("# TODOS.md — moved\n\nnow lives at `x/TODOS.md`\n", "/tmp/b.md");
  assert.equal(none.format, "stub");
  assert.equal(ptr.format, "pointer-stub");
});

test("a REAL state file mentioning a move is not swallowed as a pointer stub", { tags: ["unit"] }, () => {
  // The safety margin, inherited from isPointerStubText's 40-line bound. A
  // detector that calls everything a stub hides real backlog — worse than the
  // noise it removes.
  const real = ["# TODOS", "", "This work moved from another repo last week.", ""]
    .concat(Array.from({ length: 45 }, (_, i) => `- [ ] task ${i}`))
    .join("\n");
  const r = parseTodoLikeFile(real, "/tmp/TODOS.md");
  assert.equal(r.format, "checkbox", "45 real checkbox items must survive the word 'moved'");
  assert.equal(r.open, 45);
});

test("a heading WITH bullets is a group — the bullets are the items, the label never is", { tags: ["unit"] }, () => {
  // THE REGRESSION THIS PINS, measured 2026-08-26. `parseStateLiveSections` took
  // every subheading as an item and never descended, so the canonical STATE.md
  // shape `## Pending (by priority)` -> `### P1` -> bullets reported the BUCKET
  // as work and the tasks under it were unreachable. Across 48 STATE.md files:
  // 174 items reported, 343 actually present, and 16 priority labels standing in
  // for work that was invisible. Wrong in both directions at once.
  const md = [
    "# S", "",
    "## Pending (by priority)", "",
    "### P1 — Rebuild", "",
    "- **Rebuild the app shell** — no `app/` exists",
    "- **Homepage build** against the brief",
    "",
    "### P2 — Deferred", "",
    "- **Kundli renderer port** from astro-platform",
  ].join("\n");
  const { items } = parseStateLiveSections(md, "/tmp/STATE.md");
  assert.deepEqual(
    items.map((i) => i.text),
    ["**Rebuild the app shell** — no `app/` exists", "**Homepage build** against the brief", "**Kundli renderer port** from astro-platform"],
  );
  assert.ok(!items.some((i) => /^P[0-9]/.test(i.text)), "a bucket label must never be an item");
  assert.equal(items[0].group, "P1 — Rebuild", "the bucket is carried as context, not discarded");
  assert.equal(items[2].group, "P2 — Deferred");
});

test("a heading with NO bullets is itself the item — Now sections must not regress", { tags: ["unit"] }, () => {
  // The other real shape in the tree: `## Now` uses `### Task` with a prose body
  // and no bullets. The deepest-node rule must keep treating those as items, or
  // fixing Pending would silently empty every Now section.
  const md = [
    "# S", "",
    "## Now (in flight)", "",
    "### Instrument-fronted V1 rebuild", "",
    "the platform-as-protagonist variant, prose body, no bullets",
    "",
    "### Design-process docs seeded", "",
    "more prose",
  ].join("\n");
  const { items } = parseStateLiveSections(md, "/tmp/STATE.md");
  assert.deepEqual(items.map((i) => i.text), ["Instrument-fronted V1 rebuild", "Design-process docs seeded"]);
  assert.equal(items[0].format, "state-subheading");
  assert.ok(items.every((i) => i.group === undefined), "an item that is its own heading has no group");
});

test("one file carrying BOTH shapes resolves each on its own structure", { tags: ["unit"] }, () => {
  const md = [
    "# S", "",
    "## Now (in flight)", "",
    "### Ship the login page", "",
    "prose only",
    "",
    "## Pending (by priority)", "",
    "### P1", "",
    "- do the thing",
  ].join("\n");
  const { items } = parseStateLiveSections(md, "/tmp/STATE.md");
  assert.deepEqual(items.map((i) => [i.format, i.text]), [
    ["state-subheading", "Ship the login page"],
    ["state-bullet", "do the thing"],
  ]);
});

test("a deeper sub-group owns its own bullets — they do not leak into the parent", { tags: ["unit"] }, () => {
  // The nesting bound. Without it a `####` sub-group's bullets would be absorbed
  // by the `###` above it and counted twice, or attributed to the wrong group.
  const md = [
    "# S", "",
    "## Pending", "",
    "### P1 — parent", "",
    "- parent item",
    "",
    "#### Sub-group", "",
    "- child item",
  ].join("\n");
  const { items } = parseStateLiveSections(md, "/tmp/STATE.md");
  assert.deepEqual(items.map((i) => [i.group, i.text]), [
    ["P1 — parent", "parent item"],
    ["Sub-group", "child item"],
  ]);
  assert.equal(items.length, 2, "no bullet may be counted twice");
});

test("dedupe keys on id when present — rewording an entry does not mint a new item", { tags: ["unit"] }, () => {
  // Identity must survive an edit, or nothing can be tracked over time. Until
  // 2026-08-26 dedupe keyed on normalized TEXT for every format, so the `id` the
  // parser had just extracted was thrown away.
  const a = { file: "/x/TODOS.md", line: 3, id: "TM-010", text: "Public read-only API" };
  const b = { file: "/x/TODOS.md", line: 3, id: "TM-010", text: "Public read-only API at api.astro-instrument.org" };
  const { items, mergedCount } = dedupeItems([a, b]);
  assert.equal(items.length, 1, "same id, reworded text, is ONE item");
  assert.equal(mergedCount, 1);
});

test("dedupe does NOT collide different ids that share prose", { tags: ["unit"] }, () => {
  // The opposite error from the same line: five unrelated files each carrying a
  // bare `P2` line merged into a single "item" before this fix.
  const a = { file: "/x/TODOS.md", line: 3, id: "TM-010", text: "P2" };
  const b = { file: "/y/TODOS.md", line: 9, id: "YV-004", text: "P2" };
  const { items } = dedupeItems([a, b]);
  assert.equal(items.length, 2, "different ids are different work, whatever the prose says");
});

test("the same id in two DIFFERENT files stays two items — registers number independently", { tags: ["unit"] }, () => {
  const a = { file: "/x/TODOS.md", line: 3, id: "N1", text: "one thing" };
  const b = { file: "/y/TODOS.md", line: 4, id: "N1", text: "a different thing" };
  assert.equal(dedupeItems([a, b]).items.length, 2);
});

test("id-less items still dedupe on prose — the fallback is unchanged", { tags: ["unit"] }, () => {
  const a = { file: "/x/STATE.md", line: 3, text: "Ship the login page" };
  const b = { file: "/y/TODOS.md", line: 8, text: "ship the  login page" };
  const { items, mergedCount } = dedupeItems([a, b]);
  assert.equal(items.length, 1, "normalisation still merges byte-equivalent prose");
  assert.equal(mergedCount, 1);
  assert.equal(items[0].sources.length, 2, "and both origins are kept");
});

test("backlogDefects reports NOTHING for a healthy result — open items are not defects", { tags: ["unit"] }, () => {
  // THE LOAD-BEARING TEST. There were 500 open items on 2026-08-26; that is the
  // normal state of a working tree, not a fault. If open work counted as a
  // defect the monitor would notify on every one, the channel would be muted,
  // and the one line that matters would go unread. A muted channel is worth less
  // than no channel.
  const healthy = {
    totals: { unparsedFileList: [] },
    handovers: { files: [{ file: "/x/HANDOVERS.md", error: null, sections: [{ status: "open" }, { status: "closed" }] }] },
    ranked: Array.from({ length: 500 }, (_, i) => ({ text: `item ${i}` })),
  };
  assert.deepEqual(backlogDefects(healthy), [], "500 open items and a scoped handover file is a clean result");
});

test("an unparsed register is a defect — work exists that no count can see", { tags: ["unit"] }, () => {
  const r = {
    totals: { unparsedFileList: [{ file: "/x/TODOS.md", reason: "format not recognised (804 chars…)" }] },
    handovers: { files: [] },
  };
  const d = backlogDefects(r);
  assert.equal(d.length, 1);
  assert.equal(d[0].kind, "unparsed");
  assert.equal(d[0].key, "backlog:unparsed:/x/TODOS.md", "the key must be stable so it notifies once, not every run");
});

test("unreadable is a DIFFERENT kind from unrecognised — they send you to different fixes", { tags: ["unit"] }, () => {
  const r = {
    totals: { unparsedFileList: [{ file: "/x/TODOS.md", reason: "unreadable: EACCES permission denied" }] },
    handovers: { files: [] },
  };
  assert.equal(backlogDefects(r)[0].kind, "unreadable", "an IO problem is not a format problem");
});

test("a fully-unscoped handover file is ONE defect, not one per section", { tags: ["unit"] }, () => {
  // 16 notifications for one file is the noise this function exists to prevent.
  const r = {
    totals: { unparsedFileList: [] },
    handovers: { files: [{ file: "/x/HANDOVERS.md", error: null, sections: Array.from({ length: 16 }, () => ({ status: "unknown" })) }] },
  };
  const d = backlogDefects(r);
  assert.equal(d.length, 1, "per file, never per section");
  assert.equal(d[0].kind, "handover-unscoped");
  assert.match(d[0].detail, /16 section\(s\)/);
});

test("a handover file with even ONE scoped section is not a defect", { tags: ["unit"] }, () => {
  // The defect is "nothing here can ever be closed", not "some of this is open".
  const r = {
    totals: { unparsedFileList: [] },
    handovers: { files: [{ file: "/x/H.md", error: null, sections: [{ status: "unknown" }, { status: "open" }] }] },
  };
  assert.deepEqual(backlogDefects(r), []);
});

test("an empty handover file is not a defect, and does not throw", { tags: ["unit"] }, () => {
  const r = { totals: { unparsedFileList: [] }, handovers: { files: [{ file: "/x/H.md", error: null, sections: [] }] } };
  assert.deepEqual(backlogDefects(r), [], "no sections is not the same as no scoped sections");
  assert.deepEqual(backlogDefects({}), [], "a result missing both keys must not throw");
});

// ─────────────────────────────────────────────────────────────────────────
// --affects <scope> — the scoped index
//
// The load-bearing case is BODY matching. A title-only reader reported 2
// cross-filed items for `astro-platform` where bodies find 24, because an issue
// titled "N53 · The size-cap check reads STATE.md at the pre-move path" never
// names the repo it is entirely about. A small plausible wrong number is the
// failure here, not a crash — rule:discernment-checks §6.
// ─────────────────────────────────────────────────────────────────────────

import { repoSegments, affectsMatcher, bodiesByItem, filterByAffects } from "../../lib/report/backlog.mjs";

test("affectsMatcher: inPath matches a path SEGMENT, never a substring of one", { tags: ["unit"] }, () => {
  const m = affectsMatcher("design-studio");
  assert.equal(m.inPath("/hub/design-studio/propagation/x.md"), true);
  assert.equal(m.inPath("design-studio/x.md"), true, "leading segment counts");
  // The bug this guards: `design-studio` must not swallow `design-studio-portfolio`, which is
  // a DIFFERENT repo. A hyphen is not a path separator.
  assert.equal(m.inPath("/hub/design-studio-portfolio/x.md"), false);
});

test("affectsMatcher is case-insensitive on both axes", { tags: ["unit"] }, () => {
  const m = affectsMatcher("astro-platform");
  assert.equal(m.inPath("/hub/astro-platform/TODOS.md"), true);
  assert.equal(m.inText("about ASTRO-PLATFORM's checker"), true);
});

test("bodiesByItem reconstructs a body from its own line to the next item's", { tags: ["unit"] }, () => {
  const file = "/tmp/fake/ISSUES.md";
  const text = [
    "# Issues",          // 1
    "",                  // 2
    "### N1 · first",    // 3
    "mentions Alpha",    // 4
    "",                  // 5
    "### N2 · second",   // 6
    "mentions Beta",     // 7
  ].join("\n");
  const ranked = [
    { file, line: 3, text: "N1 · first" },
    { file, line: 6, text: "N2 · second" },
  ];
  const bodies = bodiesByItem(ranked, () => text);
  assert.match(bodies.get(ranked[0]), /mentions Alpha/);
  assert.doesNotMatch(bodies.get(ranked[0]), /mentions Beta/, "an item's body must stop at the next item");
  assert.match(bodies.get(ranked[1]), /mentions Beta/);
});

test("bodiesByItem: an UNREADABLE file yields NO entry, so 'never looked' differs from 'no match'", { tags: ["unit"] }, () => {
  const ranked = [{ file: "/tmp/gone/ISSUES.md", line: 1, text: "x" }];
  const bodies = bodiesByItem(ranked, () => { throw new Error("ENOENT"); });
  assert.equal(bodies.has(ranked[0]), false, "must be absent, NOT an empty string");
});

test("filterByAffects finds an item whose BODY names the scope but whose TITLE does not", { tags: ["unit"] }, () => {
  const file = "/hub/propagate/ISSUES.md";
  const text = [
    "# Issues",
    "",
    "### N53 · The size-cap check reads STATE.md at the pre-move path",
    "`astro-platform/scripts/hygiene/lib/size-caps.sh` still measures proj_files",
    "",
    "### N60 · Something unrelated",
    "nothing to see",
  ].join("\n");
  const ranked = [
    { file, line: 3, text: "N53 · The size-cap check reads STATE.md at the pre-move path" },
    { file, line: 6, text: "N60 · Something unrelated" },
  ];
  const result = { ranked, handovers: { files: [] } };
  const stats = filterByAffects(result, "astro-platform", () => text);

  assert.equal(stats.filedElsewhere, 1, "N53 must be found via its BODY — its title never names the repo");
  assert.equal(stats.filedHere, 0);
  assert.equal(stats.bodylessItems, 0);
  assert.match(result.ranked[0].text, /N53/, "elsewhere-filed items rank FIRST");
});

test("filterByAffects splits filed-here from filed-elsewhere, and elsewhere leads", { tags: ["unit"] }, () => {
  const own = { file: "/hub/astro-platform/TODOS.md", line: 1, text: "my own item" };
  const foreign = { file: "/hub/propagate/ISSUES.md", line: 1, text: "about astro-platform" };
  const result = { ranked: [own, foreign], handovers: { files: [] } };
  const stats = filterByAffects(result, "astro-platform", (f) => f.includes("propagate") ? "about astro-platform" : "my own item");

  assert.equal(stats.filedHere, 1);
  assert.equal(stats.filedElsewhere, 1);
  assert.equal(result.ranked[0], foreign, "the item you cannot otherwise see must come first");
});

test("filterByAffects on a scope nothing mentions returns 0 elsewhere — and says how much it checked", { tags: ["unit"] }, () => {
  const ranked = [{ file: "/hub/propagate/ISSUES.md", line: 1, text: "unrelated" }];
  const result = { ranked, handovers: { files: [] } };
  const stats = filterByAffects(result, "Nobody", () => "unrelated");
  assert.equal(stats.filedElsewhere, 0);
  assert.equal(stats.rankedBefore, 1, "the denominator must survive, so 0 is attributable");
});

test("repoSegments excludes .md filenames so a scope can never be a file", { tags: ["unit"] }, () => {
  const segs = repoSegments({
    stateFiles: [{ file: "/hub/design-studio/propagation/state/x/STATE.md" }],
    todoFiles: [], issueFiles: [], handovers: { files: [] },
  });
  assert.equal(segs.has("design-studio"), true);
  assert.equal(segs.has("STATE.md"), false);
});

// ─────────────────────────────────────────────────────────────────────────
// --brief — the planning-shaped grouping
//
// The property that matters is NOT the size reduction. It is that shortening
// never LOSES an item: full output is 120 KB and could not be put in front of a
// planner, but a digest that quietly drops rows is worse than no digest.
// ─────────────────────────────────────────────────────────────────────────

import { groupForBrief, BRIEF_TRUNC } from "../../lib/report/backlog.mjs";

const mkItems = (n, prefix = "A") =>
  Array.from({ length: n }, (_, i) => ({ file: `${prefix}/f${i}.md`, line: i + 1, text: `item ${i}`, priority: null }));

test("groupForBrief lists EVERY item — grouping and truncation shorten text, never drop rows", { tags: ["unit"] }, () => {
  // HALF THE ITEMS MUST BE OVER-LONG. The first version of this test used 250
  // short items, so nothing was truncated and it could not have caught a
  // drop-on-truncate at all — it passed under a mutation that silently deleted
  // every over-long row. A count assertion that never exercises the truncation
  // path is a check that cannot fail (rule:discernment-checks §1).
  const short = mkItems(125, "W");
  const long = Array.from({ length: 125 }, (_, i) => ({
    file: `W/long${i}.md`, line: i, text: "x".repeat(BRIEF_TRUNC + 40), priority: null,
  }));
  const items = [...short, ...long];

  const g = groupForBrief(items);
  assert.equal(g.listed, 250, "listed must equal the input length, always");
  assert.equal([...g.groups.values()].reduce((n, a) => n + a.length, 0), 250,
    "and the groups must contain every one of them");
  assert.equal(g.truncated, 125, "exactly the over-long half was shortened — not dropped");
});

test("an over-long item is TRUNCATED and COUNTED, never silently shortened", { tags: ["unit"] }, () => {
  const g = groupForBrief([{ file: "W/a.md", text: "x".repeat(BRIEF_TRUNC + 50), priority: null }]);
  const only = [...g.groups.values()][0][0];
  assert.equal(only.briefText.length, BRIEF_TRUNC, "shortened to the stated width");
  assert.ok(only.briefText.endsWith("…"), "and marked, so a reader knows text is missing");
  assert.equal(g.truncated, 1, "the COUNT is what makes the elision honest — rule:discernment-checks §2");
});

test("an item shorter than the limit is untouched and not counted as truncated", { tags: ["unit"] }, () => {
  const g = groupForBrief([{ file: "W/a.md", text: "short", priority: null }]);
  assert.equal([...g.groups.values()][0][0].briefText, "short");
  assert.equal(g.truncated, 0, "or the truncation count would overstate what was lost");
});

test("wrapped entries collapse to ONE line — several registers wrap across lines", { tags: ["unit"] }, () => {
  // Without this a "90 char" line renders as four, and the digest is not brief.
  const g = groupForBrief([{ file: "W/a.md", text: "one\n  two\n\tthree", priority: null }]);
  assert.equal([...g.groups.values()][0][0].briefText, "one two three");
});

test("the priority gap is reported, because a filtered view hides it", { tags: ["unit"] }, () => {
  // "P0+P1 = 16" reads as "there are 16 important things" when 481 items are
  // simply unclassified. The denominator is the honest part.
  const items = [
    { file: "W/a.md", text: "a", priority: 0 },
    { file: "W/b.md", text: "b", priority: 1 },
    ...mkItems(20, "W"),
  ];
  const g = groupForBrief(items);
  assert.equal(g.byPriority.P0, 1);
  assert.equal(g.byPriority.P1, 1);
  assert.equal(g.byPriority.none, 20, "the unclassified count must be visible, not inferred");
  assert.equal(g.listed, 22);
});

test("groups are ordered biggest-first — a planner reads a digest from the top", { tags: ["unit"] }, () => {
  const g = groupForBrief([...mkItems(3, "small"), ...mkItems(9, "big")]);
  assert.deepEqual([...g.groups.keys()], ["big", "small"]);
});

test("workspaceOf is injectable, so hub-root files do not become a group named after a file", { tags: ["unit"] }, () => {
  const g = groupForBrief([{ file: "HANDOVERS.md", text: "x", priority: null }], {
    workspaceOf: (f) => (f.endsWith(".md") && !f.includes("/") ? "(hub root)" : f.split("/")[0]),
  });
  assert.deepEqual([...g.groups.keys()], ["(hub root)"]);
});

test("an empty ranked list yields an empty digest, not a crash", { tags: ["unit"] }, () => {
  const g = groupForBrief([]);
  assert.equal(g.listed, 0);
  assert.equal(g.groups.size, 0);
  assert.equal(g.truncated, 0);
});

// ─────────────────────────────────────────────────────────────────────────
// N56 — a pointer stub reaching the state-live-sections reader
// ─────────────────────────────────────────────────────────────────────────

test("N56: backlog() classifies a STATE.md pointer stub as pointer-stub, never `0 open`", { tags: ["unit"] }, () => {
  // The defect: `isPointerStubText()` existed, was correct about every one of
  // them, and was consulted by the checkbox/id-keyed paths only. The
  // state-live-sections reader was added later and never made the call, so 23
  // signposts reported `state-live-sections, 0 open` — indistinguishable from a
  // project that genuinely has no open work, and `0 open` is the reading that
  // makes work disappear (rule:discernment-checks §2 and §6).
  //
  // Both files are created so the assertion is about DISCRIMINATION, not about
  // a reader that calls everything a stub — the failure mode that would hide
  // real backlog and be worse than the bug.
  const root = tmp("n56-");
  try {
    mkdirSync(path.join(root, "ws"), { recursive: true });
    mkdirSync(path.join(root, "ws", "propagation", "state", "workspace"), { recursive: true });

    writeFileSync(
      path.join(root, "ws", "STATE.md"),
      [
        "# STATE.md — moved",
        "",
        "This is a **pointer stub**, not the state. The file now lives at",
        "`propagation/state/workspace/STATE.md`, with `.sidecar.yml` beside it.",
        "",
        "Do not edit this file. Edit the target.",
      ].join("\n"),
    );
    writeFileSync(
      path.join(root, "ws", "propagation", "state", "workspace", "STATE.md"),
      ["# ws — State", "", "## Now", "", "- a real open item", "- a second real open item", ""].join("\n"),
    );

    const r = backlog({ searchRoots: [root] });
    const byName = (suffix) => r.stateFiles.find((f) => f.file.endsWith(suffix));

    const stub = byName(path.join("ws", "STATE.md"));
    assert.ok(stub, "the stub must still be REPORTED — suppressing it is a different bug");
    assert.equal(stub.format, "pointer-stub", "must not read as state-live-sections");
    assert.equal(stub.items.length, 0);
    assert.match(stub.detail, /propagation\/state\/workspace\/STATE\.md/, "it must name where the state went");

    const real = byName(path.join("state", "workspace", "STATE.md"));
    assert.ok(real, "the real file must be discovered");
    assert.equal(real.format, "state-live-sections");
    assert.equal(real.items.length, 2, "a real STATE.md beside a stub must still yield its items");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pointerStubTarget reads all five phrasings the tree actually uses", { tags: ["unit"] }, () => {
  // Measured 2026-08-28: 57 real pointer stubs (classified by isPointerStubText,
  // NOT by grepping for the words "pointer stub" — that over-counts real files
  // that merely mention stubs, and is how this was first mis-measured). The
  // single `now lives at \`path\`` pattern found 47 and missed 10, every one of
  // which named its target in different words. "(target not named)" was printed
  // about files whose third line IS the path — the N56 shape one level down.
  //
  // Each case below is copied from a live stub, named in the comment. A pattern
  // nobody can point at a real file is a pattern that will drift.
  const cases = [
    ["Motherboard/STATE.md (blockquoted table row)",
      "> | target | `propagation/state/workspace/STATE.md` |\n",
      "propagation/state/workspace/STATE.md"],
    ["the hub's STATE.md (markdown link)",
      "**This file now lives at [`propagation/state/workspace/STATE.md`](propagation/state/workspace/STATE.md).**",
      "propagation/state/workspace/STATE.md"],
    ["the-consultancy/STATE.md (no 'now', newline before the path)",
      "This is a **pointer stub**, not the state. The file lives at\n`propagation/state/workspace/STATE.md`, with `.sidecar.yml` beside it.",
      "propagation/state/workspace/STATE.md"],
    ["the-consultancy/WorkTracker/STATE.md ('is at', not 'lives at')",
      "This is a **pointer stub**, not the content. The file is at\n`propagation/state/WorkTracker/STATE.md` in the `the-consultancy` workspace.",
      "propagation/state/WorkTracker/STATE.md"],
    ["astro-platform/TODOS.md (bold-wrapped, sibling target)",
      "This file moved to **`STATE.md`** on 2026-06-08 as part of the convention.",
      "STATE.md"],
  ];
  for (const [name, text, expected] of cases) {
    const r = parseTodoLikeFile("# TODOS.md — moved\n\n" + text + "\n\nDo not edit this file.\n", "/tmp/TODOS.md");
    assert.equal(r.format, "pointer-stub", `${name}: must classify as a pointer stub`);
    assert.equal(r.stubReason, `pointer stub — state lives at ${expected}`, `${name}: wrong target`);
  }
});

test("pointerStubTarget returns null rather than naming something that is not a path", { tags: ["unit"] }, () => {
  // Naming the WRONG target is worse than naming none, because a reader follows
  // it. The `.md` guard is what stops a loose pattern like `is at` from
  // capturing prose. Absence here is honest; a confident wrong path is not.
  const r = parseTodoLikeFile(
    "# TODOS.md — moved\n\nThis is a **pointer stub**. The risk is at `HEAD` on the release branch.\n\nDo not edit.\n",
    "/tmp/TODOS.md",
  );
  assert.equal(r.format, "pointer-stub");
  assert.equal(r.stubReason, "pointer stub — state lives elsewhere (target not named)");
});

test("an explicit `| target |` row beats prose in the same stub", { tags: ["unit"] }, () => {
  // A file carrying both must not let the prose win: the table row is a
  // declaration, the sentence is description.
  const r = parseTodoLikeFile(
    "# TODOS.md — moved\n\nThis is a **pointer stub**. It moved to `docs/OLD.md` once.\n\n| target | `propagation/state/workspace/TODOS.md` |\n",
    "/tmp/TODOS.md",
  );
  assert.equal(r.stubReason, "pointer stub — state lives at propagation/state/workspace/TODOS.md");
});

test("a `## Finished` heading closes its section — the word two TODOS headers already promise", { tags: ["unit"] }, () => {
  // Found 2026-09-24. Both propagate's and design-studio's TODOS.md headers tell the
  // reader "Finished entries move to a `## Finished` heading at the bottom, which
  // the reader treats as a closed section wholesale." CLOSED_SECTION_RE matched
  // archiv|resolved|done|cancelled|closed|complete|shipped|superseded|landed —
  // and NOT "finished". So the documented convention was not implemented, and
  // moving an entry there left it counted as open.
  //
  // N51's family: PROSE ABOUT THE FORMAT IS NOT THE FORMAT. It surfaced only
  // because propagate's file became the first to actually use the section.
  const lines = [
    "# TODOS",
    "",
    "### PR-009 · still open",
    "",
    "## Finished",
    "",
    "### PR-001 · answered and shipped",
  ];
  const closed = closedSectionLines(lines);
  assert.ok(!closed.has(3), "an entry above the heading stays open");
  assert.ok(closed.has(7), "an entry under `## Finished` must read as closed");
});

// ─────────────────────────────────────────────────────────────────────────
// The reader's THIRD state — `proposed` (plan "i-saw-it-what-starry-sparkle",
// Part 1 / R1, approved 2026-09-25 as D3 "Third state as planned", against the
// scoped-C recommendation). An entry staged under an unreviewed heading —
// the register inserter's staging area, a separate lane — is `proposed`:
// excluded from BOTH `open` and `closed`. rule:discernment-checks §2: three
// different facts, never conflated. The corpus-wide regression proof for
// files that do NOT carry this heading (R4, CRITICAL) lives in its own file:
// tests/unit/backlog-proposed-corpus.test.mjs.
// ─────────────────────────────────────────────────────────────────────────

test("proposedSectionLines mirrors closedSectionLines: a heading matching PROPOSED_SECTION_RE marks its body, including a nested heading, and ends at the next same-or-shallower heading", { tags: ["unit"] }, () => {
  const lines = [
    "# T",
    "## From Reminders (unreviewed)",
    "- item under proposed",
    "### Sub of proposed",
    "- another item under proposed",
    "## Live",
    "- **B-1** — not proposed",
  ];
  const proposed = proposedSectionLines(lines);
  assert.ok(
    proposed.has(3) && proposed.has(4) && proposed.has(5),
    "everything under the unreviewed heading, including a nested heading (the closedSectionLines " +
      "2026-09-24 branch this mirrors), is proposed",
  );
  assert.ok(!proposed.has(7), "an item under ## Live must NOT be proposed");
});

test("checkbox items under a proposed heading are proposed, not open and not closed -- even when checked", { tags: ["unit"] }, () => {
  const text = [
    "# TODOS",
    "## From Reminders (unreviewed)",
    "- [ ] staged from a reminder",
    "- [x] also staged, checked -- still not reviewed",
    "## Now",
    "- [ ] real open work",
  ].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.format, "checkbox");
  assert.equal(r.parsed, 3);
  assert.equal(r.proposed, 2, "both staged lines count as proposed, whatever their checkbox mark");
  assert.equal(r.open, 1, "only the item under ## Now is open");
  assert.equal(r.closed, 0, "a CHECKED box under a proposed heading is NOT closed -- proposed excludes closed too, not just open");
  assert.deepEqual(r.items.map((i) => i.text), ["real open work"], "proposed items never appear in the open items list");
});

test("id-keyed items under a proposed heading are proposed, not open and not closed -- even with a closed-marker word in their own text", { tags: ["unit"] }, () => {
  // The precedence this pins: an entry text containing "done" would normally
  // trip CLOSED_MARKERS_RE. Under a proposed heading it must not -- the heading
  // is stronger than the item's own wording, same as closedSectionLines already
  // overrides item-level text (N51's family).
  const text = [
    "# TODOS",
    "## From Reminders (unreviewed)",
    "### RM-001 · Add purnima dates (done in draft, not reviewed)",
    "## Now",
    "### PR-009 · still open",
  ].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.format, "id-keyed");
  assert.equal(r.parsed, 2);
  assert.equal(r.proposed, 1, "RM-001 is proposed despite the word 'done' in its own heading text");
  assert.equal(r.open, 1);
  assert.equal(r.closed, 0);
  assert.deepEqual(r.items.map((i) => i.id), ["PR-009"]);
});

test("proposed, open and closed partition every parsed item -- they sum to parsed and never overlap", { tags: ["unit"] }, () => {
  const text = [
    "# TODOS",
    "## From Reminders (unreviewed)",
    "- [ ] staged one",
    "- [ ] staged two",
    "## Done",
    "- [ ] shipped thing",
    "## Now",
    "- [ ] real thing",
  ].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.parsed, 4);
  assert.equal(r.proposed, 2);
  assert.equal(r.closed, 1);
  assert.equal(r.open, 1);
  assert.equal(r.proposed + r.open + r.closed, r.parsed, "the three states must partition every item");
});

test("a file with no proposed heading reports proposed: 0 -- the additive field never changes existing open/closed behaviour", { tags: ["unit"] }, () => {
  const text = ["# TODOS", "- [ ] open one", "- [x] done one"].join("\n");
  const r = parseTodoLikeFile(text, "/fake/TODOS.md");
  assert.equal(r.proposed, 0);
  assert.equal(r.open, 1);
  assert.equal(r.closed, 1);
});

test("pointer-stub and stub carry proposed: 0; unrecognised carries proposed: null -- G2, no claim is not a zero claim", { tags: ["unit"] }, () => {
  const ptr = parseTodoLikeFile("# TODOS.md — moved\n\nnow lives at `x/TODOS.md`\n", "/tmp/b.md");
  assert.equal(ptr.format, "pointer-stub");
  assert.equal(ptr.proposed, 0);

  const stub = parseTodoLikeFile("# TODOS\n\nnone open\n", "/tmp/a.md");
  assert.equal(stub.format, "stub");
  assert.equal(stub.proposed, 0);

  const unrecognised = parseTodoLikeFile("x".repeat(500), "/tmp/c.md");
  assert.equal(unrecognised.format, "unrecognised");
  assert.equal(
    unrecognised.proposed,
    null,
    "an unrecognised file makes no claim about proposed/open/closed -- 0 would read as a claim",
  );
});
