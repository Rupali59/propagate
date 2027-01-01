/**
 * worktrees-gc.test.mjs — propagate#555: the daily worktree-gc job.
 *   1. the plist: plutil-clean, every day at 03:30 (no Weekday), running `worktrees --apply --release-landed-locks`;
 *   2. `--install` writes the file and never calls launchctl (a launchctl on PATH records its own call);
 *   3. `--release-landed-locks` reaches the cleaner's argv only when given (the stub records its argv);
 *   4. the run record `worktrees-gc.jsonl`: an applied run writes a line per removal and unlock, a dry run writes nothing.
 * The cleaner is a stub script, so every claim is measured on the side effect (the recorded argv, the file on disk), never on
 * the command's own output. Every name is synthetic (public repo).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { renderWorktreesGcPlist } from "../../lib/core/plist.mjs";
import { worktreesCmd } from "../../cli/worktrees.mjs";
import { runCleanerGc } from "../../lib/worktrees/cleaner-gc.mjs";
import { gcRecordPath } from "../../lib/worktrees/gc-record.mjs";
import { needsPlutil } from "../helpers/skip-off-platform.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const CLI = fileURLToPath(new URL("../../cli.mjs", import.meta.url));
const tmp = () => mkdtempSync(path.join(tmpdir(), "wtgc-"));

const UNLOCK = { path: "/w/acme/.claude/worktrees/feat-1-x", repo: "/w/acme", branch: "feat/1-x", head: "a".repeat(40), lock: "active: lane, owner; unlock when merged; since 2026-12-01", status: "unlocked", checks: [{ name: "landed-strong", ok: true, detail: "signal cherry; own commits over the merge-base: 2" }] };
const result = (extra = {}) => ({
  schema_version: 1, now: "2026-12-13T03:30:00+05:30", applied: true, summary: { total: 3, tier_a: 2, tier_b: 1 },
  actions: [
    { path: UNLOCK.path, verdict: "landed-clean", status: "removed", branch_delete: { status: "deleted" } },
    { path: "/w/acme/.worktrees/old", verdict: "landed-clean", status: "FAIL", error: "still present" },
  ],
  refused: [{ path: "/w/acme/.worktrees/dirty", reason: "derived verdict is dirty" }], routes: [],
  released_locks: [UNLOCK], locks_held: [{ path: "/w/acme/.claude/worktrees/feat-2-y", repo: "/w/acme", failed: ["no-process"] }],
  ...extra,
});

/** A stub cleaner: scripts/worktree-gc.sh appends its argv (one line per call) to argv.log and prints out.json. */
function stub({ out = result(), exit = 0 } = {}) {
  const dir = tmp();
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  writeFileSync(path.join(dir, "out.json"), JSON.stringify(out));
  const sh = path.join(dir, "scripts", "worktree-gc.sh");
  writeFileSync(sh, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/argv.log"\ncat "${dir}/out.json"\nexit ${exit}\n`);
  chmodSync(sh, 0o755);
  return dir;
}
const argv = (dir) => (existsSync(path.join(dir, "argv.log")) ? readFileSync(path.join(dir, "argv.log"), "utf8").trim().split("\n") : []);
async function run(args, { cleanerDir, state = tmp() } = {}) {
  const out = [], err = [];
  const code = await worktreesCmd(args, { cleanerDir, stateDirPath: state, now: new Date("2026-12-12T22:00:00Z"), out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n"), state };
}
const records = (state) => (existsSync(gcRecordPath(state)) ? readFileSync(gcRecordPath(state), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : null);

// ------------------------------------------------------------------ 1. the plist

test("the plist passes plutil -lint, fires every day at 03:30 (Hour 3, Minute 30, no Weekday) and runs the three arguments", { tags: ["integration"], skip: needsPlutil }, () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "x.plist");
    writeFileSync(file, renderWorktreesGcPlist({ stateDir: dir }));
    const lint = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    const get = (k) => spawnSync("plutil", ["-extract", k, "raw", file], { encoding: "utf8" });
    assert.equal(get("StartCalendarInterval.Hour").stdout.trim(), "3");
    assert.equal(get("StartCalendarInterval.Minute").stdout.trim(), "30");
    assert.notEqual(get("StartCalendarInterval.Weekday").status, 0, "a Weekday key would make it weekly, not daily");
    assert.equal(get("ProgramArguments.2").stdout.trim(), "worktrees");
    assert.equal(get("ProgramArguments.3").stdout.trim(), "--apply");
    assert.equal(get("ProgramArguments.4").stdout.trim(), "--release-landed-locks");
    assert.equal(get("EnvironmentVariables.PROPAGATE_ORIGIN").stdout.trim(), "worktrees-gc");
    assert.equal(get("RunAtLoad").stdout.trim(), "false");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the plist declares one calendar dict and no interval timer", { tags: ["integration"] }, () => {
  const body = renderWorktreesGcPlist({ stateDir: "/tmp/x" });
  assert.match(body, /<key>StartCalendarInterval<\/key>\s*<dict>\s*<key>Hour<\/key>\s*<integer>3<\/integer>\s*<key>Minute<\/key>\s*<integer>30<\/integer>\s*<\/dict>/);
  assert.doesNotMatch(body, /StartInterval|Weekday/);
});

// ------------------------------------------------------------------ 2. --install

test("--install writes the plist into the state dir and never calls launchctl", { tags: ["integration"] }, () => {
  const dir = tmp(), bin = path.join(dir, "bin"), trap = path.join(dir, "launchctl-called");
  try {
    mkdirSync(bin);
    writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh\necho called > "${trap}"\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [CLI, "worktrees", "--install"], { encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: dir, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(readdirSync(dir).some((f) => f.endsWith("propagate.worktrees-gc.plist")), r.stdout);
    assert.match(r.stdout, /launchctl bootstrap gui\//);
    assert.match(r.stdout, /launchctl bootout gui\//);
    assert.equal(existsSync(trap), false, "launchctl must not have been invoked");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("--install does not call the cleaner or write a run record", { tags: ["integration"] }, async () => {
  const dir = stub(), state = tmp();
  const wrote = [];
  const code = await worktreesCmd(["--install"], { cleanerDir: dir, stateDirPath: state, plist: { WORKTREES_GC_LABEL: "x", writeWorktreesGcPlist: async () => ({ ok: true, path: "/p/x.plist" }) }, out: (s) => wrote.push(s), err: () => {} });
  assert.equal(code, 0);
  assert.deepEqual(argv(dir), []);
  assert.equal(records(state), null);
});

// ------------------------------------------------------------------ 3. the pass-through

test("--release-landed-locks reaches the cleaner's argv only when given", { tags: ["integration"] }, async () => {
  const dir = stub();
  await run(["--apply"], { cleanerDir: dir });
  await run(["--apply", "--release-landed-locks"], { cleanerDir: dir });
  await run(["--release-landed-locks"], { cleanerDir: dir });
  await run([], { cleanerDir: dir });
  const [applyOnly, both, dryWithFlag, dry] = argv(dir);
  assert.equal(applyOnly, "--json --apply");
  assert.equal(both, "--json --apply --release-landed-locks");
  assert.equal(dryWithFlag, "--json --release-landed-locks", "a dry run asks for the plan of releases and never --apply");
  assert.equal(dry, "--json");
});

test("runCleanerGc: the flag is passed only on request, whatever apply is", { tags: ["integration"] }, () => {
  const dir = stub();
  runCleanerGc({ cleanerDir: dir, paths: ["/r"], apply: true });
  runCleanerGc({ cleanerDir: dir, paths: ["/r"], apply: true, releaseLandedLocks: true });
  assert.deepEqual(argv(dir), ["--json --apply /r", "--json --apply --release-landed-locks /r"]);
});

test("asked for a release and answered with no released_locks list: a contract failure, never 'nothing was unlocked'", { tags: ["integration"] }, async () => {
  const o = result(); delete o.released_locks; delete o.locks_held;
  const dir = stub({ out: o });
  const r = runCleanerGc({ cleanerDir: dir, paths: [], apply: true, releaseLandedLocks: true });
  assert.equal(r.ok, false); assert.equal(r.code, "CLEANER_BAD_CONTRACT"); assert.equal(r.exit, 2);
  const c = await run(["--apply", "--release-landed-locks"], { cleanerDir: dir });
  assert.equal(c.code, 2);
  assert.equal(records(c.state)[0].ok, false);
  // without the flag the same output is fine: the list is optional on the plain contract
  assert.equal(runCleanerGc({ cleanerDir: dir, paths: [], apply: true }).ok, true);
});

// ------------------------------------------------------------------ 4. the run record

test("an applied run appends a run line, a line per removal, per unlock, per refusal and per lock that stayed locked", { tags: ["integration"] }, async () => {
  const dir = stub();
  const r = await run(["--apply", "--release-landed-locks"], { cleanerDir: dir });
  assert.equal(r.code, 0, r.err);
  const lines = records(r.state);
  assert.deepEqual(lines.map((l) => l.kind), ["run", "removal", "removal", "unlock", "refused", "lock-held"]);
  assert.deepEqual(lines[0].counts, { removed: 1, failed: 1, refused: 1, unlocked: 1, locks_held: 1 });
  assert.equal(lines[0].at, "2026-12-12T22:00:00.000Z"); assert.equal(lines[0].release_landed_locks, true);
  assert.equal(lines[1].status, "removed"); assert.equal(lines[1].branch_delete, "deleted");
  assert.equal(lines[2].error, "still present");
  assert.equal(lines[3].path, UNLOCK.path); assert.equal(lines[3].checks[0].name, "landed-strong"); assert.match(lines[3].lock, /unlock when merged/);
  assert.deepEqual(lines[5].failed, ["no-process"]);
  const again = await run(["--apply"], { cleanerDir: dir, state: r.state });
  assert.equal(records(r.state).filter((l) => l.kind === "run").length, 2, "each applied run appends; none overwrites");
  assert.equal(again.code, 0);
});

test("a dry run writes no record (nothing was done, and a line would read as 'the job ran')", { tags: ["integration"] }, async () => {
  const dir = stub({ out: result({ applied: false }) });
  const r = await run(["--release-landed-locks"], { cleanerDir: dir });
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(gcRecordPath(r.state)), false);
});

test("an applied run that could not start still records why, with exit 2", { tags: ["integration"] }, async () => {
  const unset = await run(["--apply", "--release-landed-locks"], { cleanerDir: null });
  assert.equal(unset.code, 2);
  const l = records(unset.state);
  assert.equal(l.length, 1); assert.equal(l[0].ok, false); assert.equal(l[0].code, "CLEANER_NOT_CONFIGURED"); assert.equal(l[0].exit, 2);
  const broken = await run(["--apply"], { cleanerDir: stub({ out: result(), exit: 7 }) });
  assert.equal(broken.code, 2);
  assert.equal(records(broken.state)[0].code, "CLEANER_EXIT");
});

test("a run record that cannot be written is exit 2 and says so, never a silent success", { tags: ["integration"] }, async () => {
  const dir = stub();
  const state = tmp();
  mkdirSync(gcRecordPath(state)); // the record path is a directory, so the append fails while the rest of the state dir works
  const r = await run(["--apply"], { cleanerDir: dir, state });
  assert.equal(r.code, 2);
  assert.match(r.err, /could not write the run record/);
});

test("--json carries released_locks and locks_held only when --release-landed-locks was given", { tags: ["integration"] }, async () => {
  const dir = stub();
  const withFlag = JSON.parse((await run(["--apply", "--release-landed-locks", "--json"], { cleanerDir: dir })).out);
  assert.equal(withFlag.released_locks[0].path, UNLOCK.path); assert.equal(withFlag.locks_held.length, 1);
  const without = JSON.parse((await run(["--apply", "--json"], { cleanerDir: dir })).out);
  assert.equal("released_locks" in without, false);
});
