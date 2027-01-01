/**
 * `release --check` — the four gates that must all be attributable before a
 * human publishes (docs/RELEASE.md; ~/.claude/plans/status-temporal-plum.md
 * §3). The command runs the gates and publishes NOTHING — there is no
 * `--apply`, on purpose (rule:safety-flag-needs-a-test's corollary: never
 * build the unsafe path in the first place if the doc says it never ships).
 *
 * THE LOAD-BEARING PROPERTY, per rule:discernment-checks §2 ("absence must be
 * attributable"): a gate that could not run must never print or exit like a
 * gate that passed. gate 3 (make-public --check) legitimately CANNOT run
 * without an identity map — CI has none on purpose — and that must read as
 * "could-not-run", never as green. Every gate function returns
 * status: "passed" | "failed" | "could-not-run", and every case below is
 * paired with a negative control proving the function can report each of the
 * three, not just the happy path (GOTCHAS G1: a check that cannot fail is
 * worse than no check).
 *
 * lib/core/release.mjs is a pure-ish module: gate 1 does no I/O beyond
 * reading manifests, gate 2 shells to `npm test` in a caller-supplied
 * `skillDir` (a tiny fixture project here, never the real 700+-test suite —
 * running the real suite from inside the suite would double every `npm test`
 * invocation), gates 3 and 4 exercise the REAL scripts/make-public.mjs and
 * cli.mjs (they are what those tools promise to do), isolated only by HOME /
 * PROPAGATE_STATE_DIR so nothing here can touch the real install.
 */
// @size medium — starts processes (CLI or script); run when affected
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  gateVersionManifests,
  gateSuite,
  MAP_MEMBERSHIP_TEST,
  gatePluginValidate,
  gateMakePublicCheck,
  gateStrangerInstall,
  runReleaseCheck,
} from "../../lib/core/release.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.join(HERE, "..", "..");
const CLI = path.join(SKILL_DIR, "cli.mjs");

function tmp(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

/** A repo with one commit and NO tags: the release-tag and upgrade-path gates read tags from here, so the unit suite never runs against the real tags (the upgrade-path gate then reports a stated skip). */
function untaggedRepo() {
  const d = tmp("propagate-release-untagged-");
  git(["init", "-q", "-b", "main"], d);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], d);
  return d;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

// ---------------------------------------------------------------------------
// Gate 1 — version-manifests
// ---------------------------------------------------------------------------

// The hub manifest lives OUTSIDE skillDir in production (cross-repo — see
// release.mjs's defaultHubMarketplacePath), so the fixture puts it under its
// own subdirectory rather than beside the other four, and every call below
// passes `hubMarketplacePath` explicitly. That is deliberate isolation, not
// incidental: leaving it to fall back to `defaultHubMarketplacePath()` would
// make these tests read this MACHINE's real hub, exactly the machine-layout
// leakage `tests/portability/portability-literals.test.mjs` exists to catch.
function manifestFixture({ version = "0.1.0", pkg = version, plugin = version, marketplace = version, hub = version, hubEntryName = "propagate" } = {}) {
  const dir = tmp("propagate-release-manifests-");
  writeFileSync(path.join(dir, "VERSION"), `${version}\n`);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", version: pkg }));
  mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "x", version: plugin }));
  writeFileSync(
    path.join(dir, ".claude-plugin", "marketplace.json"),
    JSON.stringify({ plugins: [{ name: "x", version: marketplace }] }),
  );
  mkdirSync(path.join(dir, "hub", ".claude-plugin"), { recursive: true });
  writeFileSync(
    path.join(dir, "hub", ".claude-plugin", "marketplace.json"),
    JSON.stringify({ plugins: [{ name: "quarantine", version: "0.1.0" }, { name: hubEntryName, version: hub }] }),
  );
  return dir;
}

function hubPath(dir) {
  return path.join(dir, "hub", ".claude-plugin", "marketplace.json");
}

test("gate 1: all five manifests agreeing passes", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ version: "1.2.3" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir) });
    assert.equal(g.status, "passed", g.detail);
    assert.equal(g.versions.VERSION, "1.2.3");
    assert.equal(g.versions["hub marketplace.json"], "1.2.3");
    assert.match(g.detail, /five/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("NEGATIVE CONTROL: a manifest that lags VERSION must fail, not pass", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ version: "1.2.3", plugin: "1.2.2" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir) });
    assert.equal(g.status, "failed", "a version mismatch must not read as passed");
    assert.match(g.detail, /1\.2\.2/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1: a missing manifest is could-not-run, never a silent pass", { tags: ["integration"] }, () => {
  const dir = manifestFixture();
  rmSync(path.join(dir, ".claude-plugin", "marketplace.json"));
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir) });
    assert.equal(g.status, "could-not-run");
    assert.match(g.reason, /marketplace\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// --- PR-011: the fifth manifest ---------------------------------------------

test("gate 1 / PR-011: a divergent hub marketplace.json fails, naming it — planted divergence", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ version: "2.0.0" });
  const hub = hubPath(dir);
  const before = readFileSync(hub, "utf8");
  try {
    // Plant exactly the real-world defect this gate exists for: four in-repo
    // manifests agree, the hub one is stale (0.5.0 style).
    const mutated = JSON.stringify({ plugins: [{ name: "quarantine", version: "0.1.0" }, { name: "propagate", version: "0.5.0" }] });
    writeFileSync(hub, mutated);
    // Confirm the mutation actually applied before trusting the gate's
    // reaction to it (rule:discernment-checks §1 / §4 — a sed/write that
    // silently no-ops has passed this exact check before).
    assert.equal(readFileSync(hub, "utf8"), mutated, "fixture mutation did not apply — test proves nothing");
    assert.notEqual(readFileSync(hub, "utf8"), before, "mutated content must differ from the original fixture");

    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hub });
    assert.equal(g.status, "failed", g.detail);
    assert.match(g.detail, /hub marketplace\.json/, "the failure must name the diverging manifest");
    assert.match(g.detail, /0\.5\.0/);
    assert.equal(g.versions["hub marketplace.json"], "0.5.0");
  } finally {
    // Restore, and confirm the restore itself took — same reasoning as the
    // plant: an unverified write is a claim, not a fact.
    writeFileSync(hub, before);
    assert.equal(readFileSync(hub, "utf8"), before, "restore did not apply");
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// The fifth manifest CANNOT be reached for four independent reasons — missing
// "propagate" entry, missing file, unresolved path, and (coordinator-required)
// unresolved path alongside a REAL divergence among the four. Every one must
// degrade ONLY the fifth: the four in-repo manifests still get a real
// passed/failed verdict, and `could-not-run` stays reserved for "the four
// themselves could not be checked" — never for "the fifth was unreachable."
// This corrects a first version of the fix that made the WHOLE gate
// could-not-run whenever the fifth was unreachable, which is every run on any
// machine without the marketplace integration configured — including the one
// carrying the real 0.5.0 divergence PR-011 exists to catch. Non-blocking
// could-not-run then means "checks nothing," silently.

test('gate 1 / PR-011: a hub marketplace.json with no "propagate" entry degrades only the fifth — the four still pass', { tags: ["integration"] }, () => {
  const dir = manifestFixture({ hubEntryName: "renamed-somehow" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir) });
    assert.equal(g.status, "passed", JSON.stringify(g));
    assert.match(g.detail, /UNCHECKED/);
    assert.match(g.detail, /no "propagate" entry/);
    assert.ok(!("hub marketplace.json" in g.versions), "an unreadable hub entry must not be reported as a version");
    assert.equal(g.versions.VERSION, "0.1.0", "the four must still be reported, not dropped");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1 / PR-011: a missing hub manifest file degrades only the fifth — the four still pass, naming it in detail", { tags: ["integration"] }, () => {
  const dir = manifestFixture();
  const hub = hubPath(dir);
  rmSync(hub);
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hub });
    assert.equal(g.status, "passed", JSON.stringify(g));
    assert.match(g.detail, /UNCHECKED/);
    assert.match(g.detail, /hub marketplace\.json UNCHECKED: not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1 / PR-011: an unresolved hub path (integration not configured) degrades only the fifth — the four agreeing still passes", { tags: ["integration"] }, () => {
  const dir = manifestFixture();
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: null });
    // Must NOT be could-not-run: the four in-repo manifests are fully
    // readable and agree, and could-not-run for the whole gate is reserved
    // for the four being unreadable, not for the fifth being unreachable.
    assert.equal(g.status, "passed", JSON.stringify(g));
    assert.match(g.detail, /marketplaceDir is not configured/);
    assert.match(g.detail, /UNCHECKED/, '"four agree, fifth unchecked" must say so, never read identically to "all five agree"');
    // Must not have silently dropped the four-manifest verdict the way the
    // first version of this fix did — versions carries the four real values,
    // not an empty object.
    assert.equal(g.versions.VERSION, "0.1.0");
    assert.equal(Object.keys(g.versions).length, 4, "exactly the four in-repo manifests, no fabricated fifth");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1 / PR-011: unresolved hub path PLUS a real divergence among the four still fails on the four, naming the fifth as unchecked", { tags: ["integration"] }, () => {
  // The coordinator's own required case: an unreachable fifth must never
  // mask a genuine failure among the four, nor could-not-run over it.
  const dir = manifestFixture({ version: "1.2.3", plugin: "1.2.2" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: null });
    assert.equal(g.status, "failed", JSON.stringify(g));
    assert.match(g.detail, /1\.2\.2/, "the real four-way disagreement must still be named");
    assert.match(g.detail, /UNCHECKED/, "the fifth being unreachable must be named too, distinctly from the failure");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Gate 2 — suite (fixture project, never the real suite — see file header)
// ---------------------------------------------------------------------------

function suiteFixture(testScript) {
  const dir = tmp("propagate-release-suite-");
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: testScript } }));
  return dir;
}

test("gate 2: a clean node:test summary passes", { tags: ["integration"] }, () => {
  const dir = suiteFixture(
    `node -e "console.log('# tests 3'); console.log('# pass 3'); console.log('# fail 0')"`,
  );
  try {
    const g = gateSuite({ skillDir: dir });
    assert.equal(g.status, "passed", g.detail);
    assert.equal(g.passed, 3);
    assert.equal(g.failed, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2: the real node:test 'spec' reporter's summary (ℹ glyph, not #) must parse", { tags: ["integration"] }, () => {
  // REGRESSION, found by running this gate for real: `npm test` on this machine
  // emits "ℹ pass N" / "ℹ fail N" (the spec reporter's info glyph), not the TAP
  // "# pass N" this gate was first written against — so the very first real
  // `node cli.mjs release --check` misreported a clean 762/0 suite as
  // could-not-run. Locking in both forms so this cannot regress silently.
  const dir = suiteFixture(
    `node -e "console.log('ℹ tests 3'); console.log('ℹ pass 3'); console.log('ℹ fail 0')"`,
  );
  try {
    const g = gateSuite({ skillDir: dir });
    assert.equal(g.status, "passed", g.detail);
    assert.equal(g.passed, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("NEGATIVE CONTROL: a non-zero fail count must fail, not pass", { tags: ["integration"] }, () => {
  const dir = suiteFixture(
    `node -e "console.log('# tests 3'); console.log('# pass 2'); console.log('# fail 1'); process.exit(1)"`,
  );
  try {
    const g = gateSuite({ skillDir: dir });
    assert.equal(g.status, "failed", g.detail);
    assert.equal(g.failed, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// The suite run doubles as the test-impact map refresh (DECISIONS 2026-10-17). A fixture that carries
// a stub map builder proves both directions: green records and rebuilds, red records and does NOT.
// TESTIMPACT_DIR is stripped from the env passed in, because this file itself runs under the
// recorder during a real release --check, and the gate (rightly) never nests a second recording.
function impactFixture(testScript) {
  const dir = suiteFixture(testScript);
  mkdirSync(path.join(dir, "scripts", "test-impact"), { recursive: true });
  writeFileSync(path.join(dir, "scripts", "test-impact", "record.mjs"), "// stub preload\n");
  writeFileSync(path.join(dir, "scripts", "test-impact", "map.mjs"),
    `import fs from "node:fs";\nfs.writeFileSync("map-ran.txt", JSON.stringify(process.argv.slice(2)));\n`);
  return dir;
}
const noRecordEnv = () => { const e = { ...hermeticEnv() }; delete e.TESTIMPACT_DIR; return e; };

test("gate 2: a green run records under TESTIMPACT_DIR and rebuilds the impact map from it", { tags: ["integration"] }, () => {
  const dir = impactFixture(
    `node -e "require('fs').writeFileSync('seen-dir.txt', process.env.TESTIMPACT_DIR || ''); console.log('ℹ tests 1'); console.log('ℹ pass 1'); console.log('ℹ fail 0')"`,
  );
  try {
    const g = gateSuite({ skillDir: dir, env: noRecordEnv() });
    assert.equal(g.status, "passed", g.detail);
    const seen = readFileSync(path.join(dir, "seen-dir.txt"), "utf8");
    assert.ok(seen.length > 0, "the suite ran without TESTIMPACT_DIR, so nothing was recorded");
    assert.ok(existsSync(path.join(dir, "map-ran.txt")), "a green run did not rebuild the map");
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "map-ran.txt"), "utf8")), ["--reuse", "--dir", seen]);
    assert.match(g.detail, /test-impact map refreshed/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2: a red run does NOT rebuild the impact map, and says so", { tags: ["integration"] }, () => {
  const dir = impactFixture(
    `node -e "console.log('ℹ tests 2'); console.log('ℹ pass 1'); console.log('ℹ fail 1'); process.exit(1)"`,
  );
  try {
    const g = gateSuite({ skillDir: dir, env: noRecordEnv() });
    assert.equal(g.status, "failed", g.detail);
    assert.ok(!existsSync(path.join(dir, "map-ran.txt")), "a red run rebuilt the map from a partial recording");
    assert.match(g.detail, /map NOT refreshed \(suite not green\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// #235: the one red run that may still write the map is one whose ONLY failure is the map's own membership test.
// Each case below spells its suite output out as literal console lines on purpose: do not refactor them onto a shared
// builder, which is how a hostile case quietly stops being expressible (rule:mutate-behind-the-fixture-builder).
// The fixture's own tests/unit/test-impact.test.mjs stands in for the re-run against the fresh map.
function healFixture(suiteLines, mapTestBody) {
  const dir = impactFixture(`node -e "${suiteLines.join("; ")}; process.exit(1)"`);
  mkdirSync(path.join(dir, "tests", "unit"), { recursive: true });
  writeFileSync(path.join(dir, "tests", "unit", "test-impact.test.mjs"),
    `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("map check", () => { ${mapTestBody} });\n`);
  return dir;
}

test("gate 2 (#235): when the only red test is the map's membership test, the map is rebuilt with --allow-red and the gate passes", { tags: ["integration"] }, () => {
  const dir = healFixture([
    "console.log('ℹ tests 3')", "console.log('ℹ pass 2')", "console.log('ℹ fail 1')",
    "console.log('✖ failing tests:')", `console.log('✖ ${MAP_MEMBERSHIP_TEST} (9.2ms)')`,
  ], "assert.ok(true);");
  try {
    const g = gateSuite({ skillDir: dir, env: noRecordEnv() });
    assert.equal(g.status, "passed", g.detail);
    assert.equal(g.failed, 1, "the healed failure must stay counted, not be hidden");
    const args = JSON.parse(readFileSync(path.join(dir, "map-ran.txt"), "utf8"));
    assert.deepEqual(args.slice(0, 2), ["--reuse", "--allow-red"]);
    assert.match(g.detail, /map rebuilt: the only red test was its own membership assertion \(1 fail healed\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2 (#235): a second red test beside the membership test keeps the refusal, and the map is not touched", { tags: ["integration"] }, () => {
  const dir = healFixture([
    "console.log('ℹ tests 3')", "console.log('ℹ pass 1')", "console.log('ℹ fail 2')",
    "console.log('✖ failing tests:')", `console.log('✖ ${MAP_MEMBERSHIP_TEST} (9.2ms)')`,
    "console.log('✖ a real regression elsewhere (1.0ms)')",
  ], "assert.ok(true);");
  try {
    const g = gateSuite({ skillDir: dir, env: noRecordEnv() });
    assert.equal(g.status, "failed", g.detail);
    assert.ok(!existsSync(path.join(dir, "map-ran.txt")), "a run with a real regression rebuilt the map");
    assert.match(g.detail, /map NOT refreshed \(suite not green\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2 (#235): a rebuilt map that still fails its own check fails the gate", { tags: ["integration"] }, () => {
  const dir = healFixture([
    "console.log('ℹ tests 3')", "console.log('ℹ pass 2')", "console.log('ℹ fail 1')",
    "console.log('✖ failing tests:')", `console.log('✖ ${MAP_MEMBERSHIP_TEST} (9.2ms)')`,
  ], "assert.equal(1, 2);");
  try {
    const g = gateSuite({ skillDir: dir, env: { ...noRecordEnv(), NODE_TEST_CONTEXT: undefined } });
    assert.equal(g.status, "failed", g.detail);
    assert.match(g.detail, /the test-impact map this run wrote fails its own check/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2 (#235): a failing TODO test is not listed as failing, so the map self-heal still fires", { tags: ["integration"] }, () => {
  // Real node:test through the junit reporter: a TODO that throws gets <skipped type="todo"/> AND <failure>, but is
  // not in node's `fail` count. Before the fix it was listed, failing.length exceeded failed, and the heal never ran.
  const dir = impactFixture(`node --test t/a.test.mjs`);
  mkdirSync(path.join(dir, "t"), { recursive: true });
  writeFileSync(path.join(dir, "t", "a.test.mjs"),
    `import { test } from "node:test";\n` +
    `test(${JSON.stringify(MAP_MEMBERSHIP_TEST)}, () => { throw new Error("not in the map"); });\n` +
    `test("NV x t7", { todo: "phase 2" }, () => { throw new Error("not implemented in phase 2"); });\n` +
    `test("fine", () => {});\n`);
  mkdirSync(path.join(dir, "tests", "unit"), { recursive: true });
  writeFileSync(path.join(dir, "tests", "unit", "test-impact.test.mjs"), `import { test } from "node:test";\ntest("map check", () => {});\n`);
  try {
    const g = gateSuite({ skillDir: dir, env: { ...noRecordEnv(), NODE_TEST_CONTEXT: undefined } });
    assert.equal(g.source, "junit", g.detail);
    assert.deepEqual(g.failing, [MAP_MEMBERSHIP_TEST], "a TODO test must not be listed as failing");
    assert.equal(g.status, "passed", g.detail);
    assert.match(g.detail, /map rebuilt: the only red test was its own membership assertion/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2: output with no parseable node:test summary is could-not-run, not a pass", { tags: ["integration"] }, () => {
  const dir = suiteFixture(`node -e "console.log('nothing that looks like a summary')"`);
  try {
    const g = gateSuite({ skillDir: dir });
    assert.equal(g.status, "could-not-run", g.detail);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Gate 2 reads EVERY suite (#115). `npm test` runs test:propagate and then test:curate-docs; the gate used to take the
// first summary only, so a curate-docs failure blocked the release while the detail line said "0 fail".
// ---------------------------------------------------------------------------

// A fixture whose `npm test` runs two scripts, each printing `body` through node -e (npm's own `> pkg test:<name>` headers
// are real here, because the scripts are real npm scripts).
function twoSuiteFixture(a, b) {
  const dir = tmp("propagate-release-two-");
  const js = (lines) => `node -e "${lines.join("; ")}"`;
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "fixture",
    scripts: {
      test: "npm run test:propagate; A=$?; npm run test:curate-docs; B=$?; [ $A -eq 0 ] && [ $B -eq 0 ]",
      "test:propagate": js(a.lines),
      "test:curate-docs": js(b.lines),
    },
  }));
  return dir;
}
const summary = (tests, pass, fail) => [`console.log('ℹ tests ${tests}')`, `console.log('ℹ pass ${pass}')`, `console.log('ℹ fail ${fail}')`];

test("gate 2: both suites are summed, and the failing curate-docs test is NAMED (text summaries)", { tags: ["integration"] }, () => {
  const dir = twoSuiteFixture(
    { lines: summary(3, 3, 0) },
    { lines: [...summary(3, 2, 1), "console.log('✖ failing tests:')", "console.log('probe')", "console.log('✖ probe curate-docs test (1.2ms)')", "process.exit(1)"] },
  );
  try {
    const g = gateSuite({ skillDir: dir, env: noRecordEnv() });
    assert.equal(g.status, "failed", g.detail);
    assert.equal(g.failed, 1, "the second suite's failure must be counted");
    assert.equal(g.passed, 5);
    assert.equal(g.total, 6);
    assert.match(g.detail, /across 2 suites \(propagate 3\/0 · curate-docs 2\/1\)/);
    assert.match(g.detail, /failing: curate-docs › probe curate-docs test/);
    assert.deepEqual(g.suites.map((s) => s.name), ["propagate", "curate-docs"]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2: a suite npm announced and that printed no summary FAILS the gate, never summed as complete", { tags: ["integration"] }, () => {
  const dir = twoSuiteFixture({ lines: summary(3, 3, 0) }, { lines: ["console.log('crashed before reporting')", "process.exit(1)"] });
  try {
    const g = gateSuite({ skillDir: dir, env: noRecordEnv() });
    assert.equal(g.status, "failed", g.detail);
    assert.match(g.detail, /read 1 of 2 suite summaries — curate-docs printed none/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// The route proven by the #115 probe: node:test's own junit reporter, switched on through NODE_OPTIONS, reaching BOTH
// `node --test` runs without editing either npm script. These are real node:test files, not printed summaries.
function realNodeTestFixture() {
  const dir = tmp("propagate-release-junit-");
  mkdirSync(path.join(dir, "a"), { recursive: true });
  mkdirSync(path.join(dir, "b"), { recursive: true });
  writeFileSync(path.join(dir, "a", "a.test.mjs"), `import { test } from "node:test";\ntest("a one", () => {});\ntest("a two", () => {});\n`);
  writeFileSync(path.join(dir, "b", "b.test.mjs"),
    `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("b ok", () => {});\n` +
    `test("b fails <&> probe", () => { assert.equal(1, 2); });\n`);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "fixture",
    scripts: {
      test: "npm run test:propagate; A=$?; npm run test:curate-docs; B=$?; [ $A -eq 0 ] && [ $B -eq 0 ]",
      "test:propagate": "node --test a/a.test.mjs",
      "test:curate-docs": "node --test b/b.test.mjs",
    },
  }));
  return dir;
}

test("gate 2: real node --test in two npm scripts is read through the junit reporter, per suite, naming the failing test", { tags: ["integration"] }, () => {
  const dir = realNodeTestFixture();
  try {
    const g = gateSuite({ skillDir: dir, env: { ...noRecordEnv(), NODE_TEST_CONTEXT: undefined } });
    assert.equal(g.source, "junit", `the gate fell back to the text summary: ${g.detail}`);
    assert.equal(g.status, "failed", g.detail);
    assert.deepEqual(g.suites, [{ name: "propagate", pass: 2, fail: 0, total: 2 }, { name: "curate-docs", pass: 1, fail: 1, total: 2 }]);
    assert.deepEqual(g.failing, ["curate-docs › b fails <&> probe"], "XML entities in the test name must be decoded");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2: run inside a suite that is already on the junit reporter (release --check runs this file), it does not double the reporter", { tags: ["integration"] }, () => {
  // Found by running the real release --check: the outer gate had put --test-reporter=junit in NODE_OPTIONS, the inner
  // gate appended a second one, every document printed twice and the counts doubled.
  const dir = realNodeTestFixture();
  try {
    const g = gateSuite({ skillDir: dir, env: { ...noRecordEnv(), NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: "--test-reporter=junit" } });
    assert.equal(g.source, "junit");
    assert.deepEqual(g.suites, [{ name: "propagate", pass: 2, fail: 0, total: 2 }, { name: "curate-docs", pass: 1, fail: 1, total: 2 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2: more than 5 failing tests lists the first 5 and counts the rest", { tags: ["integration"] }, () => {
  const dir = tmp("propagate-release-many-");
  try {
    writeFileSync(path.join(dir, "many.test.mjs"),
      `import { test } from "node:test";\nfor (let i = 1; i <= 7; i++) test("bad " + i, () => { throw new Error("x" + i); });\n`);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node --test many.test.mjs" } }));
    const g = gateSuite({ skillDir: dir, env: { ...noRecordEnv(), NODE_TEST_CONTEXT: undefined } });
    assert.equal(g.failed, 7);
    assert.match(g.detail, /failing: bad 1; bad 2; bad 3; bad 4; bad 5 … and 2 more \(npm test for the full list\)/);
    assert.doesNotMatch(g.detail, /bad 6/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Gate — plugin-validate (#115): Claude's own `claude plugin validate --json`, read by lib/core/plugin-validate.mjs.
// A stub `claude` script stands in for the CLI so every branch is reachable without it.
// ---------------------------------------------------------------------------

function fakeClaude(reportJson, { version = "9.9.9 (Claude Code)" } = {}) {
  const dir = tmp("propagate-release-fakeclaude-");
  const bin = path.join(dir, "claude");
  writeFileSync(path.join(dir, "report.json"), JSON.stringify(reportJson));
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\ncat "${path.join(dir, "report.json")}"\n`, { mode: 0o755 });
  return { dir, bin };
}
const pinnedReport = (extraWarnings = []) => ({
  success: true,
  manifest: { errors: [], warnings: [] },
  contents: [{ errors: [], warnings: [{ path: "directory", message: "1 component here was not read — x" }, ...extraWarnings] }],
  directory: { findings: [{ code: "ICON_MISSING", file: ".claude-plugin/plugin.json", blocking: false }] },
});

test("plugin-validate gate: the pinned report passes, and the detail says what was pinned", { tags: ["integration"] }, () => {
  const f = fakeClaude(pinnedReport());
  try {
    const g = gatePluginValidate({ skillDir: SKILL_DIR, claudeBin: f.bin });
    assert.equal(g.status, "passed", g.detail);
    assert.match(g.detail, /^claude plugin validate \(9\.9\.9\): passed · 1 pinned warning \(skills\/propagate\/SKILL\.md symlink, #98\) · directory: ICON_MISSING pinned, 0 tracked OS files$/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("plugin-validate gate: a NEW validator warning turns it red and quotes the warning", { tags: ["integration"] }, () => {
  const f = fakeClaude(pinnedReport([{ path: "root", message: "hooks/hooks.json declares an event this version does not know" }]));
  try {
    const g = gatePluginValidate({ skillDir: SKILL_DIR, claudeBin: f.bin });
    assert.equal(g.status, "failed", g.detail);
    assert.match(g.detail, /new validator warning: root: hooks\/hooks\.json declares an event this version does not know — fix it or pin it in KNOWN_WARNINGS/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("plugin-validate gate: a NEW plugin-directory finding is red too, and a report it cannot read is a failure, not a pass", { tags: ["integration"] }, () => {
  const withNew = pinnedReport();
  withNew.directory.findings.push({ code: "LICENSE_MISSING", file: "LICENSE", blocking: false });
  const f = fakeClaude(withNew);
  const bad = fakeClaude({ unexpected: "shape" });
  try {
    const g = gatePluginValidate({ skillDir: SKILL_DIR, claudeBin: f.bin });
    assert.equal(g.status, "failed", g.detail);
    assert.match(g.detail, /new plugin-directory finding: LICENSE_MISSING LICENSE — fix it or pin its code in KNOWN_DIRECTORY/);
    const u = gatePluginValidate({ skillDir: SKILL_DIR, claudeBin: bad.bin });
    assert.equal(u.status, "failed", u.detail);
    assert.match(u.detail, /unrecognised validator report shape/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
    rmSync(bad.dir, { recursive: true, force: true });
  }
});

test("plugin-validate gate: no claude CLI is SKIPPED, stated, and does not block the release", { tags: ["integration"] }, () => {
  const g = gatePluginValidate({ skillDir: SKILL_DIR, claudeBin: path.join(tmpdir(), "no-such-claude-binary") });
  assert.equal(g.status, "skipped");
  assert.equal(g.reason, "skipped — the claude CLI is not installed here");
  const result = runReleaseCheck({
    manifestsDir: SKILL_DIR, suiteDir: suiteFixture(`node -e "console.log('# tests 1'); console.log('# pass 1'); console.log('# fail 0')"`),
    skillDir: SKILL_DIR, upgradeDir: untaggedRepo(), claudeBin: path.join(tmpdir(), "no-such-claude-binary"),
    makePublicEnv: { ...hermeticEnv(), HOME: tmp("propagate-release-skip-"), PROPAGATE_STATE_DIR: path.join(tmp("propagate-release-skip2-"), "s") },
  });
  const pv = result.gates.find((x) => x.name === "plugin-validate");
  assert.equal(pv.status, "skipped");
  const others = result.gates.filter((x) => x.name !== "plugin-validate");
  assert.equal(result.overall, others.some((x) => x.status === "failed") ? "blocked" : others.some((x) => x.status === "could-not-run") ? "incomplete" : "ready", "a skipped gate must not change the verdict");
});

// ---------------------------------------------------------------------------
// Gate 3 — make-public --check (the REAL scripts/make-public.mjs, isolated HOME)
// ---------------------------------------------------------------------------

test("gate 3: no identity map is a legitimate could-not-run, not a failure and not a pass", { tags: ["integration"] }, () => {
  const home = tmp("propagate-release-nomap-");
  try {
    const g = gateMakePublicCheck({
      skillDir: SKILL_DIR,
      env: { ...hermeticEnv(), HOME: home, PROPAGATE_STATE_DIR: path.join(home, ".propagate") },
    });
    assert.equal(g.status, "could-not-run", g.detail || g.reason);
    assert.match(g.reason, /identity map/i);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 3: an empty identity map is its own distinct could-not-run reason", { tags: ["integration"] }, () => {
  const home = tmp("propagate-release-map-");
  try {
    const stateDir = path.join(home, ".propagate");
    mkdirSync(stateDir, { recursive: true });
    // Every real client-workspace name would need to be here too, but SEARCH_ROOTS
    // resolves against this isolated HOME (no ~/Documents/GitHub inside it), so the
    // watchlist is empty and an empty map legitimately satisfies it.
    writeFileSync(path.join(stateDir, "identity-map.json"), JSON.stringify({ names: {}, allow: [] }));
    const g = gateMakePublicCheck({
      skillDir: SKILL_DIR,
      env: { ...hermeticEnv(), HOME: home, PROPAGATE_STATE_DIR: stateDir },
    });
    // An empty map is rejected by make-public.mjs itself ("nothing would be
    // scrubbed") — assert THAT specific could-not-run, proving this test's
    // fixture is exercising the real refusal path rather than a fluke.
    assert.equal(g.status, "could-not-run", g.detail || g.reason);
    assert.match(g.reason, /empty/i);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 3: an unmapped watchlist directory is NAMED in the reason, not just counted", { tags: ["integration"] }, () => {
  // Found 2026-11-04: the refusal's first line is "1 WATCHLIST DIRECTORY IS UNMAPPED:" and the name is on the next
  // line, so a first-line reason named nothing. The reason is the first paragraph.
  const home = tmp("propagate-release-unmapped-");
  try {
    const stateDir = path.join(home, ".propagate");
    mkdirSync(stateDir, { recursive: true });
    const root = path.join(home, "Documents", "GitHub");
    mkdirSync(path.join(root, "zz-unmapped-probe"), { recursive: true });
    writeFileSync(path.join(stateDir, "identity-map.json"), JSON.stringify({ names: { "Some Client": "client-a" }, allow: [] }));
    // The watchlist is depth-1 under SEARCH_ROOTS, and the env var outranks config.yml (lib/core/config.mjs).
    const g = gateMakePublicCheck({
      skillDir: SKILL_DIR,
      env: { ...hermeticEnv(), HOME: home, PROPAGATE_STATE_DIR: stateDir, PROPAGATE_SEARCH_ROOTS: root },
    });
    assert.equal(g.status, "could-not-run", g.detail || g.reason);
    assert.match(g.reason, /UNMAPPED/, `premise: the fixture must hit the unmapped refusal, got: ${g.reason}`);
    assert.match(g.reason, /zz-unmapped-probe/, "the reason must name the directory");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// Gate 4 — stranger install (the REAL cli.mjs, isolated HOME, a throwaway
// demo workspace with one real declared edge so bootstrap has something to
// baseline)
// ---------------------------------------------------------------------------

test("gate 4: runs setup -> bootstrap --apply -> doctor and reports the real outcome, not an assumed one", { tags: ["integration"] }, () => {
  const g = gateStrangerInstall({ skillDir: SKILL_DIR });
  // Deliberately NOT asserting status === "passed": whether a synthetic fresh
  // workspace's doctor comes up clean is a fact about the rest of the tool,
  // not about this gate. What this gate must never do is claim "passed"
  // without having actually run doctor, or silently swallow a non-zero exit.
  assert.ok(["passed", "failed"].includes(g.status), `must be a real doctor result, got ${g.status}`);
  assert.ok(g.stages && typeof g.stages.doctor === "number", "must record doctor's actual exit code");
  if (g.status === "failed") {
    assert.match(g.detail, /doctor/i, "a failed stranger-install must name doctor as the point of failure");
  }
});

test("NEGATIVE CONTROL: a skillDir whose cli.mjs cannot even run must be could-not-run, not passed", { tags: ["integration"] }, () => {
  const dir = tmp("propagate-release-badcli-");
  try {
    // No cli.mjs at all under this fake skillDir.
    const g = gateStrangerInstall({ skillDir: dir });
    assert.notEqual(g.status, "passed", "a broken install must never read as a pass");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// The aggregate — runReleaseCheck combines the four without letting a
// could-not-run gate hide inside a "passed" summary.
// ---------------------------------------------------------------------------

test("runReleaseCheck: a could-not-run gate makes the run 'incomplete', never 'ready'", { tags: ["integration"] }, () => {
  const manifests = manifestFixture({ version: "9.9.9" });
  const suite = suiteFixture(`node -e "console.log('# tests 1'); console.log('# pass 1'); console.log('# fail 0')"`);
  const home = tmp("propagate-release-agg-");
  try {
    const result = runReleaseCheck({
      manifestsDir: manifests,
      hubMarketplacePath: hubPath(manifests),
      suiteDir: suite,
      skillDir: SKILL_DIR,
      upgradeDir: untaggedRepo(),
      makePublicEnv: { ...hermeticEnv(), HOME: home, PROPAGATE_STATE_DIR: path.join(home, ".propagate") },
    });
    assert.equal(result.gates.length, 8);
    const g3 = result.gates.find((g) => g.name === "make-public-check");
    assert.equal(g3.status, "could-not-run");
    assert.notEqual(result.overall, "ready", "could-not-run must never be summarized as ready");
    assert.equal(result.overall, result.gates.some((g) => g.status === "failed") ? "blocked" : "incomplete");
    assert.notEqual(result.exitCode, 0, "an incomplete or blocked run must not exit 0");
  } finally {
    rmSync(manifests, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(suite, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// The per-gate record is the COMMAND's to write (releaseCmd), never the aggregate's: these tests call runReleaseCheck with
// fixtures all over, and a write from there would put a line in whatever state dir the environment names
// (rule:safety-flag-needs-a-test: assert the side effect by snapshotting the artifact, not by reading a flag).
function treeSnapshot(dir) {
  const out = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.push(f + "\n" + readFileSync(f, "utf8")); } };
  walk(dir);
  return out.sort().join("\n--\n");
}
test("runReleaseCheck alone writes no state: the state dir is byte-identical before and after, and release.mjs does not import the recorder", { tags: ["integration"] }, () => {
  const manifests = manifestFixture({ version: "9.9.9" });
  const suite = suiteFixture(`node -e "console.log('# tests 1'); console.log('# pass 1'); console.log('# fail 0')"`);
  const home = tmp("propagate-release-nowrite-");
  const stateDir = path.join(home, "state");
  mkdirSync(stateDir, { recursive: true });
  const before = treeSnapshot(stateDir);
  const prev = process.env.PROPAGATE_STATE_DIR;
  process.env.PROPAGATE_STATE_DIR = stateDir;
  try {
    const result = runReleaseCheck({ manifestsDir: manifests, hubMarketplacePath: hubPath(manifests), suiteDir: suite, skillDir: SKILL_DIR, upgradeDir: untaggedRepo(),
      makePublicEnv: { ...hermeticEnv(), HOME: home, PROPAGATE_STATE_DIR: path.join(home, ".propagate") } });
    assert.equal(result.gates.length, 8, "the aggregate really ran");
    assert.equal(treeSnapshot(stateDir), before, "runReleaseCheck must not write into the state dir");
    assert.equal(existsSync(path.join(stateDir, "release-checks.jsonl")), false);
  } finally {
    if (prev === undefined) delete process.env.PROPAGATE_STATE_DIR; else process.env.PROPAGATE_STATE_DIR = prev;
    for (const d of [manifests, suite, home]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  assert.doesNotMatch(readFileSync(path.join(SKILL_DIR, "lib", "core", "release.mjs"), "utf8"), /release-record/, "the write belongs to the command layer");
});

// ---------------------------------------------------------------------------
// CLI dispatch — thin arm only (plan D7): argv parsing and usage, not gate
// logic (that is covered above against the lib module directly).
// ---------------------------------------------------------------------------

test("cli: `release` with no --check is a usage error, not a silent no-op", { tags: ["integration"] }, () => {
  const r = spawnSync(process.execPath, [CLI, "release"], { env: hermeticEnv(), encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /--check/);
});

test("cli: release exports only the --check entry point — no publish flag exists to invoke", { tags: ["integration"] }, () => {
  // Not "the string --apply never appears" (gateStrangerInstall legitimately
  // shells out to `bootstrap --apply` to exercise the documented install
  // sequence) — the real property is that runReleaseCheck's own signature
  // carries no apply/publish/push knob a caller could flip.
  const src = readFileSync(path.join(SKILL_DIR, "lib", "core", "release.mjs"), "utf8");
  const fnBody = src.slice(src.indexOf("export function runReleaseCheck"));
  const optsBlock = fnBody.slice(0, fnBody.indexOf(") {"));
  assert.doesNotMatch(optsBlock, /apply|publish|push|write/i, `runReleaseCheck's own options must not accept a write flag:\n${optsBlock}`);
});

// The map this run WROTE is checked before the gate passes (2026-10-17). The suite runs against the map on
// disk before the rewrite, so v0.15.28's bad recording passed its own gate and turned main red a release
// later. A stub map test that fails must fail the gate; one that passes must not.
function impactFixtureWithMapTest(passes) {
  const dir = impactFixture(`node -e "console.log('ℹ tests 1'); console.log('ℹ pass 1'); console.log('ℹ fail 0')"`);
  mkdirSync(path.join(dir, "tests", "unit"), { recursive: true });
  writeFileSync(path.join(dir, "tests", "unit", "test-impact.test.mjs"),
    `import { test } from "node:test";\nimport assert from "node:assert/strict";\n` +
    `test("map floors", () => { assert.ok(${passes ? "true" : "false"}, "processes were recorded with no owner"); });\n`);
  return dir;
}

test("gate 2: a freshly written impact map that fails its own test FAILS the gate, naming why", { tags: ["integration"] }, () => {
  const dir = impactFixtureWithMapTest(false);
  try {
    const g = gateSuite({ skillDir: dir, env: noRecordEnv() });
    assert.equal(g.status, "failed", g.detail);
    assert.match(g.detail, /map this run wrote fails its own check/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 2: a freshly written impact map that passes its own test leaves the gate green", { tags: ["integration"] }, () => {
  const dir = impactFixtureWithMapTest(true);
  try {
    const g = gateSuite({ skillDir: dir, env: noRecordEnv() });
    assert.equal(g.status, "passed", g.detail);
    assert.doesNotMatch(g.detail, /fails its own check/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// Gate 1: a hub without propagate is "not a delivery path" ONLY when this skillDir is served in place
// (a directory marketplace whose realpath is the skillDir, with propagate@<it> installed). Fixtures only;
// the real ~/.claude is never read.
function claudeRecords(dir, marketplacePath) {
  const known = path.join(dir, "known_marketplaces.json");
  const installed = path.join(dir, "installed_plugins.json");
  writeFileSync(known, JSON.stringify({ local: { source: { source: "directory", path: marketplacePath } } }));
  writeFileSync(installed, JSON.stringify({ plugins: { "propagate@local": [{ scope: "user", installPath: "/x", version: "0.1.0" }] } }));
  return { knownMarketplacesPath: known, installedPluginsPath: installed };
}

test("gate 1: a hub without propagate, while THIS repo is served in place, is 'not a delivery path', not UNCHECKED", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ hubEntryName: "renamed-somehow" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir), ...claudeRecords(dir, dir) });
    assert.equal(g.status, "passed", JSON.stringify(g));
    assert.match(g.detail, /not a delivery path: propagate loads in place from marketplace "local"/);
    assert.doesNotMatch(g.detail, /UNCHECKED/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1: a hub without propagate while a DIFFERENT directory is the marketplace stays UNCHECKED", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ hubEntryName: "renamed-somehow" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir), ...claudeRecords(dir, tmpdir()) });
    assert.match(g.detail, /UNCHECKED/);
    assert.doesNotMatch(g.detail, /not a delivery path/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// #568: a marketplace OTHER than this repo's own that lists propagate is a manifest too. Fixtures only.
function externalListing(dir, { version, entrySource = "./propagate", target = dir, kind = "directory" } = {}) {
  const ext = path.join(dir, "ext");
  mkdirSync(path.join(ext, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(ext, ".claude-plugin", "marketplace.json"), JSON.stringify({ plugins: [{ name: "propagate", source: entrySource, version }] }));
  if (kind === "directory") symlinkSync(target, path.join(ext, "propagate"));
  const known = path.join(dir, "known_marketplaces.json");
  const entry = kind === "directory" ? { source: { source: "directory", path: ext } } : { source: { source: kind, repo: "x/y" }, installLocation: ext };
  writeFileSync(known, JSON.stringify({ ext: entry }));
  return { knownMarketplacesPath: known, installedPluginsPath: path.join(dir, "installed_plugins.json") };
}

test("gate 1 #568: an external marketplace listing propagate at VERSION, as a directory of this repo, passes and is named", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ version: "1.2.3" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir), ...externalListing(dir, { version: "1.2.3" }) });
    assert.equal(g.status, "passed", JSON.stringify(g));
    assert.match(g.detail, /marketplace "ext" lists 1\.2\.3 from this repo/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1 #568: an external listing whose version differs from VERSION fails, naming both", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ version: "1.2.3" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir), ...externalListing(dir, { version: "1.2.2" }) });
    assert.equal(g.status, "failed", JSON.stringify(g));
    assert.match(g.detail, /marketplace "ext" lists propagate 1\.2\.2, VERSION is 1\.2\.3/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1 #568: an external listing that points at ANOTHER directory fails: it serves a different copy", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ version: "1.2.3" });
  const elsewhere = tmp("propagate-release-elsewhere-");
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir), ...externalListing(dir, { version: "1.2.3", target: elsewhere }) });
    assert.equal(g.status, "failed", JSON.stringify(g));
    assert.match(g.detail, /not this repo: it serves a different copy/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(elsewhere, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1 #568: an external listing from a github (cached) source fails even at the right version: the 0.15.16 failure", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ version: "1.2.3" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir), ...externalListing(dir, { version: "1.2.3", kind: "github", entrySource: "./" }) });
    assert.equal(g.status, "failed", JSON.stringify(g));
    assert.match(g.detail, /from a github source \(a cached copy\), not a directory/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("gate 1 #568: a fixture skillDir is never judged against the machine's own marketplaces", { tags: ["integration"] }, () => {
  const dir = manifestFixture({ version: "1.2.3" });
  try {
    const g = gateVersionManifests({ skillDir: dir, hubMarketplacePath: hubPath(dir) });
    assert.equal(g.status, "passed", JSON.stringify(g));
    assert.doesNotMatch(g.detail, /marketplace "/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
