/**
 * Tests for lib/core/costs.mjs, hooks/subagent-cost.mjs and scripts/costs-backfill.mjs
 * (propagate#188).
 *
 * Isolation: every test builds fixtures in a fresh tmpdir and points PROPAGATE_STATE_DIR and
 * PROPAGATE_SAMPLES_PATH at it. The real ~/.propagate and the real samples file are never
 * touched. The hook and the back-fill tool run as subprocesses with that env.
 *
 * Run: `PROPAGATE_STATE_DIR="${TMPDIR:-/tmp}/propagate-test-state" node --test tests/unit/costs.test.mjs`
 */
// @size medium — starts processes (hook and back-fill CLI); run when affected

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir, readFile, readdir } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { summarizeTranscript, readingAt, buildCostRow } from "../../lib/core/costs.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.resolve("hooks/subagent-cost.mjs");
const BACKFILL = path.resolve("scripts/costs-backfill.mjs");

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "costs-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function asst(id, ts, u, model = "claude-sonnet-5-5") {
  return {
    type: "assistant",
    timestamp: ts,
    message: {
      id,
      model,
      usage: {
        input_tokens: u[0],
        output_tokens: u[1],
        cache_creation_input_tokens: u[2],
        cache_read_input_tokens: u[3],
      },
    },
  };
}

/** Two calls (m1 appears on two lines, as real transcripts repeat it per content block). */
const LINES = [
  { type: "user", timestamp: "2026-11-06T06:00:00.000Z", message: { role: "user", content: "go" } },
  asst("m1", "2026-11-06T06:01:00.000Z", [2, 100, 1000, 10]),
  asst("m1", "2026-11-06T06:01:00.500Z", [2, 100, 1000, 10]),
  asst("m2", "2026-11-06T06:03:00.000Z", [3, 50, 200, 2000]),
  { type: "user", timestamp: "2026-11-06T06:04:00.000Z", message: { role: "user", content: "done" } },
];

async function writeTranscript(dir, name, lines, meta = { agentType: "general-purpose", description: "Do #188 thing", model: "sonnet" }) {
  const sub = path.join(dir, "proj", "sess1", "subagents");
  await mkdir(sub, { recursive: true });
  const p = path.join(sub, `agent-${name}.jsonl`);
  await writeFile(p, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  if (meta) await writeFile(p.replace(/\.jsonl$/, ".meta.json"), JSON.stringify(meta));
  return p;
}

function sampleLine(t, over = {}) {
  return JSON.stringify({ t, ok: true, week_pct: 50, cc_cost_week: 100, ...over });
}

function env(dir, extra = {}) {
  return {
    ...hermeticEnv(),
    PROPAGATE_STATE_DIR: path.join(dir, "state"),
    PROPAGATE_SAMPLES_PATH: path.join(dir, "samples.jsonl"),
    ...extra,
  };
}

function runHook(dir, stdin, extra = {}) {
  return spawnSync(process.execPath, [HOOK], { input: stdin, encoding: "utf8", env: env(dir, extra), timeout: 30000 });
}

function costsDirOf(dir) {
  return path.join(dir, "state", "costs");
}

function readRows(dir) {
  const d = costsDirOf(dir);
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f))
    .flatMap((f) => readFileSync(path.join(d, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
}

/** Every byte of the state dir, as one string, or "<absent>". */
function storeSnapshot(dir) {
  const root = path.join(dir, "state");
  if (!existsSync(root)) return "<absent>";
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        out.push(`DIR ${p}`);
        walk(p);
      } else out.push(`FILE ${p}\n${readFileSync(p, "utf8")}`);
    }
  };
  walk(root);
  return out.join("\n");
}

function payloadFor(p, over = {}) {
  return JSON.stringify({
    session_id: "sess1",
    agent_id: path.basename(p, ".jsonl").replace(/^agent-/, ""),
    agent_type: "general-purpose",
    agent_transcript_path: p,
    hook_event_name: "SubagentStop",
    stop_hook_active: false,
    ...over,
  });
}

// ---------------------------------------------------------------------------

test("summarizeTranscript: a message id repeated across lines is counted once", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const p = await writeTranscript(dir, "dup", LINES);
    const s = summarizeTranscript(p);
    // m1 once (not twice) + m2: 2 calls.
    assert.equal(s.api_calls, 2, "api_calls must count unique message ids");
    assert.deepEqual(s.usage, { input: 5, output: 150, cache_create: 1200, cache_read: 2010 });
    assert.deepEqual(s.models, ["claude-sonnet-5-5"]);
    assert.equal(s.start, "2026-11-06T06:00:00.000Z");
    assert.equal(s.end, "2026-11-06T06:04:00.000Z");
  });
});

test("summarizeTranscript: unreadable and empty are reported as such, never as zeros", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const missing = summarizeTranscript(path.join(dir, "nope.jsonl"));
    assert.equal(missing.unreadable, true);
    assert.equal(missing.usage, undefined, "an unreadable file must not carry a usage object");

    const p = await writeTranscript(dir, "empty", [LINES[0], "not json at all", LINES[4]]);
    const empty = summarizeTranscript(p);
    assert.equal(empty.empty, true);
    assert.equal(empty.usage, undefined);
    assert.equal(empty.malformed, 1);

    const row = buildCostRow({ agent_id: "x" }, {}, missing, { missing: "r" }, { missing: "r" });
    assert.equal(row.usage, null);
    assert.equal(row.api_calls, null);
    assert.match(row.summary_status, /^unreadable/);
    const row2 = buildCostRow({ agent_id: "x" }, {}, empty, { missing: "r" }, { missing: "r" });
    assert.match(row2.summary_status, /^empty/);
  });
});

test("readingAt: latest ok non-zero line at or before ts; skips cc_cost_week 0; missing when older than 6h", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const f = path.join(dir, "samples.jsonl");
    await writeFile(
      f,
      [
        sampleLine("2026-11-06T08:00:00Z", { week_pct: 10, cc_cost_week: 1 }),
        sampleLine("2026-11-06T09:00:00Z", { week_pct: 20, cc_cost_week: 2 }),
        sampleLine("2026-11-06T09:30:00Z", { week_pct: 99, cc_cost_week: 0 }), // --quick sample
        JSON.stringify({ t: "2026-11-06T09:40:00Z", ok: false, week_pct: null, cc_cost_week: null }),
        "garbage line",
        sampleLine("2026-11-06T11:00:00Z", { week_pct: 30, cc_cost_week: 3 }), // after ts
      ].join("\n") + "\n",
    );
    const r = readingAt(f, "2026-11-06T10:00:00Z");
    assert.equal(r.week_pct, 20);
    assert.equal(r.cc_cost_week, 2);
    assert.equal(r.t, "2026-11-06T09:00:00Z");

    const old = readingAt(f, "2026-11-06T20:00:00Z");
    assert.equal(old.missing, "older than 6h");
    assert.equal(old.week_pct, undefined);

    assert.match(readingAt(f, "2026-11-06T07:00:00Z").missing, /none at or before/);
    assert.equal(readingAt(path.join(dir, "absent.jsonl"), "2026-11-06T10:00:00Z").missing, "no samples file");

    const g = path.join(dir, "allbad.jsonl");
    await writeFile(g, sampleLine("2026-11-06T09:00:00Z", { cc_cost_week: 0 }) + "\n");
    assert.match(readingAt(g, "2026-11-06T10:00:00Z").missing, /none ok/);
  });
});

test("readingAt: falls back to archive/samples-YYYY-MM.jsonl beside the samples file", { tags: ["integration"] }, async () => {
  const { mkdir } = await import("node:fs/promises");
  await withTmp(async (dir) => {
    const f = path.join(dir, "samples.jsonl");
    const arch = path.join(dir, "archive");
    await mkdir(arch);
    await writeFile(f, sampleLine("2026-11-20T09:00:00Z", { week_pct: 50, cc_cost_week: 5 }) + "\n");
    // previous month's last reading, for a ts at the start of October (IST)
    await writeFile(
      path.join(arch, "samples-2026-09.jsonl"),
      sampleLine("2026-09-20T06:00:00Z", { week_pct: 11, cc_cost_week: 1.5 }) +
        "\n" +
        sampleLine("2026-09-30T18:00:00Z", { week_pct: 12, cc_cost_week: 1.9 }) +
        "\n",
    );
    await writeFile(path.join(arch, "samples-2026-10.jsonl"), sampleLine("2026-10-05T06:00:00Z", { week_pct: 30, cc_cost_week: 3 }) + "\n");

    // live window: unchanged
    assert.equal(readingAt(f, "2026-11-20T10:00:00Z").week_pct, 50);
    // older than the live file's first line: archive month
    assert.equal(readingAt(f, "2026-09-20T12:00:00+05:30").week_pct, 11);
    // start of a month (01 Oct 00:10 IST = 30 Sep 18:40Z): previous month's last reading
    const r = readingAt(f, "2026-10-01T00:10:00+05:30");
    assert.equal(r.week_pct, 12);
    assert.equal(r.t, "2026-09-30T18:00:00Z");
    // archive month with nothing before ts and nothing in the previous month
    assert.match(readingAt(f, "2026-08-01T10:00:00Z").missing, /none at or before/);
  });
});

test("readingAt: no archive dir behaves as before and never throws", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const f = path.join(dir, "samples.jsonl");
    await writeFile(f, sampleLine("2026-11-20T09:00:00Z", { week_pct: 50, cc_cost_week: 5 }) + "\n");
    assert.match(readingAt(f, "2026-09-20T12:00:00+05:30").missing, /none at or before/);
    assert.equal(readingAt(path.join(dir, "absent.jsonl"), "2026-09-20T12:00:00Z").missing, "no samples file");
  });
});

test("hook: append-only — two runs give exactly two rows and the first row's bytes never change", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    await writeFile(path.join(dir, "samples.jsonl"), sampleLine("2026-11-06T05:30:00Z") + "\n");
    const a = await writeTranscript(dir, "aaa", LINES);
    const b = await writeTranscript(dir, "bbb", LINES);

    const r1 = runHook(dir, payloadFor(a));
    assert.equal(r1.status, 0);
    assert.equal(r1.stdout, "", "the hook must write nothing to stdout");
    const shard = path.join(costsDirOf(dir), "2026-11.jsonl");
    const before = await readFile(shard, "utf8");
    assert.equal(before.split("\n").filter(Boolean).length, 1);

    const r2 = runHook(dir, payloadFor(b));
    assert.equal(r2.status, 0);
    const after = await readFile(shard, "utf8");
    assert.equal(after.split("\n").filter(Boolean).length, 2, "two hook runs give exactly 2 rows");
    assert.ok(after.startsWith(before), "the first row's bytes must be unchanged by the second run");

    const rows = readRows(dir);
    assert.deepEqual(rows[0].usage, { input: 5, output: 150, cache_create: 1200, cache_read: 2010 });
    assert.equal(rows[0].issue, "#188");
    assert.equal(rows[0].source, "subagent-stop");
    assert.equal(rows[0].week_pct.start, 50);
    assert.equal(rows[0].week_pct.delta, 0);
  });
});

test("hook: malformed stdin exits 0, writes one errors.log line, no cost row, nothing on stdout", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const r = runHook(dir, "{ this is not json");
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    assert.equal(readRows(dir).length, 0);
    const log = (await readFile(path.join(costsDirOf(dir), "errors.log"), "utf8")).split("\n").filter(Boolean);
    assert.equal(log.length, 1, "exactly one errors.log line");
    assert.match(log[0], /unparseable stdin/);
  });
});

test("hook: fails open when costs.mjs cannot load (exit 0, error attributed in errors.log)", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const emptyRoot = path.join(dir, "empty-plugin-root");
    await mkdir(emptyRoot, { recursive: true });
    const p = await writeTranscript(dir, "ccc", LINES);
    const r = runHook(dir, payloadFor(p), { CLAUDE_PLUGIN_ROOT: emptyRoot });
    assert.equal(r.status, 0, `hook must exit 0 even when its module is missing; stderr: ${r.stderr}`);
    assert.equal(r.stdout, "");
    assert.equal(readRows(dir).length, 0);
    const log = await readFile(path.join(costsDirOf(dir), "errors.log"), "utf8");
    assert.match(log, /subagent-cost:/);
  });
});

test("hook: stop_hook_active true writes no row and no error", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const p = await writeTranscript(dir, "ddd", LINES);
    const r = runHook(dir, payloadFor(p, { stop_hook_active: true }));
    assert.equal(r.status, 0);
    assert.equal(storeSnapshot(dir), "<absent>", "nothing at all may be written");
  });
});

test("hook: an unreadable transcript still yields a row with usage:null and an attributable error", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const p = path.join(dir, "proj", "sess1", "subagents", "agent-gone.jsonl");
    const r = runHook(dir, payloadFor(p));
    assert.equal(r.status, 0);
    const rows = readRows(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].usage, null);
    assert.match(rows[0].summary_status, /^unreadable/);
    assert.match(await readFile(path.join(costsDirOf(dir), "errors.log"), "utf8"), /transcript unreadable/);
  });
});

test("back-fill without --apply leaves the store byte-identical, for every flag combination", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const p = await writeTranscript(dir, "eee", LINES);
    const combos = [["--widget"], ["--transcript", p], ["--widget", "--transcript", p]];

    // Store absent: a dry run must not even create the directory.
    for (const args of combos) {
      const before = storeSnapshot(dir);
      const r = spawnSync(process.execPath, [BACKFILL, ...args], { encoding: "utf8", env: env(dir), timeout: 30000 });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /DRY RUN: would append/);
      assert.equal(storeSnapshot(dir), before, `dry run with ${args.join(" ")} must not touch an absent store`);
    }

    // Store present with a prior row: still byte-identical.
    runHook(dir, payloadFor(p));
    assert.equal(readRows(dir).length, 1);
    for (const args of combos) {
      const before = storeSnapshot(dir);
      const r = spawnSync(process.execPath, [BACKFILL, ...args], { encoding: "utf8", env: env(dir), timeout: 30000 });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(storeSnapshot(dir), before, `dry run with ${args.join(" ")} must not touch a populated store`);
    }
  });
});

test("back-fill --apply writes the rows once; a second --apply skips them", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const p = await writeTranscript(dir, "fff", LINES);
    const args = [BACKFILL, "--widget", "--transcript", p, "--apply"];
    const r1 = spawnSync(process.execPath, args, { encoding: "utf8", env: env(dir), timeout: 30000 });
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /APPLIED: appended 8 row/);
    const rows = readRows(dir);
    assert.equal(rows.length, 8);
    const w = rows.find((r) => r.issue === "#35");
    assert.equal(w.usage, null);
    assert.equal(w.tokens_reported, 215962);
    assert.equal(w.tokens_reported_label, "final-request size, not cost");

    const snap = storeSnapshot(dir);
    const r2 = spawnSync(process.execPath, args, { encoding: "utf8", env: env(dir), timeout: 30000 });
    assert.match(r2.stdout, /appended 0 row\(s\), skipped 8/);
    assert.equal(storeSnapshot(dir), snap, "a repeated --apply must not change the store");
  });
});

// --- propagate#223: internal agents are not lanes ---------------------------------------

test("hook #223: empty agent_type + missing transcript writes no lane row and leaves an attributable trace", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const p = path.join(dir, "proj", "sess1", "subagents", "agent-internal1.jsonl");
    const r = runHook(dir, payloadFor(p, { agent_type: "" }));
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    assert.equal(readRows(dir).length, 0, "no lane row for an internal agent");
    const log = await readFile(path.join(costsDirOf(dir), "errors.log"), "utf8");
    assert.match(log, /internal agent internal1 skipped: no agent_type, no transcript/);
  });
});

test("hook #223: a real lane with a missing transcript still writes usage:null", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const p = path.join(dir, "proj", "sess1", "subagents", "agent-real1.jsonl");
    runHook(dir, payloadFor(p, { agent_type: "Plan" }));
    const rows = readRows(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent_type, "Plan");
    assert.equal(rows[0].usage, null);
    assert.equal(rows[0].summary_status, "unreadable: ENOENT");
  });
});

test("hook #223: empty agent_type with a readable transcript still writes a row (records agent_type as sent: \"\")", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const p = await writeTranscript(dir, "eee", LINES);
    runHook(dir, payloadFor(p, { agent_type: "" }));
    const rows = readRows(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent_type, "");
    assert.deepEqual(rows[0].usage, { input: 5, output: 150, cache_create: 1200, cache_read: 2010 });
  });
});

test("readCosts #223: lanesOnly ignores legacy empty-agent_type ENOENT rows, counts them, keeps backfill rows", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const cdir = costsDirOf(dir);
    await mkdir(cdir, { recursive: true });
    const noise = { ts: "2026-11-06T09:00:00Z", kind: "lane", agent_type: "", usage: null, summary_status: "unreadable: ENOENT", source: "subagent-stop" };
    const real = { ts: "2026-11-06T10:00:00Z", kind: "lane", agent_type: "Plan", usage: null, summary_status: "unreadable: ENOENT", source: "subagent-stop" };
    const backfill = { ts: "2026-11-06T11:00:00Z", kind: "lane", agent_type: "", usage: { input: 1 }, source: "backfill" };
    await writeFile(path.join(cdir, "2026-11.jsonl"), [noise, noise, real, backfill].map((r) => JSON.stringify(r)).join("\n") + "\n");
    const prev = process.env.PROPAGATE_STATE_DIR;
    process.env.PROPAGATE_STATE_DIR = path.join(dir, "state");
    try {
      const { readCosts } = await import("../../lib/core/costs.mjs");
      const all = readCosts();
      assert.equal(all.rows.length, 4);
      const lanes = readCosts({ lanesOnly: true });
      assert.equal(lanes.ignored, 2);
      assert.deepEqual(lanes.rows.map((r) => r.source), ["subagent-stop", "backfill"]);
    } finally {
      if (prev === undefined) delete process.env.PROPAGATE_STATE_DIR;
      else process.env.PROPAGATE_STATE_DIR = prev;
    }
  });
});

test("summarizeTranscript: run_in_background tool calls are counted once per tool_use id; the row carries it (#251)", { tags: ["integration"] }, async () => {
  await withTmp(async (dir) => {
    const bg = (msgId, toolId, background) =>
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-12T10:00:00.000Z",
        message: {
          id: msgId,
          model: "claude-sonnet-5-5",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: "npm test", run_in_background: background } }],
        },
      });
    // t1 appears twice (one message logged on two lines) and counts once; t2 is a foreground call.
    const p = await writeTranscript(dir, "bg", [bg("m1", "t1", true), bg("m1", "t1", true), bg("m2", "t2", false)]);
    const s = summarizeTranscript(p);
    assert.equal(s.backgrounded, 1);
    assert.equal(buildCostRow({ agent_id: "x" }, {}, s, { missing: "r" }, { missing: "r" }).backgrounded, 1);

    const fg = await writeTranscript(dir, "fg", [bg("m3", "t3", false)]);
    assert.equal(summarizeTranscript(fg).backgrounded, 0, "a lane that never backgrounded reads 0, not missing");
    assert.equal(buildCostRow({ agent_id: "x" }, {}, { unreadable: true, reason: "ENOENT" }, { missing: "r" }, { missing: "r" }).backgrounded, null,
      "an unreadable transcript is unknown (null), never 0");
  });
});

test("costs lanes: grouped by agent_type, BACKGROUNDED counted, a pre-#251 row is unknown not 0 (#251)", { tags: ["integration"] }, async () => {
  const { costsCmd, laneGroups } = await import("../../cli/costs.mjs");
  const rows = [
    { agent_id: "a", agent_type: "propagate:edge-settler", usage: { input: 10, output: 5 }, minutes: 2, backgrounded: 0 },
    { agent_id: "b", agent_type: "propagate:edge-settler", usage: { input: 1, output: 1 }, minutes: 1, backgrounded: 2 },
    { agent_id: "c", agent_type: "Explore", usage: null, minutes: 3 },
  ];
  const g = laneGroups(rows);
  const settler = g.find((x) => x.agent_type === "propagate:edge-settler");
  assert.deepEqual([settler.lanes, settler.tokens, settler.backgrounded, settler.backgroundedUnknown], [2, 17, 1, 0]);
  const explore = g.find((x) => x.agent_type === "Explore");
  assert.deepEqual([explore.unread, explore.backgroundedUnknown, explore.backgrounded], [1, 1, 0]);

  const lines = [];
  const code = await costsCmd(["lanes", "--agent-type", "propagate:edge-settler"], { out: (s) => lines.push(s), readCosts: () => ({ rows, malformed: 0 }) });
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /2 lanes.*\n.*propagate:edge-settler.*17 tokens.*1 BACKGROUNDED/);
  assert.equal(await costsCmd(["lanes", "--bogus"], { out: () => {}, err: () => {}, readCosts: () => ({ rows, malformed: 0 }) }), 2);
});
