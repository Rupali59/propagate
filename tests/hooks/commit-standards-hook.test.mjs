/**
 * #527: the pre-commit hook enforces commit-time standards on STAGED files. A temp repo gets the real hook, the real
 * scripts/commit-standards.mjs and its imports (public-scrub, is-main), and a stub cli.mjs that passes the older steps (drift, caps,
 * instructions, lane-checks), so what is measured here is the new standards step alone.
 * The identity fixture is a made-up name in a temp map, never a real one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAKE_NAME = "Zorblax Fixture Corp";

function git(cwd, args, env = {}) {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: hermeticEnv(env) });
}

function makeRepo(dropKindsStep = false) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "commit-standards-"));
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  for (const f of [".githooks/pre-commit", "scripts/commit-standards.mjs", "scripts/test-kinds-signals.mjs", "lib/core/public-scrub.mjs", "lib/core/is-main.mjs", "tests/kinds.json"]) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.copyFileSync(path.join(REPO, f), path.join(root, f));
  }
  fs.writeFileSync(path.join(root, "cli.mjs"), "process.exit(0);\n");
  if (dropKindsStep) {
    const p = path.join(root, "scripts/commit-standards.mjs");
    const s = fs.readFileSync(p, "utf8");
    assert.ok(s.includes("problemsFor(f,"), "mutation target moved: the kinds step is not where this test expects");
    fs.writeFileSync(p, s.replace("problemsFor(f,", "(() => [])(f,"));
  }
  git(root, ["config", "core.hooksPath", path.join(root, ".githooks")]);
  const map = path.join(fs.realpathSync(os.tmpdir()), `map-${path.basename(root)}.json`);
  fs.writeFileSync(map, JSON.stringify({ [FAKE_NAME]: "alias-x" }));
  return { root, env: { PROPAGATE_IDENTITY_MAP: map, GIT_CONFIG_GLOBAL: "/dev/null" }, map };
}

function commit(r, files) {
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(r.root, f)), { recursive: true });
    fs.writeFileSync(path.join(r.root, f), body);
    git(r.root, ["add", f]);
  }
  return git(r.root, ["commit", "-q", "-m", "x"], r.env);
}

const cleanup = (r) => {
  fs.rmSync(r.root, { recursive: true, force: true });
  fs.rmSync(r.map, { force: true });
};

test("a commit adding an untagged test file is refused and names the file", { tags: ["integration"] }, () => {
  const r = makeRepo();
  try {
    const out = commit(r, { "tests/unit/dummy.test.mjs": `import { test } from "node:test";\ntest("x", () => {});\n` });
    assert.equal(out.status, 1, out.stderr);
    assert.match(out.stderr, /test-kinds: tests\/unit\/dummy\.test\.mjs: no tag/);
  } finally {
    cleanup(r);
  }
});

test("a commit adding an identity-map name to a comment is refused, naming the file and not the name", { tags: ["integration"] }, () => {
  const r = makeRepo();
  try {
    const out = commit(r, { "lib/x.mjs": `// written for ${FAKE_NAME}\nexport const x = 1;\n` });
    assert.equal(out.status, 1, out.stderr);
    assert.match(out.stderr, /identity: lib\/x\.mjs names 1/);
    assert.ok(!out.stderr.toLowerCase().includes("zorblax"), "the report must not repeat the name");
  } finally {
    cleanup(r);
  }
});

test("a clean commit passes: a tagged test and a nameless comment", { tags: ["integration"] }, () => {
  const r = makeRepo();
  try {
    const out = commit(r, {
      "tests/unit/ok.test.mjs": `import { test } from "node:test";\ntest("x", { tags: ["unit"] }, () => {});\n`,
      "lib/y.mjs": "// nothing to see\nexport const y = 1;\n",
    });
    assert.equal(out.status, 0, out.stderr);
  } finally {
    cleanup(r);
  }
});

test("PROPAGATE_SKIP bypasses the step; with the kinds step dropped the untagged file passes (the mutation)", { tags: ["integration"] }, () => {
  const r = makeRepo();
  try {
    const out = commit({ ...r, env: { ...r.env, PROPAGATE_SKIP: "1" } }, { "tests/unit/dummy.test.mjs": `test("x", () => {});\n` });
    assert.equal(out.status, 0, out.stderr);
  } finally {
    cleanup(r);
  }
  const m = makeRepo(true);
  try {
    const out = commit(m, { "tests/unit/dummy.test.mjs": `test("x", () => {});\n` });
    assert.equal(out.status, 0, "with the kinds step dropped the first test's input passes, so that test measures the step");
  } finally {
    cleanup(m);
  }
});
