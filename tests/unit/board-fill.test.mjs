/**
 * `propagate board fill` (propagate#460): lib/board/fill.mjs and cli/board.mjs through a stub gh that records every call.
 * Board numbers are fakes (901, 902); nothing here reaches GitHub, and no name or path of a real machine appears.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boardCmd } from "../../cli/board.mjs";
import { fail, fieldsFixture, itemFixture, makeBoardStub, ok } from "../helpers/board-gh-stub.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

const OWNER = "fake-owner";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIELD_ID = { Status: 2, Size: 3, Priority: 4, Goal: 5, Model: 6, "Item type": 7, Minutes: 8, Tokens: 9 };

/** Routes for one board 901. `reads` is the list of item sets, one per read (the last repeats). */
function routes({ fields = fieldsFixture(), reads, patch = [ok({})], board = 901 }) {
  return [
    { match: `^GET /users/${OWNER}/projectsV2/${board}/fields`, responses: [ok(fields)] },
    { match: `^GET /users/${OWNER}/projectsV2/${board}/items`, responses: reads.map((items) => ok([items])) },
    { match: `^PATCH /users/${OWNER}/projectsV2/${board}/items/`, responses: patch },
  ];
}

async function run(stub, args, inject = {}) {
  const out = [];
  const err = [];
  const code = await boardCmd(args, { out: (s) => out.push(s), err: (s) => err.push(s), env: stub.env, sleep: () => {}, boardDefaults: null, ...inject });
  return { code, out: out.join("\n"), err: err.join("\n"), json: args.includes("--json") ? JSON.parse(out.join("\n")) : null };
}
const base = (extra) => ["fill", "--owner", OWNER, ...extra];

// An open item with every field set, and a closed one with the closed fields set.
const full = (id, n) => itemFixture({ id, number: n, v: { Status: "Ready", Size: "S", Priority: "P2", Goal: "G1", Model: "Sonnet" } });
const fullClosed = (id, n) => itemFixture({ id, number: n, state: "closed", v: { Status: "Done", Size: "S", Priority: "P2", Goal: "G1", Model: "Sonnet", Minutes: 3, Tokens: 9 } });
const gappy = (id, n, v = {}) => itemFixture({ id, number: n, v });

test("a dry run writes nothing: the call log has no POST or PATCH, in the gap case", { tags: ["integration"] }, async () => {
  const stub = makeBoardStub(routes({ reads: [[gappy(1, 11), gappy(2, 12, { Size: "S" })]] }));
  for (const flag of [[], ["--check"]]) {
    const r = await run(stub, base(["--board", "901", ...flag, "--json"]));
    assert.equal(r.code, 1, "gaps remain");
    assert.equal(r.json.applied, false);
    assert.equal(r.json.boards[0].would_write, 2);
  }
  assert.deepEqual(stub.writes(), [], "no write call without --apply");
  assert.ok(stub.calls().length >= 4, "it did read the board");
});

test("a dry run over a board with nothing empty writes nothing and exits 0", { tags: ["integration"] }, async () => {
  const stub = makeBoardStub(routes({ reads: [[full(1, 11), fullClosed(2, 12)]] }));
  const r = await run(stub, base(["--board", "901", "--json"]));
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.boards[0].empty, {});
  assert.deepEqual(stub.writes(), []);
  assert.match((await run(stub, base(["--board", "901"]))).out, /nothing is empty/);
});

test("--apply writes only the EMPTY fields: a field with a value gets no PATCH, and a full item none at all", { tags: ["integration"] }, async () => {
  // item 1: Status set, everything the rule fills empty except Status. item 2: nothing empty. item 3: closed, all empty.
  const items = [gappy(1, 11, { Status: "Ready", Size: "S" }), full(2, 12), itemFixture({ id: 3, number: 13, state: "closed", v: { Size: "S" } })];
  const stub = makeBoardStub(routes({ reads: [items, [full(1, 11), full(2, 12), fullClosed(3, 13)]] }));
  const defaults = writeDefaults();
  const r = await run(stub, base(["--board", "901", "--apply", "--json"]), { boardDefaults: defaults });
  const patches = stub.writes();
  assert.deepEqual(patches.map((p) => p.method), ["PATCH", "PATCH"], "item 2 is full and gets nothing");
  const body = (p) => JSON.parse(p.input).fields.map((f) => f.id).sort();
  const byItem = Object.fromEntries(patches.map((p) => [p.path.split("/").pop(), body(p)]));
  assert.deepEqual(byItem["1"], [FIELD_ID.Goal, FIELD_ID.Model], "Status already had a value: not in the PATCH");
  assert.deepEqual(byItem["3"], [FIELD_ID.Status, FIELD_ID.Goal, FIELD_ID.Model].sort());
  assert.ok(!("2" in byItem));
  assert.equal(r.json.boards[0].written, 2);
  assert.equal(r.json.applied, true);
  const closedStatus = JSON.parse(patches[1].input).fields.find((f) => f.id === FIELD_ID.Status);
  assert.equal(closedStatus.value, "o-status-done", "a closed item gets Done");
  const openStatus = JSON.parse(stub.writes()[0].input);
  assert.ok(!openStatus.fields.some((f) => f.id === FIELD_ID.Status));
});

test("an open item gets Backlog, and --apply re-reads: what is still empty is printed, exit 0 when none", { tags: ["integration"] }, async () => {
  const stub = makeBoardStub(routes({ reads: [[gappy(1, 11, { Size: "S", Priority: "P1", Model: "Opus" })], [gappy(1, 11, { Status: "Backlog", Goal: "Parked", Size: "S", Priority: "P1", Model: "Opus" })]] }));
  const r = await run(stub, base(["--board", "901", "--apply", "--json"]));
  const body = JSON.parse(stub.writes()[0].input);
  assert.deepEqual(body.fields, [{ id: FIELD_ID.Status, value: "o-status-backlog" }, { id: FIELD_ID.Goal, value: "o-goal-parked" }]);
  assert.deepEqual(r.json.boards[0].empty, {});
  assert.equal(r.code, 0);
  const gets = stub.calls().filter((c) => /\/items\?/.test(c.path));
  assert.equal(gets.length, 2, "one read before the write and one after");
});

test("--apply: a write that did not land stays in 'still empty' and exits 1", { tags: ["integration"] }, async () => {
  const stuck = gappy(1, 11, { Size: "S", Priority: "P1", Model: "Opus" });
  const stub = makeBoardStub(routes({ reads: [[stuck], [stuck]] }));
  const r = await run(stub, base(["--board", "901", "--apply", "--json"]));
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.boards[0].empty, { Status: 1, Goal: 1 });
});

test("an unknown option name is REFUSED, naming the board's options, and nothing is written for it", { tags: ["integration"] }, async () => {
  const fields = fieldsFixture({ statusOptions: ["Ready", "Done"], goalOptions: ["G1"] }); // no Backlog, no Parked
  const stub = makeBoardStub(routes({ fields, reads: [[gappy(1, 11, { Size: "S", Priority: "P1", Model: "Opus" })]] }));
  const r = await run(stub, base(["--board", "901", "--apply", "--json"]));
  assert.deepEqual(stub.writes(), []);
  assert.equal(r.code, 1);
  const refused = r.json.boards[0].refused;
  assert.deepEqual(refused.map((x) => x.field).sort(), ["Goal", "Status"]);
  assert.match(refused.find((x) => x.field === "Status").reason, /has no option "Backlog"; its options are: Ready, Done/);
  const text = await run(stub, base(["--board", "901"]));
  assert.match(text.out, /REFUSED o\/r#11 Status: .*Ready, Done/);
});

test("a failed board read is exit 2 and the JSON says which board", { tags: ["integration"] }, async () => {
  const stub = makeBoardStub([
    ...routes({ reads: [[full(1, 11)]] }),
    { match: `^GET /users/${OWNER}/projectsV2/902/fields`, responses: [fail(404, "Not Found")] },
  ]);
  const r = await run(stub, base(["--board", "901", "--board", "902", "--json"]));
  assert.equal(r.code, 2, "never a 0, even though board 901 is clean");
  assert.equal(r.json.ok, false);
  const bad = r.json.boards.find((b) => b.board === 902);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /read fields of board 902 failed/);
  assert.equal(r.json.boards.find((b) => b.board === 901).ok, true);
  const text = await run(stub, base(["--board", "902"]));
  assert.equal(text.code, 2);
  assert.match(text.err, /board 902: READ FAILED/);
});

test("a 502 on a read is retried and the run succeeds; three 502s in a row give a named failure", { tags: ["integration"] }, async () => {
  const waits = [];
  const flaky = makeBoardStub([
    { match: `^GET .*/fields`, responses: [ok(fieldsFixture())] },
    { match: `^GET .*/items`, responses: [fail(502), ok([[full(1, 11)]])] },
  ]);
  const good = await run(flaky, base(["--board", "901", "--json"]), { sleep: (ms) => waits.push(ms) });
  assert.equal(good.code, 0);
  assert.deepEqual(waits, [250]);

  const dead = makeBoardStub([{ match: `^GET .*/fields`, responses: [fail(502)] }]);
  const r = await run(dead, base(["--board", "901", "--json"]));
  assert.equal(r.code, 2);
  assert.match(r.json.boards[0].error, /failed after 4 attempts/);
  assert.equal(dead.calls().length, 4);
});

test("Size and Priority are never written: they are listed as gaps, even on --apply", { tags: ["integration"] }, async () => {
  const stub = makeBoardStub(routes({ reads: [[gappy(1, 11), gappy(2, 12, { Status: "Ready", Goal: "G1", Model: "Opus" })], [gappy(1, 11, { Status: "Backlog", Goal: "Parked" }), gappy(2, 12, { Status: "Ready", Goal: "G1", Model: "Opus" })]] }));
  const r = await run(stub, base(["--board", "901", "--apply", "--json"]));
  for (const w of stub.writes()) {
    const ids = JSON.parse(w.input).fields.map((f) => f.id);
    assert.ok(!ids.includes(FIELD_ID.Size) && !ids.includes(FIELD_ID.Priority), `wrote a judged field: ${w.input}`);
  }
  assert.deepEqual(r.json.boards[0].gaps.Size, ["o/r#11", "o/r#12"]);
  assert.deepEqual(r.json.boards[0].gaps.Priority, ["o/r#11", "o/r#12"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.boards[0].empty.Size, 2);
  assert.equal(r.json.boards[0].empty.Priority, 2);
});

test("an unset boardDefaults leaves Model empty with a reason; a set one fills it from the module", { tags: ["integration"] }, async () => {
  const withSize = gappy(1, 11, { Status: "Ready", Goal: "G1", Size: "S", Priority: "P1" });
  const noSize = gappy(2, 12, { Status: "Ready", Goal: "G1", Priority: "P1" });
  const stub = makeBoardStub(routes({ reads: [[withSize, noSize]] }));
  const unset = await run(stub, base(["--board", "901", "--apply", "--json"]));
  assert.deepEqual(stub.writes(), [], "no Model was guessed");
  assert.match(unset.json.defaults, /boardDefaults not configured/);
  assert.deepEqual(unset.json.boards[0].gaps.Model, { "boardDefaults not configured: set PROPAGATE_BOARD_DEFAULTS or integrations.boardDefaults": 1, "Size is not set": 1 });
  assert.equal(unset.json.boards[0].empty.Model, 2);
  assert.match((await run(stub, base(["--board", "901"]))).out, /Model not filled for 1: boardDefaults not configured/);

  const stub2 = makeBoardStub(routes({ reads: [[withSize, noSize]] }));
  const set = await run(stub2, base(["--board", "901", "--apply", "--json"]), { boardDefaults: writeDefaults() });
  const w = stub2.writes();
  assert.equal(w.length, 1, "only the item with a Size gets a Model");
  assert.deepEqual(JSON.parse(w[0].input).fields, [{ id: FIELD_ID.Model, value: "o-model-sonnet" }]);
  assert.deepEqual(set.json.boards[0].gaps.Model, { "Size is not set": 1 });
});

test("a boardDefaults path that cannot be loaded is a stated reason, not a crash and not a guess", { tags: ["integration"] }, async () => {
  const stub = makeBoardStub(routes({ reads: [[gappy(1, 11, { Size: "S" })]] }));
  const r = await run(stub, base(["--board", "901", "--json"]), { boardDefaults: "/nonexistent/defaults.mjs" });
  assert.match(r.json.defaults, /boardDefaults could not be loaded/);
  assert.equal(r.code, 1);
});

test("Minutes and Tokens on closed items are 'unmeasured', counted and never filled or counted as gaps", { tags: ["integration"] }, async () => {
  const closed = itemFixture({ id: 1, number: 11, state: "closed", v: { Status: "Done", Size: "S", Priority: "P2", Goal: "G1", Model: "Sonnet" } });
  const stub = makeBoardStub(routes({ reads: [[closed, full(2, 12)]] }));
  const r = await run(stub, base(["--board", "901", "--apply", "--json"]));
  assert.deepEqual(stub.writes(), []);
  assert.deepEqual(r.json.boards[0].unmeasured, { Minutes: 1, Tokens: 1 });
  assert.equal(r.code, 0, "unmeasured cost is reported, not a field gap");
});

test("--all lists the owner's open boards over REST and reads each; none listed is exit 2, not a clean run", { tags: ["integration"] }, async () => {
  const stub = makeBoardStub([
    { match: `^GET /users/${OWNER}/projectsV2\\?per_page`, responses: [ok([[{ number: 901, title: "A" }, { number: 902, title: "B", closed_at: "2026-01-01" }]])] },
    ...routes({ reads: [[full(1, 11)]] }),
  ]);
  const r = await run(stub, base(["--all", "--json"]));
  assert.deepEqual(r.json.boards.map((b) => b.board), [901], "the closed board is not read");
  assert.equal(r.code, 0);

  const none = makeBoardStub([{ match: `^GET /users/${OWNER}/projectsV2\\?per_page`, responses: [ok([[]])] }]);
  const blind = await run(none, base(["--all", "--json"]));
  assert.equal(blind.code, 2);
  assert.match(blind.json.error, /gone blind/);
});

test("argument errors are exit 2 and call gh not at all", { tags: ["integration"] }, async () => {
  const stub = makeBoardStub([]);
  for (const args of [["fill"], ["fill", "--board", "901", "--all"], ["fill", "--board", "x"], ["fill", "--board", "901", "--check", "--apply"], ["fill", "--board", "901", "--bogus"], ["nope"], []]) {
    const r = await run(stub, args);
    assert.equal(r.code, 2, args.join(" "));
  }
  assert.equal(stub.calls().length, 0);
});

test("end to end through cli.mjs: a dry run exits 1 on gaps, prints them, and writes nothing", { tags: ["integration"] }, () => {
  const stub = makeBoardStub(routes({ reads: [[gappy(1, 11, { Size: "S" })]] }));
  const r = spawnSync(process.execPath, [path.join(ROOT, "cli.mjs"), "board", "fill", "--board", "901", "--owner", OWNER], { encoding: "utf8", env: { ...hermeticEnv(), ...stub.env, PROPAGATE_STATE_DIR: mkdtempSync(path.join(tmpdir(), "bf-state-")), PROPAGATE_BOARD_DEFAULTS: "" } });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /board 901: 1 items, 1 with a rule fill/);
  assert.match(r.stdout, /dry run: nothing was written/);
  assert.deepEqual(stub.writes(), []);
});

/** A boardDefaults module on disk, shaped like the one the hub supplies. Generic: no real board numbers. */
function writeDefaults() {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "bf-defaults-")), "defaults.mjs");
  writeFileSync(file, `export const goalsFor = (b) => (b === 901 ? ["G1", "Parked"] : null);\nexport const defaultModel = (type, size, body) => (size === "XS" ? "Haiku" : "Sonnet");\n`);
  return file;
}

test("--apply reports the RE-READ: `empty` is the board after the writes, `empty_before` the board before (propagate#460)", { tags: ["integration"] }, async () => {
  // A STATEFUL stub: the items endpoint answers with gappy items until the first PATCH, then with filled ones.
  const before = [gappy(1, 11, { Size: "S", Priority: "P1", Model: "Opus" }), gappy(2, 12, { Size: "S", Priority: "P1", Model: "Opus" })];
  const after = [gappy(1, 11, { Status: "Backlog", Goal: "Parked", Size: "S", Priority: "P1", Model: "Opus" }), gappy(2, 12, { Status: "Backlog", Goal: "Parked", Size: "S", Priority: "P1", Model: "Opus" })];
  const r0 = routes({ reads: [before] });
  r0[1].afterWrite = [ok([after])];
  const stub = makeBoardStub(r0);
  const r = await run(stub, base(["--board", "901", "--apply", "--json"]));
  const b = r.json.boards[0];
  assert.deepEqual(b.empty_before, { Status: 2, Goal: 2 }, "the counts from before the writes");
  assert.deepEqual(b.empty, {}, "the counts the board has now");
  assert.notDeepEqual(b.empty, b.empty_before);
  assert.deepEqual(b.gaps.Model, {}, "gaps come from the re-read too");
  assert.equal(r.code, 0);
  // and a dry run has no empty_before: there is nothing to compare
  const dry = await run(makeBoardStub(routes({ reads: [before] })), base(["--board", "901", "--json"]));
  assert.equal("empty_before" in dry.json.boards[0], false);
});
