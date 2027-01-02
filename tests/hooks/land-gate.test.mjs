// The land gate (propagate#644): landing on a deploying repo's main needs the maintainer's word. The hub, its deploy
// registry and the repos are fixtures in temp dirs; payloads are literals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { respond } from "../../hooks/background-guard.mjs";
import { EPIC_BRANCH, conforms } from "../../lib/core/branch-names.mjs";
import { landGate } from "../../lib/guard/land.mjs";
import { yamlSection } from "../../lib/guard/registry.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

process.env.HOME = hermeticEnv().HOME; // the fake gh inherits this process's env (#668)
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
// A fake gh: `map` is selector ("" for none) -> base name, or "__exit" | "__garbage" | "__sleep". Unlisted is main.
const ghStub = (map = {}) => {
  const dir = tmp("land-gh-");
  const bin = path.join(dir, "gh.cjs");
  writeFileSync(path.join(dir, "map.json"), JSON.stringify(map));
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const argv = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const map = JSON.parse(fs.readFileSync(path.join(__dirname, "map.json"), "utf8"));
const base = map[argv[2].startsWith("--") ? "" : argv[2]] ?? "main";
if (base === "__exit") process.exit(1);
else if (base === "__garbage") process.stdout.write("not json");
else if (base === "__sleep") setTimeout(() => {}, 20000);
else process.stdout.write(JSON.stringify({ baseRefName: base }));
`);
  chmodSync(bin, 0o755);
  const log = path.join(dir, "calls.jsonl");
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { bin, calls };
};
const env = { CI: "1", PROPAGATE_GH_BIN: ghStub().bin };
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
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(main("gh pr merge 5")), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, PROPAGATE_HUB_ROOT: "", PROPAGATE_GH_BIN: env.PROPAGATE_GH_BIN } });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "ask");
  rmSync(state, { recursive: true, force: true });
});

// propagate#671: `gh pr merge` into an epic branch is not a landing on main.
const EPIC = "epic/12-foo";
const withStub = (s) => ({ extra: { PROPAGATE_GH_BIN: s.bin } });
const bothStub = async (s, command, cwd = APP) => [(await run(lane(command, cwd), withStub(s))).decision, (await run(main(command, cwd), withStub(s))).decision];
const epicAll = () => ghStub({ "": EPIC, 5: EPIC, 7: EPIC, 8: EPIC, 9: EPIC, 10: EPIC, "feat/y": EPIC, "https://github.com/Owner/App/pull/7": EPIC });
const events = (r) => r.log.map((x) => [x.event, x.why]);

test("T1: a merge into an epic base is allowed, with an allow-epic row and the merge's own lookup", { tags: ["integration"] }, async () => {
  const s = epicAll();
  assert.deepEqual(await bothStub(s, "gh pr merge 7 --squash"), SILENT);
  const r = await run(lane("gh pr merge 7 --squash"), withStub(s));
  assert.deepEqual(events(r), [["allow-epic", undefined]]);
  assert.ok(!JSON.stringify(r.log).includes(EPIC) && !JSON.stringify(r.log).includes(HUB));
  assert.deepEqual(s.calls()[0], { argv: ["pr", "view", "7", "--json", "baseRefName"], cwd: realpathSync(APP) });
});

test("T2: a main or master base is gated exactly as before, with no extra row", { tags: ["integration"] }, async () => {
  for (const base of ["main", "master"]) {
    const s = ghStub({ 7: base });
    assert.deepEqual(await bothStub(s, "gh pr merge 7"), GATED, base);
    assert.deepEqual(events(await run(lane("gh pr merge 7"), withStub(s))), [["deny", undefined]], base);
  }
});

test("T3: any other base is gated", { tags: ["integration"] }, async () => {
  for (const base of ["feat/x", "epic/foo", "epic/12-Foo", "develop"]) {
    const s = ghStub({ 7: base });
    assert.deepEqual(await bothStub(s, "gh pr merge 7"), GATED, base);
    assert.ok(s.calls().length, base);
  }
});

test("T4: every spelling of a merge into an epic base is looked up the way gh will merge it", { tags: ["integration"] }, async () => {
  const link = "https://github.com/Owner/App/pull/7";
  const cases = [
    ["gh pr merge -R Owner/App 7", APP, ["7"], ["-R", "Owner/App"]],
    ["gh pr merge --repo=owner/app 7", APP, ["7"], ["-R", "owner/app"]],
    [`gh pr merge ${link}`, TOOL, [link], []],
    ["GH_REPO=Owner/App gh pr merge 7", TOOL, ["7"], ["-R", "Owner/App"]],
    ["gh pr -R Owner/App merge 7", TOOL, ["7"], ["-R", "Owner/App"]],
    ["gh pr merge feat/y", APP, ["feat/y"], []],
    ["gh pr merge --squash", WT, [], []],
    ["gh pr merge -sd 7", APP, ["7"], []],
    ["gh pr merge -R Owner/Unknown 7", TOOL, ["7"], ["-R", "Owner/Unknown"]],
  ];
  for (const [command, cwd, sel, flag] of cases) {
    const s = epicAll();
    assert.deepEqual(await bothStub(s, command, cwd), SILENT, command);
    assert.deepEqual(s.calls()[0], { argv: ["pr", "view", ...sel, "--json", "baseRefName", ...flag], cwd: realpathSync(cwd) }, command);
  }
});

test("T5: a failed lookup is gated, with a warn row saying why", { tags: ["integration"] }, async () => {
  for (const [extra, why] of [[{ PROPAGATE_GH_BIN: ghStub({ 7: "__exit" }).bin }, "exit"], [{ PROPAGATE_GH_BIN: ghStub({ 7: "__garbage" }).bin }, "unparsable"],
    [{ PROPAGATE_GH_BIN: path.join(tmp(), "no-gh") }, "enoent"]]) {
    const l = await run(lane("gh pr merge 7"), { extra });
    assert.equal(l.decision, "deny", why);
    assert.deepEqual(events(l), [["deny", undefined], ["warn", `base lookup ${why}`]], why);
    assert.equal((await run(main("gh pr merge 7"), { extra })).decision, "ask", why);
  }
  const slow = { ...env, PROPAGATE_GH_BIN: ghStub({ 7: "__sleep" }).bin };
  const r = landGate(main("gh pr merge 7"), { env: slow, stateDirPath: newState(), lookupMs: 200 });
  assert.deepEqual([r.decision, r.rows.map((x) => x.extra.why)], ["ask", ["base lookup timeout"]]);
});

test("T6: a lookup that throws is gated, never the gate's fail-open", { tags: ["integration"] }, () => {
  const baseLookup = () => { throw new Error("boom"); };
  const r = landGate(main("gh pr merge 7"), { env, stateDirPath: newState(), baseLookup });
  assert.deepEqual([r.decision, r.rows.map((x) => [x.event, x.extra.why])], ["ask", [["warn", "base lookup error"]]]);
});

test("T7: the gh binary comes from the hook's env, not from the command's assignments", { tags: ["integration"] }, async () => {
  const s = epicAll();
  assert.deepEqual(await bothStub(s, "PROPAGATE_GH_BIN=/nonexistent gh pr merge 7"), SILENT);
  assert.equal(s.calls().length, 2);
});

test("T8: another gh call in the command could move the base, so there is no exemption", { tags: ["integration"] }, async () => {
  for (const c of ["gh pr edit 7 --base main && gh pr merge 7", "gh pr merge 7; gh api -X PATCH repos/Owner/App/pulls/7 -f base=main", "gh pr checkout 8 && gh pr merge"]) {
    assert.deepEqual(await bothStub(epicAll(), c), GATED, c);
  }
});

test("T9: --auto, GH_HOST and another host are gated", { tags: ["integration"] }, async () => {
  for (const c of ["gh pr merge 7 --auto", "gh pr merge --auto=true 7", "GH_HOST=x gh pr merge 7", "export GH_HOST=x; gh pr merge 7", "gh pr merge -R example.test/Owner/App 7"]) {
    assert.deepEqual(await bothStub(epicAll(), c), GATED, c);
  }
});

test("T10: two merges are allowed only when both bases are epic", { tags: ["integration"] }, async () => {
  assert.deepEqual(await bothStub(ghStub({ 7: EPIC, 8: "main" }), "gh pr merge 7 && gh pr merge 8"), GATED);
  assert.deepEqual(await bothStub(epicAll(), "gh pr merge 7 && gh pr merge 8"), SILENT);
  assert.deepEqual(await bothStub(epicAll(), "gh pr merge 7 && git push origin main"), GATED);
});

test("T11: nothing is looked up for a repo that does not deploy, or for a push", { tags: ["integration"] }, async () => {
  const s = epicAll();
  assert.deepEqual(await bothStub(s, "gh pr merge 7", TOOL), SILENT);
  assert.deepEqual(await bothStub(s, "git push origin main"), GATED);
  assert.deepEqual(s.calls(), []);
});

test("T12: gh api and MCP merges stay gated whatever the base", { tags: ["integration"] }, async () => {
  const s = epicAll();
  for (const c of ["gh api -X PUT repos/Owner/App/pulls/7/merge", "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'"]) {
    assert.deepEqual(await bothStub(s, c), GATED, c);
  }
  const mcp = { tool_name: "mcp__github__merge_pull_request", session_id: "aaaaaaaa-1", cwd: TOOL, tool_input: { owner: "Owner", repo: "App", pullNumber: 7 } };
  assert.equal((await run(mcp, withStub(s))).decision, "ask");
  assert.deepEqual(s.calls(), []);
});

test("T13: a background session merging into an epic base is not denied", { tags: ["integration"] }, async () => {
  const state = newState();
  put(state, "sessions/assoc.jsonl", JSON.stringify({ event: "created", rowKey: "background:aaaaaaaa:1" }) + "\n");
  assert.equal((await run(main("gh pr merge 7"), { state, ...withStub(epicAll()) })).decision, null);
});

test("T14: a fourth merge in one command is past the lookup cap, so the command is gated", { tags: ["integration"] }, async () => {
  const s = epicAll();
  assert.deepEqual(await bothStub(s, "gh pr merge 5; gh pr merge 7; gh pr merge 8"), SILENT);
  assert.deepEqual(await bothStub(s, "gh pr merge 5; gh pr merge 7; gh pr merge 8; gh pr merge 9"), GATED);
});

test("T15: the epic shape is one exported rule, and an epic branch still conforms", { tags: ["integration"] }, () => {
  assert.ok(EPIC_BRANCH.test(EPIC) && conforms(EPIC));
  assert.ok(!EPIC_BRANCH.test("epic/foo"));
});

test("T16: a merge whose target cannot be told for sure is gated", { tags: ["integration"] }, async () => {
  // gh reads `-sb 7 10` as body "7", PR 10; `-st 7 10` likewise. A branch switch moves what a bare merge means.
  for (const c of ["gh pr merge -sb 7 10", "gh pr merge -st 7", "gh pr merge 7 10", "git switch feat/x && gh pr merge", "git checkout feat/x; gh pr merge --squash", "gh pr merge $(echo 7) --squash"]) {
    assert.deepEqual(await bothStub(ghStub({ "": EPIC, 7: EPIC, 10: "main", $: "__exit" }), c), GATED, c);
  }
  assert.deepEqual(await bothStub(epicAll(), "git fetch && gh pr merge 7"), SILENT, "a numbered merge is unmoved by git");
});
