/**
 * The runtime HOME guard (#668): scripts/home-guard.mjs plus tests/helpers/home-recorder.mjs. Each red case is a
 * real wrapped run over a fixture test, with a temp directory standing in for the runner's HOME, so nothing here
 * puts a child at the real one.
 */
// @size medium — starts processes; run when affected
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hermeticEnv, withHermeticHome, OPERATOR_VARS } from "../helpers/hermetic-env.mjs";
import { verdict, loadAllow, EXIT_BLIND, EXIT_REAL_HOME, DEFAULT_FLOOR } from "../../scripts/home-guard.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const GUARD = path.join(REPO, "scripts", "home-guard.mjs");
const HELPER = pathToFileURL(path.join(REPO, "tests", "helpers", "hermetic-env.mjs")).href;
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "home-guard-test-"));

/** Run a one-test fixture under the guard; `body` is the test body, `runnerHome` what the guard takes as real. */
function guarded(body, { floor = 1 } = {}) {
  const dir = tmp();
  const runnerHome = tmp();
  const file = path.join(dir, "fixture.test.mjs");
  writeFileSync(
    file,
    `import { test } from "node:test";\nimport { spawnSync } from "node:child_process";\nimport { hermeticEnv } from ${JSON.stringify(HELPER)};\ntest("f", () => { ${body} });\n`,
  );
  const env = hermeticEnv({ HOME: runnerHome });
  delete env.NODE_TEST_CONTEXT; // the fixture is its own `node --test` run, not a file of this one
  const r = spawnSync(process.execPath, [GUARD, "--floor", String(floor), "--", process.execPath, "--test", file], { env, encoding: "utf8" });
  return { r, file };
}

const CHILD = `spawnSync(process.execPath, ["-e", "0"]`;

test("guard: a child that gets hermeticEnv() passes", { tags: ["integration"] }, () => {
  const { r } = guarded(`${CHILD}, { env: hermeticEnv() });`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /home-guard: 1 child processes observed, none at the real HOME/);
});

test("guard: a child that inherits the runner's HOME is red and names the owner", { tags: ["integration"] }, () => {
  const { r, file } = guarded(`${CHILD});`);
  assert.equal(r.status, EXIT_REAL_HOME, r.stdout + r.stderr);
  assert.ok(r.stderr.includes("ran with the real HOME"), r.stderr);
  assert.ok(r.stderr.includes(path.basename(file)), r.stderr);
});

test("guard: a clean env that drops the preload is still seen, from the spawning side", { tags: ["integration"] }, () => {
  const { r } = guarded(`${CHILD}, { env: { PATH: process.env.PATH, HOME: process.env.HOME } });`);
  assert.equal(r.status, EXIT_REAL_HOME, r.stdout + r.stderr);
});

test("guard: fewer children than the floor is blind, not clean", { tags: ["integration"] }, () => {
  const { r } = guarded("", { floor: 1 });
  assert.equal(r.status, EXIT_BLIND, r.stdout + r.stderr);
  assert.match(r.stderr, /gone blind/);
});

test("verdict: the floor, the allowlist (owner and argv1) and the default floor", { tags: ["integration"] }, () => {
  assert.equal(DEFAULT_FLOOR, 100);
  const home = tmp();
  const rows = [{ owner: "tests/a.test.mjs", argv1: "cli.mjs", home }, { owner: "tests/b.test.mjs", argv1: "x.mjs", home: tmp() }];
  assert.equal(verdict(rows, home, [], 3).code, EXIT_BLIND);
  assert.equal(verdict(rows, home, [], 2).code, EXIT_REAL_HOME);
  assert.equal(verdict(rows, home, [{ owner: "tests/a.test.mjs", reason: "r" }], 2).code, 0);
  assert.equal(verdict(rows, home, [{ owner: "tests/a.test.mjs", argv1: "other.mjs", reason: "r" }], 2).code, EXIT_REAL_HOME);
});

test("allowlist: the checked-in file loads, and an entry without a reason is refused", { tags: ["config"] }, () => {
  assert.ok(Array.isArray(loadAllow(path.join(REPO, "tests", "home-guard-allow.json"))));
  const f = path.join(tmp(), "allow.json");
  writeFileSync(f, JSON.stringify({ allow: [{ owner: "tests/a.test.mjs", reason: " " }] }));
  assert.throws(() => loadAllow(f), /owner and a reason/);
});

test("hermeticEnv: temp HOME and state dir, operator overrides gone, overrides win", { tags: ["integration"] }, async () => {
  const saved = process.env.PROPAGATE_HUB_ROOT;
  process.env.PROPAGATE_HUB_ROOT = "/somewhere";
  try {
    const a = hermeticEnv();
    const b = hermeticEnv();
    assert.ok(a.HOME.startsWith(os.tmpdir()), a.HOME);
    assert.equal(a.HOME, b.HOME, "one HOME per process, so a later spawn reads what an earlier one wrote");
    assert.notEqual(a.PROPAGATE_STATE_DIR, b.PROPAGATE_STATE_DIR);
    for (const k of OPERATOR_VARS) assert.equal(a[k], undefined, k);
    assert.equal(a.PATH, process.env.PATH);
    assert.ok(a.GIT_AUTHOR_EMAIL && a.GIT_COMMITTER_NAME);
    assert.equal(hermeticEnv({ PROPAGATE_HUB_ROOT: "x", HOME: "y" }).HOME, "y");
    assert.equal(hermeticEnv({ PROPAGATE_HUB_ROOT: "x" }).PROPAGATE_HUB_ROOT, "x");
    const before = os.homedir();
    assert.equal(await withHermeticHome(() => os.homedir()), a.HOME);
    assert.equal(os.homedir(), before);
  } finally {
    if (saved === undefined) delete process.env.PROPAGATE_HUB_ROOT;
    else process.env.PROPAGATE_HUB_ROOT = saved;
  }
});
