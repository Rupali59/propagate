/**
 * Every propagate test file declares its kind with a node:test tag (#473,
 * rule:test-kinds-and-real-paths section 1). The files are derived by glob, with a floor.
 * A tag is read from the `tags: [...]` options in the file; `unit` on a file whose code
 * spawns a subprocess is a contradiction, using the same signal as the proposer.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listTestFiles, problemsFor } from "../../scripts/test-kinds-signals.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FLOOR = 300;

function loadKinds(root = REPO) {
  return JSON.parse(fs.readFileSync(path.join(root, "tests/kinds.json"), "utf8"));
}

/** Whole-tree scan under root. Returns { files, problems }; throws when blind. */
function scanTree(root = REPO, floor = FLOOR) {
  const prev = process.cwd();
  process.chdir(root);
  try {
    const files = listTestFiles("tests");
    if (files.length < floor) {
      throw new Error(`only ${files.length} test files found, floor ${floor}: the scan has gone blind, it has not found nothing`);
    }
    const cfg = loadKinds(root);
    const allowed = new Map((cfg.allowlist || []).map((a) => [a.file, a.reason]));
    for (const [f, r] of allowed) assert.ok(r && r.trim(), `allowlist entry ${f} needs a reason`);
    const problems = [];
    for (const f of files) {
      if (allowed.has(f)) continue;
      problems.push(...problemsFor(f, fs.readFileSync(f, "utf8"), cfg.kinds));
    }
    return { files, problems };
  } finally {
    process.chdir(prev);
  }
}

test("every test file declares a kind from tests/kinds.json, and none contradicts its code", { tags: ["unit"] }, () => {
  const { files, problems } = scanTree();
  assert.ok(files.length >= FLOOR);
  assert.deepEqual(problems, []);
});

test("the floor: an empty tests directory reads as a blind scan, not a pass", { tags: ["unit"] }, () => {
  const empty = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || "/tmp"), "kinds-empty-"));
  fs.mkdirSync(path.join(empty, "tests"));
  fs.copyFileSync(path.join(REPO, "tests/kinds.json"), path.join(empty, "tests/kinds.json"));
  try {
    assert.throws(() => scanTree(empty), /scan has gone blind/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test("the contradiction check: a unit-tagged file that spawns is refused", { tags: ["unit"] }, () => {
  const kinds = loadKinds().kinds;
  const spawny = `import { test } from "node:test";\nimport { spawnSync } from "node:child_process";\ntest("x", { tags: ["unit"] }, () => { spawnSync("node", ["cli.mjs"]); });\n`;
  const out = problemsFor("fixture.test.mjs", spawny, kinds);
  assert.equal(out.length, 1);
  assert.match(out[0], /tagged unit but its code spawns/);
  assert.deepEqual(problemsFor("fixture.test.mjs", spawny.replace('"unit"', '"integration"'), kinds), []);
});

test("an untagged file and an undeclared tag are named", { tags: ["unit"] }, () => {
  const kinds = loadKinds().kinds;
  assert.match(problemsFor("a.test.mjs", `test("x", () => {});`, kinds)[0], /a\.test\.mjs: no tag/);
  assert.match(problemsFor("b.test.mjs", `test("x", { tags: ["bogus"] }, () => {});`, kinds)[0], /"bogus" is not in/);
});
