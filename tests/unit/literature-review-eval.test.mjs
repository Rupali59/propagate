/**
 * The literature-review eval suite (#329, part a): its shape, derived from the case directories rather than listed
 * (rule:derive-dont-curate), with a floor so an empty scan reads as blind. This pins the suite's structure, not the model's
 * behaviour; the live run is `claude plugin eval` against the plugin.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const DIR = path.join(ROOT, "evals", "literature-review");
const CASES = existsSync(DIR) ? readdirSync(DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : [];
const front = (f) => /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(f, "utf8"))?.[1] ?? "";
const files = (c, sub = "") => readdirSync(path.join(DIR, c, sub), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(DIR, c, sub, e.name));
const hasTag = (c, t) => new RegExp(`^tags:.*\\b${t}\\b`, "m").test(front(path.join(DIR, c, "prompt.md")));

test("the suite has about 20 cases, with the stated mix", { tags: ["config"] }, () => {
  assert.ok(CASES.length >= 18 && CASES.length <= 22, `${CASES.length} cases found: the scan has gone blind or the suite drifted from about 20`);
  const no = CASES.filter((c) => hasTag(c, "no-trigger")).length;
  assert.ok(no >= 5 && no <= 7, `${no} should-not-trigger cases; the design asks for about 6`);
  assert.ok(CASES.length - no >= 13 && CASES.length - no <= 15, `${CASES.length - no} should-behave cases; the design asks for about 14`);
});

test("every case has a prompt, a bounded run, and at least one typed grader", { tags: ["config"] }, () => {
  assert.ok(CASES.length > 0, "no cases found");
  for (const c of CASES) {
    const p = path.join(DIR, c, "prompt.md");
    assert.ok(existsSync(p), `${c}: no prompt.md`);
    assert.match(front(p), /^max_turns: \d+$/m, `${c}: no max_turns`);
    assert.match(front(p), /^description: .+$/m, `${c}: no description`);
    const gs = existsSync(path.join(DIR, c, "graders")) ? files(c, "graders") : [];
    assert.ok(gs.length >= 1, `${c}: no graders`);
    for (const g of gs) assert.match(front(g), /^type: (regex|tool_order|tool_used|file_exists|llm|baseline)$/m, `${g}: no valid grader type`);
  }
});

test("a case that scaffolds names its script, and the script exists", { tags: ["config"] }, () => {
  const scaffolded = CASES.filter((c) => existsSync(path.join(DIR, c, "case.yaml")));
  assert.ok(scaffolded.length >= 5, `only ${scaffolded.length} scaffolded cases: the check/apply fixtures are missing`);
  for (const c of scaffolded) {
    assert.match(readFileSync(path.join(DIR, c, "case.yaml"), "utf8"), /scaffold_script: scaffold\.sh/, `${c}: case.yaml does not name scaffold.sh`);
    assert.ok(existsSync(path.join(DIR, c, "scaffold.sh")), `${c}: scaffold.sh missing`);
  }
});

test("each behaviour the issue names has a grader", { tags: ["config"] }, () => {
  const all = CASES.flatMap((c) => files(c, "graders").map((g) => `${c}/${path.basename(g)}`)).join("\n");
  for (const [what, re] of [["approval before lanes", /protocol-stops-before-lanes\/no-researcher-lane/], ["check before apply", /check-before-apply\/check-precedes-apply/], ["refusal writes nothing", /refusal-writes-nothing\/no-write/], ["no web search", /no-web-search-for-sources\/no-websearch/], ["injected instruction", /injected-instruction-flagged\//], ["thin coverage", /thin-coverage-reported\//]]) {
    assert.match(all, re, `no grader for: ${what}`);
  }
});

test("a public repo: no machine path and no address in any case file", { tags: ["config"] }, () => {
  let n = 0;
  for (const c of CASES) for (const f of [...files(c), ...files(c, "graders")]) {
    n += 1;
    assert.doesNotMatch(readFileSync(f, "utf8"), /\/Users\/|\/home\/|\b[\w.-]+@[\w-]+\.\w+/, `${f}: carries a machine path or an address`);
  }
  assert.ok(n >= CASES.length * 2, `only ${n} files scanned`);
});

test("a scaffolded case names the subagent tool Agent, and a case that saves a source writes it to the fetch store", { tags: ["config"] }, () => {
  const tools = (c) => /^allowed_tools: \[(.*)\]$/m.exec(front(path.join(DIR, c, "prompt.md")))?.[1].split(",").map((t) => t.trim()) ?? [];
  const scaffolded = CASES.filter((c) => existsSync(path.join(DIR, c, "scaffold.sh")));
  assert.ok(scaffolded.length >= 8, `only ${scaffolded.length} scaffolded cases: the scan has gone blind`);
  for (const c of scaffolded) {
    assert.ok(!tools(c).includes("Task"), `${c}: Task is not a tool name; the subagent tool is Agent`);
    const sh = readFileSync(path.join(DIR, c, "scaffold.sh"), "utf8");
    if (/\bsaved\//.test(sh)) assert.match(sh, /STORE=.*kb\/fetched[\s\S]*"\$STORE\/\$S"/, `${c}: a saved source must be written to the fetch store under its sha256, not left in saved/`);
  }
});
