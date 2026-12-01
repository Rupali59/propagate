/**
 * #485: one config.yml must be portable across machines. resolveConfigPath's four
 * forms, the no-hubRoot refusal, and doctor's "config paths exist" check.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";

import { resolveConfigPath, expandHome, HOME } from "../../lib/core/paths.mjs";
import { Reporter } from "../../lib/report/doctor/reporter.mjs";
import { checkConfigPaths } from "../../lib/report/doctor/config-paths.mjs";

const HUB = path.join(os.tmpdir(), "a-hub");

test("~ and ~/x expand home, exactly as expandHome does", { tags: ["unit"] }, () => {
  assert.equal(resolveConfigPath("~", HUB), HOME);
  assert.equal(resolveConfigPath("~/x/y", HUB), path.join(HOME, "x", "y"));
  assert.equal(resolveConfigPath("~/x", null), expandHome("~/x"));
});

test("an absolute path is unchanged, with or without a hub", { tags: ["unit"] }, () => {
  const abs = path.join(os.tmpdir(), "somewhere", "ports.yml");
  assert.equal(resolveConfigPath(abs, HUB), abs);
  assert.equal(resolveConfigPath(abs, null), abs);
});

test("hub:x resolves against hubRoot", { tags: ["unit"] }, () => {
  assert.equal(resolveConfigPath("hub:scripts/ports.yml", HUB), path.join(HUB, "scripts", "ports.yml"));
});

test("a relative path resolves against hubRoot", { tags: ["unit"] }, () => {
  assert.equal(resolveConfigPath("scripts/ports.yml", HUB), path.join(HUB, "scripts", "ports.yml"));
});

test("hub: and relative refuse with no hubRoot, naming the fix", { tags: ["unit"] }, () => {
  for (const v of ["hub:scripts/x.yml", "scripts/x.yml"]) {
    for (const hub of [null, undefined, ""]) {
      assert.throws(() => resolveConfigPath(v, hub), /set hubRoot in config\.yml or use an absolute path/);
    }
  }
});

test("doctor warns on a missing path, naming the key and the resolved path", { tags: ["unit"] }, async () => {
  const r = new Reporter();
  await checkConfigPaths({
    reporter: r,
    read: [
      { key: "integrations.portsFile", value: "hub:p.yml", resolved: path.join(HUB, "p.yml") },
      { key: "searchRoots[0]", value: HUB, resolved: HUB },
    ],
    errors: [],
    exists: (p) => p === HUB,
  });
  const e = r.drain();
  const warns = e.filter((x) => x.kind === "warn");
  assert.equal(warns.length, 1);
  assert.match(warns[0].detail, /integrations\.portsFile/);
  assert.match(warns[0].detail, new RegExp(path.join(HUB, "p.yml").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(e.filter((x) => x.kind === "pass").length, 0, "a missing path must not also read as a pass");
  assert.equal(r.problems, 0, "a warning never votes");
});

test("doctor passes when every path is present, and counts them", { tags: ["unit"] }, async () => {
  const r = new Reporter();
  await checkConfigPaths({ reporter: r, read: [{ key: "hubRoot", value: HUB, resolved: HUB }], errors: [], exists: () => true });
  const e = r.drain();
  assert.equal(e.length, 1);
  assert.equal(e[0].kind, "pass");
  assert.match(e[0].detail, /1 present/);
});

test("zero keys read says scanned no config paths, never ok", { tags: ["unit"] }, async () => {
  const r = new Reporter();
  await checkConfigPaths({ reporter: r, read: [], errors: [], exists: () => true });
  const e = r.drain();
  assert.equal(e.length, 1);
  assert.notEqual(e[0].kind, "pass");
  assert.match(e[0].detail, /scanned no config paths/);
});

test("a refused value is a named warning, not a skip", { tags: ["unit"] }, async () => {
  const r = new Reporter();
  await checkConfigPaths({
    reporter: r,
    read: [],
    errors: [{ key: "integrations.portsFile", value: "p.yml", message: "set hubRoot in config.yml or use an absolute path" }],
    exists: () => true,
  });
  const e = r.drain();
  assert.equal(e.length, 1);
  assert.equal(e[0].kind, "warn");
  assert.match(e[0].detail, /integrations\.portsFile/);
});
