// One local instance per project (propagate#645). The hub and its port registry are fixtures; lsof output is injected,
// except in the one test that drives the real lsof against a real listener.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { instanceGate } from "../../lib/guard/instance.mjs";
import { registeredServices } from "../../lib/guard/registry.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const tmp = () => realpathSync(mkdtempSync(path.join(tmpdir(), "inst-")));
const put = (root, rel, text = "") => {
  const f = path.join(root, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, text);
};

const HUB = tmp();
const dir = (rel) => path.join(HUB, rel);
const pkg = (rel, scripts) => { put(HUB, `${rel}/package.json`, JSON.stringify({ scripts })); put(HUB, `${rel}/.git/HEAD`, "ref: refs/heads/main\n"); };
pkg("ws/app", { dev: "next dev -p 3100", start: "next start -p 3100", build: "next build", wrapped: "bash scripts/dev.sh dev" });
pkg("ws/plain", { dev: "next dev", sh: "$HOME/x/scripts/next-dev.sh dev", vite: "vite", api: "node index.js" });
pkg("ws/portless", { dev: "next dev" });
put(HUB, "ws/portless/.portlessrc", "p\n");
pkg("ws/app/web", { dev: "astro dev --port 3111" });
pkg("ws/other", { dev: "next dev" }); // in no registry
put(HUB, "ws/app/scripts/dev.sh", 'exec "$ROOT/next-dev.sh" dev\n');
put(HUB, "ws/app/src/x.txt");
// A linked worktree of ws/app, outside the hub, and one of ws/plain with its own registry key.
const WT = tmp();
put(HUB, "ws/app/.git/worktrees/wt/commondir", "../..\n");
put(HUB, "ws/app/.git/worktrees/wt/gitdir", `${path.join(WT, ".git")}\n`);
put(WT, ".git", `gitdir: ${dir("ws/app/.git/worktrees/wt")}\n`);
put(WT, "package.json", JSON.stringify({ scripts: { dev: "next dev -p 3100", wrapped: "bash scripts/dev.sh dev" } }));
put(WT, "scripts/dev.sh", "exec next-dev.sh dev\n");
const OWN = dir("ws/app/.claude/worktrees/own");
put(HUB, "ws/app/.git/worktrees/own/commondir", "../..\n");
put(HUB, "ws/app/.git/worktrees/own/gitdir", `${path.join(OWN, ".git")}\n`);
put(OWN, ".git", `gitdir: ${dir("ws/app/.git/worktrees/own")}\n`);
put(OWN, "package.json", JSON.stringify({ scripts: { dev: "next dev -p 3101" } }));

const SERVICES = [["ws/app", 3100], ["ws/app#preview", 3102], ["ws/app#db", 3109, "infra"], ["ws/app/.claude/worktrees/own", 3101], ["ws/app/web", 3111],
  ["ws/plain", 3200], ["ws/portless", 3300], ...Array.from({ length: 15 }, (_, n) => [`ws/filler${n}`, 3400 + n])];
const registry = (services = SERVICES) => `ranges:\n  3000: x\nservices:\n${services.map(([k, p, kind]) => `  ${k}:\n    port: ${p}\n    kind: ${kind ?? "site"}\n    notes: >\n      port: 1\n      words\n`).join("")}exempt:\n  x:\n    port: 1\n`;
put(HUB, "scripts/execution/ports.yml", registry());

const STATE = tmp();
put(STATE, "config.yml", `hubRoot: ${HUB}\n`);

/** An lsof/ps double: `procs` is `[pid, command, port, cwd, args?]`. */
const fake = (procs, calls = []) => (cmd, args) => {
  calls.push([path.basename(cmd), args]);
  if (cmd === "ps") return procs.find((p) => String(p[0]) === args.at(-1))?.[4] ?? "";
  if (args.includes("-iTCP")) return procs.map(([pid, c, port]) => `p${pid}\nc${c}\nf9\nn127.0.0.1:${port}\n`).join("");
  return procs.map(([pid, , , cwd]) => `p${pid}\nfcwd\nn${cwd}\n`).join("");
};
const judge = (command, { cwd = dir("ws/app"), procs = [], isSub = false, state = STATE, run = fake(procs) } = {}) =>
  instanceGate({ tool_name: "Bash", cwd, tool_input: { command } }, { env: {}, stateDirPath: state, isSub, run });
const verdict = (command, o) => judge(command, o).decision;
const RUNNING = [[11, "next-server (v16)", 3100, dir("ws/app")]];

test("the registry reader reads services: only, with its floor", { tags: ["integration"] }, () => {
  const r = registeredServices(HUB);
  assert.equal(r.services.length, SERVICES.length);
  assert.deepEqual([r.services[0].port, r.services[0].kind, r.services[1].base], [3100, "site", "ws/app"]);
  const small = tmp();
  put(small, "scripts/execution/ports.yml", registry(SERVICES.slice(0, 19)));
  assert.equal(registeredServices(small).blind, "only 19 services");
});

test("a first start is allowed, by every spelling", { tags: ["integration"] }, () => {
  for (const c of ["next dev -p 3100", "npm run dev", "npm start", "pnpm dev", "yarn dev", "bun run dev", "bun dev", "npx next dev", "pnpm exec next dev -p3100", "bash scripts/dev.sh dev", "scripts/dev-up.sh"]) {
    assert.equal(verdict(c), null, c);
  }
});

test("a second start on another port is refused, naming the pid, the port and what to do", { tags: ["integration"] }, () => {
  const r = judge("next dev -p 3102", { procs: RUNNING });
  assert.equal(r.decision, "deny");
  assert.match(r.reason, /pid 11, port 3100, in ws\/app\).*on port 3102.*do not stop it.*# instance-ok/);
  assert.ok(!r.reason.includes(HUB));
  assert.equal(r.extra.repo_rel, "ws/app");
  for (const c of ["next dev", "npm run dev -- -p 3102", "PORT=3102 next dev", "export PORT=3102; next start", "vite"]) assert.equal(verdict(c, { procs: RUNNING }), "deny", c);
  assert.equal(verdict("npm run sh", { cwd: dir("ws/plain"), procs: [[12, "node", 3201, dir("ws/plain"), "node /x/node_modules/.bin/next dev"]] }), "deny", "a wrapper would add a second one");
});

test("a start on the port already served is a restart, and reading commands are not starts", { tags: ["integration"] }, () => {
  for (const c of ["next dev -p 3100", "npm run dev", "NEXT_DEV_FORCE_PORT=3100 bash scripts/dev.sh"]) assert.equal(verdict(c, { procs: RUNNING }), null, c);
  for (const c of ["next build", "npm run build", "vite build", "next --help", "cat scripts/dev.sh", "echo 'next dev'", "git commit -m 'npm run dev'", "npm test", "npm run api", "bash scripts/dev.sh stop"]) {
    const calls = [];
    assert.equal(verdict(c, { run: fake(RUNNING, calls) }), null, c);
    assert.deepEqual(calls, [], `${c} must not reach lsof`);
  }
});

test("a port that is not the project's is refused, and any port of the project or its # siblings is accepted", { tags: ["integration"] }, () => {
  for (const c of ["next dev -p 4000", "next dev --port=4000", "next dev -p4000", "PORT=4000 next dev", "npm run dev -- -p 4000", "NEXT_DEV_FORCE_PORT=4000 bash scripts/dev.sh", "next dev -p 3109"]) {
    const r = judge(c);
    assert.equal(r.decision, "deny", c);
    assert.match(r.reason, /registered to port 3100/);
  }
  assert.equal(verdict("next dev -p 3102"), null);
  assert.equal(verdict("next dev -p 4000", { cwd: dir("ws/portless") }), null, ".portlessrc: no port check");
});

test("the longest key wins, and a more specific key's listeners are not the parent's", { tags: ["integration"] }, () => {
  const web = [[13, "node", 3111, dir("ws/app/web")]];
  assert.equal(verdict("next dev -p 3100", { procs: web }), null);
  assert.equal(verdict("npm run dev", { cwd: dir("ws/app/web"), procs: web }), null, "restart of the child");
  assert.equal(verdict("cd web && npm run dev", { procs: RUNNING }), null, "the parent running does not block the child");
  assert.equal(verdict("npm --prefix web run dev", { procs: web }), null);
});

test("only a real server in the project is an instance", { tags: ["integration"] }, () => {
  const app = dir("ws/app");
  for (const p of [[1, "claude", 3100, app], [2, "mongod", 3100, app], [3, "postgres", 3100, app], [4, "redis-server", 3100, app], [5, "claude", 5000, app],
    [6, "node", 52000, app, "node /x/next"], [7, "node", 5001, app, "node server.js"], [8, "next-server", 5002, dir("ws/other")], [9, "next-server", 3109, app]]) {
    assert.equal(verdict("next dev -p 3102", { procs: [p] }), null, `${p[1]} on ${p[2]}`);
  }
  assert.equal(verdict("next dev -p 3102", { procs: [[10, "node", 5003, path.join(app, "src"), "node /x/node_modules/.bin/vite"]] }), "deny");
});

test("worktrees: one without its own key shares the project's instance; one with its own key is separate", { tags: ["integration"] }, () => {
  assert.equal(verdict("next dev -p 3102", { cwd: WT, procs: RUNNING }), "deny");
  assert.equal(verdict("next dev -p 3102", { procs: [[14, "next-server", 3100, WT]] }), "deny", "the worktree's server counts for the main checkout");
  assert.equal(verdict("npm run dev", { cwd: WT, procs: RUNNING }), null, "same port: a restart");
  assert.equal(verdict("npm run dev", { cwd: OWN, procs: RUNNING }), null, "its own key, port 3101");
  assert.equal(verdict("next dev -p 3100", { procs: [[15, "next-server", 3101, OWN]] }), null);
  const r = judge("npm run wrapped", { cwd: WT });
  assert.match(r.reason, /NEXT_DEV_FORCE_PORT=3100/);
  assert.equal(verdict("NEXT_DEV_FORCE_PORT=3100 npm run wrapped", { cwd: WT }), null);
});

test("unregistered and outside the hub: allowed with a warn row, and no lsof", { tags: ["integration"] }, () => {
  const calls = [];
  const a = judge("npm run dev", { cwd: dir("ws/other"), run: fake(RUNNING, calls) });
  assert.deepEqual([a.decision, a.rows.map((x) => [x.event, x.extra.why])], [null, [["warn", "project not in the port registry"]]]);
  const out = tmp();
  put(out, "package.json", JSON.stringify({ scripts: { dev: "next dev" } }));
  assert.deepEqual(judge("npm run dev", { cwd: out, run: fake(RUNNING, calls) }).rows.map((x) => x.extra.why), ["outside the hub"]);
  assert.deepEqual(calls, []);
});

test("lanes are told to report; the escape is the main session's only", { tags: ["integration"] }, () => {
  const c = "next dev -p 3102 # instance-ok: comparing two builds";
  const m = judge(c, { procs: RUNNING });
  assert.deepEqual([m.decision, m.rows.map((x) => x.event)], [null, ["allow-escape"]]);
  const l = judge(c, { procs: RUNNING, isSub: true });
  assert.equal(l.decision, "deny");
  assert.match(l.reason, /report to the coordinator$/);
});

test("an lsof that times out or is missing allows, with a row", { tags: ["integration"] }, () => {
  const r = judge("next dev -p 3102", { run: () => { throw Object.assign(new Error("x"), { code: "ETIMEDOUT" }); } });
  assert.deepEqual([r.decision, r.rows.map((x) => [x.event, x.extra.why])], [null, [["blind", "lsof unavailable"]]]);
  assert.deepEqual(judge("next dev", { state: tmp() }).rows.map((x) => x.event), ["blind"]);
});

test("real lsof: a node listener in the project blocks a second start, one elsewhere does not", { tags: ["integration"] }, async () => {
  assert.ok(existsSync("/usr/sbin/lsof") || spawnSync("lsof", ["-v"]).error === undefined, "lsof is missing: this check cannot run, which is not a pass");
  put(HUB, "ws/app/next.mjs", 'import net from "node:net"; const s = net.createServer().listen(0, "127.0.0.1", () => console.log(s.address().port));');
  const start = (cwd) => new Promise((resolve) => {
    const child = spawn(process.execPath, [dir("ws/app/next.mjs")], { env: hermeticEnv(), cwd });
    child.stdout.once("data", (d) => resolve({ child, port: Number(String(d)) }));
  });
  const real = () => instanceGate({ tool_name: "Bash", cwd: dir("ws/app"), tool_input: { command: "next dev -p 3102" } }, { env: {}, stateDirPath: STATE });
  const elsewhere = await start(dir("ws/other"));
  try {
    assert.equal(real().decision, null);
    const here = await start(dir("ws/app"));
    try {
      // an ephemeral port is not counted, so register the one the listener got
      put(HUB, "scripts/execution/ports.yml", registry([...SERVICES, ["ws/app#real", here.port]]));
      const r = real();
      assert.equal(r.decision, "deny");
      assert.match(r.reason, new RegExp(`pid ${here.child.pid}, port ${here.port}`));
    } finally {
      here.child.kill();
    }
  } finally {
    elsewhere.child.kill();
    put(HUB, "scripts/execution/ports.yml", registry());
  }
});
