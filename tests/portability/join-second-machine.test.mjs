/**
 * #485 join step: a second machine is stood up with setup -> import -> doctor, and the doctor says so.
 * Every case runs under a temp HOME and a temp state dir; the hub is a temp dir too. Nothing here
 * touches a real home, and no path of the "first machine" is real: it is a second temp tree whose
 * absolute path is searched for in the new config afterwards.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Reporter } from "../../lib/report/doctor/reporter.mjs";
import { checkConfigPaths, checkDurableRecords, foreignHome } from "../../lib/report/doctor/config-paths.mjs";
import { BUNDLE_SET } from "../../lib/machine/bundle.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "cli.mjs");
const HELPER = path.join(ROOT, "tests/helpers/print-resolved-config.mjs");
const tmp = (p) => realpathSync(mkdtempSync(path.join(tmpdir(), p)));

function env(home, extra = {}) {
  const e = { ...hermeticEnv(), HOME: home, PROPAGATE_STATE_DIR: path.join(home, ".propagate"), ...extra };
  for (const k of ["PROPAGATE_HUB_ROOT", "PROPAGATE_SEARCH_ROOTS", "PROPAGATE_PORTS_FILE", "PROPAGATE_DEPLOY_FILE"]) delete e[k];
  return e;
}
const run = (args, e) => spawnSync(process.execPath, [CLI, ...args], { env: e, encoding: "utf8" });

/** First machine: a state dir with one record per BUNDLE_SET member, exported to one tar. */
function firstMachine() {
  const hub = tmp("prop-join-hub1-");
  const home = tmp("prop-join-home1-");
  const state = path.join(home, ".propagate");
  for (const m of BUNDLE_SET) {
    const f = m.kind === "dir" ? path.join(state, m.path, "a.jsonl") : path.join(state, m.path);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, '{"k":1}\n');
  }
  const tar = path.join(home, "bundle.tar.gz");
  const r = run(["machine", "export", tar, "--apply"], env(home));
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { hub, home, tar };
}

/** Second machine: hub with the registries the config will name, setup --hub, hub-relative integrations. */
function secondMachine({ withPorts = true } = {}) {
  const hub = tmp("prop-join-hub2-");
  mkdirSync(path.join(hub, "scripts"));
  if (withPorts) writeFileSync(path.join(hub, "scripts", "ports.yml"), "ports: {}\n");
  writeFileSync(path.join(hub, "scripts", "deploy.yml"), "deploy: {}\n");
  const home = tmp("prop-join-home2-");
  const s = run(["setup", "--hub", hub], env(home));
  assert.ok(/wrote:/.test(s.stdout), s.stdout + s.stderr);
  const cfg = path.join(home, ".propagate", "config.yml");
  appendFileSync(cfg, 'integrations:\n  portsFile: "hub:scripts/ports.yml"\n  deployFile: scripts/deploy.yml\n');
  return { hub, home, cfg };
}

function resolved(home) {
  const r = spawnSync(process.execPath, [HELPER], { env: env(home), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

async function doctorChecks(home, read, errors) {
  const r = new Reporter();
  await checkConfigPaths({ reporter: r, read, errors, home });
  await checkDurableRecords({ reporter: r, stateDir: path.join(home, ".propagate") });
  return r.drain();
}

test("join: setup writes hub-relative roots, import restores records, every path resolves and the doctor is clean", { tags: ["integration"] }, async () => {
  const first = firstMachine();
  const second = secondMachine();

  const cfgText = readFileSync(second.cfg, "utf8");
  assert.match(cfgText, /hub:\./, "setup must write the search root hub-relative");
  for (const needle of [first.hub, first.home]) {
    assert.equal(cfgText.includes(needle), false, `config.yml must not carry the first machine's ${needle}`);
  }
  // The new hub is named once, as hubRoot itself, and nowhere else.
  assert.equal(cfgText.split(second.hub).length - 1, 1);

  const imp = run(["machine", "import", first.tar, "--apply"], env(second.home));
  assert.equal(imp.status, 0, imp.stderr + imp.stdout);

  const cfg = resolved(second.home);
  assert.equal(cfg.CONFIG_PATH_ERRORS.length, 0);
  assert.equal(cfg.INTEGRATIONS.portsFile, path.join(second.hub, "scripts", "ports.yml"));
  assert.equal(cfg.INTEGRATIONS.deployFile, path.join(second.hub, "scripts", "deploy.yml"));
  assert.deepEqual(cfg.SEARCH_ROOTS, [second.hub]);

  const entries = await doctorChecks(second.home, cfg.CONFIG_PATHS_READ, cfg.CONFIG_PATH_ERRORS);
  assert.deepEqual(entries.filter((e) => e.kind === "warn" || e.kind === "fail"), [], JSON.stringify(entries));
  assert.equal(entries.filter((e) => e.kind === "pass").length, 2, JSON.stringify(entries));
  assert.ok(cfg.CONFIG_PATHS_READ.some((r) => r.key === "integrations.portsFile"), "the scan must have read the integrations");
});

test("join: a configured integration that is missing fails the doctor check, naming it", { tags: ["integration"] }, async () => {
  const second = secondMachine({ withPorts: false });
  const cfg = resolved(second.home);
  const entries = await doctorChecks(second.home, cfg.CONFIG_PATHS_READ, cfg.CONFIG_PATH_ERRORS);
  const warns = entries.filter((e) => e.kind === "warn");
  assert.ok(
    warns.some((w) => /integrations\.portsFile/.test(w.detail) && w.detail.includes(path.join(second.hub, "scripts", "ports.yml"))),
    JSON.stringify(entries),
  );
  assert.equal(entries.filter((e) => e.label === "config paths exist" && e.kind === "pass").length, 0, "a missing path must not also read as a pass");
});

test("join: an absolute path under another home is flagged; the machine's own home is not", { tags: ["integration"] }, async () => {
  assert.equal(foreignHome("/Users/someone/hub/x.yml", "/Users/me"), "someone");
  assert.equal(foreignHome("/home/someone/hub", "/Users/me"), "someone");
  assert.equal(foreignHome("/Users/me/hub/x.yml", "/Users/me"), null);
  assert.equal(foreignHome("/opt/shared/x.yml", "/Users/me"), null);
  assert.equal(foreignHome("hub:x.yml", "/Users/me"), null);
  const r = new Reporter();
  await checkConfigPaths({
    reporter: r,
    read: [{ key: "integrations.portsFile", value: "/Users/someone/hub/ports.yml", resolved: "/Users/someone/hub/ports.yml" }],
    errors: [],
    exists: () => true,
    home: "/Users/me",
  });
  const e = r.drain();
  assert.ok(e.some((x) => x.kind === "warn" && /another home/.test(x.label) && /integrations\.portsFile/.test(x.detail)), JSON.stringify(e));
  assert.equal(e.filter((x) => x.kind === "pass").length, 0);
});

test("join: durable records say present or absent-with-path; a missing state dir is 'not checked'; missing events name the fix", { tags: ["integration"] }, async () => {
  const none = tmp("prop-join-none-");
  let r = new Reporter();
  await checkDurableRecords({ reporter: r, stateDir: path.join(none, "nope") });
  let e = r.drain();
  assert.equal(e.length, 1);
  assert.match(e[0].detail, /not checked: state dir .* does not exist/);

  r = new Reporter();
  await checkDurableRecords({ reporter: r, stateDir: none });
  e = r.drain();
  const info = e.find((x) => x.kind === "info");
  assert.ok(info, JSON.stringify(e));
  for (const m of BUNDLE_SET) assert.ok(info.detail.includes(m.path), `${m.path} must be named as absent`);
  assert.ok(e.some((x) => x.kind === "warn" && /machine import/.test(x.detail)));

  r = new Reporter();
  await checkDurableRecords({ reporter: r, stateDir: none, set: [] });
  assert.match(r.drain()[0].detail, /not checked/);
});
