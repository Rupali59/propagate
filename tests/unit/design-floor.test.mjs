// lib/design/floor.mjs (propagate#528 step 2): the floor decisions, pure. The gh reading is tests/cli/design-floor.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";

import { BASE_FLOOR, evaluateFloor, ignoresImpeccable, parseBody, parseOverride } from "../../lib/design/floor.mjs";

const NONE = parseOverride(null);
const ui = ["components/Nav.tsx"];
const run = (body, extra = {}) => evaluateFloor({ files: ui, body: /untriaged/i.test(body) ? body : `${body}\nuntriaged: 0`, override: NONE, ...extra });
const raw = (body, extra = {}) => evaluateFloor({ files: ui, body, override: NONE, ...extra });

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

test("a test file is not a surface: a tests-only PR passes, and a component plus its test still needs the component's line (#627)", { tags: ["unit"] }, () => {
  const only = evaluateFloor({ files: ["web/tests/contests-pages.test.tsx"], body: "", override: NONE });
  assert.equal(only.code, 0, only.failures?.join("; "));
  assert.match(only.lines.join("\n"), /not a UI change/);
  const both = evaluateFloor({ files: ["components/Nav.tsx", "components/Nav.test.tsx"], body: "critique: 30/40 components/Nav.tsx\nuntriaged: 0", override: NONE });
  assert.equal(both.code, 0, both.failures?.join("; "));
  const missing = evaluateFloor({ files: ["components/Nav.tsx", "components/Nav.test.tsx"], body: "untriaged: 0", override: NONE });
  assert.equal(missing.code, 1);
});

test("every changed UI file falls under a line's target_path: two surfaces and one line fails naming the other", { tags: ["unit"] }, () => {
  const r = evaluateFloor({ files: ["components/Nav.tsx", "app/home/page.tsx"], body: "critique: 32/40 components/Nav.tsx\nuntriaged: 0", override: NONE });
  assert.equal(r.code, 1);
  assert.match(r.failures.join(" "), /app\/home\/page\.tsx/);
  assert.doesNotMatch(r.failures.join(" "), /components\/Nav\.tsx,/);
  const dirLine = evaluateFloor({ files: ["app/home/page.tsx", "app/home/x.tsx"], body: "critique: 32/40 app/home/\nuntriaged: 0", override: NONE });
  assert.equal(dirLine.code, 0, "a directory target covers the files beneath it");
  const prefixOnly = evaluateFloor({ files: ["app/homepage/x.tsx"], body: "critique: 32/40 app/home\nuntriaged: 0", override: NONE });
  assert.equal(prefixOnly.code, 1, "app/home does not cover app/homepage");
});

test("untriaged findings fail whatever the score; a missing untriaged line fails on a UI change (unreported is not zero)", { tags: ["unit"] }, () => {
  assert.equal(run("critique: 40/40 components/Nav.tsx\nuntriaged: 2").code, 1);
  assert.equal(run("critique: 40/40 components/Nav.tsx\nuntriaged: 0").code, 0);
  const missing = raw("critique: 40/40 components/Nav.tsx");
  assert.equal(missing.code, 1);
  assert.match(missing.failures.join(" "), /no `untriaged: <n>` line; unreported is not zero/);
});

test("a higher floor from the project holds: 30/40 fails at 0.8", { tags: ["unit"] }, () => {
  const o = parseOverride(JSON.stringify({ critique_floor: 0.8 }));
  assert.equal(o.floor, 0.8);
  assert.equal(evaluateFloor({ files: ui, body: "critique: 30/40 components/Nav.tsx\nuntriaged: 0", override: o }).code, 1);
  assert.equal(evaluateFloor({ files: ui, body: "critique: 32/40 components/Nav.tsx\nuntriaged: 0", override: o }).code, 0);
});

test("a floor at or below the base, or not a number, is ignored with a warning and 0.75 holds", { tags: ["unit"] }, () => {
  for (const v of [0.5, 0.75, 1.5, "0.9", null, true]) {
    const o = parseOverride(JSON.stringify({ critique_floor: v }));
    assert.equal(o.floor, BASE_FLOOR, JSON.stringify(v));
    assert.equal(o.warnings.length, 1, JSON.stringify(v));
  }
  const r = evaluateFloor({ files: ui, body: "critique: 30/40 components/Nav.tsx\nuntriaged: 0", override: parseOverride('{"critique_floor": 0.5}') });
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
  assert.deepEqual(parseBody("critique: 30/40 a.tsx\r\nuntriaged: 1\r\n"), { scores: [{ total: 30, max: 40, target: "a.tsx" }], untriaged: 1, notes: new Map(), malformed: [] });
});

const NAV = "critique: 32/40 components/Nav.tsx";

test("BLOCKER: an untriaged line that is not a clean integer fails and quotes the line, in every spelling", { tags: ["unit"] }, () => {
  for (const bad of ["untriaged: 2 (see below)", "- untriaged: 2 (see below)", "untriaged: two", "untriaged:", "untriaged: 2.5", "untriaged: -1", "* untriaged: 3 findings"]) {
    const r = raw(`${NAV}\n${bad}`);
    assert.equal(r.code, 1, bad);
    assert.ok(r.failures.some((f) => /malformed untriaged line/.test(f) && f.includes(bad.replace(/^[-*] /, "")) ), `${bad} is quoted: ${r.failures}`);
  }
  assert.equal(raw(`${NAV}\n- untriaged: 0`).code, 0, "a list marker is accepted on a clean integer");
  assert.equal(raw(`${NAV}\n1. untriaged: 0`).code, 0);
  assert.equal(raw(`${NAV}\n- untriaged: 2`).code, 1, "and a clean 2 still fails as untriaged findings");
  assert.deepEqual(parseBody("untriaged: 2 (see below)").untriaged, null, "never read as a number");
});

test("several untriaged lines: the highest value counts, in any order", { tags: ["unit"] }, () => {
  assert.equal(parseBody("untriaged: 0\nuntriaged: 3\nuntriaged: 1").untriaged, 3);
  assert.equal(raw(`${NAV}\nuntriaged: 0\nuntriaged: 2`).code, 1);
  assert.equal(raw(`${NAV}\nuntriaged: 2\nuntriaged: 0`).code, 1);
  assert.equal(raw(`${NAV}\nuntriaged: 0\nuntriaged: 0`).code, 0);
});

test("a critique line that does not parse fails and quotes the line; a list marker is accepted", { tags: ["unit"] }, () => {
  for (const bad of ["critique: 32 of 40 components/Nav.tsx", "critique: 32/40", "critique: good components/Nav.tsx", "- critique: 32/ components/Nav.tsx"]) {
    const r = raw(`${NAV}\nuntriaged: 0\n${bad}`);
    assert.equal(r.code, 1, bad);
    assert.ok(r.failures.some((f) => /malformed critique line/.test(f) && f.includes(bad.replace(/^- /, ""))), bad);
  }
  assert.equal(raw("- critique: 32/40 components/Nav.tsx\nuntriaged: 0").code, 0);
  assert.equal(raw("2. critique: 32/40 `components/Nav.tsx`\nuntriaged: 0").code, 0, "backticks around the target are dropped");
  const only = raw("critique: nonsense\nuntriaged: 0");
  assert.equal(only.code, 1);
  assert.doesNotMatch(only.failures.join(" "), /has no `critique:/, "a malformed line is not also reported as a missing one");
});

test("score and untriaged lines inside code fences and HTML comments are ignored", { tags: ["unit"] }, () => {
  const fenced = "```\ncritique: 40/40 components/Nav.tsx\nuntriaged: 0\n```";
  const r = raw(fenced);
  assert.equal(r.code, 1, "a fenced template passes nothing");
  assert.match(r.failures.join(" "), /no `critique:/);
  assert.equal(raw("<!--\ncritique: 40/40 components/Nav.tsx\nuntriaged: 0\n-->").code, 1);
  assert.equal(raw("<!-- critique: 40/40 components/Nav.tsx --> untriaged: 0").code, 1);
  assert.equal(raw("~~~md\ncritique: 40/40 components/Nav.tsx\n~~~\nuntriaged: 0").code, 1);
  assert.equal(raw(`${NAV}\nuntriaged: 0\n\`\`\`\ncritique: 1/40 components/Nav.tsx\n\`\`\``).code, 0, "a fenced bad line does not fail a good body either");
  assert.equal(raw(`<!-- never closed\ncritique: 40/40 components/Nav.tsx\nuntriaged: 0`).code, 1, "an unclosed comment hides the rest");
  assert.deepEqual(parseBody("```\nuntriaged: bad\n```").malformed, []);
});

test("a malformed ui_globs entry is ignored with a warning and never throws", { tags: ["unit"] }, () => {
  const o = parseOverride(JSON.stringify({ ui_globs: ["ui/**/*.ts", "[bad", 5, null, "", "{a,b", "ok/*.ts"] }));
  assert.deepEqual(o.uiGlobs.filter((g) => g === "ui/**/*.ts" || g === "ok/*.ts"), ["ui/**/*.ts", "ok/*.ts"]);
  assert.ok(o.warnings.length >= 3, o.warnings.join(" | "));
  assert.match(o.warnings.join(" "), /not a compilable glob/);
  assert.doesNotThrow(() => evaluateFloor({ files: ["ui/a.ts"], body: "", override: o }));
  assert.equal(evaluateFloor({ files: ["ui/a.ts"], body: "untriaged: 0\ncritique: 32/40 ui/a.ts", override: o }).code, 0);
});

test("several scores for one target are review rounds: the last one counts, and an earlier low one does not fail", { tags: ["unit"] }, () => {
  const t = "components/Nav.tsx";
  const two = raw(`critique: 20/40 ${t}\ncritique: 32/40 ${t}\nuntriaged: 0`);
  assert.equal(two.code, 0, two.failures.join(" "));
  assert.match(two.lines.join("\n"), /2 review rounds, scores 20\/40 then 32\/40; the last one counts/);
  assert.deepEqual(two.noted, []);
  assert.equal(raw(`critique: 20/40 ${t}\ncritique: 24/40 ${t}\ncritique: 32/40 ${t}\nuntriaged: 0`).code, 0);
  assert.equal(raw(`critique: 31/40 ${t}\ncritique: 29/40 ${t}\nuntriaged: 0`).code, 1, "the last line is the score, and two rounds are not three");
  assert.equal(raw(`critique: 29/0 ${t}\ncritique: 32/40 ${t}\nuntriaged: 0`).code, 1, "a nonsense score in any round fails");
});

test("after 3 rounds a score still below the floor is noted and accepted; before that, or without the note, it fails", { tags: ["unit"] }, () => {
  const t = "components/Nav.tsx";
  const r = (n, last = "28/40") => [...Array(n - 1).fill("20/40"), last].map((s) => `critique: ${s} ${t}`).join("\n");
  const note = `below-floor: ${t} the nav density is fixed by the brand grid`;
  const ok = raw(`${r(3)}\n${note}\nuntriaged: 0`);
  assert.equal(ok.code, 0, ok.failures.join(" "));
  assert.deepEqual(ok.noted, [{ target: t, total: 28, max: 40, rounds: 3, note: "the nav density is fixed by the brand grid" }]);
  assert.match(ok.lines.join("\n"), /noted: components\/Nav\.tsx scores 28\/40 \(0\.7\), below the floor 0\.75 after 3 review rounds; accepted: the nav density/);
  assert.equal(raw(`${r(4)}\n${note}\nuntriaged: 0`).code, 0, "more than 3 rounds is accepted too");
  for (const n of [1, 2]) {
    const early = raw(`${r(n)}\n${note}\nuntriaged: 0`);
    assert.equal(early.code, 1, `${n} round(s)`);
    assert.match(early.failures.join(" "), new RegExp(`below the floor 0\\.75 after ${n} of 3 review rounds`));
  }
  const silent = raw(`${r(3)}\nuntriaged: 0`);
  assert.equal(silent.code, 1, "3 rounds with no note");
  assert.match(silent.failures.join(" "), /add `below-floor: components\/Nav\.tsx <what is left and why>`/);
  assert.equal(raw(`${r(3)}\nbelow-floor: components/Other.tsx some written reason\nuntriaged: 0`).code, 1, "another target's note does not cover this one");
});

test("the 3-round note covers the score only: untriaged findings and uncovered files still fail", { tags: ["unit"] }, () => {
  const t = "components/Nav.tsx";
  const three = `${Array(3).fill(`critique: 28/40 ${t}`).join("\n")}\nbelow-floor: ${t} the brand grid fixes density`;
  assert.equal(raw(`${three}\nuntriaged: 2`).code, 1);
  assert.equal(raw(three).code, 1, "no untriaged line");
  assert.equal(raw(`${three}\nuntriaged: 0`, { files: [t, "components/Foot.tsx"] }).code, 1);
});

test("a below-floor line with no reason is malformed; one that is not needed is a warning", { tags: ["unit"] }, () => {
  const t = "components/Nav.tsx";
  const bare = raw(`${Array(3).fill(`critique: 28/40 ${t}`).join("\n")}\nbelow-floor: ${t}\nuntriaged: 0`);
  assert.equal(bare.code, 1);
  assert.match(bare.failures.join(" "), /malformed below-floor line/);
  const spare = raw(`critique: 32/40 ${t}\nbelow-floor: ${t} this one is not needed\nuntriaged: 0`);
  assert.equal(spare.code, 0);
  assert.match(spare.lines.join("\n"), /warning: the below-floor line for components\/Nav\.tsx is not used/);
});

test("a below-floor reason is one somebody wrote: the placeholder and filler are malformed, a colon or dash after the path is fine", { tags: ["unit"] }, () => {
  const t = "components/Nav.tsx";
  const three = Array(3).fill(`critique: 28/40 ${t}`).join("\n");
  const noted = (line) => raw(`${three}\nbelow-floor: ${line}\nuntriaged: 0`);
  for (const bad of [`${t} <what is left and why>`, `${t} x`, `${t} acceptable`, `${t} ok ok`]) {
    assert.equal(noted(bad).code, 1, bad);
    assert.match(noted(bad).failures.join(" "), /malformed below-floor line/, bad);
  }
  for (const good of [t, `./${t}`, `\`${t}\``, `${t}/`, `${t}:`, `\`${t}\`:`, `${t} -`]) {
    const r = noted(`${good} the brand grid fixes density`);
    assert.equal(r.code, 0, `${good}: ${r.failures}`);
    assert.deepEqual(r.noted.map((n) => [n.target, n.note]), [[t, "the brand grid fixes density"]], good);
  }
  const both = noted(`${t} the brand grid fixes density\nbelow-floor: ${t} contrast is a client choice`);
  assert.equal(both.noted[0].note, "the brand grid fixes density; contrast is a client choice");
});

test("a nonsense score in any of 3 rounds fails even with a note, and an empty target is malformed", { tags: ["unit"] }, () => {
  const t = "components/Nav.tsx";
  const r = raw(`critique: 28/40 ${t}\ncritique: 28/40 ${t}\ncritique: 28/0 ${t}\nbelow-floor: ${t} the brand grid fixes density\nuntriaged: 0`);
  assert.equal(r.code, 1);
  assert.deepEqual(r.noted, [], "a surface with a nonsense score is never noted as accepted");
  assert.match(raw(`critique: 32/40 /\nuntriaged: 0`).failures.join(" "), /malformed critique line/);
});

test("a .gitignore read that failed is carried as a warning", { tags: ["unit"] }, () => {
  const r = raw(`${NAV}\nuntriaged: 0`, { notes: ["could not check whether the override is ignored: boom"] });
  assert.match(r.lines.join("\n"), /warning: could not check whether the override is ignored/);
});
