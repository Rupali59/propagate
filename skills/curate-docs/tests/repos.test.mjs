/**
 * Genericity, asserted against fixtures of each repo SHAPE rather than against repos on one disk.
 *
 * Phase 1 hardcoded the hub to STATE.md. A survey of seven real repos found that correct in ONE.
 * The shapes the survey found are rebuilt here under the OS temp dir, so the rows run the same on
 * any machine and in CI. An earlier version pointed at named repos on the maintainer's disk; after
 * the identity scrub those paths could not exist, every row skipped, and the completeness guard
 * failed every gate (#540).
 *
 * These assert SHAPE, never frozen counts — a count here would fail every time someone writes a
 * doc, and a test that cries wolf gets deleted.
 *
 * A fixture that was not built is NAMED AND COUNTED as skipped. A table row that silently does not
 * run is the check that cannot fail (rule:discernment-checks §1).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { privateRoot } from "./_tmp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");
const THIS_REPO = path.resolve(HERE, "..", "..", "..");

function run(dir, mode = "report", ...extra) {
  try {
    return { code: 0, out: execFileSync("node", [CLI, mode, dir, ...extra], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) {
    return { code: e.status, out: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

function put(root, rel, body = "") {
  const f = path.join(root, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, body);
}

/** A fixture is a directory plus the name of the shape it stands for. */
const FIXTURES = new Map();
function fixture(name, build) {
  const root = privateRoot("curate-repos-");
  build(root);
  FIXTURES.set(name, root);
  return root;
}

// STATE.md is the hub; git decides what is a doc, so a duplicated worktree tree must not be counted.
fixture("state-hub", (r) => {
  execFileSync("git", ["init", "-q", r], { stdio: "ignore" });
  put(r, "STATE.md", "# State\n\n- [plan](docs/plan.md)\n- [design](docs/design.md)\n");
  put(r, "docs/plan.md", "# Plan\n");
  put(r, "docs/design.md", "# Design\n");
  put(r, ".worktrees/copy/STATE.md", "# State\n\n- [plan](docs/plan.md)\n");
  put(r, ".worktrees/copy/docs/plan.md", "# Plan\n");
  put(r, "node_modules/pkg/README.md", "# pkg\n");
});

// STATE.md links nothing; the doc that actually routes is docs/README.md.
fixture("docs-readme-hub", (r) => {
  put(r, "STATE.md", "# State\n\nNothing linked here.\n");
  put(r, "docs/README.md", "# Index\n\n- [a](a.md)\n- [b](b.md)\n");
  put(r, "docs/a.md", "# A\n");
  put(r, "docs/b.md", "# B\n");
});

// No root README at all: CLAUDE.md is the entry point.
fixture("claude-md-hub", (r) => {
  put(r, "CLAUDE.md", "# Project\n\n- [notes](docs/notes.md)\n- [api](docs/api.md)\n");
  put(r, "docs/notes.md", "# Notes\n");
  put(r, "docs/api.md", "# API\n");
});

// SKILL.md is the hub of a skill-shaped repo.
fixture("skill-md-hub", (r) => {
  put(r, "SKILL.md", "# Skill\n\n- [one](sections/one.md)\n- [two](sections/two.md)\n- [three](sections/three.md)\n");
  put(r, "sections/one.md", "# One\n");
  put(r, "sections/two.md", "# Two\n");
  put(r, "sections/three.md", "# Three\n");
});

// A single file that links nothing has no hub to grade against.
fixture("single-file", (r) => {
  put(r, "README.md", "# Only file\n\nNo links anywhere.\n");
});

// An Obsidian vault is a [[wikilink]] corpus.
fixture("obsidian-vault", (r) => {
  put(r, ".obsidian/app.json", "{}\n");
  put(r, "Home.md", "# Home\n\nSee [[Other note]] and [[Third]].\n");
  put(r, "Other note.md", "# Other\n\nBack to [[Home]].\n");
});

// The control: an ordinary repo whose README links its docs.
fixture("readme-hub", (r) => {
  put(r, "README.md", "# Repo\n\n- [guide](docs/guide.md)\n- [ref](docs/ref.md)\n");
  put(r, "docs/guide.md", "# Guide\n");
  put(r, "docs/ref.md", "# Ref\n");
});

const ran = [];
const skipped = [];
/** Runs `fn(dir)` against a fixture, or against this repo when `name` is "this-repo". A directory that is
 *  missing is recorded as skipped so the completeness guard can see it. */
function onShape(title, name, fn) {
  test(title, (t) => {
    const dir = name === "this-repo" ? THIS_REPO : FIXTURES.get(name);
    if (!dir || !existsSync(dir)) {
      skipped.push(name);
      t.diagnostic(`SKIPPED — no fixture built for shape "${name}"`);
      return;
    }
    fn(dir);
    ran.push(name);
  });
}

// --- the shapes whose real hub is NOT STATE.md, or not only STATE.md ---

onShape("STATE.md seeds, and no doc is counted twice via .worktrees", "state-hub", (dir) => {
  const { code, out } = run(dir);
  assert.equal(code, 0);
  assert.match(out, /hub `[^`]*STATE\.md/);
  assert.match(out, /discovery: git \(/, "git excludes worktrees and submodules for free");
  // Read the node list, not the rendered tables: a doc legitimately appears in several
  // tables (its kind section, dangling, relinkable), so scraping markdown counts rows, not docs.
  const rows = JSON.parse(run(dir, "graph", "--json").out.replace(/^[^[]*/, ""));
  const paths = rows.map((r) => r.path);
  assert.ok(paths.length > 0, "the graph listed no docs — the fixture was not read");
  assert.equal(new Set(paths).size, paths.length, "a path appearing twice means a worktree was double-counted");
  assert.ok(!paths.some((p) => p.includes(".worktrees/")), "worktrees duplicate whole doc trees");
  assert.ok(!paths.some((p) => p.includes("node_modules")));
});

onShape("docs/README.md seeds — a STATE.md that links nothing is not the hub", "docs-readme-hub", (dir) => {
  const { code, out } = run(dir);
  assert.equal(code, 0);
  assert.match(out, /hub `[^`]*docs\/README\.md/,
    "the hardcoded single STATE.md hub would have made this repo read as almost entirely detached");
});

onShape("CLAUDE.md seeds despite there being no root README", "claude-md-hub", (dir) => {
  assert.ok(!existsSync(path.join(dir, "README.md")), "premise: this repo has no root README");
  const { code, out } = run(dir);
  assert.equal(code, 0);
  assert.match(out, /hub `[^`]*CLAUDE\.md/);
});

onShape("SKILL.md seeds, and the result is not mostly orphans", "skill-md-hub", (dir) => {
  const { code, out } = run(dir);
  assert.equal(code, 0);
  assert.match(out, /hub `[^`]*SKILL\.md/);
  const [, docs, orphans] = /(\d+) markdown files[\s\S]*?\*\*(\d+) orphan\*\*/.exec(out);
  assert.ok(Number(orphans) < Number(docs) / 2, `${orphans}/${docs} orphaned — a hub was probably missed`);
});

// This repo is always present, so one row runs against a real tree on every machine. It asserts the
// property (a hub was found, and most docs are reachable), not a doc count.
onShape("this repo: a hub is found and the result is not mostly orphans", "this-repo", (dir) => {
  const { code, out } = run(dir);
  assert.equal(code, 0);
  assert.match(out, /hub `[^`]+`/);
  assert.doesNotMatch(out, /hub: none/);
  const [, docs, orphans] = /(\d+) markdown files[\s\S]*?\*\*(\d+) orphan\*\*/.exec(out);
  assert.ok(Number(orphans) < Number(docs) / 2, `${orphans}/${docs} orphaned — a hub was probably missed`);
});

// --- the shapes that must NOT be analysed as if they were ordinary ---

onShape("a single-file repo is hubless, says so LOUDLY, and exits non-zero when asked to grade", "single-file", (dir) => {
  const rep = run(dir);
  assert.equal(rep.code, 0);
  assert.match(rep.out, /hub: none/);
  assert.match(rep.out, /SUPPRESSED/, "suppressing quietly is the failure this skill exists to catch");
  const orph = run(dir, "orphans");
  assert.equal(orph.code, 4, "grading with no reachable hub must be a non-zero refusal");
  assert.match(orph.out, /suppressed/i);
});

onShape("an Obsidian vault is REFUSED, not silently reported clean", "obsidian-vault", (dir) => {
  assert.ok(existsSync(path.join(dir, ".obsidian")), "premise: this is a vault");
  const { code, out } = run(dir);
  assert.equal(code, 5);
  assert.match(out, /wikilink/, "files this extractor cannot see must not read as a clean run");
});

// --- a repo with an ordinary shape, as the control ---

onShape("a repo whose README links its docs has a hub and is graded normally", "readme-hub", (dir) => {
  const { code, out } = run(dir);
  assert.equal(code, 0);
  assert.doesNotMatch(out, /hub: none/);
  assert.match(out, /hub `[^`]*README\.md/);
});

// The expected set is derived from the fixtures built above, not typed here.
const ROW_FLOOR = 8;
test("no shape was silently skipped", () => {
  const expected = [...FIXTURES.keys(), "this-repo"];
  assert.ok(expected.length >= ROW_FLOOR,
    `only ${expected.length} shapes registered (floor ${ROW_FLOOR}) — the fixture set has gone blind, it has not found nothing`);
  assert.deepEqual(skipped, [], `these rows did not run: ${skipped.join(", ")}`);
  assert.deepEqual([...ran].sort(), [...expected].sort(),
    "rows that ran differ from shapes registered — a row was dropped or never reached its fixture");
});
