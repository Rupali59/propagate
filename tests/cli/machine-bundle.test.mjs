/**
 * machine-bundle.test.mjs — `propagate machine export|import` (propagate#485).
 *
 * SAFETY (rule:safety-flag-needs-a-test): export without --apply and import without --apply must
 * write nothing. Measured by snapshotting every byte of the state dirs and the output folder before
 * and after, never by reading stdout. Also: round trip, the non-empty events/ refusal, a tampered
 * sha, the never-bundled files, and a tar entry that is absolute or holds "..".
 */
// @size medium — starts processes (CLI or script); run when affected
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, existsSync } from "node:fs";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { BUNDLE_SET, NEVER_BUNDLED, IMPORT_LOG_FILE } from "../../lib/machine/bundle.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const CLI = path.join(import.meta.dirname, "../../cli.mjs");
const tmp = (p) => mkdtempSync(path.join(tmpdir(), `machine-${p}-`));

function put(dir, rel, body) {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), body);
}

/** A state dir holding the whole bundle set plus every never-bundled file. */
function seedState(dir) {
  put(dir, "events/2026-11.jsonl", '{"edge_id":"a","disposition":"verified"}\n{"edge_id":"b","disposition":"baselined"}\n');
  put(dir, "events/2026-10.jsonl", '{"edge_id":"c","disposition":"verified"}\n');
  put(dir, "costs/2026-11.jsonl", '{"usd":1}\n');
  put(dir, "claims/store.jsonl", '{"c":1}\n');
  put(dir, "kb/fetched/ab/body.txt", "fetched body\n");
  put(dir, "runs/2026-11.jsonl", '{"run":1}\n');
  put(dir, "metrics.jsonl", '{"m":1}\n');
  put(dir, "release-checks.jsonl", '{"r":1}\n');
  put(dir, "SKILLS_LIFECYCLE.jsonl", '{"s":1}\n');
  put(dir, "plans/approvals.jsonl", '{"p":1}\n');
  for (const n of NEVER_BUNDLED) {
    if (n === "goals/trusted.json") put(dir, n, "{}");
    else if (n.endsWith(".yml")) put(dir, n, "k: v\n");
    else if (/\.json$|^ui-/.test(n) || n === "index.db" || n === "graph-index.db") put(dir, n, "secret-or-per-machine");
    else put(dir, `${n}/x.txt`, "per-machine");
  }
}

/** Every byte of a tree: path, then content. A change anywhere changes the digest. The refusal log is the one
 *  deliberate write of a refused import, asserted on its own, so the top-level file is left out of the digest. */
function snapshot(dir) {
  const h = createHash("sha256");
  const walk = (rel) => {
    if (!existsSync(path.join(dir, rel))) return;
    for (const n of readdirSync(path.join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${n}` : n;
      if (r === IMPORT_LOG_FILE) continue;
      const st = statSync(path.join(dir, r));
      h.update(`${r}\0${st.isDirectory() ? "d" : "f"}\0`);
      if (st.isDirectory()) walk(r); else h.update(readFileSync(path.join(dir, r)));
    }
  };
  walk("");
  return h.digest("hex");
}

function fileHashes(dir, rels) {
  return Object.fromEntries(rels.map((r) => [r, createHash("sha256").update(readFileSync(path.join(dir, r))).digest("hex")]));
}

function machine(stateDir, args) {
  const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: stateDir };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [CLI, "machine", ...args], { env, encoding: "utf8", timeout: 60000 });
}

const bundled = (dir) => {
  const out = [];
  const walk = (rel) => {
    for (const n of readdirSync(path.join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${n}` : n;
      if (statSync(path.join(dir, r)).isDirectory()) walk(r); else out.push(r);
    }
  };
  walk("");
  return out.filter((r) => BUNDLE_SET.some((e) => r === e.path || r.startsWith(e.path + "/")));
};

test("SAFETY: export without --apply writes nothing (output folder and state dir unchanged)", { tags: ["integration"] }, () => {
  const state = tmp("state"), outDir = tmp("out");
  try {
    seedState(state);
    const sBefore = snapshot(state), oBefore = snapshot(outDir);
    const r = machine(state, ["export", path.join(outDir, "b.tar.gz")]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(snapshot(outDir), oBefore, "dry run created a file in the output folder");
    assert.equal(snapshot(state), sBefore, "dry run changed the state dir");
    assert.ok(!existsSync(path.join(outDir, "b.tar.gz")));
    assert.match(r.stdout, /would write/);
  } finally { rmSync(state, { recursive: true, force: true }); rmSync(outDir, { recursive: true, force: true }); }
});

test("SAFETY: import without --apply leaves the target state dir byte-identical, for every refusal-free bundle", { tags: ["integration"] }, () => {
  const src = tmp("src"), dst = tmp("dst"), outDir = tmp("out");
  try {
    seedState(src);
    const tar = path.join(outDir, "b.tar.gz");
    assert.equal(machine(src, ["export", tar, "--apply"]).status, 0);
    put(dst, "unrelated.txt", "already here");
    const before = snapshot(dst);
    const r = machine(dst, ["import", tar]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(snapshot(dst), before, "dry-run import changed the target state dir");
    assert.match(r.stdout, /would restore \d+ files/);
    // The same call, with --apply, does write: proves the snapshot can see a change (check can fail).
    assert.equal(machine(dst, ["import", tar, "--apply"]).status, 0);
    assert.notEqual(snapshot(dst), before, "--apply wrote nothing, so the dry-run assertion above was blind");
  } finally { for (const d of [src, dst, outDir]) rmSync(d, { recursive: true, force: true }); }
});

test("round trip: export then import into a fresh state dir gives identical file hashes", { tags: ["integration"] }, () => {
  const src = tmp("src"), dst = tmp("dst"), outDir = tmp("out");
  try {
    seedState(src);
    const tar = path.join(outDir, "b.tar.gz");
    const e = machine(src, ["export", tar, "--apply", "--json"]);
    assert.equal(e.status, 0, e.stderr);
    const manifest = JSON.parse(e.stdout).manifest;
    assert.equal(manifest.counts.files, bundled(src).length, "manifest count disagrees with the files on disk");
    const i = machine(dst, ["import", tar, "--apply"]);
    assert.equal(i.status, 0, i.stderr);
    const rels = bundled(src);
    assert.ok(rels.length >= 9, "floor: the seeded bundle set has gone missing");
    assert.deepEqual(fileHashes(dst, rels), fileHashes(src, rels));
    assert.deepEqual(bundled(dst), rels, "import wrote files the bundle should not hold");
    assert.match(i.stdout, /doctor/);
    assert.match(i.stdout, /bootstrap/);
    assert.match(i.stdout, /by hand/);
  } finally { for (const d of [src, dst, outDir]) rmSync(d, { recursive: true, force: true }); }
});

test("export never includes the never-bundled files, even when present, and records absent entries", { tags: ["integration"] }, () => {
  const src = tmp("src"), outDir = tmp("out"), look = tmp("look");
  try {
    seedState(src);
    rmSync(path.join(src, "metrics.jsonl"));
    const tar = path.join(outDir, "b.tar.gz");
    const e = machine(src, ["export", tar, "--apply", "--json"]);
    assert.equal(e.status, 0, e.stderr);
    const names = execFileSync("tar", ["-tzf", tar], { encoding: "utf8" }).split("\n").filter(Boolean);
    for (const n of NEVER_BUNDLED) assert.ok(!names.some((x) => x === n || x.startsWith(n + "/")), `${n} is in the bundle`);
    assert.ok(!names.includes("identity-map.json"));
    assert.ok(names.includes("manifest.json"));
    const m = JSON.parse(e.stdout).manifest;
    assert.ok(m.absent.includes("metrics.jsonl"), "an absent set member must be listed, not silently skipped");
    for (const x of m.entries) assert.match(x.sha256, /^[0-9a-f]{64}$/);
    execFileSync("tar", ["-xzf", tar, "-C", look]);
    assert.ok(!existsSync(path.join(look, "identity-map.json")));
  } finally { for (const d of [src, outDir, look]) rmSync(d, { recursive: true, force: true }); }
});

test("export refuses to overwrite an existing file", { tags: ["integration"] }, () => {
  const src = tmp("src"), outDir = tmp("out");
  try {
    seedState(src);
    const tar = path.join(outDir, "b.tar.gz");
    writeFileSync(tar, "precious");
    for (const flags of [[], ["--apply"]]) {
      const r = machine(src, ["export", tar, ...flags]);
      assert.equal(r.status, 1);
      assert.match(r.stdout + r.stderr, /already exists/);
    }
    assert.equal(readFileSync(tar, "utf8"), "precious");
  } finally { for (const d of [src, outDir]) rmSync(d, { recursive: true, force: true }); }
});

test("import refuses a target whose events/ already holds an event, and writes nothing", { tags: ["integration"] }, () => {
  const src = tmp("src"), dst = tmp("dst"), outDir = tmp("out");
  try {
    seedState(src);
    const tar = path.join(outDir, "b.tar.gz");
    assert.equal(machine(src, ["export", tar, "--apply"]).status, 0);
    put(dst, "events/2026-11.jsonl", '{"edge_id":"mine","disposition":"verified"}\n');
    const before = snapshot(dst);
    for (const flags of [[], ["--apply"]]) {
      const r = machine(dst, ["import", tar, ...flags]);
      assert.equal(r.status, 1, `exit ${r.status}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /already holds events/);
      assert.match(r.stdout, /BEFORE any bootstrap/);
    }
    assert.equal(snapshot(dst), before);
  } finally { for (const d of [src, dst, outDir]) rmSync(d, { recursive: true, force: true }); }
});

test("a refused import --apply logs exactly one record and writes nothing else; a dry run logs nothing", { tags: ["integration"] }, () => {
  const src = tmp("src"), dst = tmp("dst"), outDir = tmp("out");
  try {
    seedState(src);
    const tar = path.join(outDir, "b.tar.gz");
    assert.equal(machine(src, ["export", tar, "--apply"]).status, 0);
    put(dst, "events/2026-11.jsonl", '{"edge_id":"mine","disposition":"verified"}\n');
    const before = snapshot(dst);
    const log = path.join(dst, IMPORT_LOG_FILE);
    const dry = machine(dst, ["import", tar]);
    assert.equal(dry.status, 1);
    assert.equal(existsSync(log), false, "a dry run must not write the log");
    const r = machine(dst, ["import", tar, "--apply"]);
    assert.equal(r.status, 1, `exit ${r.status}: ${r.stdout}${r.stderr}`);
    assert.equal(snapshot(dst), before, "nothing but the log may change");
    assert.ok(existsSync(log), "a refused --apply import must log the refusal");
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    assert.equal(lines.length, 1, "exactly one record");
    const rec = JSON.parse(lines[0]);
    assert.match(rec.ts, /^\d{4}-\d\d-\d\dT/);
    assert.equal(rec.event, "import-refused");
    assert.equal(rec.file, path.resolve(tar));
    assert.equal(rec.stateDir, path.resolve(dst));
    assert.deepEqual(rec.cause, { kind: "events-present", eventFiles: 1 });
    assert.match(rec.reason, /already holds events/);
    assert.equal(rec.exitCode, 1);
    assert.deepEqual(readdirSync(dst).sort(), ["events", IMPORT_LOG_FILE]);
  } finally { for (const d of [src, dst, outDir]) rmSync(d, { recursive: true, force: true }); }
});

test("import refuses a tampered sha256 and writes nothing", { tags: ["integration"] }, () => {
  const src = tmp("src"), dst = tmp("dst"), outDir = tmp("out"), edit = tmp("edit");
  try {
    seedState(src);
    const tar = path.join(outDir, "b.tar.gz");
    assert.equal(machine(src, ["export", tar, "--apply"]).status, 0);
    execFileSync("tar", ["-xzf", tar, "-C", edit]);
    writeFileSync(path.join(edit, "costs/2026-11.jsonl"), '{"usd":999999}\n'); // content changed, manifest untouched
    const bad = path.join(outDir, "bad.tar.gz");
    execFileSync("tar", ["-czf", bad, "-C", edit, "."]);
    const before = snapshot(dst);
    const r = machine(dst, ["import", bad, "--apply"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /sha256 differs/);
    assert.match(r.stdout, /costs\/2026-11\.jsonl/);
    assert.equal(snapshot(dst), before);
  } finally { for (const d of [src, dst, outDir, edit]) rmSync(d, { recursive: true, force: true }); }
});

test("import refuses a manifest that names a file outside the bundle set (identity map)", { tags: ["integration"] }, () => {
  const src = tmp("src"), dst = tmp("dst"), outDir = tmp("out"), edit = tmp("edit");
  try {
    seedState(src);
    const tar = path.join(outDir, "b.tar.gz");
    assert.equal(machine(src, ["export", tar, "--apply"]).status, 0);
    execFileSync("tar", ["-xzf", tar, "-C", edit]);
    const body = "planted";
    writeFileSync(path.join(edit, "identity-map.json"), body);
    const m = JSON.parse(readFileSync(path.join(edit, "manifest.json"), "utf8"));
    m.entries.push({ path: "identity-map.json", size: body.length, sha256: createHash("sha256").update(body).digest("hex") });
    writeFileSync(path.join(edit, "manifest.json"), JSON.stringify(m));
    const bad = path.join(outDir, "bad.tar.gz");
    execFileSync("tar", ["-czf", bad, "-C", edit, "."]);
    const r = machine(dst, ["import", bad, "--apply"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /outside the bundle set/);
    assert.ok(!existsSync(path.join(dst, "identity-map.json")));
  } finally { for (const d of [src, dst, outDir, edit]) rmSync(d, { recursive: true, force: true }); }
});

test("import refuses a tar entry that is absolute or contains ..", { tags: ["integration"] }, () => {
  const dst = tmp("dst"), outDir = tmp("out"), work = tmp("work");
  try {
    writeFileSync(path.join(work, "x.txt"), "x");
    const before = snapshot(dst);
    for (const [label, tarArgs] of [
      ["dotdot", ["-czf", path.join(outDir, "dd.tar.gz"), "-C", work, "-s", "|^x.txt|../escape.txt|", "x.txt"]],
      ["absolute", ["-czf", path.join(outDir, "abs.tar.gz"), "-P", "-C", work, "-s", `|^x.txt|${work}/abs.txt|`, "x.txt"]],
    ]) {
      execFileSync("tar", tarArgs); // bsdtar: -s rewrites the member name; -P keeps the leading slash
      const f = path.join(outDir, label === "dotdot" ? "dd.tar.gz" : "abs.tar.gz");
      const listed = execFileSync("tar", ["-tzf", f], { encoding: "utf8" });
      assert.ok(listed.startsWith("/") || listed.includes(".."), `${label}: the fixture tar did not hold the hostile name: ${listed}`);
      const r = machine(dst, ["import", f, "--apply"]);
      assert.equal(r.status, 1, `${label}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /absolute or "\.\." entry/);
    }
    assert.equal(snapshot(dst), before);
    assert.ok(!existsSync(path.join(path.dirname(work), "escape.txt")));
  } finally { for (const d of [dst, outDir, work]) rmSync(d, { recursive: true, force: true }); }
});

test("usage errors exit 2 (secrets itself is covered in machine-secrets.test.mjs)", { tags: ["integration"] }, () => {
  const s = tmp("state");
  try {
    assert.equal(machine(s, ["export"]).status, 2);
    assert.equal(machine(s, ["bogus"]).status, 2);
  } finally { rmSync(s, { recursive: true, force: true }); }
});
