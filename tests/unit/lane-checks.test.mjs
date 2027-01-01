// `.lane-checks` (propagate#453): the parser, the runner's exit codes, the CLI, and the dispatch hook's deny.
// Fixtures are throwaway git repos in a temp dir, so nothing reads the real repo's file. The hook cases pass a
// literal payload with a `cwd`, the way the harness sends one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

import { parseLaneChecks, runLaneChecks } from "../../lib/lanes/lane-checks.mjs";
import { laneChecksCmd } from "../../cli/lanes.mjs";
import { decide } from "../../hooks/dispatch-model.mjs";

function repo(laneChecks, files = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "lane-checks-test-"));
  mkdirSync(path.join(root, ".git"));
  if (laneChecks !== null) writeFileSync(path.join(root, ".lane-checks"), laneChecks);
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), body);
  }
  return root;
}
const PASS_TEST = `import { test } from "node:test"; test("ok", () => {});`;
const FAIL_TEST = `import { test } from "node:test"; import assert from "node:assert"; test("no", () => assert.equal(1, 2));`;

test("parser: paths, run: lines, comments and blanks", { tags: ["component"] }, () => {
  const e = parseLaneChecks("# header\n\n  tests/a.test.mjs  \nrun: node x.mjs --check\n   # indented comment\nrun:\n");
  assert.deepEqual(e.map((x) => x.kind), ["test", "run", "bad"]);
  assert.equal(e[0].path, "tests/a.test.mjs");
  assert.equal(e[1].cmd, "node x.mjs --check");
});

test("runner: all entries pass gives exit 0 and names each entry", { tags: ["component"] }, () => {
  const root = repo("tests/a.test.mjs\nrun: true\n", { "tests/a.test.mjs": PASS_TEST });
  const r = runLaneChecks(root);
  assert.equal(r.exit, 0);
  assert.deepEqual(r.entries.map((x) => x.status), ["pass", "pass"]);
});

test("runner: a missing test path is exit 2, not a pass", { tags: ["component"] }, () => {
  const root = repo("tests/nope.test.mjs\n");
  const r = runLaneChecks(root);
  assert.equal(r.exit, 2);
  assert.match(r.entries[0].detail, /does not exist/);
});

test("runner: a failing run: command is exit 1; a command that cannot start is exit 2", { tags: ["component"] }, () => {
  assert.equal(runLaneChecks(repo("run: false\n")).exit, 1);
  const r = runLaneChecks(repo("run: lane-checks-no-such-command-xyz\n"));
  assert.equal(r.exit, 2);
  assert.match(r.entries[0].detail, /could not start/);
});

test("runner: a failing test file is exit 1, and a missing path outranks it (2)", { tags: ["component"] }, () => {
  const root = repo("tests/f.test.mjs\ntests/gone.test.mjs\n", { "tests/f.test.mjs": FAIL_TEST });
  assert.equal(runLaneChecks(root).exit, 2);
  assert.equal(runLaneChecks(repo("tests/f.test.mjs\n", { "tests/f.test.mjs": FAIL_TEST })).exit, 1);
});

test("runner: an empty list and a missing file are exit 2 with a reason", { tags: ["component"] }, () => {
  assert.match(runLaneChecks(repo("# nothing\n\n")).reason, /blind list/);
  assert.equal(runLaneChecks(repo("# nothing\n")).exit, 2);
  assert.equal(runLaneChecks(repo(null)).exit, 2);
});

test("cli: --repo, exit code and --json", { tags: ["component"] }, async () => {
  const root = repo("run: true\n");
  const lines = [];
  assert.equal(await laneChecksCmd(["--repo", root, "--json"], { out: (s) => lines.push(s) }), 0);
  assert.equal(JSON.parse(lines[0]).entries[0].status, "pass");
  assert.equal(await laneChecksCmd(["--bogus"], { err: () => {} }), 2);
  assert.equal(await laneChecksCmd(["--repo", repo("run: false\n")], { out: () => {} }), 1);
});

// The hook: a code lane in a repo with a .lane-checks must say what it will run.
const P = "issue: acme/app#1\nbuild it";
const input = (cwd, prompt, subagent_type = "general-purpose") => ({ tool_name: "Agent", cwd, tool_input: { subagent_type, model: "sonnet", prompt } });

test("hook: a dispatch without the line is denied, naming both forms", { tags: ["component"] }, () => {
  const d = decide(input(repo("run: true\n"), P), null).deny;
  assert.match(d, /#453/);
  assert.match(d, /lane-checks:/);
  assert.match(d, /lane_checks_reason:/);
});
test("hook: the line, or a reason, is honoured; an empty one is not", { tags: ["component"] }, () => {
  const root = repo("run: true\n");
  assert.equal(decide(input(root, `${P}\nlane-checks: propagate lane-checks`), null).deny, undefined);
  assert.equal(decide(input(root, `${P}\nlane_checks_reason: docs only`), null).deny, undefined);
  assert.match(decide(input(root, `${P}\nlane_checks_reason:   `), null).deny, /#453/);
});
test("hook: a nested cwd finds the repo root", { tags: ["component"] }, () => {
  const root = repo("run: true\n", { "sub/deep/x.txt": "x" });
  assert.match(decide(input(path.join(root, "sub", "deep"), P), null).deny, /#453/);
});
test("hook: a repo without .lane-checks, or no cwd, gets no check", { tags: ["component"] }, () => {
  assert.equal(decide(input(repo(null), P), null).deny, undefined);
  assert.equal(decide({ tool_name: "Agent", tool_input: { subagent_type: "general-purpose", model: "sonnet", prompt: P } }, null).deny, undefined);
});
for (const t of ["Explore", "Plan", "propagate:adversarial-reviewer"]) {
  test(`hook: read-only agent ${t} is exempt`, () => {
    assert.equal(decide(input(repo("run: true\n"), P, t), null).deny, undefined);
  });
}

test("runner: a composite package.json test script is not used for a one-path entry (the first live run ran the whole suite)", { tags: ["component"] }, () => {
  const root = repo("tests/a.test.mjs\n", {
    "tests/a.test.mjs": PASS_TEST,
    "package.json": JSON.stringify({ scripts: { test: "exit 99" } }),
  });
  assert.equal(runLaneChecks(root).exit, 0);
});

// Runner per path (propagate#488). Stub runners record "<name> <cwd> <argv>" and exit 0 (or the given code).
function stubs(names, code = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "lane-checks-stubs-"));
  const log = path.join(dir, "calls.log");
  for (const n of names) {
    writeFileSync(path.join(dir, n), `#!/bin/sh\necho "${n} $(pwd -P) $*" >> "${log}"\nexit ${code}\n`);
    chmodSync(path.join(dir, n), 0o755);
  }
  const calls = () => { try { return readFileSync(log, "utf8").trim().split("\n"); } catch { return []; } };
  return { dir, calls, env: { PATH: `${dir}${path.delimiter}${process.env.PATH}` } };
}
const FLUTTER_PUB = "name: app\ndependencies:\n  flutter:\n    sdk: flutter\ndev_dependencies:\n  flutter_test:\n    sdk: flutter\n";
const DART_PUB = "name: lib\ndependencies:\n  path: ^1.0.0\ndev_dependencies:\n  test: ^1.0.0\nflutter:\n  uses-material-design: true\n";

test("runner: a .dart path under a flutter pubspec goes to flutter test, from the package dir", { tags: ["component"] }, () => {
  const root = repo("app/test/a_test.dart\n", { "app/pubspec.yaml": FLUTTER_PUB, "app/test/a_test.dart": "// t" });
  const s = stubs(["flutter", "dart"]);
  const r = runLaneChecks(root, { env: s.env });
  assert.equal(r.exit, 0);
  assert.deepEqual(s.calls(), [`flutter ${realpathSync(path.join(root, "app"))} test test/a_test.dart`]);
});

test("runner: a plain-dart pubspec goes to dart test (a top-level flutter: section is not a dependency)", { tags: ["component"] }, () => {
  const root = repo("test/b_test.dart\n", { "pubspec.yaml": DART_PUB, "test/b_test.dart": "// t" });
  const s = stubs(["flutter", "dart"]);
  assert.equal(runLaneChecks(root, { env: s.env }).exit, 0);
  assert.deepEqual(s.calls(), [`dart ${realpathSync(root)} test test/b_test.dart`]);
});

test("runner: .mjs goes to node, and mixed paths are grouped one invocation per runner and package", { tags: ["component"] }, () => {
  const root = repo("tests/a.test.mjs\napp/test/a_test.dart\napp/test/c_test.dart\nlib/test/d_test.dart\n", {
    "tests/a.test.mjs": PASS_TEST,
    "app/pubspec.yaml": FLUTTER_PUB, "app/test/a_test.dart": "//", "app/test/c_test.dart": "//",
    "lib/pubspec.yaml": DART_PUB, "lib/test/d_test.dart": "//",
  });
  const s = stubs(["flutter", "dart"]);
  const r = runLaneChecks(root, { env: s.env });
  assert.equal(r.exit, 0);
  assert.deepEqual(r.entries.map((x) => x.status), ["pass", "pass", "pass", "pass"]);
  assert.deepEqual(s.calls().sort(), [
    `dart ${realpathSync(path.join(root, "lib"))} test test/d_test.dart`,
    `flutter ${realpathSync(path.join(root, "app"))} test test/a_test.dart test/c_test.dart`,
  ]);
});

test("runner: an unknown extension is exit 2 naming the path, and nothing runs", { tags: ["component"] }, () => {
  const root = repo("tests/x.rb\n", { "tests/x.rb": "x" });
  const s = stubs(["flutter", "dart"]);
  const r = runLaneChecks(root, { env: s.env });
  assert.equal(r.exit, 2);
  assert.match(r.entries[0].detail, /unknown extension \.rb.*tests\/x\.rb/);
  assert.deepEqual(s.calls(), []);
});

test("runner: a .dart path with no pubspec is exit 2", { tags: ["component"] }, () => {
  const root = repo("t/a_test.dart\n", { "t/a_test.dart": "//" });
  const r = runLaneChecks(root, { env: stubs(["flutter", "dart"]).env });
  assert.equal(r.exit, 2);
  assert.match(r.entries[0].detail, /no pubspec\.yaml/);
});

test("runner: a runner that is not on PATH is exit 2, naming it and the path, before anything runs", { tags: ["component"] }, () => {
  const root = repo("app/test/a_test.dart\n", { "app/pubspec.yaml": FLUTTER_PUB, "app/test/a_test.dart": "//" });
  const empty = mkdtempSync(path.join(tmpdir(), "lane-checks-empty-"));
  const r = runLaneChecks(root, { env: { PATH: empty } });
  assert.equal(r.exit, 2);
  assert.match(r.entries[0].detail, /`flutter` is not on PATH.*app\/test\/a_test\.dart/);
});
