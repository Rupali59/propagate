// isMain (#577): a module run through a symlinked directory is still "main". The raw
// `import.meta.url === pathToFileURL(argv[1])` comparison said no on the served path, so every
// hook exited 0 having done nothing for four days.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { isMain } from "../../lib/core/is-main.mjs";

process.env.PROPAGATE_ISMAIN_QUIET = "1";

function fixture() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "is-main-")));
  const real = path.join(dir, "real");
  mkdirSync(real);
  const file = path.join(real, "entry.mjs");
  writeFileSync(file, "");
  writeFileSync(path.join(real, "other.mjs"), "");
  const link = path.join(dir, "served");
  symlinkSync(real, link);
  // What Node gives the module: import.meta.url is the RESOLVED path.
  return { dir, file, link, url: pathToFileURL(file).href };
}

test("true when argv[1] is the real path", { tags: ["unit"] }, () => {
  const f = fixture();
  assert.equal(isMain(f.url, f.file), true);
});

test("true when argv[1] goes through a symlinked directory (the served path)", { tags: ["unit"] }, () => {
  const f = fixture();
  assert.equal(isMain(f.url, path.join(f.link, "entry.mjs")), true);
});

test("true for a relative argv[1] through the symlink", { tags: ["unit"] }, () => {
  const f = fixture();
  const prev = process.cwd();
  process.chdir(f.link);
  try {
    assert.equal(isMain(f.url, "entry.mjs"), true);
  } finally {
    process.chdir(prev);
  }
});

test("false for another file, an empty argv[1], and a missing path", { tags: ["unit"] }, () => {
  const f = fixture();
  assert.equal(isMain(f.url, path.join(f.link, "other.mjs")), false);
  assert.equal(isMain(f.url, ""), false);
  assert.equal(isMain(f.url, undefined), false);
  assert.equal(isMain(f.url, path.join(f.dir, "gone", "entry.mjs")), false);
  assert.equal(isMain("not a url", f.file), false);
});
