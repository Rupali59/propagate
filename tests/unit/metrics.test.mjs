/**
 * lib/metrics.mjs — persisting what `doctor` already computes
 * (docs/OBSERVABILITY.md §6 step 1).
 *
 * All file-touching tests use a temp path passed explicitly as
 * `metricsPath` — never the module's default METRICS_PATH, which (like
 * STATE_PATH/WATCHER_LOG in lib/config.mjs) resolves to the real skill dir
 * unless PROPAGATE_STATE_DIR is set. Same discipline as tests/state-gc.test.mjs
 * and tests/config-state-dir.test.mjs; see GOTCHAS G10.
 */
// @size medium — starts processes (CLI or script); run when affected

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  EXPECTATIONS,
  UNCALIBRATED,
  evaluateExpectations,
  detectVanishedKeys,
  appendMetricsRecord,
  readMetricsRecords,
  readLastMetricsRecord,
  trimMetricsFile,
} from "../../lib/report/metrics.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const CLI_PATH = fileURLToPath(new URL("../../cli.mjs", import.meta.url));

async function tempMetricsPath() {
  const dir = await mkdtemp(path.join(tmpdir(), "metrics-"));
  return path.join(dir, "metrics.jsonl");
}

/** A metrics object that satisfies every calibrated EXPECTATIONS entry. */
function cleanMetrics(overrides = {}) {
  return {
    "workspaces.discovered": 1,
    "sidecars.loaded": 3,
    "sidecars.rejected": 0,
    "sidecars.problems": 0,
    "ledger.unknown_types": 0,
    "ledger.malformed": 0,
    // 2026-08-17: the graph metrics are 0-when-clean and NULL when the
    // derivation did not run, so a clean fixture must state 0 explicitly.
    // Omitting them would leave them undefined, which the expectations
    // deliberately treat as a violation — see the null-attribution test below.
    "graph.cycles": 0,
    "graph.duplicate_pairs": 0,
    "rows.open": 5,
    "decisions.entries": 2,
    "decisions.with_tokens": 2,
    "plist.watchpaths": 1,
    "state.tracked_files": 10,
    "doctor.duration_ms": 450,
    // #216: the untriaged-gotcha ratchet. A NUMBER at its baseline is clean; absent or null is could-not-run.
    "gotchas.untriaged": 692,
    // plan budget-2: null = registry not resolved (stated on an info line); 0 = measured clean.
    "instructions.unexcepted_over": 0,
    "instructions.stale_exceptions": 0,
    "instructions.over_ceiling": 0,
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. A run appends exactly one record, with all declared keys present.
// ─────────────────────────────────────────────────────────────────────────────

test("appendMetricsRecord appends exactly one record with ts/run_id/metrics", { tags: ["integration"] }, async () => {
  const metricsPath = await tempMetricsPath();
  const metrics = cleanMetrics();
  const record = await appendMetricsRecord(metrics, { metricsPath });

  assert.ok(record.ts, "record carries a ts");
  assert.ok(record.run_id, "record carries a run_id");
  assert.deepEqual(record.metrics, metrics);

  const raw = await readFile(metricsPath, "utf8");
  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 1, "exactly one JSON line appended");

  const parsed = JSON.parse(lines[0]);
  assert.ok(parsed.ts);
  assert.ok(parsed.run_id);
  for (const key of Object.keys(metrics)) {
    assert.ok(key in parsed.metrics, `declared key ${key} present in the persisted record`);
  }
});

test("appendMetricsRecord called twice appends two distinct records", { tags: ["integration"] }, async () => {
  const metricsPath = await tempMetricsPath();
  await appendMetricsRecord(cleanMetrics({ "rows.open": 1 }), { metricsPath });
  await appendMetricsRecord(cleanMetrics({ "rows.open": 2 }), { metricsPath });

  const records = await readMetricsRecords(metricsPath);
  assert.equal(records.length, 2);
  assert.notEqual(records[0].run_id, records[1].run_id);
  assert.equal(records[1].metrics["rows.open"], 2);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. The record lands under PROPAGATE_STATE_DIR when set (via `doctor`).
// ─────────────────────────────────────────────────────────────────────────────

test("doctor writes metrics.jsonl under PROPAGATE_STATE_DIR, not the production skill dir", { tags: ["integration"] }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "metrics-doctor-root-"));
  const stateDir = await mkdtemp(path.join(tmpdir(), "metrics-doctor-state-"));
  await writeFile(path.join(root, ".propagates.yml"), "workspace: true\nsources: {}\n", "utf8");

  const result = spawnSync(process.execPath, [CLI_PATH, "doctor", "--full"], {
    cwd: root,
    encoding: "utf8",
    env: { ...hermeticEnv(), PROPAGATE_SEARCH_ROOTS: root, PROPAGATE_STATE_DIR: stateDir },
  });

  const metricsPath = path.join(stateDir, "metrics.jsonl");
  assert.ok(existsSync(metricsPath), `metrics.jsonl created under PROPAGATE_STATE_DIR (doctor stdout: ${result.stdout})`);

  const records = await readMetricsRecords(metricsPath);
  assert.equal(records.length, 1);
  assert.equal(records[0].metrics["workspaces.discovered"], 1);
  assert.match(result.stdout, /metrics recorded/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Each equality/non-zero expectation fires on a violating fixture and
//    passes on a clean one.
// ─────────────────────────────────────────────────────────────────────────────

test("evaluateExpectations: clean metrics produce zero violations", { tags: ["integration"] }, () => {
  const violations = evaluateExpectations(cleanMetrics());
  assert.deepEqual(violations, []);
});

test("graph.cycles fires on a real cycle, with the pair named", { tags: ["integration"] }, () => {
  const violations = evaluateExpectations(cleanMetrics({ "graph.cycles": 1 }), undefined, {
    graphCycleMembers: ["a/spec.md <-> b/spec.md"],
  });
  const hit = violations.find((v) => v.key === "graph.cycles");
  assert.ok(hit, "the cycle expectation fires");
  assert.equal(hit.observed, 1);
  assert.match(hit.detail, /a\/spec\.md <-> b\/spec\.md/, "a bare count is not actionable — name the members");
});

test("a graph metric that did NOT run reads as a violation, not as clean", { tags: ["integration"] }, () => {
  // The whole point of null-instead-of-0 (rule:discernment-checks §2). If the
  // derivation never ran, "0 cycles" would be an assertion about a graph
  // nobody built.
  //
  // FAILING INPUT: initialise graphCycles to 0 instead of null in doctor —
  // this test then goes green while asserting nothing, which is why the detail
  // string is asserted too, not just the violation's presence.
  for (const absent of [null, undefined]) {
    const violations = evaluateExpectations(cleanMetrics({ "graph.cycles": absent }));
    const hit = violations.find((v) => v.key === "graph.cycles");
    assert.ok(hit, `an absent derivation (${absent}) must violate, never pass`);
    assert.match(hit.detail, /did not run/, "and must say WHY it is absent");
  }
});

test("evaluateExpectations: workspaces.discovered < 1 violates N7's expectation", { tags: ["integration"] }, () => {
  const violations = evaluateExpectations(cleanMetrics({ "workspaces.discovered": 0 }));
  const hit = violations.find((v) => v.key === "workspaces.discovered");
  assert.ok(hit, "N7 expectation fires");
  assert.equal(hit.observed, 0);
  assert.match(hit.basis, /N7/);
});

test("evaluateExpectations: decisions.with_tokens != decisions.entries violates N12's expectation", { tags: ["integration"] }, () => {
  const violations = evaluateExpectations(cleanMetrics({ "decisions.entries": 8, "decisions.with_tokens": 0 }));
  const hit = violations.find((v) => v.key === "decisions.with_tokens");
  assert.ok(hit, "N12 expectation fires");
  assert.match(hit.basis, /N12/);
});

test("evaluateExpectations: ledger.unknown_types > 0 violates N1's expectation", { tags: ["integration"] }, () => {
  const violations = evaluateExpectations(cleanMetrics({ "ledger.unknown_types": 3 }));
  const hit = violations.find((v) => v.key === "ledger.unknown_types");
  assert.ok(hit);
  assert.equal(hit.observed, 3);
  assert.match(hit.basis, /N1/);
});

test("evaluateExpectations: sidecars.rejected > 0 violates N9's expectation", { tags: ["integration"] }, () => {
  const violations = evaluateExpectations(cleanMetrics({ "sidecars.rejected": 1 }));
  const hit = violations.find((v) => v.key === "sidecars.rejected");
  assert.ok(hit);
  assert.match(hit.basis, /N9/);
});

// ─────────────────────────────────────────────────────────────────────────────
// GOTCHAS G20: EXPECTATIONS is the sole assertion mechanism for its four
// subjects. This is the unit-level equivalent of "violate all subjects at
// once" — doctor's own architecture makes a true end-to-end all-five-at-once
// fixture impossible (workspaces.discovered == 0 means the per-workspace loop
// that feeds ledger.unknown_types/sidecars.rejected never runs at all), so
// the exhaustive count-violations check is done directly against
// evaluateExpectations() instead. tests/doctor.test.mjs covers the
// end-to-end "one ✗ per defect" shape for each subject individually, plus
// plist.watchpaths staying single-sourced via the inline check.
// ─────────────────────────────────────────────────────────────────────────────

test("evaluateExpectations: a metrics object violating every equality EXPECTATIONS entry at once returns exactly one violation per key", { tags: ["integration"] }, () => {
  const violations = evaluateExpectations(
    cleanMetrics({
      "workspaces.discovered": 0,
      "decisions.entries": 8,
      "decisions.with_tokens": 0,
      "ledger.unknown_types": 3,
      "sidecars.rejected": 2,
      // 2026-08-17: +2 graph entries.
      "graph.cycles": 1,
      "graph.duplicate_pairs": 1,
    }),
  );
  assert.equal(violations.length, 6, "exactly one violation per EXPECTATIONS entry — no duplicates, none missed");
  const keys = violations.map((v) => v.key).sort();
  assert.deepEqual(keys, [
    "decisions.with_tokens",
    "graph.cycles",
    "graph.duplicate_pairs",
    "ledger.unknown_types",
    "sidecars.rejected",
    "workspaces.discovered",
  ]);
});

test("evaluateExpectations: detail() carries the exact-offender context, matching what the retired inline check() used to print", { tags: ["integration"] }, () => {
  const context = {
    searchRoots: ["/tmp/root-a", "/tmp/root-b"],
    decisionsPath: "/tmp/docs/DECISIONS.md",
    decisionsZeroEntries: ["2026-08-02 missing tokens"],
    ledgerUnknownTypesDetails: ['/tmp/ws/docs/PROPAGATION_LEDGER.jsonl: "not-a-real-type"×1 — unknown to readLedger'],
    sidecarsRejectedDetails: ["ws/.propagates.yml: trailing slash not allowed"],
  };
  const violations = evaluateExpectations(
    cleanMetrics({
      "workspaces.discovered": 0,
      "decisions.entries": 1,
      "decisions.with_tokens": 0,
      "ledger.unknown_types": 1,
      "sidecars.rejected": 1,
    }),
    EXPECTATIONS,
    context,
  );

  const byKey = Object.fromEntries(violations.map((v) => [v.key, v]));
  assert.match(byKey["workspaces.discovered"].detail, /root-a.*root-b/);
  assert.match(byKey["decisions.with_tokens"].detail, /DECISIONS\.md/);
  assert.match(byKey["decisions.with_tokens"].detail, /missing tokens/);
  assert.match(byKey["ledger.unknown_types"].detail, /PROPAGATION_LEDGER\.jsonl/);
  assert.match(byKey["ledger.unknown_types"].detail, /"not-a-real-type"×1/);
  assert.match(byKey["sidecars.rejected"].detail, /trailing slash not allowed/);
});

test("evaluateExpectations: a missing detail() context degrades to an empty string, never throws", { tags: ["integration"] }, () => {
  const violations = evaluateExpectations(cleanMetrics({ "workspaces.discovered": 0 }));
  const hit = violations.find((v) => v.key === "workspaces.discovered");
  assert.ok(hit);
  assert.equal(typeof hit.detail, "string");
});

// plist.watchpaths is deliberately NOT in EXPECTATIONS (GOTCHAS G20): the
// inline "plist WatchPaths matches discovered workspaces" check in cli.mjs
// does exact set-equality (missing/extra paths), which a count floor
// (`plist.watchpaths >= workspaces.discovered`) cannot replace — a
// wrong-but-same-sized set would pass the floor while failing the real
// check. That check stayed inline and is exercised in tests/doctor.test.mjs,
// not here.

test("EXPECTATIONS table holds only sole-source assertions (no invented extras, no plist.watchpaths)", { tags: ["integration"] }, () => {
  // The list is enumerated rather than counted so that ADDING an expectation is a
  // deliberate edit here, with a reason, instead of a number quietly incrementing.
  //
  // 2026-08-15: +2 doc-structure entries. Both are sole-source (nothing else asserts
  // them), both carry a dated basis, and both have a constructed failing input in
  // tests/doc-expectations.test.mjs — the bar this guard exists to enforce. The
  // prose-only one is a RATCHET (<=107) rather than an equality, because asserting 0
  // would print 107 findings on day one and a wall of expected failures is where a real
  // one hides (G23).
  //
  // 2026-09-30: +3 from PR-029, and a fourth was tried and REVERTED the same day.
  // Every UNCALIBRATED entry had said "needs history to calibrate against" while the
  // history was one run; there are now 1,092 records, so the blocker they named lifted.
  //   `ledger.malformed == 0`      — 0 on all 1,092 records since 2026-08-13.
  //   `doctor.duration_ms < 30min` — deliberately NOT OBSERVABILITY's p95 < 5s, which
  //     95.8% of runs miss: a permanently-red doctor gets ignored. 30 min is ~5x p99
  //     and below all four real outliers, so it is the first thing that can fail on N91.
  //   `sidecars.problems <= 2`     — a ratchet, since 45 of 1,092 runs are non-zero.
  // NOT ADDED: `sidecars.loaded >= 40`. Derived from this machine's 47-53 band, it broke
  // 11 tests immediately — a fixture loads ONE sidecar — and would fail doctor on any
  // smaller real install. A threshold derived from one machine's SCALE is not global;
  // rule:enforcement-watches-itself §3, inverted. It stays UNCALIBRATED with that
  // recorded, and tests/unit/metrics-calibration.test.mjs pins the reversal.
  //
  // 2026-08-17: +2 graph-structure entries. Both are sole-source — doctor
  // deliberately does NOT also carry an inline check() for either (that would
  // be the G20 double-print), and the graph derivation shares the existing
  // "reconcile completes" check rather than adding a label of its own. Both
  // have a constructed failing input in tests/graph.test.mjs (the X<->Y cycle
  // fixture and the twice-declared pair) and a dated basis naming the real
  // instance found on the tree the day they landed.
  const keys = EXPECTATIONS.map((e) => e.key).sort();
  assert.deepEqual(keys, [
    "decisions.with_tokens",
    "docs.supersedes_unresolvable",
    "docs.supersession_prose_only",
    "doctor.duration_ms",
    "gotchas.untriaged",
    "graph.cycles",
    "graph.duplicate_pairs",
    "instructions.over_ceiling",
    "instructions.stale_exceptions",
    "instructions.unexcepted_over",
    "ledger.malformed",
    "ledger.unknown_types",
    "sidecars.problems",
    "sidecars.rejected",
    "workspaces.discovered",
  ]);
  for (const exp of EXPECTATIONS) {
    assert.ok(exp.basis && exp.basis.length > 20, `${exp.key} carries a real basis, not a placeholder`);
    assert.ok(exp.describe, `${exp.key} carries a human-readable description`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. A metric key present in the previous record and absent now is reported
//    as a violation, distinct from an out-of-range value (R6).
// ─────────────────────────────────────────────────────────────────────────────

test("detectVanishedKeys: a key present before and missing now is reported", { tags: ["integration"] }, () => {
  const previous = { "rows.open": 5, "sidecars.loaded": 3 };
  const current = { "rows.open": 5 };
  const vanished = detectVanishedKeys(current, previous);
  assert.deepEqual(vanished, ["sidecars.loaded"]);
});

test("detectVanishedKeys: identical key sets report nothing vanished", { tags: ["integration"] }, () => {
  const previous = { "rows.open": 5, "sidecars.loaded": 3 };
  const current = { "rows.open": 6, "sidecars.loaded": 3 };
  assert.deepEqual(detectVanishedKeys(current, previous), []);
});

test("detectVanishedKeys: no previous record (first run) reports nothing vanished, not a false alarm", { tags: ["integration"] }, () => {
  assert.deepEqual(detectVanishedKeys({ "rows.open": 5 }, null), []);
  assert.deepEqual(detectVanishedKeys({ "rows.open": 5 }, undefined), []);
});

test("doctor reports a vanished metric distinctly from an out-of-range value", { tags: ["integration"] }, async () => {
  const metricsPath = await tempMetricsPath();
  // Seed a previous record with a key the current run will not emit.
  await appendMetricsRecord({ ...cleanMetrics(), "a.metric.that.will.vanish": 42 }, { metricsPath });

  const previous = await readLastMetricsRecord(metricsPath);
  const current = cleanMetrics(); // does not carry "a.metric.that.will.vanish"
  const vanished = detectVanishedKeys(current, previous.metrics);
  assert.deepEqual(vanished, ["a.metric.that.will.vanish"]);

  // And it must not ALSO surface as an expectation violation — those are two
  // different checks reporting two different facts.
  const violations = evaluateExpectations(current);
  assert.deepEqual(violations, [], "an unrelated vanished custom metric does not trip the calibrated table");
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. An `uncalibrated` expectation records the metric and does NOT produce a
//    false alert.
// ─────────────────────────────────────────────────────────────────────────────

test("UNCALIBRATED metrics are recorded (declared) but never asserted", { tags: ["integration"] }, () => {
  assert.ok(UNCALIBRATED.length > 0, "at least one metric is explicitly deferred");
  const calibratedKeys = new Set(EXPECTATIONS.map((e) => e.key));
  for (const u of UNCALIBRATED) {
    assert.ok(!calibratedKeys.has(u.key), `${u.key} must not appear in both EXPECTATIONS and UNCALIBRATED`);
    assert.ok(u.reason && u.reason.length > 10, `${u.key} carries a real reason, not a placeholder`);
  }
});

test("an extreme value on an uncalibrated metric produces zero violations (no invented threshold)", { tags: ["integration"] }, () => {
  // rows.open is uncalibrated — an enormous value must not fire anything,
  // because no basis for a threshold exists yet (G3/G16: an invented
  // threshold that false-positives is worse than none).
  const violations = evaluateExpectations(cleanMetrics({ "rows.open": 999999, "doctor.duration_ms": 999999 }));
  assert.deepEqual(violations, []);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. The file is trimmed at the cap and keeps the newest records.
// ─────────────────────────────────────────────────────────────────────────────

test("trimMetricsFile keeps only the newest `cap` records, dropping the oldest", { tags: ["integration"] }, async () => {
  const metricsPath = await tempMetricsPath();
  const cap = 5;
  for (let i = 0; i < 8; i++) {
    await appendMetricsRecord(cleanMetrics({ "rows.open": i }), { metricsPath, runId: `run-${i}`, cap });
  }
  const records = await readMetricsRecords(metricsPath);
  assert.equal(records.length, cap, "trimmed to the cap after each append");
  const openValues = records.map((r) => r.metrics["rows.open"]);
  assert.deepEqual(openValues, [3, 4, 5, 6, 7], "kept the newest records, dropped the oldest");
});

test("trimMetricsFile is a no-op under the cap", { tags: ["integration"] }, async () => {
  const metricsPath = await tempMetricsPath();
  await appendMetricsRecord(cleanMetrics(), { metricsPath, cap: 100 });
  await appendMetricsRecord(cleanMetrics(), { metricsPath, cap: 100 });
  const dropped = await trimMetricsFile(metricsPath, 100);
  assert.equal(dropped, 0);
  const records = await readMetricsRecords(metricsPath);
  assert.equal(records.length, 2);
});

test("trimMetricsFile on a nonexistent file is a no-op, never throws", { tags: ["integration"] }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "metrics-notrim-"));
  const dropped = await trimMetricsFile(path.join(dir, "does-not-exist.jsonl"), 10);
  assert.equal(dropped, 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// readMetricsRecords tolerance
// ─────────────────────────────────────────────────────────────────────────────

test("readMetricsRecords skips malformed lines rather than throwing (same tolerance as ledger reads)", { tags: ["integration"] }, async () => {
  const metricsPath = await tempMetricsPath();
  await writeFile(
    metricsPath,
    [JSON.stringify({ ts: "t", run_id: "a", metrics: cleanMetrics() }), "{not valid json", ""].join("\n"),
    "utf8",
  );
  const records = await readMetricsRecords(metricsPath);
  assert.equal(records.length, 1);
});

test("readMetricsRecords on a nonexistent file returns an empty array, not a throw", { tags: ["integration"] }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "metrics-noexist-"));
  const records = await readMetricsRecords(path.join(dir, "nope.jsonl"));
  assert.deepEqual(records, []);
});

// ── instructions.unexcepted_over carries an action (Overview lane, 2026-10-16) ───────────────

test("the instruction-budget red names the file to edit: the violation carries an open action, and no other violation grows the key", { tags: ["integration"] }, () => {
  // The Health row for this check read "no action mapped" beside a sentence that names
  // scripts/execution/instruction-budget.yml. The fix lives in that file, so the expectation
  // carries it as data and evaluateExpectations passes it through to the renderer.
  const base = { "instructions.unexcepted_over": null, "instructions.stale_exceptions": null, "instructions.over_ceiling": null, "instructions.chars.max": null };
  const over = evaluateExpectations({ ...base, "instructions.unexcepted_over": 3 }).find((v) => v.key === "instructions.unexcepted_over");
  assert.ok(over, "the expectation did not fire on 3 unexcepted dirs, so this test cannot see the action");
  assert.deepEqual(over.action, { kind: "open", target: "scripts/execution/instruction-budget.yml" });
  // The other two instruction reds are NOT given it here: the brief maps one check, and an
  // action on a check that did not ask for one would be a claim nobody made.
  const stale = evaluateExpectations({ ...base, "instructions.stale_exceptions": 2 }).find((v) => v.key === "instructions.stale_exceptions");
  assert.ok(stale, "stale_exceptions did not fire");
  assert.equal("action" in stale, false, "an expectation with no action must not grow the key (existing deepEqual consumers)");
});
