// The land gate (propagate#644): landing on a deploying repo's main needs the maintainer's word. The hub, its deploy
// registry and the repos are fixtures in temp dirs; payloads are literals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { respond } from "../../hooks/background-guard.mjs";
import { yamlSection } from "../../lib/guard/registry.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "background-guard.mjs");
const tmp = (p = "land-") => mkdtempSync(path.join(tmpdir(), p));
const put = (root, rel, text) => {
  const f = path.join(root, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, text);
};

const HUB = path.join(tmp(), "hub dir"); // a space on purpose
const repo = (rel, slug, branch = "main") => {
  const r = path.join(HUB, rel);
  put(r, ".git/HEAD", `ref: refs/heads/${branch}\n`);
  put(r, ".git/config", `[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:${slug}.git\n`);
  return r;
};
put(HUB, ".git/HEAD", "ref: refs/heads/main\n");
const APP = repo("ws/app", "Owner/App");
const MONO = repo("ws/mono repo", "Owner/Mono"); // registered by a subdirectory key
mkdirSync(path.join(MONO, "web"));
const OTHER = repo("ws/site", "Owner/Site", "feat/x");
const TOOL = repo("tools/tool", "Owner/Tool"); // in no registry
mkdirSync(path.join(HUB, "loose/dir"), { recursive: true }); // a key whose walk up reaches only the hub
// A linked worktree of APP, on a feature branch.
const WT = path.join(tmp(), "wt");
put(APP, ".git/worktrees/wt/HEAD", "ref: refs/heads/feat/y\n");
put(APP, ".git/worktrees/wt/commondir", "../..\n");
put(WT, ".git", `gitdir: ${path.join(APP, ".git/worktrees/wt")}\n`);

const registry = (...keys) => `# a comment\nteam: t\ndeployments:\n${keys.map((k) => `  ${k}:\n    vercel: x\n    notes: >\n      deployments: not a key\n      ws/never:\n`).join("")}  vercel-only/thing:\n    vercel: thing\n    github: Owner/Remote-Only   # linked\nunattached:\n  tools/tool:\n    x: 1\n`;
// A registered repo with no origin: only the worktree -> main checkout mapping can find it.
const LOCAL = path.join(HUB, "ws/local");
put(LOCAL, ".git/HEAD", "ref: refs/heads/main\n");
put(LOCAL, ".git/worktrees/lw/HEAD", "ref: refs/heads/feat/z\n");
put(LOCAL, ".git/worktrees/lw/commondir", "../..\n");
const LWT = path.join(tmp(), "lw");
put(LWT, ".git", `gitdir: ${path.join(LOCAL, ".git/worktrees/lw")}\n`);

const KEYS = ["ws/local", "ws/app", "ws/mono repo/web", "ws/site", "loose/dir", "ws/not-cloned"];
put(HUB, "scripts/execution/deploy.yml", registry(...KEYS));

const newState = (hub = HUB) => {
  const s = tmp("land-state-");
  writeFileSync(path.join(s, "config.yml"), `hubRoot: "${hub}"\n`);
  return s;
};
const env = { CI: "1" };
const rows = (dir) => (existsSync(path.join(dir, "guard")) ? readdirSync(path.join(dir, "guard")).flatMap((f) => readFileSync(path.join(dir, "guard", f), "utf8").trim().split("\n")).map((l) => JSON.parse(l)) : []);

async function run(input, { state = newState(), extra = {} } = {}) {
  let out = "";
  await respond(input, { stateDir: state, write: (s) => { out += s; }, env: { ...env, ...extra } });
  const o = out ? JSON.parse(out).hookSpecificOutput : null;
  return { decision: o?.permissionDecision ?? null, reason: o?.permissionDecisionReason ?? "", log: rows(state).filter((r) => r.rule === "land-gate") };
}
const main = (command, cwd = APP) => ({ tool_name: "Bash", session_id: "aaaaaaaa-1", cwd, tool_input: { command } });
const lane = (command, cwd = APP) => ({ ...main(command, cwd), agent_id: "agent-1" });
const both = async (command, cwd) => [(await run(lane(command, cwd))).decision, (await run(main(command, cwd))).decision];
const GATED = ["deny", "ask"];
const SILENT = [null, null];

test("the registry reader keeps section keys with spaces and skips folded notes", { tags: ["integration"] }, () => {
  assert.deepEqual(yamlSection(registry("ws/mono repo/web"), "deployments").map((e) => e.key), ["ws/mono repo/web", "vercel-only/thing"]);
  assert.equal(yamlSection(registry("a"), "deployments").at(-1).fields.github, "Owner/Remote-Only");
});

test("gh pr merge in a deploying repo: a lane is denied, a main session is asked, and the rows hold no absolute path", { tags: ["integration"] }, async () => {
  const l = await run(lane("gh pr merge 5 --squash"));
  assert.equal(l.decision, "deny");
  assert.match(l.reason, /^propagate land-gate: .*needs the maintainer; report and stop\.$/);
  const m = await run(main("gh pr merge 5 --squash"));
  assert.equal(m.decision, "ask");
  assert.match(m.reason, /approving this prompt is the word/);
  assert.deepEqual([...l.log, ...m.log].map((r) => [r.event, r.rule, r.repo_rel]), [["deny", "land-gate", "ws/app"], ["ask", "land-gate", "ws/app"]]);
  assert.ok(!JSON.stringify([l.log, m.log]).includes(HUB));
});

test("a repo outside the registry is untouched, by every spelling", { tags: ["integration"] }, async () => {
  for (const c of ["gh pr merge 5", "git push origin main", "git push", "gh pr merge -R Owner/Tool 5", "gh api -X PUT repos/Owner/Tool/pulls/5/merge"]) {
    const r = await run(lane(c, TOOL));
    assert.deepEqual([r.decision, r.log], [null, []], c);
  }
});

test("a worktree, a subdirectory key and a second clone are the deploying repo", { tags: ["integration"] }, async () => {
  assert.deepEqual(await both("gh pr merge 5", WT), GATED, "worktree");
  assert.deepEqual(await both("gh pr merge 5", LWT), GATED, "worktree of a repo with no origin");
  assert.deepEqual(await both("gh pr merge 5", path.join(MONO, "web")), GATED, "subdirectory key");
  const clone = tmp();
  put(clone, ".git/HEAD", "ref: refs/heads/main\n");
  put(clone, ".git/config", `[remote "origin"]\n\turl = https://github.com/owner/app\n`);
  assert.deepEqual(await both("git push", clone), GATED, "a clone outside the hub, matched by slug");
});

test("git push: only what writes main or master is gated", { tags: ["integration"] }, async () => {
  const yes = ["git push origin main", "git push origin HEAD:main", "git push origin feat/y:main", "git push origin :main", "git push -f origin +refs/heads/main",
    "git push origin x:refs/heads/master", "git push --all", "git push --mirror", "git push -u origin main", "git push upstream main", "git push --delete origin main",
    `cd "${APP}" && git push`, `git -C "${APP}" push origin main`, "bash -c 'git push origin main'", "x=1; (git push origin main)", "git push > out.txt", "git push origin >> out.txt 2>&1"];
  for (const c of yes) assert.deepEqual(await both(c), GATED, c);
  const no = ["git push origin feat/x", "git push -u origin feat/x", "git push -n origin main", "git push --dry-run", "git push --tags", "git push origin v1",
    "git push origin main:feat/x", "echo 'git push origin main'", "git commit -m 'git push origin main'", "git log main"];
  for (const c of no) assert.deepEqual(await both(c), SILENT, c);
});

test("a bare push follows the current branch of that directory", { tags: ["integration"] }, async () => {
  for (const c of ["git push", "git push origin", "git push origin HEAD", "git push origin @"]) {
    assert.deepEqual(await both(c), GATED, `${c} on main`);
    assert.deepEqual(await both(c, WT), SILENT, `${c} on feat/y`);
    assert.deepEqual(await both(c, OTHER), SILENT, `${c} on feat/x`);
  }
  assert.deepEqual(await both(`git -C "${OTHER}" push`), SILENT);
  assert.deepEqual(await both(`git -C "${APP}" push`, TOOL), GATED);
});

test("a named repo is judged by name, never by the cwd", { tags: ["integration"] }, async () => {
  for (const c of ["gh pr merge -R Owner/App 5", "gh pr merge --repo=owner/app 5", "gh pr merge --repo github.com/Owner/App 5", "gh pr merge https://github.com/Owner/App/pull/5",
    "GH_REPO=Owner/App gh pr merge 5", "export GH_REPO=Owner/App; gh pr merge 5", "gh pr -R Owner/Remote-Only merge 5"]) {
    assert.deepEqual(await both(c, TOOL), GATED, c);
  }
  assert.deepEqual(await both("gh pr merge 5", TOOL), SILENT);
  const unknown = await run(lane("gh pr merge -R Owner/Unknown 5", TOOL));
  assert.equal(unknown.decision, "deny");
  assert.match(unknown.reason, /cannot be told/);
  assert.equal((await run(main("gh pr merge -R Owner/Unknown 5", APP))).decision, "ask");
  // a checkout the sessions cache knows, and that is not deploying, is classified: silent
  const state = newState();
  put(state, "sessions/checkouts.json", JSON.stringify({ checkouts: [{ repo: "Owner/Tool", path: TOOL }] }));
  assert.equal((await run(lane("gh pr merge -R Owner/Tool 5", APP), { state })).decision, null);
});

test("gh api: the merge endpoint and the merge mutation are gated, reads are not", { tags: ["integration"] }, async () => {
  for (const c of ["gh api -X PUT repos/Owner/App/pulls/5/merge", "gh api repos/Owner/App/pulls/5/merge -f merge_method=squash",
    "gh api --method=PUT /repos/{owner}/{repo}/pulls/5/merge", "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'"]) {
    assert.deepEqual(await both(c), GATED, c);
  }
  for (const c of ["gh api repos/Owner/App/pulls/5/merge", "gh api repos/Owner/App/pulls/5", "gh api graphql -f query='{ viewer { login } }'", "gh pr view 5", "gh pr merge --help", "gh pr merge --disable-auto 5"]) {
    assert.deepEqual(await both(c), SILENT, c);
  }
});

test("merge batch land --apply: the main session is asked about the batch's repo; a lane stays denied by #510", { tags: ["integration"] }, async () => {
  const state = newState();
  put(state, "merge-batches/b1.json", JSON.stringify({ repo: "Owner/App" }));
  put(state, "merge-batches/b2.json", JSON.stringify({ repo: "Owner/Tool" }));
  put(state, "sessions/checkouts.json", JSON.stringify({ checkouts: [{ repo: "Owner/Tool", path: TOOL }] }));
  const bg = (command) => { const i = main(command, TOOL); i.tool_input.run_in_background = true; return i; };
  assert.equal((await run(bg("node cli.mjs merge batch land b1 --apply"), { state })).decision, "ask");
  assert.equal((await run(bg("propagate merge batch land b2 --apply"), { state })).decision, null);
  assert.equal((await run(bg("propagate merge batch land b1"), { state })).decision, null, "a dry run lands nothing");
  assert.equal((await run(lane("propagate merge batch land b1 --apply"), { state })).decision, "deny");
});

test("the GitHub MCP tools that land on main", { tags: ["integration"] }, async () => {
  const mcp = (tool, ti) => ({ tool_name: `mcp__github__${tool}`, session_id: "aaaaaaaa-1", cwd: TOOL, tool_input: ti });
  const app = { owner: "Owner", repo: "App" };
  for (const i of [mcp("merge_pull_request", { ...app, pullNumber: 5 }), mcp("push_files", { ...app, branch: "main" }), mcp("create_or_update_file", { ...app, branch: "master" })]) {
    assert.equal((await run(i)).decision, "ask", i.tool_name);
    const l = await run({ ...i, agent_id: "agent-1" });
    assert.equal(l.decision, "deny", i.tool_name);
    assert.equal(l.log[0].tool, i.tool_name);
  }
  assert.equal((await run(mcp("push_files", { ...app, branch: "feat/x" }))).decision, null);
});

test("a background session gets a deny where a main session gets a prompt", { tags: ["integration"] }, async () => {
  const state = newState();
  put(state, "sessions/assoc.jsonl", JSON.stringify({ event: "created", rowKey: "background:aaaaaaaa:1" }) + "\n");
  assert.equal((await run(main("gh pr merge 5"), { state })).decision, "deny");
});

test("the floor: fewer than 3 repos derived is a blind scan, which fails open with a row", { tags: ["integration"] }, async () => {
  const hub = tmp();
  const two = (k) => { put(hub, `${k}/.git/HEAD`, "ref: refs/heads/main\n"); };
  two("ws/a"); two("ws/b");
  put(hub, "scripts/execution/deploy.yml", "deployments:\n  ws/a:\n    vercel: a\n  ws/b:\n    vercel: b\n");
  const r = await run(lane("gh pr merge 5", path.join(hub, "ws/a")), { state: newState(hub) });
  assert.equal(r.decision, null);
  assert.deepEqual(r.log.map((x) => [x.event, x.why]), [["blind", "only 2 repos"]]);
});

test("registry missing, or no hub: fail open with a row; a command that lands nothing writes none", { tags: ["integration"] }, async () => {
  const empty = await run(lane("gh pr merge 5"), { state: newState(tmp()) });
  assert.deepEqual([empty.decision, empty.log.map((x) => [x.event, x.why])], [null, [["blind", "no-registry"]]]);
  const none = await run(lane("gh pr merge 5"), { state: tmp("land-state-"), extra: { PROPAGATE_HUB_ROOT: "" } });
  assert.deepEqual([none.decision, none.log.map((x) => x.why)], [null, ["no-hub"]]);
  assert.deepEqual((await run(lane("git status"), { state: newState(tmp()) })).log, []);
});

test("a Vercel checkout the registry does not name is a warn row, not a decision", { tags: ["integration"] }, async () => {
  const dir = tmp();
  put(dir, ".git/HEAD", "ref: refs/heads/main\n");
  put(dir, ".vercel/project.json", "{}");
  const r = await run(lane("git push", dir));
  assert.deepEqual([r.decision, r.log.map((x) => x.event)], [null, ["warn"]]);
});

test("the hook binary over stdin prints the ask", { tags: ["integration"] }, () => {
  const state = newState();
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(main("gh pr merge 5")), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, PROPAGATE_HUB_ROOT: "" } });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "ask");
  rmSync(state, { recursive: true, force: true });
});
