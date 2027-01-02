/**
 * DESK digest section (propagate#278): deskSnapshot() runs the desk check named
 * by PROPAGATE_DESK_CHECK, deskLines() renders it and nextDeskState() keeps the
 * watermark. Stubs only: no network, no store, fake people. The properties under
 * test: a quiet day still says the store was read, every way the check can fail
 * to run says so, and only a delivering run that read the store moves the
 * watermark.
 */
// @size medium — starts processes (bash stubs); run when affected
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.TZ = "UTC";

import {
  deskSnapshotForTest,
  deskLinesForTest,
  nextDeskState,
  snapshotToDigestStateForTest,
  computeDiff,
  formatDigest,
} from "../../digest.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "digest desk ")));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const KEYS = ["PROPAGATE_DESK_CHECK", "PROPAGATE_DESK_ARGS", "PROPAGATE_DESK_RUNNER", "PROPAGATE_DESK_TIMEOUT_MS"];
const NOW = new Date("2026-12-29T09:00:00.000Z");
const PRIOR = { outbox_upto: 10, last_read_at: "2026-12-28T21:00:00.000Z", missed: 0 };
const EMPTY = {
  awaiting_accept: [], needs_verdict: [], accepted_open: [], dev_on_desk: [], overdue: [],
  corrections_without_contest: [], could_not_run: null, outbox_upto: 10, new: [],
};

let n = 0;
/**
 * A fake desk check. It refuses unless --hosted is its first argument, records argv and cwd,
 * and, like the real producer, omits outbox_upto and new unless given --since-outbox.
 */
function stub(payload, { exit = 0, raw, body, hostedFirst = true } = {}) {
  const dir = path.join(root, `case ${++n}`);
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  mkdirSync(path.join(dir, ".git"));
  const script = path.join(dir, "scripts", "desk-check.sh");
  const out = path.join(dir, "out.json");
  writeFileSync(out, raw ?? JSON.stringify(payload ?? EMPTY));
  const bare = path.join(dir, "bare.json");
  const { outbox_upto: _upto, new: _new, ...unflagged } = payload ?? EMPTY;
  writeFileSync(bare, raw ?? JSON.stringify(unflagged));
  const emit = `out="${bare}"; for a in "$@"; do if [ "$a" = "--since-outbox" ]; then out="${out}"; fi; done; cat "$out"; exit ${exit}`;
  const guard = hostedFirst
    ? `if [ "\${1:-}" != "--hosted" ]; then echo '{"could_not_run":{"kind":"other","detail":"first arg is not --hosted"}}'; exit 2; fi`
    : "";
  writeFileSync(
    script,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${dir}/argv"\npwd -P > "${dir}/cwd"\n${guard}\n${body ?? emit}\n`,
  );
  const argv = () => readFileSync(path.join(dir, "argv"), "utf8").split("\n").filter(Boolean);
  return { dir, script, argv, cwd: () => readFileSync(path.join(dir, "cwd"), "utf8").trim() };
}

async function run(script, { prior, env = {} } = {}) {
  const saved = Object.fromEntries([...KEYS, "PATH"].map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  if (script !== null) process.env.PROPAGATE_DESK_CHECK = script;
  Object.assign(process.env, env);
  try {
    const snap = await deskSnapshotForTest(prior, { now: NOW });
    return { snap, lines: deskLinesForTest(snap) };
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A runner on PATH (the runner value is split on spaces, so its own path cannot hold one). */
function runnerEnv(name, body) {
  const dir = path.join(root, `runner ${++n}`);
  mkdirSync(dir);
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path.join(dir, name), 0o755);
  return { PROPAGATE_DESK_RUNNER: `${name} run --`, PATH: `${dir}${path.delimiter}${process.env.PATH}` };
}

const next = (prior, snap, persist = true) => nextDeskState(prior, snap, { persist, now: snap.at });
const row = (outbox_id, person, kind, subject = null, label = null) => ({ outbox_id, person, kind, subject, label });

test("not configured says so on one line", { tags: ["integration"] }, async () => {
  const { lines } = await run(null);
  assert.deepEqual(lines, ["could not run — desk check not configured (set PROPAGATE_DESK_CHECK)"]);
});

test("a missing script is named by basename only", { tags: ["integration"] }, async () => {
  const { lines } = await run(path.join(root, "nowhere", "desk-check.sh"));
  assert.deepEqual(lines, ["could not run at 29 Dec 09:00 — not installed: desk-check.sh not found"]);
});

test("--hosted is the script's first argument, ahead of --since-outbox", { tags: ["integration"] }, async () => {
  const s = stub(EMPTY);
  const { lines } = await run(s.script, { prior: PRIOR });
  assert.deepEqual(s.argv(), ["--hosted", "--since-outbox", "10"], lines.join("\n"));
  assert.equal(s.cwd(), s.dir, "cwd is the script's repository");
});

test("a script that is not given --hosted first is seen to fail", { tags: ["integration"] }, async () => {
  const { lines } = await run(stub(EMPTY).script, { env: { PROPAGATE_DESK_ARGS: "--overdue-days 3" } });
  assert.match(lines[0], /first arg is not --hosted$/);
});

for (const kind of ["credentials", "store_suspended", "schema_mismatch", "timeout", "other"]) {
  test(`could_not_run kind ${kind} is named`, { tags: ["integration"] }, async () => {
    const s = stub({ ...EMPTY, could_not_run: { kind, detail: `detail-${kind}` } }, { exit: 2 });
    const { lines } = await run(s.script);
    assert.deepEqual(lines, [`could not run at 29 Dec 09:00 — ${kind.replace("_", " ")}: detail-${kind}`]);
  });
}

test("a script that outlives the timeout reads as timeout", { tags: ["integration"] }, async () => {
  const s = stub(EMPTY, { body: "exec sleep 5" });
  const { lines } = await run(s.script, { env: { PROPAGATE_DESK_TIMEOUT_MS: "100" } });
  assert.match(lines[0], /— timeout: timed out after 0\.1s$/);
});

test("the runner is prepended, not passed through a shell", { tags: ["integration"] }, async () => {
  const s = stub(EMPTY);
  const env = runnerEnv("fakerun", `[ "$1 $2" = "run --" ] || exit 9; shift 2; exec "$@"`);
  const { lines } = await run(s.script, { prior: PRIOR, env });
  assert.deepEqual(lines, ["quiet (read from the hosted store; nothing new, nothing waiting)"]);
});

test("a runner that is not installed reads as a credentials failure", { tags: ["integration"] }, async () => {
  const { lines } = await run(stub(EMPTY).script, { env: { PROPAGATE_DESK_RUNNER: "no-such-runner-278 run --" } });
  assert.match(lines[0], /— credentials: runner failed: .*ENOENT/);
});

test("a runner with empty stdout reads as a credentials failure", { tags: ["integration"] }, async () => {
  const env = runnerEnv("fakerun", "exit 1");
  const { lines } = await run(stub(EMPTY).script, { env });
  assert.match(lines[0], /— credentials: runner failed: exit 1 with no output$/);
});

test("a runner's stderr beside non-JSON output is the reason", { tags: ["integration"] }, async () => {
  const env = runnerEnv("fakerun", `echo "not json"; echo "token expired" >&2; echo more >&2; exit 1`);
  const { lines } = await run(stub(EMPTY).script, { env });
  assert.match(lines[0], /— credentials: runner failed: token expired$/);
});

test("a detail carries no connection string and no home path, and is cut to 200", { tags: ["integration"] }, async () => {
  const home = ["", "Users", "alice", "x"].join("/");
  const detail = `boom postgresql://u:secret@host/db at ${home}\n${"z".repeat(400)}`;
  const s = stub({ ...EMPTY, could_not_run: { kind: "other", detail } }, { exit: 2 });
  const { snap, lines } = await run(s.script);
  assert.ok(!lines[0].includes("secret") && !lines[0].includes("alice"), lines[0]);
  assert.match(lines[0], /boom <dsn> at <path> z+$/);
  assert.equal(snap.error.detail.length, 200);
});

test("first run: --since-outbox 0, the watermark is recorded and no write is reported as new", { tags: ["integration"] }, async () => {
  // Asked from 0, the producer returns every earlier write; none of them is news.
  const s = stub({ ...EMPTY, outbox_upto: 42, new: [row(7, "alice", "correction"), row(42, "bob", "feedback")] });
  const { snap, lines } = await run(s.script);
  assert.deepEqual(lines, ["new: baseline set at outbox #42 (earlier writes are on /desk)"]);
  assert.deepEqual(s.argv(), ["--hosted", "--since-outbox", "0"]);
  assert.deepEqual(snap.new, []);
  assert.deepEqual(next(undefined, snap), { outbox_upto: 42, last_read_at: NOW.toISOString(), missed: 0 });
});

test("output without outbox_upto is could-not-run", { tags: ["integration"] }, async () => {
  const { outbox_upto, ...without } = EMPTY;
  const { lines } = await run(stub(without).script);
  assert.match(lines[0], /^could not run at .*no outbox_upto/);
});

test("second run: writes grouped by person and kind with refs, and the watermark advances", { tags: ["integration"] }, async () => {
  const fresh = [
    row(11, "bob", "choice", null, "BPHS 11.4"),
    row(12, "alice", "desk_answer", "desk_item:512", "BPHS 26.9"),
    row(13, "alice", "desk_answer", 514),
    row(14, "alice", "desk_answer", 515),
    { ...row(15, "alice", "feedback"), note: "PRIVATE-NOTE" },
    row(16, "alice", "feedback"),
    row(17, "alice", "correction"),
    row(18, "alice", "something_new"),
  ];
  const s = stub({ ...EMPTY, outbox_upto: 18, new: fresh });
  const { snap, lines } = await run(s.script, { prior: PRIOR });
  assert.deepEqual(lines, [
    "new since 28 Dec 21:00: 7 from alice, 1 from bob",
    "  alice  3 desk answers (#512 BPHS 26.9, #514, #515), 2 notes, 1 correction, 1 other",
    "  bob  1 choice (BPHS 11.4)",
  ]);
  assert.ok(!JSON.stringify(snap).includes("PRIVATE-NOTE"));
  assert.equal(next(PRIOR, snap).outbox_upto, 18);
});

test("waiting, drift and overdue lines, in order, never printing a feedback title", { tags: ["integration"] }, async () => {
  const item = (id, age_days, title = "BPHS 7.37") => ({ id, title, age_days });
  const payload = {
    ...EMPTY,
    awaiting_accept: [item("desk_item:498", 6), item("desk_item:499", 1)],
    needs_verdict: [item("feedback:3", 3, "PRIVATE-BODY")],
    accepted_open: [item("desk_item:471", 2)],
    dev_on_desk: [item("desk_item:472", 2)],
    corrections_without_contest: [item("feedback:9", null, "PRIVATE-BODY")],
    overdue: [item("desk_item:440", 8), item("desk_item:431", 9, "BPHS 3.15")],
  };
  const { lines } = await run(stub(payload, { exit: 1 }).script, { prior: PRIOR });
  assert.deepEqual(lines, [
    "waiting on you: 2 answers to accept (oldest 6d: #498 BPHS 7.37), 1 needs a verdict (oldest 3d: feedback #3)",
    "drift: 1 accepted but open on GitHub (#471), 1 dev item on the desk (#472), 1 correction with no challenge (feedback #9)",
    "overdue: 2 (oldest 9d: #431 BPHS 3.15; #440 8d)",
  ]);
});

for (const [name, extra, exit] of [
  ["exit 2 with an otherwise good report", {}, 2],
  ["exit 2 with a non-array new", { new: "x" }, 2],
  ["exit 1 with a non-array new", { new: "x", overdue: [{ id: 1, title: "t", age_days: 1 }] }, 1],
]) {
  test(`failed run (${name}) does not move the watermark`, { tags: ["integration"] }, async () => {
    const s = stub({ ...EMPTY, outbox_upto: 99, ...extra }, { exit });
    const { snap, lines } = await run(s.script, { prior: PRIOR });
    assert.equal(next(PRIOR, snap).outbox_upto, 10, lines.join("\n"));
    assert.equal(next(PRIOR, snap).missed, 1);
    assert.match(lines[0], /^could not run/);
  });
}

test("exit code and lists disagreeing is a broken check", { tags: ["integration"] }, async () => {
  const one = { ...EMPTY, overdue: [{ id: 1, title: "t", age_days: 1 }] };
  assert.match((await run(stub(one).script)).lines[0], /exit 0 but findings/);
  assert.match((await run(stub(EMPTY, { exit: 1 }).script)).lines[0], /exit 1 but no findings/);
});

test("failed then good: the line says how many runs it covers, then missed resets", { tags: ["integration"] }, async () => {
  const bad = await run(stub(EMPTY, { exit: 2 }).script, { prior: PRIOR });
  const after = next(PRIOR, bad.snap);
  assert.deepEqual(after, { ...PRIOR, missed: 1 });
  const s = stub({ ...EMPTY, outbox_upto: 12, new: [row(11, "alice", "feedback"), row(12, "alice", "feedback")] });
  const good = await run(s.script, { prior: after });
  assert.equal(good.lines[0], "new since 28 Dec 21:00 (covers 1 missed run): 2 from alice");
  assert.equal(next(after, good.snap).missed, 0);
});

test("a store that went backwards is re-baselined and said", { tags: ["integration"] }, async () => {
  const { snap, lines } = await run(stub({ ...EMPTY, outbox_upto: 4 }).script, { prior: PRIOR });
  assert.deepEqual(lines, ["store reset: outbox went from 10 to 4; re-baselined, writes before 4 not reported"]);
  assert.equal(next(PRIOR, snap).outbox_upto, 4);
});

for (const id of [10, 13]) {
  test(`a new id ${id} outside (10, 12] is unreadable output`, { tags: ["integration"] }, async () => {
    const s = stub({ ...EMPTY, outbox_upto: 12, new: [row(id, "alice", "feedback")] });
    const { snap, lines } = await run(s.script, { prior: PRIOR });
    assert.match(lines[0], /unreadable output$/);
    assert.equal(next(PRIOR, snap).outbox_upto, 10);
  });
}

test("accepted limit: a row committing below an id already read is never reported", { tags: ["integration"] }, async () => {
  // The producer is asked for ids above the watermark only, so id 9 arriving late is not in its answer.
  const s = stub({ ...EMPTY, outbox_upto: 10 });
  const { lines } = await run(s.script, { prior: PRIOR });
  assert.deepEqual(s.argv().slice(1), ["--since-outbox", "10"]);
  assert.match(lines[0], /^quiet \(/);
});

test("nextDeskState with persist false returns the prior unchanged", { tags: ["integration"] }, async () => {
  const { snap } = await run(stub({ ...EMPTY, outbox_upto: 50 }).script, { prior: PRIOR });
  assert.equal(next(PRIOR, snap, false), PRIOR);
  assert.equal(next(undefined, snap, false), undefined);
});

const digestSnapshot = (desk) => ({
  generatedAt: NOW.toISOString(),
  degraded: false,
  suspiciousMarkers: [],
  watcher: { heartbeatMs: Date.now(), ageSeconds: 10, state: "alive" },
  workspaces: [],
  cross: { name: "cross", root: "/fake", counts: { total: 0, open: 0, done: 0, wontfix: 0 }, malformed: 0, quietDays: 0, openRows: [] },
  duplicateOpenAcrossLedgers: { count: 0, examples: [] },
  plist: { checked: true, mismatched: false },
  desk,
});

test("--stdout and --dry-run runs keep the stored desk state; a delivering run moves it", { tags: ["integration"] }, async () => {
  const { snap } = await run(stub({ ...EMPTY, outbox_upto: 50 }).script, { prior: PRIOR });
  const state = (flags) => snapshotToDigestStateForTest(digestSnapshot(snap), { desk: PRIOR }, flags).desk;
  assert.deepEqual(state({ stdoutOnly: true }), PRIOR, "--stdout moved the watermark");
  assert.deepEqual(state({ dryRun: true }), PRIOR, "--dry-run moved the watermark");
  assert.equal(state({}).outbox_upto, 50);
});

test("runDigest hands the prior desk state and the run's flags on", { tags: ["integration"] }, () => {
  // Source assertions: running runDigest runs every rider in the digest.
  const src = readFileSync(path.join(REPO, "digest.mjs"), "utf8");
  assert.match(src, /buildSnapshot\(indexDb,\s*\{\s*dryRun,\s*priorDesk:\s*prior\?\.desk\s*\}\)/);
  assert.match(src, /snapshotToDigestState\(snapshot,\s*prior,\s*\{\s*dryRun,\s*stdoutOnly\s*\}\)/);
});

test("quiet day: exactly one DESK line, naming the store", { tags: ["integration"] }, async () => {
  const { snap } = await run(stub(EMPTY).script, { prior: PRIOR });
  const prior = { workspaces: {}, cross: { openRows: [] } };
  const diff = computeDiff(digestSnapshot(snap), prior);
  assert.equal(diff.hasChange, false, "the fixture must be a quiet day");
  const desk = formatDigest(diff).split("\n").filter((l) => l.includes("DESK") || l.includes("quiet ("));
  assert.deepEqual(desk, ["DESK: quiet (read from the hosted store; nothing new, nothing waiting)"]);

  const env = { PROPAGATE_DESK_ARGS: "" };
  const local = await run(stub(EMPTY, { hostedFirst: false }).script, { prior: PRIOR, env });
  assert.deepEqual(local.lines, ["quiet (read from the local store; nothing new, nothing waiting)"]);
});

test("a full digest prints DESK as a section", { tags: ["integration"] }, async () => {
  const { snap } = await run(stub({ ...EMPTY, outbox_upto: 11, new: [row(11, "alice", "feedback")] }).script, { prior: PRIOR });
  const text = formatDigest(computeDiff(digestSnapshot(snap), null));
  assert.match(text, /\nDESK:\n {2}new since 28 Dec 21:00: 1 from alice\n {4}alice {2}1 note\n/);
});

test("50 items: every line stays within 280 characters and says +N more", { tags: ["integration"] }, async () => {
  const fresh = Array.from({ length: 50 }, (_, i) =>
    row(11 + i, `person-${"p".repeat(20)}-${i % 25}`, "desk_answer", i, "L".repeat(80)));
  const many = Array.from({ length: 50 }, (_, i) => ({ id: `desk_item:${i}`, title: "T".repeat(200), age_days: i }));
  const payload = { ...EMPTY, outbox_upto: 100, new: [...fresh, ...Array.from({ length: 40 }, (_, i) => row(61 + i, "alice", "desk_answer", i, "L".repeat(80)))],
    awaiting_accept: many, needs_verdict: many, accepted_open: many, dev_on_desk: many, overdue: many, corrections_without_contest: many };
  const { snap } = await run(stub(payload, { exit: 1 }).script, { prior: PRIOR });
  const out = formatDigest(computeDiff(digestSnapshot(snap), null)).split("\n");
  const section = out.slice(out.findIndex((l) => l === "DESK:"));
  assert.ok(section.length > 5, "the fixture must reach the DESK section");
  for (const l of section) assert.ok(l.length <= 280, `${l.length}: ${l}`);
  assert.match(section.join("\n"), /\+\d+ more/);
  assert.match(section.join("\n"), /40 desk answers \(#0 L+, #1 L+, #2 L+, \+37 more\)/);
});

test("--install carries the four desk variables into the digest plist, only when set", { tags: ["integration"] }, () => {
  const state = mkdtempSync(path.join(root, "plist "));
  const script = `import(${JSON.stringify(pathToFileURL(path.join(REPO, "lib", "core", "plist.mjs")).href)})`
    + ".then(async (m) => process.stdout.write((await m.writeDigestPlist()).path))";
  const install = (extra) => {
    const env = { ...hermeticEnv(), PROPAGATE_STATE_DIR: state, PROPAGATE_SEARCH_ROOTS: state };
    for (const k of KEYS) delete env[k];
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...env, ...extra } });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.startsWith(state), `the plist must be written under the scoped state dir: ${r.stdout}`);
    return readFileSync(r.stdout, "utf8");
  };
  assert.doesNotMatch(install({}), /PROPAGATE_DESK/);
  const xml = install({
    PROPAGATE_DESK_CHECK: "/a b/desk.sh", PROPAGATE_DESK_ARGS: "--hosted",
    PROPAGATE_DESK_RUNNER: "doppler run --", PROPAGATE_DESK_TIMEOUT_MS: "400000",
  });
  for (const [k, v] of [["CHECK", "/a b/desk.sh"], ["ARGS", "--hosted"], ["RUNNER", "doppler run --"], ["TIMEOUT_MS", "400000"]]) {
    assert.ok(xml.includes(`<key>PROPAGATE_DESK_${k}</key>\n    <string>${v}</string>`), k);
  }
});
