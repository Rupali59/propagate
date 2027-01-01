/**
 * plist-process-type.test.mjs -- propagate#337. launchd throttles `ProcessType` `Background` so hard that the
 * monitor's git calls timed out; every plist propagate generates must say `Standard`.
 *
 * Generation runs in a subprocess under a scoped PROPAGATE_STATE_DIR (tests/helpers/plist-generate.mjs), so
 * PLIST_DIR is a temp dir and the real ~/Library/LaunchAgents is never touched. launchctl is never run;
 * doctor's launchctl calls go through an injected stub runner.
 *
 * Run: `PROPAGATE_STATE_DIR="${TMPDIR:-/tmp}/propagate-test-state" node --test tests/unit/plist-process-type.test.mjs`
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as plistModule from "../../lib/core/plist.mjs";
import { renderMonitorPlist, MONITOR_LABEL, DIGEST_LABEL } from "../../lib/core/plist.mjs";
import { Reporter } from "../../lib/report/doctor/reporter.mjs";
import { checkScheduledJobs, defaultRunner } from "../../lib/report/doctor/scheduled-jobs.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HELPER = path.join(REPO_ROOT, "tests/helpers/plist-generate.mjs");

function generate(stateDir, wsRoot) {
  const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: stateDir, PROPAGATE_SEARCH_ROOTS: stateDir };
  for (const k of ["PROPAGATE_LABEL", "PROPAGATE_MONITOR_LABEL", "PROPAGATE_DIGEST_LABEL"]) delete env[k];
  const r = spawnSync(process.execPath, [HELPER, JSON.stringify([{ name: "fake", root: wsRoot }])], { encoding: "utf8", env });
  assert.equal(r.status, 0, `helper failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

function assertStandard(xml, what) {
  assert.match(xml, /<key>ProcessType<\/key>\s*<string>Standard<\/string>/, `${what} must set ProcessType Standard`);
  assert.doesNotMatch(xml, /Background/, `${what} must never say Background`);
}

test("renderMonitorPlist says ProcessType Standard and never Background", { tags: ["integration"] }, () => {
  assertStandard(renderMonitorPlist({ stateDir: "/tmp/x" }), "monitor plist");
});

test("every generated plist (watcher, monitor, digest) says ProcessType Standard", { tags: ["integration"] }, () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "ptype-gen-"));
  const ws = mkdtempSync(path.join(tmpdir(), "ptype-ws-"));
  try {
    const out = generate(stateDir, ws);
    for (const k of ["watcher", "monitor", "digest"]) {
      assert.ok(out[k].resolvedPath.startsWith(stateDir), `${k} plist must be written under the temp dir, got ${out[k].resolvedPath}`);
      assertStandard(readFileSync(out[k].resolvedPath, "utf8"), `${k} plist`);
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

test("upgrade: an installed plist that says Background is rewritten to Standard by the next install", { tags: ["integration"] }, () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "ptype-up-"));
  const ws = mkdtempSync(path.join(tmpdir(), "ptype-ws-"));
  try {
    const old = (label) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProcessType</key><string>Background</string></dict></plist>\n`;
    const seeded = [MONITOR_LABEL, DIGEST_LABEL].map((l) => path.join(stateDir, `${l}.plist`));
    for (const p of seeded) writeFileSync(p, old(path.basename(p, ".plist")));
    for (const p of seeded) assert.match(readFileSync(p, "utf8"), /Background/, "fixture must start as Background");
    const out = generate(stateDir, ws);
    assert.deepEqual([out.monitor.resolvedPath, out.digest.resolvedPath].sort(), [...seeded].sort(), "install must overwrite the seeded files");
    for (const p of seeded) assertStandard(readFileSync(p, "utf8"), p);
    // Re-running install keeps writing Standard.
    generate(stateDir, ws);
    for (const p of seeded) assertStandard(readFileSync(p, "utf8"), `${p} after a second install`);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  }
});

const darwin = process.platform === "darwin";
const skip = darwin ? false : "plutil is macOS only";

function doctorFor(processType) {
  const home = mkdtempSync(path.join(tmpdir(), "ptype-doc-"));
  const root = path.join(home, "tree");
  mkdirSync(root, { recursive: true });
  const dir = path.join(home, "Library", "LaunchAgents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "t.monitor.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>t.monitor</string><key>ProgramArguments</key><array><string>/usr/bin/env</string><string>${root}/cli.mjs</string></array><key>StartInterval</key><integer>1800</integer><key>ProcessType</key><string>${processType}</string></dict></plist>\n`,
  );
  const runner = (cmd, args) => (cmd === "plutil" ? defaultRunner(cmd, args) : { status: 0, stdout: "state = not running\n\truns = 7\n\tlast exit code = 0\n" });
  const reporter = new Reporter();
  checkScheduledJobs({ reporter, roots: [root], home, platform: "darwin", now: Date.now(), uid: 501, runner });
  return reporter.entries.filter((e) => e.kind === "warn");
}

test("doctor warns on an installed plist that still says Background, naming the fix", { tags: ["integration"], skip }, () => {
  const warns = doctorFor("Background");
  assert.equal(warns.length, 1, JSON.stringify(warns));
  assert.match(warns[0].detail, /ProcessType Background/);
  assert.match(warns[0].detail, /propagate monitor --install/);
});

test("doctor does not warn on a plist that says Standard", { tags: ["integration"], skip }, () => {
  assert.deepEqual(doctorFor("Standard"), []);
});

// propagate#620: the worktrees-gc template said Background after #337 fixed the others. Derive every template instead of
// naming them, so a template added later is covered without anyone remembering to extend a list.
test("every plist template in lib/core/plist.mjs says Standard and none says Background (#620)", { tags: ["integration"] }, () => {
  const src = readFileSync(path.join(REPO_ROOT, "lib/core/plist.mjs"), "utf8");
  const renderers = [...src.matchAll(/^export function (render\w*Plist)\(/gm)].map((m) => m[1]);
  // Floor: monitor, spare-quota and worktrees-gc render functions exist today (digest and the watcher are inline, covered by the source scan below). Fewer means the scan went blind.
  assert.ok(renderers.length >= 3, `only ${renderers.length} render*Plist exports found in lib/core/plist.mjs; the scan has gone blind, it has not found nothing`);
  const bad = [];
  for (const name of renderers) {
    assert.equal(typeof plistModule[name], "function", `${name} is not exported as a function`);
    const xml = plistModule[name]({ stateDir: "/tmp/x" });
    if (/Background/.test(xml) || !/<key>ProcessType<\/key>\s*<string>Standard<\/string>/.test(xml)) bad.push(name);
  }
  assert.deepEqual(bad, [], `plist templates not on ProcessType Standard: ${bad.join(", ")}`);
  // The watcher template is inline in regeneratePlist, so it is checked on the source: no Background string anywhere.
  assert.doesNotMatch(src, /<string>Background<\/string>/, "lib/core/plist.mjs contains a Background ProcessType");
  const keys = (src.match(/<key>ProcessType<\/key>/g) || []).length;
  assert.ok(keys >= 5, `only ${keys} ProcessType keys found in lib/core/plist.mjs; expected watcher, monitor, digest, spare-quota, worktrees-gc`);
});

test("doctor advice for a Background worktrees-gc or spare-quota plist names its --install command (#620)", { tags: ["integration"], skip }, () => {
  for (const [label, cmd] of [["t.worktrees-gc", "propagate worktrees --install"], ["t.spare-quota", "propagate spare-quota --install"]]) {
    const home = mkdtempSync(path.join(tmpdir(), "ptype-adv-"));
    try {
      const root = path.join(home, "tree");
      mkdirSync(root, { recursive: true });
      const dir = path.join(home, "Library", "LaunchAgents");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${label}.plist`), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/env</string><string>${root}/cli.mjs</string></array><key>StartInterval</key><integer>1800</integer><key>ProcessType</key><string>Background</string></dict></plist>\n`);
      const runner = (c, a) => (c === "plutil" ? defaultRunner(c, a) : { status: 0, stdout: "state = not running\n\truns = 7\n\tlast exit code = 0\n" });
      const reporter = new Reporter();
      checkScheduledJobs({ reporter, roots: [root], home, platform: "darwin", now: Date.now(), uid: 501, runner });
      const warns = reporter.entries.filter((e) => e.kind === "warn");
      assert.equal(warns.length, 1, JSON.stringify(warns));
      assert.ok(warns[0].detail.includes(`run \`${cmd}\``), `advice must name ${cmd}: ${warns[0].detail}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});
