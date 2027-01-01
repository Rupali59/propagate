/**
 * lib/board/fields.mjs (propagate#460): the REST layer, through a stub gh. Fake board numbers and a fake owner throughout.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { GhError, FieldRefusal, addItem, linkedBoards, listItems, readFields, setFields } from "../../lib/board/fields.mjs";
import { defaultGh } from "../../lib/board/fields.mjs";
import { fail, fieldsFixture, itemFixture, makeBoardStub, ok } from "../helpers/board-gh-stub.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

const OWNER = "fake-owner";
const noSleep = () => {};
const io = (stub, extra = {}) => ({ gh: defaultGh(stub.env), sleep: noSleep, ...extra });

test("readFields: name -> {id, type, options by name}, taking option names from name.raw", { tags: ["unit"] }, () => {
  const stub = makeBoardStub([{ match: "^GET /users/.*/fields", responses: [ok(fieldsFixture())] }]);
  const f = readFields(OWNER, 901, io(stub));
  assert.equal(f.Status.id, 2);
  assert.equal(f.Status.type, "single_select");
  assert.deepEqual(Object.keys(f.Status.options), ["Backlog", "Ready", "Done"]);
  assert.equal(f.Minutes.type, "number");
  assert.deepEqual(f.Minutes.options, {});
  assert.match(stub.calls()[0].path, /^\/users\/fake-owner\/projectsV2\/901\/fields\?per_page=50$/);
});

test("setFields: ONE PATCH with every field, resolved by option name", { tags: ["unit"] }, () => {
  const stub = makeBoardStub([{ match: "^GET .*/fields", responses: [ok(fieldsFixture())] }, { match: "^PATCH ", responses: [ok({})] }]);
  const r = setFields(OWNER, 901, 555, { Status: "Backlog", Goal: "Parked", Minutes: 12 }, io(stub));
  assert.equal(r.written, 3);
  const patches = stub.calls().filter((c) => c.method === "PATCH");
  assert.equal(patches.length, 1);
  assert.equal(patches[0].path, "/users/fake-owner/projectsV2/901/items/555");
  assert.deepEqual(JSON.parse(patches[0].input), { fields: [{ id: 2, value: "o-status-backlog" }, { id: 5, value: "o-goal-parked" }, { id: 8, value: 12 }] });
});

test("setFields: an option name the board lacks is a REFUSAL naming the options, and nothing is written", { tags: ["unit"] }, () => {
  const stub = makeBoardStub([{ match: "^GET .*/fields", responses: [ok(fieldsFixture())] }, { match: "^PATCH ", responses: [ok({})] }]);
  assert.throws(() => setFields(OWNER, 901, 555, { Status: "Backlog", Goal: "Nonexistent" }, io(stub)), (e) => {
    assert.ok(e instanceof FieldRefusal);
    assert.match(e.message, /board 901 field Goal has no option "Nonexistent"; its options are: G1, Parked/);
    assert.deepEqual(e.available, ["G1", "Parked"]);
    return true;
  });
  assert.deepEqual(stub.writes(), [], "a refused value must not send even the valid half");
  assert.throws(() => setFields(OWNER, 901, 555, { NoSuchField: "x" }, io(stub)), /has no field "NoSuchField"; it has: /);
  assert.deepEqual(stub.writes(), []);
});

test("addItem: POST with the issue's numeric REST id and type Issue", { tags: ["unit"] }, () => {
  const stub = makeBoardStub([{ match: "^POST /users/.*/items", responses: [ok({ id: 777 })] }]);
  assert.equal(addItem(OWNER, 901, 123456, io(stub)), 777);
  const c = stub.calls()[0];
  assert.equal(c.path, "/users/fake-owner/projectsV2/901/items");
  assert.deepEqual(JSON.parse(c.input), { type: "Issue", id: 123456 });
});

test("listItems: flattens the slurped pages and asks for the fields by numeric id", { tags: ["unit"] }, () => {
  const a = itemFixture({ id: 1, number: 11, v: { Status: "Backlog" } });
  const b = itemFixture({ id: 2, number: 12, state: "closed", v: { Status: "Done", Minutes: 5 } });
  const stub = makeBoardStub([{ match: "^GET .*/items", responses: [ok([[a], [b]])] }]);
  const items = listItems(OWNER, 901, { fieldIds: [2, 3], ...io(stub) });
  assert.deepEqual(items.map((i) => [i.number, i.state, i.values.Status, i.values.Minutes, i.repo]), [[11, "open", "Backlog", null, "o/r"], [12, "closed", "Done", 5, "o/r"]]);
  const argv = stub.calls()[0].argv;
  assert.ok(argv.includes("--paginate") && argv.includes("--slurp"));
  assert.match(stub.calls()[0].path, /per_page=100&fields\[\]=2&fields\[\]=3$/);
});

test("a 502 is retried and then succeeds; the backoff grows", { tags: ["unit"] }, () => {
  const stub = makeBoardStub([{ match: "^GET .*/fields", responses: [fail(502), fail(504), ok(fieldsFixture())] }]);
  const waits = [];
  const f = readFields(OWNER, 901, { gh: defaultGh(stub.env), sleep: (ms) => waits.push(ms) });
  assert.ok(f.Status);
  assert.equal(stub.calls().length, 3);
  assert.deepEqual(waits, [250, 500]);
});

test("three 502s are retried three times (4 calls) and then fail NAMED, with the attempts", { tags: ["unit"] }, () => {
  const stub = makeBoardStub([{ match: "^GET .*/fields", responses: [fail(502)] }]);
  assert.throws(() => readFields(OWNER, 901, io(stub)), (e) => {
    assert.ok(e instanceof GhError);
    assert.match(e.message, /read fields of board 901 failed after 4 attempts/);
    assert.equal(e.httpStatus, 502);
    assert.equal(e.attempts, 4);
    return true;
  });
  assert.equal(stub.calls().length, 4);
});

test("a non-502 failure is not retried", { tags: ["unit"] }, () => {
  const stub = makeBoardStub([{ match: "^GET .*/fields", responses: [fail(404, "Not Found")] }]);
  assert.throws(() => readFields(OWNER, 901, io(stub)), /after 1 attempt: gh: Not Found \(HTTP 404\)/);
  assert.equal(stub.calls().length, 1);
});

test("linkedBoards: the boards of the repo; a failed read is {error}, never []", { tags: ["unit"] }, () => {
  const good = makeBoardStub([{ match: "graphql", responses: [ok({ data: { repository: { projectsV2: { nodes: [{ number: 901, title: "T", closed: false, owner: { login: OWNER } }, { number: 902, title: "old", closed: true, owner: { login: OWNER } }] } } } })] }]);
  assert.deepEqual(linkedBoards(OWNER, "r", io(good)), { boards: [{ number: 901, title: "T", owner: OWNER }] });

  const down = makeBoardStub([{ match: "graphql", responses: [fail(403, "API rate limit exceeded")] }]);
  const r = linkedBoards(OWNER, "r", io(down));
  assert.ok(r.error && !("boards" in r), JSON.stringify(r));
  assert.match(r.error, /rate limit/);

  const odd = makeBoardStub([{ match: "graphql", responses: [ok({ data: { repository: null } })] }]);
  assert.ok(linkedBoards(OWNER, "r", io(odd)).error, "an answer with no projectsV2 is an error, not an empty list");
});

test("readFields: a list that names no field is a blind read and throws, never an empty map", { tags: ["unit"] }, () => {
  const stub = makeBoardStub([{ match: "^GET .*/fields", responses: [ok([])] }]);
  assert.throws(() => readFields(OWNER, 901, io(stub)), /named no field; the read has gone blind/);
});
