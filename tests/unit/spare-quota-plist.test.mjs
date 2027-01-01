/**
 * The spare-quota plist (propagate#551): Sunday 08:00 through StartCalendarInterval, plutil-clean, and `--install`
 * writes the file only (no launchctl).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderSpareQuotaPlist } from "../../lib/core/plist.mjs";
import { needsPlutil } from "../helpers/skip-off-platform.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const CLI = fileURLToPath(new URL("../../cli.mjs", import.meta.url));

test("the plist passes plutil -lint and fires Sunday (Weekday 0) at 08:00", { tags: ["integration"], skip: needsPlutil }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spare-quota-plist-"));
  try {
    const file = path.join(dir, "x.plist");
    writeFileSync(file, renderSpareQuotaPlist({ stateDir: dir }));
    const lint = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    const get = (k) => spawnSync("plutil", ["-extract", k, "raw", file], { encoding: "utf8" }).stdout.trim();
    assert.equal(get("StartCalendarInterval.Weekday"), "0");
    assert.equal(get("StartCalendarInterval.Hour"), "8");
    assert.equal(get("StartCalendarInterval.Minute"), "0");
    assert.equal(get("EnvironmentVariables.PROPAGATE_ORIGIN"), "spare-quota");
    assert.equal(get("ProgramArguments.2"), "spare-quota");
    assert.equal(get("ProgramArguments.3"), "--apply");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the plist declares one calendar dict and no interval timer", { tags: ["integration"] }, () => {
  const body = renderSpareQuotaPlist({ stateDir: "/tmp/x" });
  assert.match(body, /<key>StartCalendarInterval<\/key>\s*<dict>\s*<key>Weekday<\/key>\s*<integer>0<\/integer>\s*<key>Hour<\/key>\s*<integer>8<\/integer>/);
  assert.doesNotMatch(body, /StartInterval/);
});

test("--install writes the plist into the scoped state dir and never calls launchctl", { tags: ["integration"] }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spare-quota-install-"));
  const bin = path.join(dir, "bin");
  const trap = path.join(dir, "launchctl-called");
  try {
    mkdirSync(bin);
    writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh\necho called > "${trap}"\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [CLI, "spare-quota", "--install"], {
      encoding: "utf8",
      env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: dir, PATH: `${bin}:${process.env.PATH}` },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(readdirSync(dir).some((f) => f.endsWith("propagate.spare-quota.plist")), r.stdout);
    assert.match(r.stdout, /launchctl bootstrap gui\//);
    assert.throws(() => readFileSync(trap), "launchctl must not have been invoked");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
