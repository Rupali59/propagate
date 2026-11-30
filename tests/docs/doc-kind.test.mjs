/**
 * Doc kind and supersession.
 *
 * Kind sets the staleness rule — a `plan` going quiet is correct, a `page-spec` going
 * quiet is a defect — so getting kind wrong makes every downstream check wrong.
 *
 * The precedence test is the load-bearing one. Inference must be a DEFAULT and never an
 * override: a doc that declares `kind:` has been classified by a human, and a path
 * heuristic must not out-vote them. A first classifier in this tree put Motherboard's
 * `docs/sdk/*.md` — its most valuable backend specs — into "unclassified" purely because
 * they matched no naming convention. Declaration is the escape hatch from exactly that.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  kindOf,
  parseSupersedes,
  proseOnlySupersession,
  buildSupersessionIndex,
  brokenPathCitations,
  frontmatter,
  KINDS,
} from "../../lib/report/doc-kind.mjs";

async function tree() {
  const root = await mkdtemp(path.join(tmpdir(), "dockind-"));
  await mkdir(path.join(root, "docs", "plans"), { recursive: true });
  await mkdir(path.join(root, "docs", "content", "legal"), { recursive: true });
  await mkdir(path.join(root, "docs", "sdk"), { recursive: true });
  const w = (rel, body) => writeFile(path.join(root, rel), body, "utf8");
  await w("docs/DECISIONS.md", "# Decisions\n");
  await w("docs/README.md", "# Router\n");
  await w("docs/plans/2026-06-20-a-thing.md", "# Plan\n");
  await w("docs/content/legal/PRIVACY-CONTENT.md", "# Privacy spec\n");
  await w("docs/sdk/auth-model.md", "# Auth model\n");
  await w("docs/V1-SURFACE.md", "# Locked surface\n"); // residue: no convention matches
  return root;
}

test("tier 1 — filename conventions resolve, and say they came from the filename", { tags: ["config"] }, async () => {
  const root = await tree();
  assert.deepEqual(kindOf(path.join(root, "docs/DECISIONS.md")), {
    kind: "decision-log", source: "filename", supersedes: [],
  });
  assert.equal(kindOf(path.join(root, "docs/plans/2026-06-20-a-thing.md")).kind, "plan");
  assert.equal(kindOf(path.join(root, "docs/README.md")).kind, "router");
});

test("tier 2 — directory conventions resolve", { tags: ["config"] }, async () => {
  const root = await tree();
  assert.equal(kindOf(path.join(root, "docs/content/legal/PRIVACY-CONTENT.md")).kind, "page-spec");
  assert.equal(kindOf(path.join(root, "docs/sdk/auth-model.md")).kind, "functionality-spec");
  assert.equal(kindOf(path.join(root, "docs/sdk/auth-model.md")).source, "directory");
});

test("the residue reports `undeclared` — a value, never a silence", { tags: ["config"] }, async () => {
  const root = await tree();
  const r = kindOf(path.join(root, "docs/V1-SURFACE.md"));
  assert.equal(r.kind, null);
  assert.equal(r.source, "undeclared", "must name WHY it has no kind, not just return null");
});

test("PRECEDENCE — frontmatter beats inference, and must never reverse", { tags: ["config"] }, async () => {
  const root = await tree();
  // A file in docs/plans/ with a date: inference says `plan`. The author says otherwise.
  const p = path.join(root, "docs/plans/2026-06-20-a-thing.md");
  await writeFile(p, "---\nkind: functionality-spec\n---\n\n# Actually a spec\n", "utf8");
  const r = kindOf(p);
  assert.equal(r.kind, "functionality-spec", "declaration must out-vote the path heuristic");
  assert.equal(r.source, "frontmatter");
});

test("supersedes parses a list or a scalar, with anchors preserved", { tags: ["config"] }, () => {
  assert.deepEqual(parseSupersedes("[../a.md, ../b.md#2026-06-21]"), ["../a.md", "../b.md#2026-06-21"]);
  assert.deepEqual(parseSupersedes("../solo.md"), ["../solo.md"]);
  assert.deepEqual(parseSupersedes(undefined), []);
  assert.deepEqual(parseSupersedes(""), []);
});

test("prose-only supersession is flagged — this is the 75-instance case", { tags: ["config"] }, async () => {
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-20-a-thing.md");
  await writeFile(p, "# Plan\n\nSupersedes the 2026-06-14 astro-platform lock in `../DECISIONS.md`.\n", "utf8");
  const hit = proseOnlySupersession(p);
  assert.ok(hit, "a prose supersession claim with no declaration must be flagged");
  assert.equal(hit.hits.length, 1);
  assert.match(hit.hits[0].text, /Supersedes the 2026-06-14/);
});

test("a TABLE ROW recording third-party supersession is not a claim by this doc", { tags: ["config"] }, async () => {
  // `docs/SYSTEMS.md` is a registry with a `superseded_by:` column. Each row is a
  // fact about the component it names, not a claim that SYSTEMS.md overrules
  // anything — and "fixing" it by declaring `supersedes:` would assert that it
  // overrules `reconcile`. Same reasoning as the fence filter: a line-wise scan
  // cannot tell whose voice a line is in.
  const root = await tree();
  const p = path.join(root, "docs/SYSTEMS.md");
  await writeFile(
    p,
    [
      "# Systems",
      "",
      "| component | status | note |",
      "|---|---|---|",
      "| `watcher` | retired | superseded_by: `reconcile`, see `../DECISIONS.md` |",
    ].join("\n"),
    "utf8",
  );
  assert.equal(proseOnlySupersession(p), null, "registry rows are data, not undeclared supersessions");
});

test("a prose claim is STILL flagged when the same file also has tables", { tags: ["config"] }, async () => {
  // The negative control. Without it the table filter could be "flag nothing", and
  // the ratchet would quietly stop measuring the thing it names.
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-21-mixed.md");
  await writeFile(
    p,
    [
      "# Plan",
      "",
      "| component | status |",
      "|---|---|",
      "| `x` | retired, superseded_by: `../OTHER.md` |",
      "",
      "This plan supersedes the 2026-06-14 lock in `../DECISIONS.md`.",
    ].join("\n"),
    "utf8",
  );
  const hit = proseOnlySupersession(p);
  assert.ok(hit, "a real prose claim must survive the table filter");
  assert.equal(hit.hits.length, 1, "and ONLY the prose line — the table row must not be counted");
  assert.match(hit.hits[0].text, /This plan supersedes/);
});

test("an indented table row is still a table row", { tags: ["config"] }, async () => {
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-22-indented.md");
  await writeFile(p, "# Plan\n\n  | a | superseded_by: `../X.md` |\n", "utf8");
  assert.equal(proseOnlySupersession(p), null);
});

test("declaring it silences the prose check — a check that cannot go quiet measures nothing", { tags: ["config"] }, async () => {
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-20-a-thing.md");
  await writeFile(p, "---\nsupersedes: [../DECISIONS.md#2026-06-14]\n---\n\nSupersedes the lock.\n", "utf8");
  assert.equal(proseOnlySupersession(p), null);
});

test("supersession inverts — the superseded doc is never edited", { tags: ["config"] }, async () => {
  const root = await tree();
  const spec = path.join(root, "docs/content/legal/PRIVACY-CONTENT.md");
  await writeFile(spec, "---\nkind: page-spec\nsupersedes: [../../DECISIONS.md#2026-06-21]\n---\n\n# Privacy\n", "utf8");

  const idx = buildSupersessionIndex([spec]);
  const decisions = path.resolve(root, "docs/DECISIONS.md");
  assert.ok(idx.has(decisions), "the decision log must be discoverable as overruled");
  assert.equal(idx.get(decisions)[0].anchor, "2026-06-21", "the anchor identifies WHICH entry");
  assert.match(idx.get(decisions)[0].by, /PRIVACY-CONTENT\.md$/);
});

test("frontmatter absent is not an error, and every KIND documents its lifecycle", { tags: ["config"] }, () => {
  assert.equal(frontmatter("# no frontmatter\n"), null);
  for (const [k, why] of Object.entries(KINDS)) {
    assert.ok(why.what.length > 10, `${k} must state the lifecycle it implies, not just exist`);
  }
});

// Guideline completeness — D3 of docs/plans/i-saw-it-what-starry-sparkle.md §1.
// Every kind is a RECORD now, not a string, and every record must carry all five
// fields non-empty. A kind missing one is half-registered: it classifies docs but
// tells nobody what should create, maintain, link or never restate.
const MAINTAIN_RULES = ["age", "declared-state", "append-only", "completeness", "reference-integrity", "none"];

test("every KIND record carries all five guideline fields, non-empty", { tags: ["config"] }, () => {
  for (const [k, rec] of Object.entries(KINDS)) {
    assert.equal(typeof rec, "object", `${k} must be a record, not a string`);
    for (const field of ["what", "create", "link", "never"]) {
      assert.equal(typeof rec[field], "string", `${k}.${field} must be a string`);
      assert.ok(rec[field].length > 0, `${k}.${field} must be non-empty`);
    }
    assert.equal(typeof rec.maintain, "object", `${k}.maintain must be an object`);
    assert.ok(rec.maintain.why.length > 0, `${k}.maintain.why must be non-empty`);
    assert.ok(
      MAINTAIN_RULES.includes(rec.maintain.rule),
      `${k}.maintain.rule "${rec.maintain.rule}" must be one of ${MAINTAIN_RULES.join(", ")}`,
    );
  }
});

// propagate#242 — design docs are inferred by name and by a /designs/ directory, and a
// declared kind still wins. Literal fixtures on purpose: no shared builder.
test("DESIGN.md and a /designs/ directory infer kind design; frontmatter still wins", { tags: ["config"] }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dockind-design-"));
  await mkdir(path.join(root, "docs", "designs"), { recursive: true });
  const byName = path.join(root, "DESIGN.md");
  const byDir = path.join(root, "docs", "designs", "UI-COMPONENTS.md");
  const declared = path.join(root, "docs", "designs", "BRAND.md");
  await writeFile(byName, "# Design\n");
  await writeFile(byDir, "# UI components\n");
  await writeFile(declared, "---\nkind: plan\n---\n# Brand\n");
  assert.deepEqual(
    { kind: kindOf(byName).kind, source: kindOf(byName).source },
    { kind: "design", source: "filename" },
  );
  assert.deepEqual(
    { kind: kindOf(byDir).kind, source: kindOf(byDir).source },
    { kind: "design", source: "directory" },
  );
  assert.deepEqual(
    { kind: kindOf(declared).kind, source: kindOf(declared).source },
    { kind: "plan", source: "frontmatter" },
    "a human's declared kind is never out-voted by the /designs/ heuristic",
  );
  assert.equal(KINDS.design.maintain.rule, "reference-integrity");
});

test("broken-path citations: narrow by design, because the naive rule was 12x noise", { tags: ["config"] }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dockind-paths-"));
  await mkdir(path.join(root, "lib"), { recursive: true });
  await writeFile(path.join(root, "lib", "real.ts"), "export const x = 1;\n", "utf8");
  const doc = path.join(root, "GUIDE.md");
  await writeFile(
    doc,
    [
      "Cites a real file: `lib/real.ts`",
      "Cites a dead file: `lib/gone.ts`",
      "Cites a dead dir:  `lib/nowhere/`",
      // Each of the following defeated the first version of this check, which reported
      // 603 findings across 6 projects. None is a path.
      "A git branch:      `feat/hero-v4-rebuild`",
      "A git tag:         `archive/main-2026-05-22`",
      "A CIDR block:      `0.0.0.0/0`",
      "A module import:   `next/image`",
    ].join("\n"),
    "utf8",
  );

  const broken = brokenPathCitations(doc, [root]);
  assert.deepEqual(
    broken.sort(),
    ["lib/gone.ts", "lib/nowhere/"],
    "must catch the two dead paths and NONE of the branch/tag/CIDR/module lookalikes",
  );
});

test("a path resolving against the workspace root is not broken", { tags: ["config"] }, async () => {
  // `docs/constitution/ASTRO-PLATFORM.md` is correct from the WORKSPACE root and absent from the
  // project root. Resolving against only one of them called 9 such citations broken.
  const ws = await mkdtemp(path.join(tmpdir(), "dockind-ws-"));
  const proj = path.join(ws, "project");
  await mkdir(path.join(ws, "docs"), { recursive: true });
  await mkdir(proj, { recursive: true });
  await writeFile(path.join(ws, "docs", "ASTRO-PLATFORM.md"), "# constitution\n", "utf8");
  const doc = path.join(proj, "CLAUDE.md");
  await writeFile(doc, "See `docs/ASTRO-PLATFORM.md`\n", "utf8");

  assert.deepEqual(brokenPathCitations(doc, [proj, ws]), [], "workspace-root resolution must count");
  assert.deepEqual(brokenPathCitations(doc, [proj]), ["docs/ASTRO-PLATFORM.md"], "and without it, it reads as broken");
});

test("an unreadable doc returns null — not an empty array that reads as clean", { tags: ["config"] }, () => {
  assert.equal(brokenPathCitations(path.join(tmpdir(), "definitely-absent-xyz.md"), ["/"]), null);
});

test("table cells are OPT-IN — the default must not see them", { tags: ["config"] }, async () => {
  // Measured 2026-08-15 at identical scope: admitting whole-cell table paths catches the
  // motivating case (sanskrit-texts' 11 dead Hora/ rows) for +314 tree-wide, 2008 -> 2322.
  // An earlier note said "~50 -> 2325" — that compared a 6-project subset against the
  // whole tree. Off by default because the 2008 baseline is itself unverified and
  // dominated by content vaults. This test fails if either half of the trade is changed.
  const root = await mkdtemp(path.join(tmpdir(), "dockind-tables-"));
  const doc = path.join(root, "CLAUDE.md");
  await writeFile(
    doc,
    [
      "| text_id | Directory |",
      "|---------|-----------|",
      "| `bphs`  | Hora/Gone/ |",
      "| route   | /astrology/ |", // a URL route, never a repo path
      "| prose   | some words here |",
    ].join("\n"),
    "utf8",
  );
  assert.deepEqual(brokenPathCitations(doc, [root]), [], "default: table cells invisible");
  assert.deepEqual(
    brokenPathCitations(doc, [root], undefined, { tables: true }),
    ["Hora/Gone/"],
    "opt-in: the dead path, and NOT the URL route or the prose cell",
  );
});

test("proseOnlySupersession ignores the archival FILENAME, but still catches a prose claim", { tags: ["config"] }, async () => {
  // `docs/conventions/STATE_MANAGEMENT.md` mandates the archival name
  // `<name>-superseded-<date>.md`. Before the stripPaths() fix, following that
  // convention — and every doc that correctly linked to an archived file — counted
  // as claiming supersession in prose. Measured 2026-08-18: archiving 14 plans and
  // updating their cross-links pushed docs.supersession_prose_only 107 -> 108,
  // entirely from filenames. The workspace convention and the ratchet were on a
  // collision course, and the tempting fixes were both wrong: raise the baseline
  // (the metric forbids it) or mangle correct links to dodge a regex.
  const dir = await mkdtemp(path.join(tmpdir(), "dockind-"));

  const cases = [
    ["inline-code path", "See `docs/archive/thing-superseded-2026-06-21.md` for the audit.", false],
    ["markdown link", "See [the audit](docs/archive/x-superseded-2026-06-21.md).", false],
    ["bare path", "Moved to docs/archive/x-superseded-2026-06-21.md today.", false],
    ["bare filename", "Renamed to x-superseded-2026-06-21.md today.", false],
    ["prose claim naming a target", "This supersedes `../DECISIONS.md#2026-06-14`.", true],
    ["prose claim, capitalised, naming a target", "Supersedes `../old-posture.md`.", true],
    // Narrowed 2026-09-10: a claim naming NO target cannot gain a `supersedes:`
    // key, so counting it made the ratchet unactionable and grew it with
    // authorship. 77 of 111 flagged docs were this shape.
    ["prose claim naming NO target", "Supersedes the earlier posture.", false],
    ["convention line, not a claim", "Append-only; supersede by appending.", false],
    ["domain vocabulary, not a document", "stuck-claim supersession and superseded-owner silence.", false],
    // The one that matters most: a real claim on the SAME line as a filename must
    // still fire. Stripping paths must not become a blanket amnesty.
    ["claim beside a path", "This supersedes `docs/archive/x-superseded-2026-06-21.md`.", true],
  ];

  for (const [label, line, shouldFire] of cases) {
    const f = path.join(dir, `${label.replace(/\W+/g, "-")}.md`);
    await writeFile(f, `# probe\n\n${line}\n`);
    const got = proseOnlySupersession(f) !== null;
    assert.equal(got, shouldFire, `${label}: expected fires=${shouldFire}, got ${got} — line: ${line}`);
  }
});

/**
 * Fenced code blocks are samples, not claims.
 *
 * The detector greps `/supersede/i` per line, and `stripPaths()` removes inline code,
 * link targets and path-like tokens — but nothing removed a ``` block. So a TOML comment,
 * a JSON key, or a shell example counted exactly like an assertion about the document.
 *
 * Measured 2026-08-19: 4 of 105 flagged docs were fenced content, including
 * `"superseded": 0` in daemon-GENERATED output (editing it is pointless; it regenerates)
 * and a TOML comment. Documenting the metric tripped its own ratchet while the row for it
 * was being written — which is the sense in which the check could not reach zero.
 */
test("a claim inside a fenced block is a sample, not a claim", { tags: ["config"] }, async () => {
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-20-fenced.md");
  await writeFile(
    p,
    "# Doc\n\nOrdinary prose here.\n\n```toml\n# the accept is SUPERSEDED and the dep returns\n```\n\n```json\n{ \"superseded\": 0 }\n```\n",
    "utf8",
  );
  assert.equal(
    proseOnlySupersession(p),
    null,
    "fenced TOML/JSON must not count — a code sample asserts nothing about this document",
  );
});

test("a real claim OUTSIDE a fence still counts when the doc also has fences", { tags: ["config"] }, async () => {
  // The other half. A fix that silences fenced content must not silence the document.
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-20-mixed.md");
  await writeFile(
    p,
    "# Doc\n\nSupersedes the 2026-06-14 lock in `../DECISIONS.md`.\n\n```sh\necho superseded\n```\n",
    "utf8",
  );
  const hit = proseOnlySupersession(p);
  assert.ok(hit, "the prose claim must still be flagged");
  assert.equal(hit.hits.length, 1, "exactly one hit — the prose line, not the shell example");
  assert.match(hit.hits[0].text, /Supersedes the 2026-06-14/);
});

test("an UNTERMINATED fence must not swallow the rest of the file", { tags: ["config"] }, async () => {
  // Fail-safe, same shape the HYGIENE_RENDER strip needed: a missing closing fence is a
  // typo, and a typo must not silently disable the check for everything below it.
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-20-unterminated.md");
  await writeFile(p, "# Doc\n\n```sh\necho hi\n\nSupersedes the 2026-06-14 lock in `../DECISIONS.md`.\n", "utf8");
  const hit = proseOnlySupersession(p);
  assert.ok(hit, "an unterminated fence must fall back to scanning, never to silence");
  assert.match(hit.hits[0].text, /Supersedes the 2026-06-14/);
});

test("a claim whose target sits on the NEXT line is missed — a stated floor", { tags: ["config"] }, async () => {
  // The known limit of a line-wise scan, asserted rather than left implied so
  // nobody reads the count as a total. If this ever needs fixing, it is a
  // deliberate widening and the baseline moves with it.
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-20-wrapped.md");
  await writeFile(p, "# Doc\n\n**Supersedes:** the original draft of\n`../other.md`.\n", "utf8");
  assert.equal(proseOnlySupersession(p), null, "same-line only: this is a floor, not a total");
});

test("a doc with no fences counts exactly as before", { tags: ["config"] }, async () => {
  // The regression guard: this is the overwhelmingly common case and must not move.
  const root = await tree();
  const p = path.join(root, "docs/plans/2026-06-20-plain.md");
  await writeFile(p, "# Doc\n\nSupersedes the lock in `a.md`.\nAnd supersedes `b.md` too.\n", "utf8");
  const hit = proseOnlySupersession(p);
  assert.ok(hit);
  assert.equal(hit.hits.length, 2, "both prose lines still count");
});

// ---------------------------------------------------------------------------
// gotchas — the third member of the STATE / DECISIONS / GOTCHAS set
// ---------------------------------------------------------------------------

test("GOTCHAS.md resolves to the `gotchas` kind, not `undeclared`", { tags: ["config"] }, () => {
  // Until 2026-08-22 this returned {kind: null, source: "undeclared"} for every
  // GOTCHAS.md in the tree: the taxonomy knew DECISIONS.md and STATE.md and not
  // the third file of the same set. Everything downstream that branches on kind
  // — curate-docs included — silently skipped them.
  for (const p of ["docs/GOTCHAS.md", "GOTCHAS.md", "/abs/path/docs/GOTCHAS.md"]) {
    const r = kindOf(p, () => "no frontmatter\n");
    assert.equal(r.kind, "gotchas", p);
    assert.equal(r.source, "filename", p);
  }
});

test("`gotchas` is declared in KINDS with a lifecycle, like every other kind", { tags: ["config"] }, () => {
  // A kind byFilename() can return but KINDS does not describe is a half-registered
  // kind: it classifies, and then no consumer can say what its staleness rule is.
  assert.ok(Object.keys(KINDS).includes("gotchas"));
  assert.match(KINDS.gotchas.what, /INERT/, "its lifecycle must name the failure unique to it");
});

test("registering gotchas did not steal any other filename", { tags: ["config"] }, () => {
  // The negative control. A `.includes("GOTCHAS")` style check would also have
  // matched nothing else here, but this pins the neighbours explicitly so a future
  // widening of the rule fails loudly rather than quietly reclassifying docs.
  const cases = {
    "docs/ISSUES.md": "issues",
    "docs/TODO.md": "state",
    "docs/STATE.md": "state",
    "docs/DECISIONS.md": "decision-log",
    "docs/README.md": "router",
    "docs/TODOS.md": "state",
  };
  for (const [p, want] of Object.entries(cases)) {
    assert.equal(kindOf(p, () => "no frontmatter\n").kind, want, p);
  }
});

test("#212: a passive notice naming its superseder, and a doc naming ITSELF, are not undeclared claims", { tags: ["config"] }, async () => {
  // Measured 2026-11-06/07 on the real tree: 9 of 36 flagged docs were these two shapes, and none could be cleared
  // by a `supersedes:` key on that file. JYOTISH-CONVENTIONS.md ("Superseded for Engine A … by ENGINE-2013.md") and
  // a sanskrit-texts plan whose only .md on the line was its own path. Each boundary below was found by measuring,
  // and BLUEPRINT.md/BUILD.md (naming the PREDECESSOR) are why "a doc after the by" is part of the rule.
  const dir = await mkdtemp(path.join(tmpdir(), "dockind-212-"));
  const sub = path.join(dir, "docs", "plans");
  await mkdir(sub, { recursive: true });
  const self = path.join(sub, "self-ref.md");

  const cases = [
    ["passive, superseder named", "**Superseded 2026-09-26 by [`SETUP.md`](./SETUP.md).**", false],
    ["passive with words between, superseder named", "- **Superseded for Engine A, 2026-10-24** by ENGINE-2013.md §5g.9", false],
    // The predecessor is named, this doc did the overruling, and it CAN declare it. Must still fire.
    ["passive naming the PREDECESSOR", "*Predecessor: `archive/BUILD_2026-03-19.md` — superseded by the Python stack.*", true],
    ["passive naming no document", "[`old-plan.md`](old-plan.md) — superseded by the Clients Hub.", true],
    // Mixed: an active claim on the same line keeps the line counted.
    ["active and passive on one line", "This supersedes `../old.md`, which was superseded by `newer.md` too.", true],
    ["active claim still fires", "This supersedes `../DECISIONS.md#2026-06-14`.", true],
  ];
  for (const [label, line, shouldFire] of cases) {
    const f = path.join(sub, `${label.replace(/\W+/g, "-")}.md`);
    await writeFile(f, `# probe\n\n${line}\n`);
    const got = proseOnlySupersession(f) !== null;
    assert.equal(got, shouldFire, `${label}: expected fires=${shouldFire}, got ${got} — line: ${line}`);
  }

  // Self-reference: the workspace-relative path this file's absolute path ends with is not a target…
  await writeFile(self, "# probe\n\n- REALITY: user instructions superseded D3 and R9; recorded docs/plans/self-ref.md\n");
  assert.equal(proseOnlySupersession(self), null, "a doc naming only itself names no target");
  // …but the same line with a real second target still fires (self-exclusion must not become amnesty).
  await writeFile(self, "# probe\n\nThis supersedes `../other.md` (recorded in docs/plans/self-ref.md).\n");
  assert.ok(proseOnlySupersession(self), "self plus a real target is still a claim");
  // A README naming a DIFFERENT folder's README.md is a target, not itself.
  const readme = path.join(sub, "README.md");
  await writeFile(readme, "# probe\n\nThis supersedes `../README.md`.\n");
  assert.ok(proseOnlySupersession(readme), "../README.md from another folder's README is a real target");
});

// ---------------------------------------------------------------------------
// standards pages — frontmatter `kind:` is the STANDARD's kind there, not a doc kind
// ---------------------------------------------------------------------------

test("a standards page reads as doc kind `standard`, whatever its frontmatter kind says", { tags: ["config"] }, () => {
  // `kind: tool` is a standard's kind (tool | global | production | design); read as a doc
  // kind it was unknown, and `kind: design` was misread as a design doc.
  const cases = {
    "/hub/standards/tool/flutter.md": "---\nkind: tool\nauthority: vendor docs\n---\n# Flutter\n",
    "/hub/standards/design/web.md": "---\nkind: design\nauthority: vendor docs\n---\n# Web\n",
    "/hub/standards/global/naming.md": "---\nid: naming\nkind: global\n---\n# Naming\n",
  };
  for (const [p, body] of Object.entries(cases)) {
    const r = kindOf(p, () => body);
    assert.equal(r.kind, "standard", p);
    assert.equal(r.source, "frontmatter", p);
  }
});

test("a page under kb/standards/ is still doc kind `standard` (#322)", { tags: ["config"] }, () => {
  // The hub moves `standards/` to `kb/standards/`; the guard keys on the `standards/` segment, which survives.
  const r = kindOf("/hub/kb/standards/tool/flutter.md", () => "---\nid: flutter\nkind: tool\nauthority: vendor docs\n---\n# Flutter\n");
  assert.equal(r.kind, "standard");
  assert.equal(r.source, "frontmatter");
});

test("`standard` is declared in KINDS with a lifecycle, like every other kind", { tags: ["config"] }, () => {
  assert.ok(Object.keys(KINDS).includes("standard"));
});

test("the standards guard needs the path segment and the marker, not either alone", { tags: ["config"] }, () => {
  // No `standards/` segment: an ordinary design doc keeps `design`.
  assert.equal(kindOf("/p/docs/web.md", () => "---\nkind: design\nauthority: x\n---\n").kind, "design");
  // Segment but no `authority:` and no `id:` with a standards kind: the declared doc kind stands.
  assert.equal(kindOf("/p/standards/notes.md", () => "---\nkind: plan\n---\n").kind, "plan");
  assert.equal(kindOf("/p/standards/notes.md", () => "---\nid: n\nkind: plan\n---\n").kind, "plan");
});

test("an ordinary doc's frontmatter kind still counts when it is a known kind", { tags: ["config"] }, () => {
  const r = kindOf("/p/docs/X.md", () => "---\nkind: plan\n---\n# X\n");
  assert.deepEqual(r, { kind: "plan", source: "frontmatter", supersedes: [] });
});

test("an unknown frontmatter kind falls through to the filename and directory rules", { tags: ["config"] }, () => {
  const banana = "---\nkind: banana\n---\n# X\n";
  const byName = kindOf("/p/docs/GOTCHAS.md", () => banana);
  assert.deepEqual([byName.kind, byName.source], ["gotchas", "filename"]);
  const byDir = kindOf("/p/docs/sdk/x.md", () => banana);
  assert.deepEqual([byDir.kind, byDir.source], ["functionality-spec", "directory"]);
  const none = kindOf("/p/docs/X.md", () => banana);
  assert.deepEqual([none.kind, none.source], [null, "undeclared"]);
});
