// The lane cleanup stops only what every test allows (propagate#647). The guards are proven on a synthetic process table,
// each one alone; the stop itself is proven on real processes, by their being gone or still there.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { judge, reapOrphans } from "../../lib/lanes/orphans.mjs";
import { registeredPorts } from "../../lib/lanes/ports.mjs";
import { initUnderTmp } from "../helpers/tmp-git.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "worktree-lane-end.mjs");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "lane-orphans-")));
const spawned = [];
after(() => { for (const pid of spawned) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } });

// ── the guards, one at a time ────────────────────────────────────────────────────────────────────────────────────

const WT = "/w/repo/.claude/worktrees/feat-1";
const T = Date.parse("2027-01-01T10:00:00Z");
const proc = (pid, ppid, o = {}) => ({ pid, ppid, tty: "??", comm: "/usr/local/bin/node", args: "node server.js", start: T + 5000, lstart: `s${pid}`, ...o });
const run = ({ procs, cwds = procs.map((p) => [p.pid, WT]), listeners = [], ports = { ports: new Set([3000]) }, self = 999999 }) => {
  const v = judge({ procs: new Map(procs.map((p) => [p.pid, p])), cwds: new Map(cwds), listeners: new Map(listeners), worktree: WT, since: T, ports, self });
  return { kill: v.kill.map((p) => p.pid).sort((a, b) => a - b), why: Object.fromEntries(v.report.map((r) => [r.pid, r.reason])) };
};

test("an orphan and its children in the worktree may be stopped", { tags: ["integration"] }, () => {
  assert.deepEqual(run({ procs: [proc(10, 1), proc(11, 10)] }).kill, [10, 11]);
});

test("a child of a live parent outside the worktree is not orphaned (another lane, an editor, a shell)", { tags: ["integration"] }, () => {
  const v = run({ procs: [proc(20, 1), proc(21, 20)], cwds: [[20, "/elsewhere"], [21, WT]] });
  assert.deepEqual(v.kill, []);
  assert.match(v.why[21], /not orphaned/);
});

test("a terminal, its own or below it, keeps a process", { tags: ["integration"] }, () => {
  const v = run({ procs: [proc(10, 1, { tty: "ttys003" }), proc(30, 1), proc(31, 30, { tty: "ttys004" })], cwds: [[10, WT], [30, WT]] });
  assert.deepEqual(v.kill, []);
  assert.match(v.why[10], /terminal/);
  assert.match(v.why[30], /terminal/);
});

test("claude, and anything above or below it, survives", { tags: ["integration"] }, () => {
  const claude = { comm: "claude", args: "claude bg-spare" };
  const v = run({ procs: [proc(10, 1, claude), proc(11, 10), proc(20, 1), proc(21, 20, { args: "node /x/claude-code/cli.js" })] });
  assert.deepEqual(v.kill, []);
  for (const pid of [10, 11, 20, 21]) assert.match(v.why[pid], /claude/, String(pid));
});

test("an installed application is left alone", { tags: ["integration"] }, () => {
  assert.deepEqual(run({ procs: [proc(10, 1, { comm: "/Applications/Editor.app/Contents/MacOS/Helper" })] }).kill, []);
});

test("a process older than the lane survives", { tags: ["integration"] }, () => {
  const v = run({ procs: [proc(10, 1, { start: T - 1000 }), proc(11, 1, { start: Number.NaN })] });
  assert.deepEqual(v.kill, []);
  assert.match(v.why[10], /before the lane/);
});

test("the registered port keeps the listener AND the wrapper above it; another port does not; an unknown registry does", { tags: ["integration"] }, () => {
  const procs = [proc(10, 1), proc(11, 10)];
  const v = run({ procs, listeners: [[11, [3000]]] });
  assert.deepEqual(v.kill, []);
  assert.match(v.why[10], /registered port 3000/);
  assert.match(v.why[11], /registered port 3000/);
  assert.deepEqual(run({ procs, listeners: [[11, [4999]]] }).kill, [10, 11]);
  assert.match(run({ procs, listeners: [[11, [4999]]], ports: { unknown: "no port registry configured" } }).why[11], /unknown/);
});

test("the worktree boundary: feat-1 is not feat-10, and the hook's own ancestry is never a candidate", { tags: ["integration"] }, () => {
  assert.deepEqual(run({ procs: [proc(10, 1), proc(11, 1)], cwds: [[10, `${WT}0`], [11, `${WT}/sub`]] }).kill, [11]);
  assert.deepEqual(run({ procs: [proc(10, 1), proc(11, 10)], self: 11 }).kill, []);
});

test("the port registry is keyed by the project's path from the hub", { tags: ["integration"] }, () => {
  const hub = mkdtempSync(path.join(scratch, "ports-"));
  mkdirSync(path.join(hub, "scripts", "execution"), { recursive: true });
  const file = path.join(hub, "scripts", "execution", "ports.yml");
  writeFileSync(file, "services:\n  proj:\n    port: 3001\n  proj/web:\n    port: 3002\n  projother:\n    port: 3003\n");
  assert.deepEqual([...registeredPorts(path.join(hub, "proj", ".claude", "worktrees", "a"), file).ports].sort(), [3001, 3002]);
  assert.ok(registeredPorts("/x", path.join(hub, "nope.yml")).unknown);
  assert.ok(registeredPorts("/x", null).unknown);
});

// ── pid reuse, with a scripted process table ─────────────────────────────────────────────────────────────────────

const rowsOf = (state) => (existsSync(path.join(state, "worktrees.jsonl")) ? readFileSync(path.join(state, "worktrees.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.event === "lane-cleanup") : []);
function scripted(snapshots, { alive = true, cwds = new Map([[10, WT]]), listeners = new Map() } = {}) {
  const signals = [];
  let i = 0;
  const io = { snapshot: () => snapshots[Math.min(i++, snapshots.length - 1)], cwds: () => cwds, listeners: () => listeners, signal: (pid, s) => signals.push([pid, s]), alive: () => alive, sleep: () => {} };
  const state = mkdtempSync(path.join(scratch, "s-"));
  reapOrphans({ agentId: "a", worktrees: [{ worktree: WT, since: new Date(T).toISOString() }], stateDir: state, io, deadline: Date.now() + 400 });
  return { signals, rows: rowsOf(state) };
}

test("a pid reused before TERM or between TERM and KILL is never signalled again", { tags: ["integration"] }, () => {
  const table = (o) => new Map([[10, proc(10, 1, o)]]);
  const before = scripted([table(), table({ lstart: "another" })]);
  assert.deepEqual(before.signals, []);
  const between = scripted([table(), table(), table({ lstart: "another" })]);
  assert.deepEqual(between.signals, [[10, "SIGTERM"]]);
  assert.match(between.rows.at(-1).verdict, /reused, not killed/);
  assert.deepEqual(scripted([table()]).signals, [[10, "SIGTERM"], [10, "SIGKILL"]], "the same process, still there, is killed");
});

test("intent is written before the signal, outcome after; with no lsof or ps, nothing is stopped and it says so", { tags: ["integration"] }, () => {
  const table = new Map([[10, proc(10, 1)]]);
  assert.deepEqual(scripted([table], { alive: false }).rows.map((r) => r.phase), ["intent", "outcome"]);
  for (const o of [{ cwds: null }, { listeners: null }]) {
    const v = scripted([table], o);
    assert.deepEqual(v.signals, []);
    assert.match(v.rows[0].verdict, /lsof unavailable/);
  }
  assert.match(scripted([null]).rows[0].verdict, /ps unavailable/);
  // The intent row is on disk when the signal goes out.
  const state = mkdtempSync(path.join(scratch, "s-"));
  const atSignal = [];
  const io = { snapshot: () => table, cwds: () => new Map([[10, WT]]), listeners: () => new Map(), signal: () => atSignal.push(rowsOf(state).map((r) => r.phase)), alive: () => false, sleep: () => {} };
  reapOrphans({ agentId: "a", worktrees: [{ worktree: WT, since: new Date(T).toISOString() }], stateDir: state, io });
  assert.deepEqual(atSignal, [["intent"]]);
});

// ── real processes ───────────────────────────────────────────────────────────────────────────────────────────────

const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Wait for a condition, not for a duration. */
async function until(cond, what, limitMs = 10_000) {
  for (const t0 = Date.now(); !(await cond()); await pause(20)) assert.ok(Date.now() - t0 < limitMs, `timed out waiting for ${what}`);
}
const ps = (pid, field) => spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
const listening = async (port) => {
  const net = await import("node:net");
  return new Promise((r) => { const c = net.connect(port, () => { c.destroy(); r(true); }); c.on("error", () => r(false)); });
};
const hasLsof = !spawnSync("lsof", ["-v"]).error || existsSync("/usr/sbin/lsof");

/** A process whose parent exits at once, so it is reparented to pid 1. `code` runs in node. */
async function orphan(cwd, code = "setInterval(()=>{},1e3)") {
  const r = spawnSync("sh", ["-c", `"$0" -e "$1" >/dev/null 2>&1 </dev/null & echo $!`, process.execPath, code], { env: hermeticEnv(), cwd, encoding: "utf8" });
  const pid = Number(r.stdout.trim());
  spawned.push(pid);
  const parent = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  // `sh` has already exited (spawnSync returned), so the child is reparented; where it is not pid 1 the test skips.
  assert.ok(parent, `orphan ${pid} is not running`);
  return pid;
}
const child = (cwd) => {
  const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1e3)"], { env: hermeticEnv(), cwd, stdio: "ignore" });
  spawned.push(c.pid);
  return c.pid;
};
const freePort = async () => {
  const net = await import("node:net");
  return new Promise((r) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });
};

test("at SubagentStop: the orphan in the owned worktree is gone; everything else is still running", { tags: ["integration", "load"], skip: hasLsof ? false : "lsof is not installed" }, async (t) => {
  const hub = path.join(scratch, "hub");
  const repo = path.join(hub, "proj");
  mkdirSync(path.join(hub, "scripts", "execution"), { recursive: true });
  const port = await freePort();
  const portsFile = path.join(hub, "scripts", "execution", "ports.yml");
  writeFileSync(portsFile, `services:\n  proj:\n    port: ${port}\n`);
  initUnderTmp(repo, { branch: "main" });
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const add = (n) => { const wt = path.join(repo, ".claude", "worktrees", n); git(repo, "worktree", "add", "-q", "-b", n, wt); return wt; };
  const wt = add("feat-1");
  const unowned = add("feat-10");

  const older = await orphan(wt);
  // `ps` reports start times in whole seconds, so the lane starts in the second after `older` did.
  const since = Date.parse(ps(older, "lstart")) + 1000;
  assert.ok(Number.isFinite(since), "could not read the start time of `older`");
  const started = new Date(since).toISOString();
  await until(() => Date.now() >= since, "the next wall-clock second");
  const victim = await orphan(wt);
  if (Number(spawnSync("ps", ["-o", "ppid=", "-p", String(victim)], { encoding: "utf8" }).stdout) !== 1) return t.skip("orphans are not reparented to pid 1 here");
  const outside = await orphan(repo);
  const mentioned = await orphan(unowned);
  const parented = child(wt);
  const server = await orphan(wt, `require("node:net").createServer().listen(${port});setInterval(()=>{},1e3)`);
  await until(() => listening(port), "the server to listen");

  const state = path.join(scratch, "state");
  mkdirSync(state);
  writeFileSync(path.join(state, "worktrees.jsonl"), JSON.stringify({ event: "lane-owns", agent_id: "lane1", worktree: wt, at: started, lane_started: started }) + "\n");
  const stop = (env) => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: "SubagentStop", agent_id: "lane1", session_id: "s" }), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, PROPAGATE_PORTS_FILE: portsFile, ...env } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
  };

  stop({ PROPAGATE_LSOF_BIN: path.join(scratch, "no-lsof") });
  assert.ok(alive(victim), "with no lsof nothing is stopped");
  assert.match(rowsOf(state)[0].verdict, /lsof unavailable/);

  stop({});
  // The hook has already waited out its own grace; init may still have to reap the zombie.
  await until(() => !alive(victim), "the orphan to be gone");
  assert.equal(alive(victim), false, `the orphan should be gone: ${JSON.stringify(rowsOf(state))}`);
  for (const [what, pid] of Object.entries({ older, outside, mentioned, parented, server })) assert.ok(alive(pid), `${what} must still be running`);
  const rows = rowsOf(state).filter((r) => r.pid === victim);
  assert.deepEqual(rows.map((r) => r.phase), ["intent", "outcome"]);
  assert.equal(rows[0].comm, path.basename(process.execPath));
  assert.ok(rowsOf(state).some((r) => r.pid === server && /registered port/.test(r.verdict)), "the server is reported");
});
