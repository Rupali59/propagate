/**
 * Tests for lib/reminders/identity-map.mjs — the provisional UUID <-> PR-0NN
 * map (spec "Shape", `docs/plans/2026-09-23-reminders-todo-bridge.md:271-273`).
 *
 * `assignId`/`recordObservation` are pure (never touch disk); `saveIdentityMap`
 * is the one write path, exercised here directly and, for the dry-run
 * guarantee, indirectly via tests/unit/reminders-reconcile.test.mjs.
 *
 * Run: `PROPAGATE_STATE_DIR="${TMPDIR:-/tmp}/propagate-test-state" node --test
 * tests/unit/reminders-identity-map.test.mjs` (G56).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadIdentityMap, saveIdentityMap, assignId, recordObservation, recordInsertion, identityMapPath } from "../../lib/reminders/identity-map.mjs";

async function freshDir() {
  return mkdtemp(path.join(tmpdir(), "identity-map-"));
}
const cleanup = (d) => rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

test("loadIdentityMap on an absent file returns an empty map, never throws", { tags: ["unit"] }, async () => {
  const d = await freshDir();
  try {
    const map = await loadIdentityMap(d);
    assert.deepEqual(map, { version: 1, nextSeq: 1, entries: {} });
  } finally {
    await cleanup(d);
  }
});

test("assignId mints PR-001 for a new reminder id, is pure, and does not write", { tags: ["unit"] }, async () => {
  const d = await freshDir();
  try {
    const before = await loadIdentityMap(d);
    const { map, id, minted } = assignId(before, "uuid-a", "2026-09-25T00:00:00.000Z");
    assert.equal(id, "PR-001");
    assert.equal(minted, true);
    assert.deepEqual(before, { version: 1, nextSeq: 1, entries: {} }, "assignId must not mutate its input");
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(identityMapPath(d)), false, "assignId alone must not write");
    assert.equal(map.entries["uuid-a"].id, "PR-001");
    assert.equal(map.entries["uuid-a"].lastObserved, null);
  } finally {
    await cleanup(d);
  }
});

test("assignId is idempotent -- a known id is returned, not re-minted", { tags: ["unit"] }, () => {
  const map0 = { version: 1, nextSeq: 1, entries: {} };
  const { map: map1 } = assignId(map0, "uuid-a", "2026-09-25T00:00:00.000Z");
  const { map: map2, id, minted } = assignId(map1, "uuid-a", "2026-09-25T00:00:00.000Z");
  assert.equal(id, "PR-001");
  assert.equal(minted, false);
  assert.equal(map2.nextSeq, 2, "the sequence must not advance a second time for the same id");
});

test("assignId mints sequential ids for distinct reminders", { tags: ["unit"] }, () => {
  let map = { version: 1, nextSeq: 1, entries: {} };
  const ids = [];
  for (const uuid of ["a", "b", "c"]) {
    const r = assignId(map, uuid, "2026-09-25T00:00:00.000Z");
    map = r.map;
    ids.push(r.id);
  }
  assert.deepEqual(ids, ["PR-001", "PR-002", "PR-003"]);
});

test("recordObservation throws for an id with no identity yet -- refuses to guess", { tags: ["unit"] }, () => {
  const map = { version: 1, nextSeq: 1, entries: {} };
  assert.throws(() => recordObservation(map, "unknown", { completed: true, completedAt: "x" }), /no identity yet/);
});

test("saveIdentityMap + loadIdentityMap round-trip byte-for-byte in shape", { tags: ["unit"] }, async () => {
  const d = await freshDir();
  try {
    let map = { version: 1, nextSeq: 1, entries: {} };
    ({ map } = assignId(map, "uuid-a", "2026-09-25T00:00:00.000Z"));
    map = recordObservation(map, "uuid-a", { completed: true, completedAt: "2026-09-25T00:00:00.000Z" });

    await saveIdentityMap(map, d);
    const reloaded = await loadIdentityMap(d);
    assert.deepEqual(reloaded, map);
  } finally {
    await cleanup(d);
  }
});

test("a damaged identity-map.json throws rather than silently returning an empty map", { tags: ["unit"] }, async () => {
  const d = await freshDir();
  try {
    await mkdir(path.dirname(identityMapPath(d)), { recursive: true });
    await writeFile(identityMapPath(d), "{not json", "utf8");
    await assert.rejects(() => loadIdentityMap(d), /not valid JSON/);
  } finally {
    await cleanup(d);
  }
});

test("a well-formed-JSON but wrong-shaped identity-map.json throws rather than being read as empty", { tags: ["unit"] }, async () => {
  const d = await freshDir();
  try {
    await mkdir(path.dirname(identityMapPath(d)), { recursive: true });
    await writeFile(identityMapPath(d), JSON.stringify({ oops: true }), "utf8");
    await assert.rejects(() => loadIdentityMap(d), /expected \{version, nextSeq, entries\} shape/);
  } finally {
    await cleanup(d);
  }
});

// ---------------------------------------------------------------------------
// recordInsertion — the idempotency field the register inserter needs
// (docs/plans/2026-09-23-reminders-todo-bridge.md "Part 1 — the inserter").
// ---------------------------------------------------------------------------

test("recordInsertion throws for an id with no identity yet -- same discipline as recordObservation", { tags: ["unit"] }, () => {
  const map = { version: 1, nextSeq: 1, entries: {} };
  assert.throws(
    () => recordInsertion(map, "unknown", { insertedAt: "2026-09-25T00:00:00.000Z", insertedInto: "/x/TODOS.md" }),
    /no identity yet/,
  );
});

test("recordInsertion is pure and sets insertedAt/insertedInto without disturbing lastObserved", { tags: ["unit"] }, () => {
  let map = { version: 1, nextSeq: 1, entries: {} };
  ({ map } = assignId(map, "uuid-a", "2026-09-25T00:00:00.000Z"));
  map = recordObservation(map, "uuid-a", { completed: false, completedAt: null });

  const before = JSON.parse(JSON.stringify(map));
  const after = recordInsertion(map, "uuid-a", { insertedAt: "2026-09-25T01:00:00.000Z", insertedInto: "/x/TODOS.md" });

  assert.deepEqual(map, before, "recordInsertion must not mutate its input");
  assert.equal(after.entries["uuid-a"].insertedAt, "2026-09-25T01:00:00.000Z");
  assert.equal(after.entries["uuid-a"].insertedInto, "/x/TODOS.md");
  assert.deepEqual(after.entries["uuid-a"].lastObserved, { completed: false, completedAt: null }, "unrelated fields survive");
  assert.equal("insertedAt" in map.entries["uuid-a"], false, "the ORIGINAL entry must not have gained the field");
});

test("saveIdentityMap persists insertedAt/insertedInto -- the on-disk shape a crash-recovery read depends on", { tags: ["unit"] }, async () => {
  const d = await freshDir();
  try {
    let map = { version: 1, nextSeq: 1, entries: {} };
    ({ map } = assignId(map, "uuid-a", "2026-09-25T00:00:00.000Z"));
    map = recordInsertion(map, "uuid-a", { insertedAt: "2026-09-25T01:00:00.000Z", insertedInto: "/x/TODOS.md" });
    await saveIdentityMap(map, d);
    const reloaded = await loadIdentityMap(d);
    assert.equal(reloaded.entries["uuid-a"].insertedAt, "2026-09-25T01:00:00.000Z");
    assert.equal(reloaded.entries["uuid-a"].insertedInto, "/x/TODOS.md");
  } finally {
    await cleanup(d);
  }
});
