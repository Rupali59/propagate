// `propagate design floor` (propagate#528 step 2), end to end through a stub gh named by PROPAGATE_GH_BIN. The stub serves one
// scenario file, answers the base ref and the head ref differently (so "the base value is used" is observable), and logs every call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { designCmd } from "../../cli/design.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "cli.mjs");
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const dir = mkdtempSync(path.join(tmpdir(), "design-floor-"));
const scenarioFile = path.join(dir, "scenario.json");
const logFile = path.join(dir, "calls.log");
const stub = path.join(dir, "gh");
writeFileSync(
  stub,
  `#!/usr/bin/env node
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(process.env.DESIGN_SCENARIO, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(process.env.DESIGN_LOG, a.join(" ") + "\\n");
const fail = (msg) => { process.stderr.write(msg + "\\n"); process.exit(1); };
if (a[0] === "pr") { if (s.prFail) fail(s.prFail); process.stdout.write(typeof s.prRaw === "string" ? s.prRaw : JSON.stringify(s.pr)); process.exit(0); }
if (a[0] === "api") {
  const [, ref] = /\\?ref=([0-9a-f]+)/.exec(a[1]) ?? [];
  if (a[1].includes("/contents/.impeccable/propagate.json")) {
    if (s.overrideFail) fail(s.overrideFail);
    const t = (s.override ?? {})[ref];
    if (typeof t === "string") { process.stdout.write(t); process.exit(0); }
    fail("gh: Not Found (HTTP 404)");
  }
  if (a[1].includes("/contents/.gitignore")) { if (s.gitignoreFail) fail(s.gitignoreFail); if (typeof s.gitignore === "string") { process.stdout.write(s.gitignore); process.exit(0); } fail("gh: Not Found (HTTP 404)"); }
}
fail("stub: unexpected call " + a.join(" "));
`,
);
chmodSync(stub, 0o755);
process.env.PROPAGATE_GH_BIN = stub;
process.env.DESIGN_SCENARIO = scenarioFile;
process.env.DESIGN_LOG = logFile;

const files = (...paths) => paths.map((p) => ({ path: p, additions: 1, deletions: 0 }));
const withZero = (body) => (/untriaged/.test(body) || !/critique/.test(body) ? body : `${body}\nuntriaged: 0`);
const pr = (body, fl = files("components/Nav.tsx"), extra = {}) => ({ files: fl, changedFiles: fl.length, body: withZero(body), baseRefOid: BASE, ...extra });
async function floor(scenario, args = ["floor", "o/r#9"]) {
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  writeFileSync(logFile, "");
  const out = [];
  const err = [];
  const code = await designCmd(args, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, text: [...out, ...err].join("\n"), calls: readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean) };
}

test("29/40 exits 1, 30/40 exits 0, 24/32 exits 0", { tags: ["integration"] }, async () => {
  assert.equal((await floor({ pr: pr("critique: 29/40 components/Nav.tsx") })).code, 1);
  assert.equal((await floor({ pr: pr("critique: 30/40 components/Nav.tsx") })).code, 0);
  assert.equal((await floor({ pr: pr("critique: 24/32 components/Nav.tsx") })).code, 0);
});

test("a UI PR with no score line exits 1; two surfaces and one line exits 1 naming the uncovered file; untriaged: 2 exits 1", { tags: ["integration"] }, async () => {
  assert.equal((await floor({ pr: pr("nothing") })).code, 1);
  const two = await floor({ pr: pr("critique: 33/40 components/Nav.tsx", files("components/Nav.tsx", "app/home/page.tsx")) });
  assert.equal(two.code, 1);
  assert.match(two.text, /app\/home\/page\.tsx/);
  assert.equal((await floor({ pr: pr("critique: 40/40 components/Nav.tsx\nuntriaged: 2") })).code, 1);
});

test("critique_floor 0.8 at the base: 30/40 exits 1, and a head that lowers it changes nothing (the base ref is the one read)", { tags: ["integration"] }, async () => {
  const r = await floor({ pr: pr("critique: 30/40 components/Nav.tsx"), override: { [BASE]: '{"critique_floor": 0.8}', [HEAD]: '{"critique_floor": 0.5}' } });
  assert.equal(r.code, 1);
  assert.match(r.text, /below the floor 0\.8/);
  const read = r.calls.filter((c) => c.includes("propagate.json"));
  assert.equal(read.length, 1);
  assert.ok(read[0].includes(`ref=${BASE}`) && !read[0].includes(HEAD), read[0]);
});

test("no propagate.json (404) uses 0.75; critique_floor 0.5 warns and uses 0.75", { tags: ["integration"] }, async () => {
  const none = await floor({ pr: pr("critique: 30/40 components/Nav.tsx") });
  assert.equal(none.code, 0);
  const low = await floor({ pr: pr("critique: 30/40 components/Nav.tsx"), override: { [BASE]: '{"critique_floor": 0.5}' } });
  assert.equal(low.code, 0);
  assert.match(low.text, /warning: critique_floor 0\.5/);
  assert.equal((await floor({ pr: pr("critique: 29/40 components/Nav.tsx"), override: { [BASE]: '{"critique_floor": 0.5}' } })).code, 1);
});

test("a 404 override with .impeccable/ gitignored at the base prints `override untracked`; ungitignored does not", { tags: ["integration"] }, async () => {
  const ig = await floor({ pr: pr("critique: 30/40 components/Nav.tsx"), gitignore: "node_modules\n.impeccable/\n" });
  assert.equal(ig.code, 0);
  assert.match(ig.text, /override untracked/);
  const plain = await floor({ pr: pr("critique: 30/40 components/Nav.tsx"), gitignore: "node_modules\n" });
  assert.doesNotMatch(plain.text, /override untracked/);
});

test("changedFiles 150 against 100 listed files exits 2: a truncated list is never a pass", { tags: ["integration"] }, async () => {
  const hundred = files(...Array.from({ length: 100 }, (_, i) => `docs/f${i}.md`));
  const r = await floor({ pr: pr("", hundred, { changedFiles: 150 }) });
  assert.equal(r.code, 2);
  assert.match(r.text, /file list truncated/);
});

test("a backend-only PR exits 0 and never needs a score", { tags: ["integration"] }, async () => {
  const r = await floor({ pr: pr("", files("lib/queue.ts", "app/api/x/route.ts")) });
  assert.equal(r.code, 0);
  assert.match(r.text, /not a UI change/);
});

test("gh failures exit 2: the pr read, a non-404 override read, bad JSON, a missing field, a bad ref", { tags: ["integration"] }, async () => {
  assert.equal((await floor({ prFail: "gh: HTTP 502 bad gateway" })).code, 2);
  const ovr = await floor({ pr: pr("critique: 40/40 components/Nav.tsx"), overrideFail: "gh: Server Error (HTTP 500)" });
  assert.equal(ovr.code, 2);
  assert.match(ovr.text, /cannot check/);
  assert.equal((await floor({ prRaw: "not json" })).code, 2);
  assert.equal((await floor({ pr: { files: [], body: "" } })).code, 2);
  assert.equal((await floor({ pr: pr("") }, ["floor", "not-a-ref"])).code, 2);
});

test("usage errors exit 2 and call gh not at all", { tags: ["integration"] }, async () => {
  for (const args of [[], ["deps"], ["floor"], ["floor", "o/r#1", "o/r#2"], ["floor", "--bogus"]]) {
    const r = await floor({ pr: pr("") }, args);
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.deepEqual(r.calls, []);
  }
});

test("3 rounds below the floor with a below-floor note exit 0; the note is printed and is in the JSON", { tags: ["integration"] }, async () => {
  const three = Array(3).fill("critique: 28/40 components/Nav.tsx").join("\n");
  const body = `${three}\nbelow-floor: components/Nav.tsx the brand grid fixes density`;
  const text = await floor({ pr: pr(body) });
  assert.equal(text.code, 0, text.text);
  assert.match(text.text, /noted: components\/Nav\.tsx scores 28\/40/);
  const json = await floor({ pr: pr(body) }, ["floor", "o/r#9", "--json"]);
  assert.deepEqual(JSON.parse(json.text).noted, [{ target: "components/Nav.tsx", total: 28, max: 40, rounds: 3, note: "the brand grid fixes density" }]);
  assert.equal((await floor({ pr: pr(three) })).code, 1, "no note");
});

test("--json prints one object with the code, lines and failures", { tags: ["integration"] }, async () => {
  const r = await floor({ pr: pr("critique: 29/40 components/Nav.tsx") }, ["floor", "o/r#9", "--json"]);
  const j = JSON.parse(r.text);
  assert.equal(j.code, 1);
  assert.equal(j.failures.length, 1);
  assert.deepEqual(j.ui_files, ["components/Nav.tsx"]);
});

test("the gh calls are read-only: pr view and two contents reads, nothing else", { tags: ["integration"] }, async () => {
  const r = await floor({ pr: pr("critique: 30/40 components/Nav.tsx"), gitignore: "x" });
  assert.equal(r.calls.length, 3);
  assert.match(r.calls[0], /^pr view 9 --repo o\/r --json files,changedFiles,body,baseRefOid$/);
  for (const c of r.calls.slice(1)) assert.match(c, /^api repos\/o\/r\/contents\//);
  assert.ok(!r.calls.some((c) => /-X|--method|POST|PATCH|PUT|DELETE/.test(c)));
});

test("the real CLI: `design floor --help` exits 0 and names the command; a bad ref exits 2 through gh-free parsing", { tags: ["integration"] }, () => {
  const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: mkdtempSync(path.join(tmpdir(), "design-cli-")) };
  const h = spawnSync(process.execPath, [CLI, "design", "floor", "--help"], { encoding: "utf8", env });
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /design floor <owner\/repo#pr>/);
  const bad = spawnSync(process.execPath, [CLI, "design", "floor", "nope"], { encoding: "utf8", env });
  assert.equal(bad.status, 2);
  assert.ok(existsSync(CLI));
});

test("an untriaged line with a trailing note or a list marker fails and is quoted; a missing one fails on a UI PR", { tags: ["integration"] }, async () => {
  for (const line of ["untriaged: 2 (see below)", "- untriaged: 2", "untriaged: many"]) {
    const r = await floor({ pr: pr(`critique: 40/40 components/Nav.tsx\n${line}`) });
    assert.equal(r.code, 1, line);
  }
  const quoted = await floor({ pr: pr("critique: 40/40 components/Nav.tsx\nuntriaged: 2 (see below)") });
  assert.match(quoted.text, /malformed untriaged line "untriaged: 2 \(see below\)"/);
  const missing = await floor({ pr: { ...pr("critique: 40/40 components/Nav.tsx"), body: "critique: 40/40 components/Nav.tsx" } });
  assert.equal(missing.code, 1);
  assert.match(missing.text, /unreported is not zero/);
  assert.equal((await floor({ pr: pr("critique: 40/40 components/Nav.tsx\n- untriaged: 0") })).code, 0);
});

test("a malformed critique line, a fenced template and a malformed ui_globs entry never pass or crash", { tags: ["integration"] }, async () => {
  const bad = await floor({ pr: pr("critique: 32 of 40 components/Nav.tsx\nuntriaged: 0") });
  assert.equal(bad.code, 1);
  assert.match(bad.text, /malformed critique line/);
  const fenced = await floor({ pr: pr("```\ncritique: 40/40 components/Nav.tsx\nuntriaged: 0\n```") });
  assert.equal(fenced.code, 1);
  const glob = await floor({ pr: pr("critique: 32/40 components/Nav.tsx"), override: { [BASE]: '{"ui_globs": ["{a,b", "ui/*.ts"]}' } });
  assert.equal(glob.code, 0, glob.text);
  assert.match(glob.text, /not a compilable glob/);
});

test("two scores for one target print both; a .gitignore read that fails says it could not check, and still decides", { tags: ["integration"] }, async () => {
  const two = await floor({ pr: pr("critique: 29/40 components/Nav.tsx\ncritique: 31/40 components/Nav.tsx") });
  assert.equal(two.code, 0, two.text);
  assert.match(two.text, /29\/40 then 31\/40/);
  const ig = await floor({ pr: pr("critique: 30/40 components/Nav.tsx"), gitignoreFail: "gh: Server Error (HTTP 500)" });
  assert.equal(ig.code, 0);
  assert.match(ig.text, /could not check whether the override is ignored/);
  assert.doesNotMatch(ig.text, /override untracked/);
});
