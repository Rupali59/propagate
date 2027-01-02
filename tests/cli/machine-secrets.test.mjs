/**
 * machine-secrets.test.mjs — `propagate machine secrets` (propagate#485 lane L4).
 *
 * SAFETY (rule:safety-flag-needs-a-test): the list never shows contents; a paste of an invalid shape, a
 * dry run, and a paste onto an existing file without --replace write nothing (every byte snapshotted);
 * the written file is mode 0600. pbcopy and pbpaste are stubs on PATH, so no real clipboard is touched.
 */
// @size medium — starts processes (CLI or script); run when affected
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { SECRET_FILES } from "../../lib/machine/secrets.mjs";
import { machineCmd } from "../../cli/machine.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const CLI = path.join(import.meta.dirname, "../../cli.mjs");
const tmp = (p) => mkdtempSync(path.join(tmpdir(), `secrets-${p}-`));
const MARKER = "UNIQUE-SECRET-MARKER-7f3a";

function put(dir, rel, body) {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), body);
}

/** A bin dir holding a pbcopy stub (stdin to <io>/copied) and a pbpaste stub (cats <io>/in). */
function stubBin(clipIn) {
  const bin = tmp("bin"), io = tmp("io");
  writeFileSync(path.join(io, "in"), clipIn ?? "");
  writeFileSync(path.join(bin, "pbcopy"), `#!/bin/sh\ncat > "${io}/copied"\n`);
  writeFileSync(path.join(bin, "pbpaste"), `#!/bin/sh\ncat "${io}/in"\n`);
  chmodSync(path.join(bin, "pbcopy"), 0o755);
  chmodSync(path.join(bin, "pbpaste"), 0o755);
  return { bin, io };
}

function snapshot(dir) {
  const h = createHash("sha256");
  const walk = (rel) => {
    for (const n of readdirSync(path.join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${n}` : n;
      const st = statSync(path.join(dir, r));
      h.update(`${r}\0${st.isDirectory() ? "d" : "f"}\0`);
      if (st.isDirectory()) walk(r); else h.update(readFileSync(path.join(dir, r)));
    }
  };
  walk("");
  return h.digest("hex");
}

function envFor(stateDir, { bin, pathOnly } = {}) {
  const env = hermeticEnv({ PROPAGATE_STATE_DIR: stateDir });
  if (pathOnly) env.PATH = pathOnly;
  else if (bin) env.PATH = `${bin}:${process.env.PATH}`;
  return env;
}

/** The real command: one per journey (list, copy, paste) proves cli.mjs routes `machine` and passes the exit code. */
function spawned(stateDir, args, opts) {
  return spawnSync(process.execPath, [CLI, "machine", "secrets", ...args], { env: envFor(stateDir, opts), encoding: "utf8", timeout: 60000 });
}

/** Everything else calls the function cli.mjs calls, with the same argv, and captures what it prints (#668). */
async function run(stateDir, args, opts) {
  const out = [], err = [];
  const { log, error } = console;
  console.log = (...a) => out.push(a.join(" "));
  console.error = (...a) => err.push(a.join(" "));
  try {
    const status = await machineCmd(["secrets", ...args], envFor(stateDir, opts));
    return { status, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("the list shows presence and size, never contents", { tags: ["integration"] }, async () => {
  const s = tmp("state");
  put(s, "identity-map.json", `{"k":"${MARKER}"}`);
  put(s, "config.yml", `token: ${MARKER}\n`);
  const r = spawned(s, []);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes(MARKER), "contents leaked into output");
  for (const f of SECRET_FILES) assert.ok(r.stdout.includes(f.name), `${f.name} not listed`);
  assert.match(r.stdout, /identity-map\.json\s+json\s+\d+ bytes/);
  assert.match(r.stdout, /cross-allow\.yml\s+yaml\s+absent/);
  const j = await run(s, ["--json"]);
  assert.equal(JSON.parse(j.stdout).files.length, SECRET_FILES.length);
  assert.ok(!j.stdout.includes(MARKER));
});

test("--copy passes exactly the file bytes to pbcopy and prints no contents", { tags: ["integration"] }, async () => {
  const s = tmp("state"), { bin, io } = stubBin("");
  const body = `{"k":"${MARKER}"}\né`;
  put(s, "identity-map.json", body);
  const r = spawned(s, ["--copy", "identity-map.json"], { bin });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(path.join(io, "copied"), "utf8"), body);
  assert.ok(!(r.stdout + r.stderr).includes(MARKER));
});

test("--copy without a name, with an unknown name, or for an absent file does not copy", { tags: ["integration"] }, async () => {
  const s = tmp("state"), { bin, io } = stubBin("");
  assert.equal((await run(s, ["--copy"], { bin })).status, 2);
  assert.equal((await run(s, ["--copy", "../../etc/passwd"], { bin })).status, 2);
  assert.equal((await run(s, ["--copy", "config.yml"], { bin })).status, 1);
  assert.ok(!existsSync(path.join(io, "copied")));
});

test("--paste of invalid shape writes nothing, for every file, bad input and flag combination", { tags: ["integration"] }, async () => {
  const bad = { json: ["{not json", "", "42", "null"], yaml: ["a: [unclosed", "", "just a scalar", "- a\n- b\n"] };
  // One stub for the whole population: each new executable costs a first-run check, and only the clipboard changes.
  const { bin, io } = stubBin("");
  for (const f of SECRET_FILES) {
    for (const clip of bad[f.shape]) {
      writeFileSync(path.join(io, "in"), clip);
      const s = tmp("state");
      put(s, "keep.txt", "x");
      const before = snapshot(s);
      for (const extra of [[], ["--apply"], ["--apply", "--replace"]]) {
        const r = await run(s, ["--paste", f.name, ...extra], { bin });
        assert.equal(r.status, 1, `${f.name} ${JSON.stringify(clip)}: ${r.stdout}${r.stderr}`);
        assert.equal(snapshot(s), before, `${f.name} ${JSON.stringify(clip)} ${extra} changed the state dir`);
      }
    }
  }
});

test("--paste dry run writes nothing; --apply writes mode 0600 with exact bytes", { tags: ["integration"] }, async () => {
  const s = tmp("state"), { bin } = stubBin(`{"k":"${MARKER}"}`);
  put(s, "keep.txt", "x");
  const before = snapshot(s);
  const dry = await run(s, ["--paste", "goals/trusted.json"], { bin });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would write/);
  assert.equal(snapshot(s), before);
  const r = spawned(s, ["--paste", "goals/trusted.json", "--apply"], { bin });
  assert.equal(r.status, 0, r.stderr);
  const p = path.join(s, "goals/trusted.json");
  assert.equal(readFileSync(p, "utf8"), `{"k":"${MARKER}"}`);
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.ok(!(r.stdout + r.stderr).includes(MARKER));
  assert.deepEqual(readdirSync(path.join(s, "goals")), ["trusted.json"], "temp file left behind");
});

test("--paste onto an existing file needs --replace, then keeps a 0600 .bak", { tags: ["integration"] }, async () => {
  const s = tmp("state"), { bin } = stubBin("a: 2\n");
  put(s, "config.yml", "a: 1\n");
  const before = snapshot(s);
  assert.equal((await run(s, ["--paste", "config.yml", "--apply"], { bin })).status, 1);
  assert.equal(snapshot(s), before, "refused paste changed the state dir");
  const r = await run(s, ["--paste", "config.yml", "--apply", "--replace"], { bin });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(path.join(s, "config.yml"), "utf8"), "a: 2\n");
  assert.equal(readFileSync(path.join(s, "config.yml.bak"), "utf8"), "a: 1\n");
  assert.equal(statSync(path.join(s, "config.yml.bak")).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(s, "config.yml")).mode & 0o777, 0o600);
});

test("a missing pbpaste or pbcopy exits 2 and writes nothing", { tags: ["integration"] }, async () => {
  const s = tmp("state");
  put(s, "identity-map.json", "{}");
  const before = snapshot(s);
  const pathOnly = path.dirname(process.execPath); // node only: no pbcopy, no pbpaste
  const paste = await run(s, ["--paste", "cross-allow.yml", "--apply"], { pathOnly });
  assert.equal(paste.status, 2, paste.stderr + paste.stdout);
  const copy = await run(s, ["--copy", "identity-map.json"], { pathOnly });
  assert.equal(copy.status, 2, copy.stderr + copy.stdout);
  assert.equal(snapshot(s), before);
});
