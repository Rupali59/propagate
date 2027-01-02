/**
 * The byte oracle's fixture (propagate#659): one hermetic machine the Bash guards can be run against, and the payloads.
 *
 * PLACEHOLDERS. The payloads are literals, so the per-run values in them are written as `<FIX>` (the fixture's temp root,
 * realpathed) and `<PORT_ALT>` (the port the #645 start asks for). `fill` substitutes them going in; `normalise` puts
 * `<FIX>`, `<PORT>`, `<PORT_ALT>` and `<PID>` back coming out.
 *
 * Every payload is spawned with `cwd` equal to its own `payload.cwd`: gotcha-guard walks from `process.cwd()`, the other
 * guards read `input.cwd`.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { hermeticEnv } from "./hermetic-env.mjs";
import { initUnderTmp } from "./tmp-git.mjs";

export const GUARDS = Object.freeze(["agent-guard", "background-guard", "broadcast-gate", "rule-guard", "gotcha-guard"]);

const HUB = "<FIX>/hub";
const A = `${HUB}/ws/a`; // a feature branch, one unacknowledged broadcast child, not deploying
const B = `${HUB}/ws/b`; // registered port, with a listener in it
const D = `${HUB}/ws/d`; // deploying, on main, with GOTCHAS.md

const row = (name, cwd, command, by, extra = {}) => ({
  name,
  expect: by.length ? "fires" : "silent",
  by, // the guards that print something; every other guard must print nothing
  payload: { session_id: "aaaaaaaa-0659", hook_event_name: "PreToolUse", tool_name: "Bash", cwd, ...extra, tool_input: { command, ...(extra.tool_input ?? {}) } },
});

const GATE = ["broadcast-gate"];
const BG = ["background-guard"];
const RULE = ["rule-guard"];

export const PAYLOADS = Object.freeze([
  row("ls", A, "ls", []),
  row("git-status", A, "git status", []),
  row("no-pager-commit", A, "git --no-pager commit -m x", GATE),
  row("config-commit", A, "git -c core.editor=true commit -m x", GATE),
  row("double-space-push", A, "git  push", GATE),
  row("tab-push", A, "git\tpush", GATE),
  row("double-space-pr-create", A, "gh  pr create --fill", GATE),
  row("commit", A, "git commit -m x", GATE),
  row("push", A, "git push", GATE),
  row("vercel-deploy", A, "vercel deploy", RULE),
  row("doppler-set", A, "doppler secrets set X", RULE),
  row("agent-shaped-trigger", A, 'grep "Agent model=opus" notes.txt', RULE),
  row("rule-hit", A, "terraform destroy", RULE),
  row("shell-ampersand", A, "sleep 1 &", BG),
  row("heavy-foreground", A, "propagate doctor", BG),
  row("long-timeout", A, "ls -la", BG, { tool_input: { timeout: 300000 } }),
  row("research-agent-write", A, "echo x > notes.txt", ["agent-guard"], { agent_id: "lane-1", agent_type: "edge-settler" }),
  row("coordinator-sed", A, "sed -i.bak s/a/b/ src/x.js", BG),
  row("land-gate-ask", D, "git push origin main", ["background-guard", "gotcha-guard"]),
  row("bad-branch", D, "git checkout -b Bad_Name", BG),
  // the gated call comes FIRST: broadcast-gate reads only the first git subcommand
  row("deny-plus-bad-branch", A, "git commit -m x && git checkout -b Bad_Name", ["background-guard", "broadcast-gate"]),
  row("gotcha-hit", D, "rm -rf dist", ["gotcha-guard"]),
  row("second-instance", B, "next dev -p <PORT_ALT>", BG),
]);

export const INSTANCE_ROW = "second-instance";

const put = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

const rule = (id, trigger, firesOn) => `---\nid: ${id}\ntrigger: '${trigger}'\nfires_on: '${firesOn}'\nalert: 'Fixture rule ${id}.\\nSecond line.'\n---\n\nbody\n`;

const GOTCHAS = `# fixture

### G1 · Pushing main here deploys
**Trigger:** \`git push origin main\`
**Instead:** push a branch and open a pull request.
**Cost:** a deploy nobody asked for.

### G2 · Deleting dist breaks the loaded build
**Trigger:** \`rm -rf dist\`
Rebuild instead. No remedy line, so the whole body is delivered.
`;

function repo(dir, env, branch, slug) {
  mkdirSync(dir, { recursive: true });
  initUnderTmp(dir, { branch: "main" });
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  git("commit", "--allow-empty", "-q", "-m", "fixture");
  if (branch !== "main") git("checkout", "-q", "-b", branch);
  git("remote", "add", "origin", `git@github.com:${slug}.git`);
}

// Exits when its stdin closes, so a killed test process never leaves it behind.
const LISTENER = `
const s = require("node:net").createServer();
s.on("error", () => process.exit(1));
s.listen(Number(process.argv[1]), "127.0.0.1", () => console.log("ready"));
process.stdin.on("end", () => process.exit(0)).resume();
`;

const listenOn = (port, cwd, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", LISTENER, String(port)], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
    child.stdout.once("data", () => resolve(child));
    child.once("exit", () => resolve(null));
  });

/** A node listener in `cwd` on a port below the ephemeral range, or null when none of the candidates can be bound. */
async function startListener(cwd, env) {
  const first = 20000 + (process.pid % 2000) * 10;
  for (let port = first; port < first + 400; port += 2) {
    const child = await listenOn(port, cwd, env);
    if (child) return { port, child };
  }
  return null;
}

function environment(root) {
  const env = hermeticEnv();
  // Anything that changes what a guard prints, or where git looks, is dropped before the fixture's own values go in.
  for (const k of Object.keys(env)) if (/^(GOTCHA_GUARD_|GIT_(?!AUTHOR_|COMMITTER_))/.test(k)) delete env[k];
  for (const k of ["CI", "TEST_QUEUE_HELD", "GH_REPO"]) delete env[k];
  return Object.assign(env, {
    HOME: path.join(root, "home"),
    PROPAGATE_STATE_DIR: path.join(root, "state"),
    PROPAGATE_HUB_ROOT: path.join(root, "hub"),
    GOTCHA_GUARD_CEILING: root,
    GOTCHA_GUARD_GLOBAL: path.join(root, "gotchas-global.md"),
    GOTCHA_GUARD_LOG: path.join(root, "gotcha-guard.log"),
    // a fake test-queue makes the bare-runner rule the same on every machine
    PATH: [path.join(root, "bin"), path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  });
}

/**
 * Build the fixture. `listener` is null, with `noListener` saying why, when no port could be bound.
 * `close()` stops the listener by its own pid and removes the temp root.
 */
export async function buildFixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bash-corpus-")));
  const env = environment(root);
  const at = (p) => p.replace("<FIX>", root);

  put(path.join(root, "bin", "test-queue"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(root, "bin", "test-queue"), 0o755);
  put(env.GOTCHA_GUARD_GLOBAL, "# no global entries\n");

  const rules = path.join(env.HOME, ".claude", "rules");
  put(path.join(rules, "deploy.md"), rule("deploy", "\\bvercel\\b", "vercel --prod"));
  put(path.join(rules, "doppler.md"), rule("doppler", "doppler secrets", "doppler secrets set X"));
  put(path.join(rules, "routing.md"), rule("routing", "Agent model=\\(absent\\)|Agent model=opus", "Agent model=opus"));
  put(path.join(rules, "teardown.md"), rule("teardown", "terraform destroy", "terraform destroy"));

  repo(at(A), env, "feat/1-x", "acme/a");
  repo(at(B), env, "main", "acme/b");
  for (const name of ["d", "d2", "d3"]) repo(at(`${HUB}/ws/${name}`), env, "main", `acme/${name}`);
  put(path.join(at(D), "GOTCHAS.md"), GOTCHAS);

  const state = env.PROPAGATE_STATE_DIR;
  put(path.join(state, "sessions", "checkouts.json"), JSON.stringify({ checkouts: [{ path: at(A), repo: "acme/a" }] }));
  // Relative to now: a pinned date would age into the "may be stale" line, then switch the gate off.
  const generatedAt = new Date(Date.now() - 3600_000).toISOString();
  const child = { repo: "acme/a", number: 11, title: "Fixture broadcast", state: "open" };
  put(path.join(state, "broadcast", "index.json"), JSON.stringify({ generatedAt, truncated: false, parents: { "acme/hub#1": { title: "P", children: [child] } } }));

  put(path.join(at(HUB), "scripts", "execution", "deploy.yml"), `deployments:\n${["d", "d2", "d3"].map((n) => `  ws/${n}:\n    vercel: x\n`).join("")}`);

  const listener = await startListener(at(B), env);
  const port = listener?.port ?? 20000;
  const services = [["ws/b", port], ["ws/b#preview", port + 1], ...Array.from({ length: 20 }, (_, n) => [`ws/filler${n}`, 3400 + n])];
  put(path.join(at(HUB), "scripts", "execution", "ports.yml"), `services:\n${services.map(([k, p]) => `  ${k}:\n    port: ${p}\n    kind: site\n`).join("")}`);

  const fill = (v) => JSON.parse(JSON.stringify(v).replaceAll("<FIX>", root).replaceAll("<PORT_ALT>", String(port + 1)));
  // macOS spells the temp dir both as /var/… and /private/var/…
  const spellings = [root, root.replace(/^\/private/, "")];
  const normalise = (text) => {
    let out = text;
    for (const s of spellings) out = out.replaceAll(s, "<FIX>");
    return out
      .replace(/\bpid \d+/g, "pid <PID>")
      .replace(new RegExp(`\\bport ${port}\\b`, "g"), "port <PORT>")
      .replace(new RegExp(`\\bport ${port + 1}\\b`, "g"), "port <PORT_ALT>");
  };

  return {
    root,
    env,
    fill,
    normalise,
    listener,
    noListener: listener ? null : "no port below the ephemeral range could be bound",
    close() {
      listener?.child.kill();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
