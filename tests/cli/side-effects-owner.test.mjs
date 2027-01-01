/**
 * side-effects-owner.test.mjs — propagate#485 decision 3: `sideEffects: false` makes a machine read-only.
 * rule:safety-flag-needs-a-test: each guarded call site is driven with the input that WOULD take the unsafe path,
 * and the effect is measured on the artifact (a recording stub's file, a ledger file), never on stdout wording.
 *
 * Each case runs in a child node process, because CONFIG is read once at module load from PROPAGATE_STATE_DIR/config.yml.
 * The stub stands in for gh, terminal-notifier and osascript and appends its argv to a record file. A CONTROL runs the
 * same input with no `sideEffects` key and requires the record to be non-empty, so an empty record under `false` means
 * the guard held and not that the stub was never reached.
 *
 * Sites covered here: notify (terminal-notifier arm, osascript arm), postRoutes, applyBroadcast, and the board writes (ghFetcher.write,
 * ghFetcher.rest.patch), which D1 leaves UNGUARDED. `tasks export` and `release publish` are covered in tasks-export-apply.test.mjs and
 * release-publish.test.mjs, which own their fixtures.
 *
 * MUTATION RECORDED: removing the `sideEffectsEnabled()` guard in a site turns that site's OFF test red, with a
 * non-empty record. Run by hand; restored and compared with cmp.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sideEffectsEnabled } from "../../lib/core/config.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const U = (rel) => JSON.stringify(path.join(ROOT, rel));

/** A fresh scratch dir with a recording stub and a state dir holding `config` (null = no config.yml at all). */
function scratch(config) {
  const dir = mkdtempSync(path.join(tmpdir(), "side-effects-"));
  const off = config === OFF;
  const state = path.join(dir, "state");
  mkdirSync(state);
  if (config !== null) writeFileSync(path.join(state, "config.yml"), config);
  const record = path.join(dir, "record.log");
  const stub = path.join(dir, "stub.sh");
  writeFileSync(stub, `#!/bin/sh\necho "$@" >> ${JSON.stringify(record)}\necho '{}'\n`);
  chmodSync(stub, 0o755);
  const calls = () => (existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : []);
  return { dir, state, record, stub, off, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Run `body` (an ES module source) in a child with the scratch config. Returns the spawn result. */
function child(s, body) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", body], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: s.state, PROPAGATE_GH_BIN: s.stub, PROPAGATE_OSASCRIPT_BIN: s.stub },
  });
}

const OFF = "sideEffects: false\n";
const SKIP = /not the side-effects owner/;

/** The two modes of one site: `off` must leave the record empty; `control` (key absent) must reach the stub. */
function site(name, body, { extraAssert } = {}) {
  test(`${name}: with sideEffects false the effect is unreachable (the stub's record stays empty)`, { tags: ["integration"] }, () => {
    const s = scratch(OFF);
    try {
      const r = child(s, body(s));
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(s.calls(), [], `the stub was reached: ${s.calls().join(" | ")}`);
      if (extraAssert) extraAssert(s, r, true);
    } finally {
      s.cleanup();
    }
  });
  test(`${name}: CONTROL, a config without the key reaches the stub exactly as before`, { tags: ["integration"] }, () => {
    const s = scratch("scheduler: none\n");
    try {
      const r = child(s, body(s));
      assert.equal(r.status, 0, r.stderr);
      assert.ok(s.calls().length > 0, "the control never reached the stub, so the OFF case proves nothing");
      assert.doesNotMatch(r.stderr, SKIP);
      if (extraAssert) extraAssert(s, r, false);
    } finally {
      s.cleanup();
    }
  });
}

site("notify via osascript", (s) => `
  const { notify } = await import(${U("lib/report/notify.mjs")});
  await notify("t", "b", { notifier: ${JSON.stringify(path.join(s.dir, "absent"))} });
  await new Promise((r) => setTimeout(r, 400));
`, { extraAssert: (s, r, off) => { if (off) assert.match(r.stderr, SKIP); } });

site("notify via terminal-notifier", (s) => `
  const { notify } = await import(${U("lib/report/notify.mjs")});
  await notify("t", "b", { notifier: ${JSON.stringify(s.stub)} });
  // The stub is detached, so its record lands after notify() returns. Poll for it (up to 10s, 25ms steps) instead of a
  // fixed sleep. Under sideEffects false the record never appears, so the OFF case waits a short fixed time instead.
  const fs = await import("node:fs");
  const deadline = Date.now() + (${JSON.stringify(s.off)} ? 600 : 10000);
  while (Date.now() < deadline && !(fs.existsSync(${JSON.stringify(s.record)}) && fs.readFileSync(${JSON.stringify(s.record)}, "utf8").trim())) await new Promise((r) => setTimeout(r, 25));
  if (!${JSON.stringify(s.off)} && !fs.existsSync(${JSON.stringify(s.record)})) { console.error("timed out after 10s waiting for the detached stub to write its record"); process.exit(3); }
`);

const ROUTE = { kind: "issue-comment", repo: "o/r", issue: 1, body: "hello", head: "a".repeat(40) };
site("worktrees comment posting (postRoutes)", (s) => `
  const { postRoutes, ledgerPath } = await import(${U("lib/worktrees/routes.mjs")});
  const r = postRoutes({ routes: [${JSON.stringify(ROUTE)}], apply: true, stateDir: ${JSON.stringify(s.state)}, ghBin: ${JSON.stringify(s.stub)} });
  console.log(JSON.stringify(r.rows.map((x) => x.status)));
`, {
  extraAssert: (s, r, off) => {
    const ledger = path.join(s.state, "cleaner", "routes-posted.jsonl");
    assert.equal(existsSync(ledger), !off, "the posted-ledger is written only when a comment was posted");
    assert.deepEqual(JSON.parse(r.stdout.trim()), [off ? "skipped-not-owner" : "posted"]);
  },
});

site("broadcast apply", (s) => `
  const { applyBroadcast } = await import(${U("lib/broadcast/new.mjs")});
  const plan = { hub: "o/hub", parent: { held: null, labels: ["goal"], title: "T", body: "B", existing: null }, children: [] };
  try { applyBroadcast(plan, { gh: ${JSON.stringify(s.stub)} }); } catch {}
`);

// Board-field writes are bookkeeping, not outward side effects (#485 decision D1, 2026-12-01): with sideEffects false they
// still reach the board, so the record is NON-empty in both modes. A guard added back turns the OFF case red.
for (const [name, call] of [
  ["sprint review mutation (ghFetcher.write)", 'await ghFetcher(STUB).write("mutation { x }")'],
  ["day close board PATCH (ghFetcher.rest.patch)", 'await ghFetcher(STUB).rest.patch("/x", { a: 1 })'],
]) {
  for (const [mode, config] of [["sideEffects false", OFF], ["no key", "scheduler: none\n"]]) {
    test(`${name}: with ${mode} the board write still reaches the stub (D1)`, { tags: ["integration"] }, () => {
      const s = scratch(config);
      try {
        const r = child(s, `
          const { ghFetcher } = await import(${U("cli/sprint.mjs")});
          ${call.replace("STUB", JSON.stringify(s.stub))};
        `);
        assert.equal(r.status, 0, r.stderr);
        assert.ok(s.calls().length > 0, "the board write never reached the stub");
        assert.doesNotMatch(r.stderr, SKIP);
      } finally {
        s.cleanup();
      }
    });
  }
}

test("sideEffectsEnabled: absent and any non-false value are on; only the boolean false is off", { tags: ["integration"] }, () => {
  assert.equal(sideEffectsEnabled({}), true);
  assert.equal(sideEffectsEnabled({ scheduler: "none" }), true);
  assert.equal(sideEffectsEnabled({ sideEffects: true }), true);
  assert.equal(sideEffectsEnabled({ sideEffects: "false" }), true, "a string is not the boolean; a typo does not silently silence a machine");
  assert.equal(sideEffectsEnabled({ sideEffects: false }), false);
});

test("an existing install with no config.yml is unchanged: the accessor reads true and the key raises no unrecognised warning", { tags: ["integration"] }, () => {
  const s = scratch(null);
  try {
    const r = child(s, `const c = await import(${U("lib/core/config.mjs")}); console.log(c.sideEffectsEnabled());`);
    assert.equal(r.stdout.trim(), "true");
    const withKey = scratch(OFF);
    try {
      const r2 = child(withKey, `const c = await import(${U("lib/core/config.mjs")}); console.log(c.sideEffectsEnabled());`);
      assert.equal(r2.stdout.trim(), "false");
      assert.doesNotMatch(r2.stderr, /unrecognised/, "sideEffects is a recognised key");
    } finally {
      withKey.cleanup();
    }
  } finally {
    s.cleanup();
  }
});

test("doctor names the side-effects state, and local read-only output still runs with the key off", { tags: ["integration"] }, () => {
  for (const [config, want] of [[OFF, /side effects.*off \(read-only machine\)/], ["scheduler: none\n", /side effects.*owner/]]) {
    const s = scratch(config);
    try {
      const r = spawnSync(process.execPath, [path.join(ROOT, "cli.mjs"), "doctor", "--full"], {
        encoding: "utf8",
        timeout: 120000,
        env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: s.state, PROPAGATE_GH_BIN: s.stub, PROPAGATE_OSASCRIPT_BIN: s.stub, NO_COLOR: "1" },
      });
      assert.match(r.stdout, want, r.stdout.slice(0, 600) + r.stderr.slice(0, 300));
      assert.deepEqual(s.calls().filter((c) => /display notification/.test(c)), [], "doctor posts no notification");
    } finally {
      s.cleanup();
    }
  }
});
