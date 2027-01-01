/**
 * The `day close` board-fields row (propagate#460, lane L3): open-item gaps per board and per field, a named failed read,
 * and NO field write under `day close --apply`. Boards 901 and 902 and the owner are fakes; a stub `gh` records every call.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dayCmd } from "../../cli/day.mjs";
import { boardFieldsRow, readBoardFields, summariseBoardFields } from "../../lib/board/day-row.mjs";
import { collectWaiting, renderWaiting } from "../../lib/report/waiting.mjs";
import { fail, fieldsFixture, itemFixture, makeBoardStub, ok } from "../helpers/board-gh-stub.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

const OWNER = "fake-owner";
const full = (id, n) => itemFixture({ id, number: n, v: { Status: "Ready", Size: "S", Priority: "P2", Goal: "G1", Model: "Sonnet" } });
const gappy = (id, n, v = {}, state = "open") => itemFixture({ id, number: n, state, v });
const tmp = () => mkdtempSync(path.join(tmpdir(), "day-bf-"));

/** Routes: the owner's two open boards, each with fields and items. `items` maps board number to its item list. */
function stubFor(items, extra = []) {
  const routes = [...extra];
  for (const n of Object.keys(items)) {
    routes.push({ match: `^GET /users/${OWNER}/projectsV2/${n}/fields`, responses: [ok(fieldsFixture())] });
    routes.push({ match: `^GET /users/${OWNER}/projectsV2/${n}/items`, responses: [ok([items[n]])] });
    routes.push({ match: `^PATCH /users/${OWNER}/projectsV2/${n}/items/`, responses: [ok({})] });
  }
  routes.push({ match: `^GET /users/${OWNER}/projectsV2\\?per_page`, responses: [ok([Object.keys(items).map((n) => ({ number: Number(n), title: `B${n}` }))])] });
  return makeBoardStub(routes);
}
const read = (stub) => readBoardFields({ owner: OWNER, env: stub.env, sleep: () => {}, boardDefaults: null });

async function close(stub, args, over = {}) {
  const lines = [];
  const dir = tmp();
  const code = await dayCmd(args, {
    goalFiles: [], out: (s) => lines.push(s), err: () => {}, now: Date.UTC(2026, 10, 29), samplesRaw: "", widget: null, widgetDir: tmp(), laneRows: [],
    fetcher: { graphql: async () => { throw new Error("offline"); } }, stateDirPath: dir, sleep: async () => {},
    boardFill: { owner: OWNER, env: stub.env, sleep: () => {}, boardDefaults: null }, ...over,
  });
  return { code, dir, text: lines.join("\n") };
}

test("gaps on open items become a row with per-board and per-field counts; closed items are not counted", { tags: ["component"] }, async () => {
  const stub = stubFor({
    901: [gappy(1, 11), gappy(2, 12, { Size: "S" }), gappy(3, 13, {}, "closed"), full(4, 14)],
    902: [full(5, 15)],
  });
  const sum = await read(stub);
  assert.equal(sum.ok, true);
  assert.equal(sum.boardsRead, 2);
  assert.deepEqual(sum.perBoard, [{ board: 901, counts: { Size: 1, Priority: 2, Goal: 2, Model: 2, Status: 2 } }], "the closed item adds nothing");
  assert.deepEqual(sum.totals, { Size: 1, Priority: 2, Goal: 2, Model: 2, Status: 2 });
  const row = boardFieldsRow(sum, { date: "2026-11-29" });
  assert.equal(row.kind, "board-fields");
  assert.match(row.what, /board 901: Size 1, Priority 2, Goal 2, Model 2, Status 2/);
  assert.match(row.recommendation, /propagate board fill --all --apply/);
  assert.deepEqual(stub.writes(), [], "reading writes nothing");

  // end to end: the printed section, and `waiting` shows the row the close left behind
  const r = await close(stub, ["close"]);
  assert.match(r.text, /board fields: 9 empty field value\(s\) on open items \(2 boards read\)/);
  assert.match(r.text, /board 901: Size 1, Priority 2, Goal 2, Model 2, Status 2/);
  assert.match(r.text, /by field: Size 1, Priority 2, Goal 2, Model 2, Status 2/);
  const errors = [];
  const w = collectWaiting({ gh: () => ({ status: 1, stdout: "", stderr: "x" }), repos: [], reviewsRoot: undefined, stateDirPath: r.dir });
  assert.ok(w.rows.some((x) => x.kind === "board-fields" && /board 901/.test(x.what)), "waiting shows the row");
  assert.ok(renderWaiting({ ...w, errors }).join("\n").includes("[board-fields]"));
});

test("no gaps: no row, and the section says so with the number of boards read", { tags: ["component"] }, async () => {
  const stub = stubFor({ 901: [full(1, 11), gappy(2, 12, {}, "closed")], 902: [full(3, 13)] });
  const sum = await read(stub);
  assert.equal(boardFieldsRow(sum), null);
  const r = await close(stub, ["close"]);
  assert.match(r.text, /board fields: no open-item gaps \(2 boards read\)/);
  const w = collectWaiting({ gh: () => ({ status: 1, stdout: "", stderr: "x" }), repos: [], reviewsRoot: undefined, stateDirPath: r.dir });
  assert.ok(!w.rows.some((x) => x.kind === "board-fields"), "a clean close clears the row");
});

test("a board that could not be read is NAMED and is never a clean 0", { tags: ["component"] }, async () => {
  const stub = stubFor({ 901: [full(1, 11)], 902: [full(2, 12)] }, [{ match: `^GET /users/${OWNER}/projectsV2/902/fields`, responses: [fail(404, "Not Found")] }]);
  const sum = await read(stub);
  assert.equal(sum.ok, false);
  assert.equal(sum.boardsRead, 1);
  assert.equal(sum.failed[0].board, 902);
  const row = boardFieldsRow(sum);
  assert.ok(row, "a failed read is a row even with no gaps");
  assert.match(row.what, /board 902 COULD NOT BE READ/);
  const r = await close(stub, ["close"]);
  assert.match(r.text, /board 902 COULD NOT BE READ/);
  assert.match(r.text, /incomplete: a read failed, so this is not a clean result/);
  assert.doesNotMatch(r.text, /no open-item gaps/);
});

test("a listing that failed is named too, not read as no boards", { tags: ["component"] }, async () => {
  const stub = makeBoardStub([{ match: `^GET /users/${OWNER}/projectsV2\\?per_page`, responses: [ok([[]])] }]);
  const sum = await read(stub);
  assert.equal(sum.ok, false);
  assert.match(sum.failed[0].error, /gone blind/);
  assert.ok(boardFieldsRow(sum));
});

test("day close --apply makes NO field write: the stub's call log has no non-GET call", { tags: ["component"] }, async () => {
  const stub = stubFor({ 901: [gappy(1, 11), gappy(2, 12, { Size: "S" })] });
  for (const args of [["close"], ["close", "--apply"]]) {
    const r = await close(stub, args);
    assert.match(r.text, /board fields: 9 empty field value\(s\) on open items/);
  }
  assert.ok(stub.calls().length > 0, "it did read the boards");
  assert.deepEqual(stub.writes(), [], "no PATCH or POST, with or without --apply");
});

test("summariseBoardFields counts nothing from a board with no open_empty, and a failed one is not counted as read", { tags: ["component"] }, () => {
  const s = summariseBoardFields({ boards: [{ board: 1, ok: true }, { board: 2, ok: false, error: "boom" }] });
  assert.equal(s.boardsRead, 1);
  assert.equal(s.ok, false);
  assert.deepEqual(s.failed, [{ board: 2, error: "boom" }]);
});
