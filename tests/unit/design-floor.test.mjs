// lib/design/floor.mjs (propagate#528 step 2): the floor decisions, pure. The gh reading is tests/cli/design-floor.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";

import { BASE_FLOOR, evaluateFloor, ignoresImpeccable, parseBody, parseOverride } from "../../lib/design/floor.mjs";

const NONE = parseOverride(null);
const ui = ["components/Nav.tsx"];
const run = (body, extra = {}) => evaluateFloor({ files: ui, body, override: NONE, ...extra });

test("the floor is a ratio of the reported max: 29/40 fails, 30/40 and 24/32 pass", { tags: ["unit"] }, () => {
  assert.equal(run("critique: 29/40 components/Nav.tsx").code, 1);
  assert.equal(run("critique: 30/40 components/Nav.tsx").code, 0);
  assert.equal(run("critique: 24/32 components/Nav.tsx").code, 0);
  assert.equal(run("critique: 23/32 components/Nav.tsx").code, 1);
});

test("a UI change with no score line fails; a backend-only change passes with nothing to check", { tags: ["unit"] }, () => {
  const r = run("no scores here");
  assert.equal(r.code, 1);
  assert.match(r.failures[0], /no `critique:/);
  const be = evaluateFloor({ files: ["lib/queue.ts", "app/api/x/route.ts"], body: "", override: NONE });
  assert.equal(be.code, 0);
  assert.match(be.lines.join("\n"), /not a UI change/);
});

test("every changed UI file falls under a line's target_path: two surfaces and one line fails naming the other", { tags: ["unit"] }, () => {
  const r = evaluateFloor({ files: ["components/Nav.tsx", "app/home/page.tsx"], body: "critique: 32/40 components/Nav.tsx", override: NONE });
  assert.equal(r.code, 1);
  assert.match(r.failures.join(" "), /app\/home\/page\.tsx/);
  assert.doesNotMatch(r.failures.join(" "), /components\/Nav\.tsx,/);
  const dirLine = evaluateFloor({ files: ["app/home/page.tsx", "app/home/x.tsx"], body: "critique: 32/40 app/home/", override: NONE });
  assert.equal(dirLine.code, 0, "a directory target covers the files beneath it");
  const prefixOnly = evaluateFloor({ files: ["app/homepage/x.tsx"], body: "critique: 32/40 app/home", override: NONE });
  assert.equal(prefixOnly.code, 1, "app/home does not cover app/homepage");
});

test("untriaged findings fail whatever the score; a missing untriaged line counts as zero and says so", { tags: ["unit"] }, () => {
  assert.equal(run("critique: 40/40 components/Nav.tsx\nuntriaged: 2").code, 1);
  assert.equal(run("critique: 40/40 components/Nav.tsx\nuntriaged: 0").code, 0);
  assert.match(run("critique: 40/40 components/Nav.tsx").lines.join("\n"), /no `untriaged/);
});

test("a higher floor from the project holds: 30/40 fails at 0.8", { tags: ["unit"] }, () => {
  const o = parseOverride(JSON.stringify({ critique_floor: 0.8 }));
  assert.equal(o.floor, 0.8);
  assert.equal(evaluateFloor({ files: ui, body: "critique: 30/40 components/Nav.tsx", override: o }).code, 1);
  assert.equal(evaluateFloor({ files: ui, body: "critique: 32/40 components/Nav.tsx", override: o }).code, 0);
});

test("a floor at or below the base, or not a number, is ignored with a warning and 0.75 holds", { tags: ["unit"] }, () => {
  for (const v of [0.5, 0.75, 1.5, "0.9", null, true]) {
    const o = parseOverride(JSON.stringify({ critique_floor: v }));
    assert.equal(o.floor, BASE_FLOOR, JSON.stringify(v));
    assert.equal(o.warnings.length, 1, JSON.stringify(v));
  }
  const r = evaluateFloor({ files: ui, body: "critique: 30/40 components/Nav.tsx", override: parseOverride('{"critique_floor": 0.5}') });
  assert.equal(r.code, 0);
  assert.match(r.lines.join("\n"), /warning: critique_floor 0\.5/);
});

test("a malformed override file is ignored with a warning; ui_globs add UI files", { tags: ["unit"] }, () => {
  for (const t of ["{nope", "[]", "5"]) assert.equal(parseOverride(t).warnings.length, 1, t);
  const o = parseOverride(JSON.stringify({ ui_globs: ["ui/**/*.ts"] }));
  assert.deepEqual(o.uiGlobs, ["ui/**/*.ts"]);
  assert.equal(evaluateFloor({ files: ["ui/forms/a.ts"], body: "", override: o }).code, 1, "a project UI file now needs a score");
  assert.equal(evaluateFloor({ files: ["ui/forms/a.ts"], body: "", override: NONE }).code, 0);
  assert.equal(parseOverride('{"ui_globs": "x"}').warnings.length, 1);
});

test("a gitignored .impeccable/ prints `override untracked`, and a negation takes it back", { tags: ["unit"] }, () => {
  assert.equal(ignoresImpeccable("node_modules\n.impeccable/\n"), true);
  assert.equal(ignoresImpeccable("/.impeccable\n"), true);
  assert.equal(ignoresImpeccable(".impeccable/*\n!.impeccable/propagate.json\n"), false);
  assert.equal(ignoresImpeccable("# .impeccable/\n"), false);
  assert.equal(ignoresImpeccable(""), false);
  assert.match(run("critique: 30/40 components/Nav.tsx", { overrideUntracked: true }).lines.join("\n"), /override untracked/);
  assert.doesNotMatch(run("critique: 30/40 components/Nav.tsx").lines.join("\n"), /override untracked/);
});

test("score lines: nonsense ones fail instead of passing, and parseBody reads only whole lines", { tags: ["unit"] }, () => {
  assert.equal(run("critique: 5/0 components/Nav.tsx").code, 1);
  assert.equal(run("critique: 41/40 components/Nav.tsx").code, 1);
  assert.deepEqual(parseBody("see critique: 30/40 a.tsx inline").scores, []);
  assert.deepEqual(parseBody("critique: 30/40 a.tsx\r\nuntriaged: 1\r\n"), { scores: [{ total: 30, max: 40, target: "a.tsx" }], untriaged: 1 });
});
