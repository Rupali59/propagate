import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { makeReview } from "../helpers/kb-protocol-fixture.mjs";

const cfg = (dir, key) => spawnSync("git", ["config", "--get", key], { cwd: dir, encoding: "utf8" }).stdout.trim();

test("the review fixture turns off git's detached auto-maintenance, whose lock file broke write-free snapshots (#525)", { tags: ["integration"] }, () => {
  for (const opts of [{}, { committed: false }]) {
    const dir = makeReview(path.join(mkdtempSync(path.join(os.tmpdir(), "kbfx-")), "review"), opts);
    assert.equal(cfg(dir, "maintenance.auto"), "false");
    assert.equal(cfg(dir, "gc.auto"), "0");
  }
});
