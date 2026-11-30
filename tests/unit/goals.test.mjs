/**
 * lib/report/goals.mjs — goal states: the arrival conditions `NORTH_STAR.md`
 * deliberately does not carry.
 *
 * Pure parsing over synthetic GOALS.md text. It reads the same
 * `**Done when:**` / `**Resolved:**` three-state that `handovers.mjs` reads,
 * and adds one axis of its own: whether a derivation was CLAIMED.
 *
 * THIS READER NEVER EXECUTES A `Derived by:` COMMAND, and the test below pins
 * that. The plan this came from asked for goals whose derivation command
 * "was actually run", with an erroring command reported as unknown — but
 * `handovers.mjs` refuses exactly that, in its own words: *"Deriving 'closed'
 * would mean executing shell written inside a markdown file — a hole wide
 * enough to drive anything through."* Running it here would reintroduce the
 * hole one module over. The condition is REPORTED so a person runs it.
 *
 * So the axis is claimed / waived / NEITHER, and the third is the defect worth
 * finding: a goal asserting an arrival condition nobody can check, which does
 * not admit that it cannot be checked (`rule:discernment-checks` §2 — "not
 * mechanically derivable" and "nobody checked" are different facts).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseGoalsFile, goalCounts, goalId } from "../../lib/report/goals.mjs";

function goalsFile(body) {
  const dir = mkdtempSync(path.join(tmpdir(), "goals-"));
  const p = path.join(dir, "GOALS.md");
  writeFileSync(p, body, "utf8");
  return p;
}

test("a goal with Done when + Derived by is open, and its derivation is CLAIMED", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W — goal states

## 1 · One propagation standard

**Done when:** every workspace conforms to the v3 layout.
**Derived by:** \`node cli.mjs doctor\`
`);
  const r = parseGoalsFile(p);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].status, "open");
  assert.equal(r.entries[0].derivation, "claimed");
});

test("a goal that declares itself non-derivable is WAIVED, not a defect", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## 1 · Every direction has an arrival condition

**Done when:** each direction line has a goal state.
**Judgement, not derivable:** counting files answers a different question.
`);
  const r = parseGoalsFile(p);
  assert.equal(r.entries[0].derivation, "waived");
  assert.equal(r.entries[0].status, "open");
});

test("a goal with NEITHER is the defect — uncheckable, and it does not say so", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## 1 · Be excellent

**Done when:** things are good.
`);
  const r = parseGoalsFile(p);
  assert.equal(r.entries[0].derivation, "none");
  assert.equal(
    goalCounts([r]).uncheckable,
    1,
    "an arrival condition nobody can check, which does not admit it, is the thing this reader exists to surface",
  );
});

test("a section with neither Done when nor Resolved is UNKNOWN, never closed", { tags: ["unit"] }, () => {
  // The whole reason three states exist. Defaulting this to closed would
  // report prose as finished work.
  const p = goalsFile(`# W

## 1 · A heading and some prose

We talked about this once and wrote nothing down.
`);
  const r = parseGoalsFile(p);
  assert.equal(r.entries[0].status, "unknown");
  assert.notEqual(r.entries[0].status, "closed");
});

test("Resolved closes a goal", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## 1 · The migration

**Resolved:** 2026-09-14 — all 16 workspaces conform.
`);
  const r = parseGoalsFile(p);
  assert.equal(r.entries[0].status, "closed");
});

test("a GOALS.md with no parseable sections is UNREAD, not empty", { tags: ["unit"] }, () => {
  // registers.mjs draws exactly this line: a reader that cannot understand its
  // input must say so rather than return zero (`rule:discernment-checks` §6).
  const p = goalsFile(`# W

Some prose with no section headings at all.
`);
  const r = parseGoalsFile(p);
  assert.equal(r.entries.length, 0);
  assert.equal(r.unread, true, "zero sections and an unrecognised shape are different facts");
  assert.ok(r.reason, "and the reason must be attributable");
});

test("the reader does not execute Derived by, even when told to", { tags: ["unit"] }, () => {
  // The load-bearing safety assertion. A command that would leave a trace is
  // given to the parser; the trace must not appear.
  const dir = mkdtempSync(path.join(tmpdir(), "goals-exec-"));
  const canary = path.join(dir, "CANARY");
  const p = path.join(dir, "GOALS.md");
  writeFileSync(
    p,
    `# W\n\n## 1 · A goal\n\n**Done when:** never.\n**Derived by:** \`touch ${canary}\`\n`,
    "utf8",
  );
  const r = parseGoalsFile(p);
  assert.equal(r.entries[0].derivation, "claimed");
  assert.equal(
    existsSync(canary),
    false,
    "parseGoalsFile must NEVER run a Derived by: command — that is shell from a markdown file",
  );
});

// The command a report PRINTS will be pasted by whoever reads it, so a
// fragment that looks like a command is worse than none. Both of these were
// real defects on the first GOALS.md written.
test("a fenced Derived by: block yields the command, not the fence marker", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## 1 · Registries reconcile

**Done when:** no unexplained rows.
**Derived by:**

\`\`\`sh
bash scripts/deploy-check.sh
bash scripts/mongo-check.sh
\`\`\`
`);
  const r = parseGoalsFile(p);
  assert.equal(r.entries[0].derivation, "claimed");
  assert.match(r.entries[0].command, /deploy-check\.sh/);
  assert.doesNotMatch(r.entries[0].command, /```/, "the fence marker is not a command");
  assert.match(r.entries[0].command, /mongo-check\.sh/, "every line of the block survives");
});

test("a fenced block with trailing # comments does not swallow later commands", { tags: ["unit"] }, () => {
  // Measured on the first real GOALS.md: joining these with " ; " put the
  // second command behind the first one's comment, so only deploy-check ran.
  // Silently doing half the job is worse than failing.
  const p = goalsFile(`# W

## 1 · Registries

**Done when:** clean.
**Derived by:**

\`\`\`sh
bash a.sh   # EMPTY rows are the gaps
bash b.sh   # SHARED rows lose data
\`\`\`
`);
  const cmd = parseGoalsFile(p).entries[0].command;
  assert.doesNotMatch(
    cmd.split("\n")[0],
    /b\.sh/,
    "the second command must not be appended onto the first line, behind its comment",
  );
  assert.equal(cmd.split("\n").length, 2, "one line per command");
});

test("a backslash-continued command is rejoined, not split into a broken one", { tags: ["unit"] }, () => {
  // `git ls-files \ ; | grep …` reads like a command and fails if pasted.
  const p = goalsFile(`# W

## 1 · No product logic

**Done when:** zero app files tracked.
**Derived by:**

\`\`\`sh
cd ~/x && git ls-files \\
  | grep -cE '\\.(tsx|jsx)$' || true
\`\`\`
`);
  const r = parseGoalsFile(p);
  const cmd = r.entries[0].command;
  assert.doesNotMatch(cmd, /\\\s*;/, "a line continuation must not become a command separator");
  assert.match(cmd, /git ls-files \| grep/, "the continued command is rejoined into one");
});

test("an explanatory clause after the command is not part of the command", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## 1 · One standard

**Done when:** all conform.
**Derived by:** \`node cli.mjs doctor\` — the conformance line under Discovery integrity.
`);
  const r = parseGoalsFile(p);
  assert.equal(r.entries[0].command, "node cli.mjs doctor");
});

test("counts separate open / closed / unknown and never merge unknown into either", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## 1 · Open one
**Done when:** x.
**Derived by:** \`cmd\`

## 2 · Closed one
**Resolved:** 2026-09-14 — done.

## 3 · Unknown one
Just prose.
`);
  const c = goalCounts([parseGoalsFile(p)]);
  assert.deepEqual(
    { open: c.open, closed: c.closed, unknown: c.unknown },
    { open: 1, closed: 1, unknown: 1 },
  );
  assert.equal(c.total, 3);
});

// ---------------------------------------------------------------------------
// Letter goal ids (astro-darpan: E, V0, S, B, W, R), 2026-11-05.
// Renumbering was refused because the letters are cited across DECISIONS,
// STATE and issue bodies. The section COUNT is asserted, so a parser that
// matches nothing cannot pass by finding zero "violations".
// ---------------------------------------------------------------------------

test("letter goal ids parse beside digit ids, and prose headings never do", { tags: ["unit"] }, () => {
  const p = goalsFile(`# astro-darpan — goal states

## E · Engine parity
**Done when:** the engine matches the reference.
**Derived by:** \`node check-engine.mjs\`

## Notes
This prose heading must not become a goal.

## V0 · First playable build
**Done when:** Pandit signs off.
**Judgement, not derivable:** a person's sign-off.

## TODO: tidy
Also prose, not a goal.

## API docs
Also prose.

## 3 · Store listing
**Done when:** listed.
**Derived by:** \`node check-store.mjs\`
`);
  const r = parseGoalsFile(p);
  assert.equal(r.unread, false, "a file with letter-id goals is readable");
  assert.equal(r.entries.length, 3, `exactly 3 goal sections (E, V0, 3), found ${r.entries.length}`);
  assert.deepEqual(r.entries.map((e) => e.n), ["E", "V0", 3], "each entry carries its own id, not its list index");
  assert.deepEqual(r.entries.map((e) => e.title), ["Engine parity", "First playable build", "Store listing"]);
  // Bodies pair with the right heading: if the body splitter used a different
  // regex, V0's waiver would land on E or the derivations would shift by one.
  assert.deepEqual(r.entries.map((e) => e.derivation), ["claimed", "waived", "claimed"]);
  assert.equal(r.entries[0].command, "node check-engine.mjs");
  assert.equal(r.entries[2].command, "node check-store.mjs");
});

test("a file of only prose headings stays UNREAD, never read as zero goals", { tags: ["unit"] }, () => {
  const p = goalsFile(`# notes\n\n## Notes\ntext\n\n## Background\ntext\n`);
  const r = parseGoalsFile(p);
  assert.equal(r.unread, true);
  assert.equal(r.entries.length, 0);
});

// ── propagate#264: the three line formats `goals check` reads ───────────────

test("Active since parses its date and its appetite; the darpan form is active with no appetite", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## G1 · With appetite

**Active since 2026-11-13 · appetite 4 weeks**

**Done when:** x.

## G2 · Without appetite

**Active since 2026-11-13** (approved by the owner: hub plan, "G2").

**Done when:** y.
`);
  const [a, b] = parseGoalsFile(p).entries;
  assert.equal(a.active, true);
  assert.equal(a.activeSince, "2026-11-13");
  assert.equal(a.appetiteWeeks, 4);
  assert.equal(b.active, true);
  assert.equal(b.activeSince, "2026-11-13");
  assert.equal(b.appetiteWeeks, null);
});

test("an Active since line outside the 3-line window is not active", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## G1 · Buried

Line one of prose.
Line two of prose.
Line three of prose.
**Active since 2026-11-13 · appetite 4 weeks**

**Done when:** x.
`);
  const e = parseGoalsFile(p).entries[0];
  assert.equal(e.active, false);
  assert.equal(e.activeSince, null);
});

test("a parked goal and a closed goal are never active, whatever their Active since line says", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## G1 · Parked

**Active since 2026-11-13 · appetite 4 weeks**
**Parked (cycle 1, 2026-11-14):** waits; returns when the owner says.

**Done when:** x.

## G2 · Closed

**Active since 2026-11-13 · appetite 4 weeks**

**Done when:** y.
**Resolved:** 2026-11-14 · met.
`);
  const [parked, closed] = parseGoalsFile(p).entries;
  assert.equal(parked.status, "parked");
  assert.equal(parked.active, false);
  assert.equal(closed.status, "closed");
  assert.equal(closed.active, false);
});

test("Retro lines accumulate anywhere in the section, the latest wins, and a fenced Retro is ignored", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## G1 · Retros

**Active since 2026-11-13 · appetite 2 weeks**

**Done when:** x.

Some prose in the middle.

**Retro 2026-11-20:** continue

More prose.

**Retro 2026-11-27:** reshape

The format is written like this:

\`\`\`md
**Retro 2026-12-31:** stop
\`\`\`

A prose mention: Retro 2026-12-01 is when we decide, but this is no decision line.
`);
  const e = parseGoalsFile(p).entries[0];
  assert.deepEqual(e.retros, [
    { date: "2026-11-20", decision: "continue" },
    { date: "2026-11-27", decision: "reshape" },
  ]);
  assert.deepEqual(e.retro, { date: "2026-11-27", decision: "reshape" });
});

test("goalId is the heading's own id", { tags: ["unit"] }, () => {
  const p = goalsFile(`# W

## G2 · Letter id

**Done when:** x.

## 7 · Number id

**Done when:** y.
`);
  const [a, b] = parseGoalsFile(p).entries;
  assert.equal(goalId(a), "G2");
  assert.equal(goalId(b), "7");
});

test("an active goal whose Active-since paragraph wraps past the marker window is still active (#264 live run)", { tags: ["unit"] }, () => {
  // The shape of astro-darpan's G2 on 2026-11-13: the Active-since paragraph wraps over 3 lines, so Done when is the
  // 4th non-empty line and the reader's status is "unknown". Active must not depend on where Done when sits.
  const p = goalsFile(`# W

## G2 · App reaches parity (committed, cycle 1)

**Active since 2026-11-13 · appetite 4 weeks** (approved: hub plan
"G2"; the cycle's method is the workflow doc). Active alongside the hub's G1.
E and S below are folded in as its conditions 2 and 3.

**Done when:** every screen is at parity.
`);
  const e = parseGoalsFile(p).entries[0];
  assert.equal(e.status, "unknown", "the fixture must put Done when outside the window, or this test proves nothing");
  assert.equal(e.active, true, "a wrapped Active-since paragraph made G2 read inactive");
  assert.equal(e.appetiteWeeks, 4);
});
