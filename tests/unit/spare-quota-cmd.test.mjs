/**
 * `propagate spare-quota` (propagate#551), in-process with the runner injected: a dry run never invokes the runner
 * and writes nothing but its own run record; --apply invokes `sessions new` with exactly the configured args.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sessionsCmd } from "../../cli/sessions.mjs";
import { spareQuotaCmd } from "../../cli/spare-quota.mjs";
import { parseConfig, sessionsNewArgs } from "../../lib/spare-quota/run.mjs";

const RESET = new Date(2026, 11, 13, 12, 30, 0);
const NOW = new Date(2026, 11, 13, 8, 5, 0);

const CONFIG = `threshold: 85
jobs:
  - from: some-org/some-repo#12
    goal: G3
    item: some-org/some-repo#12
    name: spare translations
`;

function fixture({ weekPct = 70, config = CONFIG, sampler = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "spare-quota-"));
  const stateDir = path.join(dir, "state");
  const configPath = path.join(dir, "spare-quota.yml");
  const samples = path.join(dir, "samples.jsonl");
  if (config !== null) writeFileSync(configPath, config);
  if (sampler) writeFileSync(samples, JSON.stringify({ ok: true, t: new Date(NOW.getTime() - 300000).toISOString(), week_pct: weekPct, week_resets_at: RESET.toISOString() }) + "\n");
  return { dir, stateDir, configPath, samples };
}

async function run(fx, argv, runner) {
  const prev = { s: process.env.PROPAGATE_STATE_DIR, u: process.env.PROPAGATE_USAGE_SAMPLES };
  process.env.PROPAGATE_STATE_DIR = fx.stateDir;
  process.env.PROPAGATE_USAGE_SAMPLES = fx.samples;
  const out = [], err = [];
  try {
    const code = await spareQuotaCmd([...argv, "--config", fx.configPath], { now: NOW, runner, io: { log: (m) => out.push(m), error: (m) => err.push(m) } });
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    for (const [k, v] of [["PROPAGATE_STATE_DIR", prev.s], ["PROPAGATE_USAGE_SAMPLES", prev.u]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const listFiles = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const ok = { status: 0, stdout: "", stderr: "", error: null };

test("a dry run never invokes the runner and writes nothing but the run record", { tags: ["component"] }, async () => {
  const fx = fixture();
  try {
    let calls = 0;
    const before = listFiles(fx.dir);
    const r = await run(fx, [], () => { calls++; return ok; });
    assert.equal(r.code, 0);
    assert.equal(calls, 0, "the runner must never be called without --apply");
    assert.match(r.out, /would run: propagate sessions new --from some-org\/some-repo#12 --goal G3 --name spare translations --apply/);
    assert.deepEqual(listFiles(fx.dir), [...before, "state"].sort(), "only the state dir (the run log) appears");
    assert.deepEqual(listFiles(fx.stateDir), ["spare-quota.jsonl"]);
    const rec = JSON.parse(readFileSync(path.join(fx.stateDir, "spare-quota.jsonl"), "utf8").trim());
    assert.equal(rec.mode, "dry-run");
    assert.equal(rec.decision, "start");
    assert.equal(rec.executed, false);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("--apply invokes sessions new with exactly the configured args, and records the exit", { tags: ["component"] }, async () => {
  const fx = fixture();
  try {
    const seen = [];
    const r = await run(fx, ["--apply"], (args) => { seen.push(args); return ok; });
    assert.equal(r.code, 0);
    assert.deepEqual(seen, [["sessions", "new", "--from", "some-org/some-repo#12", "--goal", "G3", "--name", "spare translations", "--apply"]]);
    const rec = JSON.parse(readFileSync(path.join(fx.stateDir, "spare-quota.jsonl"), "utf8").trim());
    assert.equal(rec.mode, "apply");
    assert.equal(rec.executed, true);
    assert.equal(rec.results[0].exit, 0);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("--apply with the week over the threshold starts nothing and says why", { tags: ["component"] }, async () => {
  const fx = fixture({ weekPct: 86 });
  try {
    let calls = 0;
    const r = await run(fx, ["--apply"], () => { calls++; return ok; });
    assert.equal(calls, 0);
    assert.equal(r.code, 0);
    assert.match(r.out, /skipped: no bandwidth \(week 86%\)/);
    assert.equal(JSON.parse(readFileSync(path.join(fx.stateDir, "spare-quota.jsonl"), "utf8").trim()).why, "no-bandwidth");
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("a missing sampler file under --apply skips as usage unknown and starts nothing", { tags: ["component"] }, async () => {
  const fx = fixture({ sampler: false });
  try {
    let calls = 0;
    const r = await run(fx, ["--apply"], () => { calls++; return ok; });
    assert.equal(calls, 0);
    assert.match(r.out, /skipped: usage unknown \(no sampler file/);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("a missing config prints skipped and exits 0", { tags: ["component"] }, async () => {
  const fx = fixture({ config: null });
  try {
    const r = await run(fx, ["--apply"], () => assert.fail("must not run"));
    assert.equal(r.code, 0);
    assert.match(r.out, /skipped: no config at /);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("a failed session start is exit 1 and recorded", { tags: ["component"] }, async () => {
  const fx = fixture();
  try {
    const r = await run(fx, ["--apply"], () => ({ status: 1, stdout: "", stderr: "REFUSED", error: null }));
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(readFileSync(path.join(fx.stateDir, "spare-quota.jsonl"), "utf8").trim()).results[0].exit, 1);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("config validation refuses a job that could be read as a flag", { tags: ["component"] }, () => {
  assert.match(parseConfig("jobs:\n  - {from: '--x', goal: G1, item: a/b#1}\n").error, /from/);
  assert.match(parseConfig("jobs:\n  - {from: a/b#1, goal: G1, item: a/b#1, name: '--dangerously'}\n").error, /name/);
  assert.match(parseConfig("threshold: 150\njobs: []\n").error, /threshold/);
  assert.equal(parseConfig("jobs: []\n").config.threshold, 85);
  assert.deepEqual(sessionsNewArgs({ from: "a/b#1", goal: "G1", item: "a/b#1" }).slice(-1), ["--apply"]);
});

test("sessions new accepts the args built for both config forms: an item, and a folder", { tags: ["component"] }, async () => {
  // The runner is stubbed above, so nothing else runs these args through the command that receives them.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "spare-quota-args-")));
  const repo = path.join(root, "ws-a", "repo-a");
  mkdirSync(repo, { recursive: true });
  const ctx = { workspaces: [{ name: "ws-a", root: path.join(root, "ws-a") }], checkouts: [{ path: repo, repo: "o/repo-a" }], hubRoot: path.join(root, "hub-none"), warnings: [] };
  try {
    for (const from of ["o/repo-a#12", repo]) {
      const args = sessionsNewArgs({ from, goal: "G3", item: "o/repo-a#12", name: "spare translations" });
      const err = [], out = [];
      const code = await sessionsCmd(args.slice(1).filter((a) => a !== "--apply"), { ctx, snapshot: null, stateDirPath: path.join(root, "state"), now: () => NOW.getTime(), io: { log: (m) => out.push(m), error: (m) => err.push(m) } });
      assert.equal(code, 0, `${from}: ${err.join(" ")}`);
      assert.match(out.join("\n"), /o\/repo-a(#|\/issues\/)12/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a failed launch prints the reason, not only the exit code", { tags: ["component"] }, async () => {
  const fx = fixture();
  try {
    const r = await run(fx, ["--apply"], () => ({ status: 2, stdout: "", stderr: "SESSION_USAGE: name the work\n", error: null }));
    assert.equal(r.code, 1);
    assert.match(r.err, /failed \(exit 2\).*\n.*SESSION_USAGE: name the work/);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("an item form that disagrees with item is a config error", { tags: ["component"] }, () => {
  assert.match(parseConfig("jobs:\n  - {from: a/b#1, goal: G1, item: a/b#2}\n").error, /from/);
});
