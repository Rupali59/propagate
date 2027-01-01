// The servers still listening when a session ends (propagate#647): reported on the one end record, never stopped.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { sessionListeners } from "../../lib/sessions/listening.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "session-end.mjs");
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "session-listening-")));
const spawned = [];
after(() => { for (const c of spawned) c.kill("SIGKILL"); });
const hasLsof = !spawnSync("lsof", ["-v"]).error || existsSync("/usr/sbin/lsof");

const ps = { hook: 90, rows: [[1, 0, "launchd"], [50, 1, "claude"], [90, 50, "node"], [60, 50, "bash"], [61, 60, "node"], [70, 1, "node"], [71, 1, "node"], [72, 1, "node"]] };
const io = { listeners: () => new Map([[50, [1000]], [61, [3000]], [70, [4000]], [71, [5000]], [72, [6000]]]), cwds: () => new Map([[61, "/other"], [70, "/w/proj/web"], [71, "/w/proj-other"], [72, "/w/wt"]]) };

test("descendants and listeners under the session's directories are listed, and nothing else", { tags: ["integration"] }, () => {
  const r = sessionListeners({ ps, sessionPid: null, cwd: "/w/proj", worktrees: ["/w/wt"], io });
  assert.deepEqual(r.listening.map((l) => [l.port, l.via]), [[3000, "descendant"], [4000, "cwd"], [6000, "cwd"]]);
  const atHome = { ...io, cwds: () => new Map([[70, path.join(homedir(), "somewhere")]]) };
  assert.deepEqual(sessionListeners({ ps, sessionPid: 50, cwd: homedir(), io: atHome }).listening.map((l) => l.port), [3000], "a session in the home directory does not claim every server");
});

test("no snapshot or no lsof is unknown, never an empty list", { tags: ["integration"] }, () => {
  for (const o of [{ ps: null, io }, { ps, io: { ...io, listeners: () => null } }, { ps, io: { ...io, cwds: () => null } }]) {
    const r = sessionListeners({ sessionPid: 50, cwd: "/w", ...o });
    assert.equal(r.listening, null);
    assert.ok(r.listening_unknown);
  }
});

test("the hook writes one end record with the server under the session's cwd, and returns under 1.5 s", { tags: ["integration", "load"], skip: hasLsof ? false : "lsof is not installed" }, async () => {
  const cwd = path.join(scratch, "proj");
  const state = path.join(scratch, "state");
  mkdirSync(cwd);
  const server = spawn(process.execPath, ["-e", 'const s=require("node:net").createServer().listen(0,()=>console.log(s.address().port))'], { env: hermeticEnv(), cwd, stdio: ["ignore", "pipe", "ignore"] });
  spawned.push(server);
  const port = Number(await new Promise((r) => server.stdout.once("data", (d) => r(String(d)))));
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: "s-listen", cwd }), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state } });
  const ms = Date.now() - t0;
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.ok(ms < 1500, `hook took ${ms} ms`);
  const file = path.join(state, "sessions", "ends.jsonl");
  for (let i = 0; i < 300 && !existsSync(file); i++) await new Promise((res) => setTimeout(res, 50));
  const records = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(records.length, 1);
  const mine = records[0].listening.find((l) => l.port === port);
  assert.equal(mine?.pid, server.pid, JSON.stringify(records[0]));
  assert.equal(server.exitCode, null, "reported, not stopped");
});
