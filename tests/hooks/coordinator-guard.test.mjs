// The coordinator rule (propagate#641): a main session does not write code. Payloads are literals; repos are temp dirs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { respond as respondEdit } from "../../hooks/coordinator-guard.mjs";
import { decide, respond as respondBash } from "../../hooks/background-guard.mjs";
import { computeGlance } from "../../lib/glance/compute.mjs";
import { bashWrites } from "../../lib/guard/coordinator.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks");
const tmp = (p = "coord-") => mkdtempSync(path.join(tmpdir(), p));
const put = (root, rel, text = "a\n") => {
  const f = path.join(root, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, text);
  return f;
};
const repo = () => {
  const r = tmp();
  mkdirSync(path.join(r, ".git"));
  put(r, "lib/x.mjs");
  put(r, "src/a.ts");
  put(r, "docs/x.md");
  return r;
};
const REPO = repo();
const STATE = tmp("coord-state-");
process.env.PROPAGATE_STATE_DIR = STATE; // nothing here may read or write the real state

const edit = (file, extra = {}, ti = {}) => ({ tool_name: "Edit", session_id: "s-main", cwd: REPO, tool_input: { file_path: file, old_string: "a", new_string: "b", ...ti }, ...extra });
const bash = (command, extra = {}) => ({ tool_name: "Bash", session_id: "s-main", cwd: REPO, tool_input: { command }, ...extra });
const rows = (dir) => (existsSync(path.join(dir, "guard")) ? readdirSync(path.join(dir, "guard")).flatMap((f) => readFileSync(path.join(dir, "guard", f), "utf8").trim().split("\n")).map((l) => JSON.parse(l)) : []);

/** The Edit hook's judgement, with what it wrote and logged. */
function judgeEdit(input, stateDirPath = tmp("coord-state-")) {
  let out = "";
  respondEdit(input, { stateDirPath, write: (s) => { out += s; } });
  return { decision: out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null, out, log: rows(stateDirPath) };
}
async function judgeBash(input, stateDir = tmp("coord-state-")) {
  let out = "";
  await respondBash(input, { stateDir, write: (s) => { out += s; }, env: { CI: "1" } });
  return { decision: out ? JSON.parse(out).hookSpecificOutput.permissionDecision : null, out, log: rows(stateDir) };
}

test("an Edit, Write or NotebookEdit of a code file in a main session asks, and logs no absolute path", { tags: ["integration"] }, () => {
  const r = judgeEdit(edit(path.join(REPO, "lib/x.mjs")));
  assert.equal(r.decision, "ask");
  assert.match(r.out, /propagate brief <owner\/repo#N> --repo <dir> --tasks <file> --units N/);
  assert.match(r.out, /rule:model-routing, rule:delegation-criteria/);
  assert.deepEqual(r.log.map((x) => [x.event, x.rule, x.tool, x.target, x.agent_type]), [["ask", "coordinator-edit", "Edit", "lib/x.mjs", null]]);
  assert.deepEqual(r.log[0].fields, ["cwd", "session_id", "tool_input", "tool_name"]);
  assert.ok(!JSON.stringify(r.log).includes(REPO));
  assert.equal(judgeEdit({ ...edit("lib/x.mjs"), tool_name: "Write", tool_input: { file_path: "lib/new.go", content: "" } }).decision, "ask");
  assert.equal(judgeEdit({ ...edit("x"), tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(REPO, "n.ipynb") } }).decision, "ask");
});

test("agent_id is the subagent: it is allowed, unlogged; agent_type alone is a main session", { tags: ["integration"] }, async () => {
  const sub = { agent_id: "agent-1" };
  assert.deepEqual(judgeEdit(edit("lib/x.mjs", sub)), { decision: null, out: "", log: [] });
  const b = await judgeBash(bash("sed -i s/a/b/ lib/x.mjs # coordinator-ok: why", sub));
  assert.deepEqual([b.decision, b.log], [null, []]);
  assert.equal(judgeEdit(edit("lib/x.mjs", { agent_type: "general-purpose" })).decision, "ask");
  assert.equal((await judgeBash(bash("sed -i s/a/b/ lib/x.mjs", { agent_type: "general-purpose" }))).decision, "deny");
});

test("what is code: docs, data, the scratchpad and anything outside a checkout are not guarded", { tags: ["integration"] }, () => {
  const scratch = path.join(tmp(), "claude-501", "s", "scratchpad");
  mkdirSync(path.join(scratch, ".git"), { recursive: true });
  const outside = tmp();
  const allowed = [
    path.join(REPO, "docs/x.md"), path.join(REPO, "STATE.md"), path.join(REPO, "site/page.mdx"), path.join(REPO, "scripts/execution/ports.yml"),
    path.join(REPO, ".claude/settings.json"), path.join(REPO, "data.json"), path.join(scratch, "probe.mjs"), path.join(outside, "lib/x.mjs"),
  ];
  for (const f of allowed) assert.equal(judgeEdit(edit(f)).decision, null, f.slice(f.lastIndexOf("/") + 1));
  const guarded = ["a.mjs", "a.mts", "a.py", "a.astro", "a.tf", "a.css", "hooks/hooks.json", "x.plist", "Makefile", "Dockerfile", ".githooks/pre-commit", ".github/workflows/ci.yml", "pyproject.toml", "Cargo.toml"];
  assert.ok(guarded.length >= 14);
  for (const f of guarded) assert.equal(judgeEdit(edit(path.join(REPO, f))).decision, "ask", f);
});

test("~/.claude/dev-mods is guarded without a checkout", { tags: ["integration"] }, () => {
  const home = tmp("coord-home-");
  // the hook binary with its own HOME: the decision reads os.homedir(), and this process's environment is never changed
  const run = (file) => {
    const r = spawnSync(process.execPath, [path.join(HOOKS, "coordinator-guard.mjs")], { input: JSON.stringify(edit(file)), encoding: "utf8", env: { ...hermeticEnv(), HOME: home, PROPAGATE_STATE_DIR: path.join(home, "state") } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : null;
  };
  assert.equal(run(path.join(home, ".claude/dev-mods/m/hooks/a.mjs")), "ask");
  assert.deepEqual(rows(path.join(home, "state")).map((x) => x.target), ["m/hooks/a.mjs"]);
  assert.equal(run(path.join(home, "elsewhere/a.mjs")), null);
});

test("package.json is guarded for a scripts change or a whole Write; a version bump passes", { tags: ["integration"] }, () => {
  const r = repo();
  const f = put(r, "package.json", JSON.stringify({ name: "n", version: "1.0.0", scripts: { test: "node --test" } }, null, 2));
  const at = (ti, extra) => judgeEdit(edit(f, extra, ti)).decision;
  assert.equal(at({ old_string: '"1.0.0"', new_string: '"1.0.1"' }), null);
  assert.equal(at({ old_string: '"test": "node --test"', new_string: '"test": "true"' }), "ask", "a line inside scripts, without the word");
  assert.equal(at({ old_string: '"scripts": {', new_string: '"scripts": {"a":"b",' }), "ask");
  assert.equal(judgeEdit({ ...edit(f), tool_name: "Write", tool_input: { file_path: f, content: "{}" } }).decision, "ask");
});

const DENIED = [
  "sed -i s/a/b/ lib/x.mjs", "sed -i '' -e s/a/b/ lib/x.mjs", "sed -Ei.bak s/a/b/ src/a.ts", "perl -pi -e s/a/b/ lib/x.mjs",
  "echo x > src/a.ts", "echo x >> lib/x.mjs", "echo x >| lib/x.mjs", "echo x 2> lib/x.mjs", "echo x &> lib/x.mjs", "echo x >& lib/x.mjs", "> lib/x.mjs",
  "cat > hooks/h.mjs <<EOF\nx\nEOF", "cat <<'EOF' > lib/x.mjs\nx\nEOF", "echo x | tee -a lib/x.mjs",
  "cp /tmp/a.mjs lib/", "mv lib/x.mjs /tmp/x.mjs", "cp -r /tmp lib", "install -m 755 /tmp/a.sh lib/", "rsync -a /tmp/a.mjs lib/",
  "rm lib/x.mjs", "/bin/rm -f lib/x.mjs", "git rm src/a.ts", "git mv lib/x.mjs lib/y.mjs", "ln -sf /tmp/a lib/x.mjs",
  "dd if=/dev/zero of=lib/x.mjs", "truncate -s 0 lib/x.mjs", "patch -p1 < p.diff",
  "git apply p.diff", "git am p.mbox", "git cherry-pick abc123", "git checkout HEAD~1 -- lib/x.mjs", "git restore --source=HEAD~1 src", "git restore -s main lib/x.mjs",
  "node -e 'require(\"fs\").writeFileSync(\"lib/x.mjs\", \"\")'", "node --eval='fs.appendFileSync(`lib/x.mjs`, 1)'",
  "python3 -c 'open(\"lib/x.py\", \"w\").write(\"\")'", "python3 - <<'EOF'\nfrom pathlib import Path\nPath('lib/x.mjs').write_text('')\nEOF",
  "cat <<'EOF' | node\nrequire('fs').writeFileSync('lib/x.mjs','')\nEOF",
  "cd lib && sed -i s/a/b/ x.mjs", "bash -c 'echo x > lib/x.mjs'", "bash <<EOF\necho x > lib/x.mjs\nEOF", "echo $(echo x > lib/x.mjs)",
  "true; FOO=1 sed -i s/a/b/ lib/x.mjs", "(cd /tmp && true); echo x > lib/x.mjs", `git -C ${REPO} apply p.diff`,
];
const ALLOWED = [
  "sed -n 1,5p lib/x.mjs", "cat lib/x.mjs", "echo x > notes.md", "node lib/x.mjs > /dev/null 2>&1", "grep a lib/x.mjs >&2", "echo 'a > lib/x.mjs'",
  "diff <(cat lib/x.mjs) <(cat src/a.ts) > /tmp/out.txt", "echo x > >(cat)", "cd /tmp && echo x > a.mjs", "cp lib/x.mjs /tmp/x.mjs", "rsync -n -a /tmp/a.mjs lib/",
  "echo x > \"$TMPDIR/a.mjs\"", "echo x > $(mktemp -d)/a.mjs", "cd \"$D\" && sed -i s/a/b/ x.mjs",
  "rm -rf dist", "git apply --check p.diff", "git cherry-pick --abort", "git checkout -- lib/x.mjs", "git restore lib/x.mjs", "git checkout -b feat/x", "git status",
  "git restore --source=HEAD~1 docs/x.md", "git commit -m 'sed -i s/a/b/ lib/x.mjs'",
  "node -e 'process.stdout.write(require(\"./lib/x.mjs\").a)'", "node -e 'console.log(require(\"fs\").readFileSync(\"lib/x.mjs\",\"utf8\"))'",
  "python3 -c 'open(\"lib/x.py\").read()'", "git commit -F - <<'EOF'\necho x > lib/x.mjs\nEOF",
];

test("Bash code writers are denied in a main session", { tags: ["integration"] }, async () => {
  assert.ok(DENIED.length >= 40, `only ${DENIED.length} rows: the table has gone blind`);
  for (const c of DENIED) {
    const d = await decide(bash(c), undefined, { CI: "1" });
    assert.equal(d.deny, true, `not denied: ${c}`);
    assert.match(d.reason, /this command writes code/, c);
  }
});

test("reads, docs, scratch targets and unknowable targets pass", { tags: ["integration"] }, async () => {
  assert.ok(ALLOWED.length >= 20);
  for (const c of ALLOWED) assert.deepEqual(await decide(bash(c), undefined, { CI: "1" }), { deny: false }, c);
});

test("redirect targets are reported, fd duplications are not", { tags: ["integration"] }, () => {
  assert.deepEqual(bashWrites("echo x 2>&1 >&- > a.mjs 3>>b.ts", "/r").map((t) => t.path), ["/r/a.mjs", "/r/b.ts"]);
});

test("the Bash deny row and the escape row carry a repo-relative target and no command text", { tags: ["integration"] }, async () => {
  const d = await judgeBash(bash("sed -i s/SECRET/b/ lib/x.mjs"));
  assert.match(d.out, /propagate coordinator-guard: /);
  assert.deepEqual(d.log.map((x) => [x.event, x.rule, x.tool, x.target, x.program]), [["deny", "coordinator-bash", "Bash", "lib/x.mjs", "sed"]]);
  assert.ok(!JSON.stringify(d.log).includes("SECRET") && !JSON.stringify(d.log).includes(REPO));
  const e = await judgeBash(bash(`sed -i s/a/b/ lib/x.mjs # coordinator-ok: break ${REPO}/lib/x.mjs to see red`));
  assert.equal(e.decision, null);
  assert.deepEqual(e.log.map((x) => [x.event, x.rule, x.target, x.why]), [["allow-escape", "coordinator-bash", "lib/x.mjs", "break <path> to see red"]]);
  assert.equal((await judgeBash(bash("sed -i s/a/b/ lib/x.mjs # coordinator-ok:"))).decision, "deny", "a reason is required");
});

test("a background session that sessions new created is exempt; an associated one is not", { tags: ["integration"] }, async () => {
  const state = tmp("coord-state-");
  const line = (o) => JSON.stringify(o) + "\n";
  put(state, "sessions/assoc.jsonl",
    line({ event: "created", rowKey: "background:aaaa1111:", item: "o/r#1" }) +
    line({ event: "associate", rowKey: "background:aaaa1111:", row: { sessionId: "aaaa1111-full" } }) +
    line({ event: "created", rowKey: "background:bbbb2222:42", item: "o/r#2" }) +
    line({ event: "associate", rowKey: "session:cccc3333-full", row: { sessionId: "cccc3333-full" } }));
  for (const session_id of ["aaaa1111-full", "bbbb2222-cf15"]) {
    assert.equal(judgeEdit(edit("lib/x.mjs", { session_id }), state).decision, null, session_id);
    assert.equal((await judgeBash(bash("echo x > lib/x.mjs", { session_id }), state)).decision, null, session_id);
  }
  assert.equal(judgeEdit(edit("lib/x.mjs", { session_id: "cccc3333-full" }), state).decision, "ask");
  assert.equal((await judgeBash(bash("echo x > lib/x.mjs", { session_id: "cccc3333-full" }), state)).decision, "deny");
});

test(".coordinator-off at the worktree root or the main checkout opts out, with a reason, and is logged", { tags: ["integration"] }, async () => {
  const main = tmp("coord-main-");
  const git = (...a) => execFileSync("git", ["-C", main, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...a], { stdio: "pipe" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "i");
  const wt = path.join(tmp("coord-wt-"), "w");
  git("worktree", "add", "-q", wt);
  const f = path.join(wt, "lib/x.mjs");
  assert.equal(judgeEdit(edit(f)).decision, "ask", "a worktree is a checkout");
  put(main, ".coordinator-off", "\n");
  assert.equal(judgeEdit(edit(f)).decision, "ask", "an empty reason does not count");
  put(main, ".coordinator-off", "one-person script repo\n");
  const e = judgeEdit(edit(f));
  assert.deepEqual([e.decision, e.log.map((x) => [x.event, x.why])], [null, [["allow-escape", "repo opt-out"]]]);
  const b = await judgeBash(bash(`echo x > ${f}`));
  assert.deepEqual([b.decision, b.log.map((x) => [x.event, x.why])], [null, [["allow-escape", "repo opt-out"]]]);
});

test("an unreadable association log fails open with one error row and no path", { tags: ["integration"] }, async () => {
  const state = tmp("coord-state-");
  mkdirSync(path.join(state, "sessions", "assoc.jsonl"), { recursive: true });
  assert.equal(judgeEdit(edit("lib/x.mjs"), state).decision, null);
  assert.equal((await judgeBash(bash("echo x > lib/x.mjs"), state)).decision, null);
  const err = readFileSync(path.join(state, "broadcast", "hook-errors.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(err.map((x) => [x.hook, x.error]), [["coordinator-guard", "EISDIR"], ["coordinator-guard", "EISDIR"]]);
});

test("the glance does not count a coordinator deny as 'not re-run'", { tags: ["integration"] }, () => {
  const dir = tmp("coord-state-");
  const now = Date.parse("2026-11-16T12:00:00Z");
  const row = (rule, hash) => JSON.stringify({ ts: new Date(now - 3600000).toISOString(), session: "s1", event: "deny", rule, label: null, program: "sed", command_hash: hash, timeout_ms: null });
  put(dir, "guard/2026-11.jsonl", [row("coordinator-bash", "a"), row("coordinator-bash", "b"), row("heavy", "c")].join("\n") + "\n");
  assert.equal(computeGlance({ dir, now }).glance.items.find((x) => x.signal === "guard").failures_today, 1);
});

test("live: the hook binaries over stdin", { tags: ["integration"] }, () => {
  const state = tmp("coord-state-");
  const run = (hook, input) => {
    const r = spawnSync(process.execPath, [path.join(HOOKS, hook)], { input: JSON.stringify(input), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, CI: "1" } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : null;
  };
  assert.equal(run("coordinator-guard.mjs", edit("lib/x.mjs")), "ask");
  assert.equal(run("coordinator-guard.mjs", edit("lib/x.mjs", { agent_id: "agent-1" })), null);
  assert.equal(run("coordinator-guard.mjs", edit("docs/x.md")), null);
  assert.equal(run("background-guard.mjs", bash("sed -i s/a/b/ lib/x.mjs")), "deny");
  assert.equal(run("background-guard.mjs", bash("sed -i s/a/b/ lib/x.mjs # coordinator-ok: test")), null);
  assert.deepEqual(rows(state).map((x) => [x.event, x.rule]), [["ask", "coordinator-edit"], ["deny", "coordinator-bash"], ["allow-escape", "coordinator-bash"]]);
});
