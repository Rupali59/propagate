/**
 * #485 through the real module load: config.mjs resolves at import time, so each
 * case is a fresh process with its own config.yml in a temp state dir.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), "../helpers/print-resolved-config.mjs");

function load(yaml) {
  const state = mkdtempSync(path.join(tmpdir(), "prop-485-"));
  writeFileSync(path.join(state, "config.yml"), yaml);
  const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: state };
  for (const k of Object.keys(env)) if (/^PROPAGATE_(HUB_ROOT|SEARCH_ROOTS|PORTS_FILE|DEPLOY_FILE)$/.test(k)) delete env[k];
  const r = spawnSync(process.execPath, [HELPER], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("an existing absolute config resolves exactly as before", { tags: ["integration"] }, () => {
  const hub = mkdtempSync(path.join(tmpdir(), "prop-485-hub-"));
  const ports = path.join(hub, "ports.yml");
  const out = load(`hubRoot: ${hub}\nsearchRoots:\n  - ${hub}\nintegrations:\n  portsFile: ${ports}\n`);
  assert.equal(out.HUB_ROOT, hub);
  assert.deepEqual(out.SEARCH_ROOTS, [hub]);
  assert.equal(out.INTEGRATIONS.portsFile, ports);
  assert.deepEqual(out.CONFIG_PATH_ERRORS, []);
});

test("hub: and relative integrations resolve against hubRoot", { tags: ["integration"] }, () => {
  const hub = mkdtempSync(path.join(tmpdir(), "prop-485-hub-"));
  const out = load(`hubRoot: ${hub}\nintegrations:\n  portsFile: "hub:scripts/ports.yml"\n  deployFile: scripts/deploy.yml\n`);
  assert.equal(out.INTEGRATIONS.portsFile, path.join(hub, "scripts", "ports.yml"));
  assert.equal(out.INTEGRATIONS.deployFile, path.join(hub, "scripts", "deploy.yml"));
});

test("a relative searchRoot resolves against hubRoot", { tags: ["integration"] }, () => {
  const hub = mkdtempSync(path.join(tmpdir(), "prop-485-hub-"));
  mkdirSync(path.join(hub, "ws"));
  const out = load(`hubRoot: ${hub}\nsearchRoots:\n  - ws\n`);
  assert.deepEqual(out.SEARCH_ROOTS, [path.join(hub, "ws")]);
});

test("hub: with no hubRoot does not throw at load; it is recorded for doctor", { tags: ["integration"] }, () => {
  const out = load(`integrations:\n  portsFile: "hub:scripts/ports.yml"\n`);
  assert.equal(out.INTEGRATIONS.portsFile, null);
  assert.equal(out.CONFIG_PATH_ERRORS.length, 1);
  assert.equal(out.CONFIG_PATH_ERRORS[0].key, "integrations.portsFile");
  assert.match(out.CONFIG_PATH_ERRORS[0].message, /set hubRoot in config\.yml/);
});
