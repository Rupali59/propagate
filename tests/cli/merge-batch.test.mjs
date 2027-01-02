/**
 * `propagate merge batch` (#510), end to end against a local bare origin and a stub gh whose squash is a real one.
 * Each claim is about a SIDE EFFECT (main's tree, refs, the stub's write log), never the command's own description of it
 * (rule:safety-flag-needs-a-test).
 */
// @size medium — builds git repos and worktrees; run when affected
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeFixture, g } from "../helpers/merge-batch-fixture.mjs";
import { build, dryRun, gate, land, landPreflight, planBatch, loadBatch, unionConflicts } from "../../lib/merge/batch.mjs";
import { mergeCmd } from "../../cli/merge.mjs";
import { readGate } from "../../lib/report/waiting.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// This file calls into lib/ in-process, and what lib/ spawns inherits process.env: give it a hermetic HOME (#668).
Object.assign(process.env, { HOME: hermeticEnv().HOME });

const REPO = "o/r";
const run = (cmd, args, { cwd, capture } = {}) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "ignore" });
  return { status: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
};
const sleep = () => {};
const ctx = (f) => ({ gh: f.gh, run, root: f.repo, repo: REPO, stateDir: f.stateDir });
const withFixture = (fn) => async () => {
  const f = makeFixture();
  try { await fn(f); } finally { f.cleanup(); }
};
/** Build and gate a batch; returns the batch record. */
function builtAndGated(f, prs) {
  const b = build({ ...ctx(f), prs });
  assert.equal(b.code, 0, b.lines.join("\n"));
  const batch = loadBatch(f.stateDir, b.batch.id).batch;
  f.fakeRun(batch);
  const gt = gate({ run, stateDir: f.stateDir, queueDirPath: f.queueDir, id: batch.id, runQueue: () => ({ exit: 0 }) });
  assert.equal(gt.code, 0, gt.lines.join("\n"));
  return loadBatch(f.stateDir, batch.id).batch;
}
const three = (f) => { f.addPr(1, { "a.txt": "a\n" }); f.addPr(2, { "b.txt": "b\n" }); f.addPr(3, { "c.txt": "c\n" }); };

test("squash mode: build, gate, land; each step's main tree equals the recorded tree and the final tree is the batch tree", { tags: ["integration"] }, withFixture((f) => {
  three(f);
  const plan = planBatch({ gh: f.gh, repo: REPO, prs: [1, 2, 3] });
  assert.equal(plan.ok, true, plan.refusals.join("\n"));
  assert.equal(plan.mode, "squash");
  const b = builtAndGated(f, [1, 2, 3]);
  assert.equal(b.trees.length, 3);
  assert.equal(b.status, "gated");
  for (const p of b.prs) assert.equal(readGate(f.stateDir, p.head).gate.run_tree, b.trees[2], "gate record carries the batch tree");
  const l = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(l.code, 0, l.lines.join("\n"));
  assert.equal(f.mainTree(), b.trees[2], "main's tree equals the gated batch tree");
  const after = loadBatch(f.stateDir, b.id).batch;
  assert.equal(after.status, "landed");
  assert.deepEqual(after.landed.map((x) => x.n), [1, 2, 3]);
  assert.ok(after.landed.every((x) => x.tree_ok === true));
  assert.equal(existsSync(after.worktree), false, "the batch worktree is removed after the land (#647)");
  assert.equal(after.cleanup.worktree, "removed");
  assert.equal(g(f.repo, "branch", "--list", after.branch), "", "the batch branch is deleted");
  assert.equal(g(f.repo, "for-each-ref", `refs/merge-batch/${after.id}/`), "", "the fetch refs are deleted");
}));

test("land unlocks only the lane worktree at a landed head whose lock names that PR's issue; never removes one (#647)", { tags: ["integration"] }, withFixture((f) => {
  f.addPr(1, { "a.txt": "a\n" });
  // a multi-commit PR: the squash leaves no ancestry, the worktree HEAD is what identifies it
  f.movePr(1, "a2.txt");
  f.addPr(2, { "b.txt": "b\n" });
  f.addPr(3, { "c.txt": "c\n" });
  f.setDb((d) => { d.prs[1].ref = "feat/11-one"; d.prs[2].body = "Closes #22"; d.prs[3].ref = "feat/33-three"; });
  const wt = (n) => path.join(path.dirname(f.repo), `pr-${n}`);
  const lock = (n, reason) => g(f.repo, "worktree", "lock", "--reason", reason, wt(n));
  lock(1, "active: lane 11, coordinator; unlock when merged; since 2027-01-01");
  lock(2, "active: lane 22, coordinator; unlock when merged; since 2027-01-01");
  const foreign = "active: lane 99, someone else; unlock when merged; since 2027-01-01";
  lock(3, foreign);
  const b = builtAndGated(f, [1, 2, 3]);
  const l = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(l.code, 0, l.lines.join("\n"));
  const list = g(f.repo, "worktree", "list", "--porcelain");
  const lockOf = (n) => list.split("\n\n").find((x) => x.includes(`/pr-${n}\n`)).match(/^locked ?(.*)$/m)?.[1] ?? null;
  assert.equal(lockOf(1), null, "unlocked: branch names issue 11");
  assert.equal(lockOf(2), null, "unlocked: body closes 22");
  assert.equal(lockOf(3), foreign, "a lock naming another lane stays exactly as found");
  for (const n of [1, 2, 3]) assert.ok(existsSync(wt(n)), "no lane worktree is removed");
}));

test("land leaves the batch worktree when it is dirty, or when another owner holds its lock (#647)", { tags: ["integration"] }, async () => {
  for (const mode of ["dirty", "foreign"]) {
    await withFixture((f) => {
      three(f);
      const b = builtAndGated(f, [1, 2, 3]);
      const human = "active: a person is looking; since 2027-01-01";
      if (mode === "dirty") writeFileSync(path.join(b.worktree, "notes.txt"), "keep me\n");
      else { g(f.repo, "worktree", "unlock", b.worktree); g(f.repo, "worktree", "lock", "--reason", human, b.worktree); }
      const l = land({ ...ctx(f), id: b.id, apply: true, sleep });
      assert.equal(l.code, 0, l.lines.join("\n"));
      assert.ok(existsSync(b.worktree), `${mode}: the worktree is still there`);
      assert.notEqual(g(f.repo, "branch", "--list", b.branch), "", `${mode}: the branch is kept`);
      const list = g(f.repo, "worktree", "list", "--porcelain");
      assert.match(list, mode === "dirty" ? /locked active: merge batch/ : /locked active: a person is looking/, `${mode}: still locked`);
    })();
  }
});

test("CHANGELOG overlap: the dry run selects single-merge mode, the keep-both resolution leaves no marker, and land is a fast-forward", { tags: ["integration"] }, withFixture((f) => {
  const log = (line) => `# Changelog\n\n## [Unreleased]\n\n### Added\n\n- ${line}\n- base\n`;
  f.addPr(1, { "CHANGELOG.md": log("one"), "a.txt": "a\n" });
  f.addPr(2, { "CHANGELOG.md": log("two"), "b.txt": "b\n" });
  const d = dryRun({ ...ctx(f), prs: [1, 2] });
  assert.equal(d.code, 0, d.lines.join("\n"));
  assert.match(d.lines.join("\n"), /single merge/);
  const b = builtAndGated(f, [1, 2]);
  assert.equal(b.mode, "single");
  const text = g(b.worktree, "show", "HEAD:CHANGELOG.md");
  assert.doesNotMatch(text, /^(<<<<<<<|=======|>>>>>>>)/m);
  assert.match(text, /- one/);
  assert.match(text, /- two/);
  const before = f.mainSha();
  const l = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(l.code, 0, l.lines.join("\n"));
  assert.equal(f.mainSha(), b.batch_head, "main is the batch head itself: a fast-forward");
  assert.equal(g(f.bare, "merge-base", "--is-ancestor", before, f.mainSha()), "");
  assert.equal(f.writeCalls().filter((c) => c.includes("PUT")).length, 0, "no per-PR squash in single mode");
}));

test("single mode closes a PR GitHub did not mark merged, with a comment saying where it landed", { tags: ["integration"] }, withFixture((f) => {
  const log = (line) => `# Changelog\n\n## [Unreleased]\n\n### Added\n\n- ${line}\n- base\n`;
  f.addPr(1, { "CHANGELOG.md": log("one") });
  f.addPr(2, { "CHANGELOG.md": log("two"), "b.txt": "b\n" });
  f.setDb((d) => { d.prs[1].noAutoMerge = true; d.prs[2].noAutoMerge = true; });
  const b = builtAndGated(f, [1, 2]);
  const l = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(l.code, 0, l.lines.join("\n"));
  const w = f.writeCalls().join("\n");
  assert.match(w, /POST repos\/o\/r\/issues\/1\/comments/);
  assert.match(w, /PATCH repos\/o\/r\/pulls\/2 -f state=closed/);
}));

test("refused at the dry run: a shared non-CHANGELOG file, a shared commit, a stacked PR", { tags: ["integration"] }, withFixture((f) => {
  f.addPr(1, { "x.txt": "one\n" });
  f.addPr(2, { "x.txt": "two\n" });
  const d = dryRun({ ...ctx(f), prs: [1, 2] });
  assert.equal(d.code, 1);
  assert.match(d.lines.join("\n"), /#1 and #2 both touch x\.txt/);
  f.addPr(3, { "y.txt": "y\n" });
  f.addPr(4, { "z.txt": "z\n" }, { from: 3 });
  const s = dryRun({ ...ctx(f), prs: [3, 4] });
  assert.equal(s.code, 1);
  assert.match(s.lines.join("\n"), /#3 and #4 share \d+ commit/);
  f.addPr(5, { "w.txt": "w\n" }, { base: "pr-3" });
  const st = dryRun({ ...ctx(f), prs: [5] });
  assert.equal(st.code, 1);
  assert.match(st.lines.join("\n"), /#5 targets pr-3, not main/);
}));

test("a head pushed after the build: land refuses before any merge", { tags: ["integration"] }, withFixture((f) => {
  three(f);
  const b = builtAndGated(f, [1, 2, 3]);
  const before = f.mainSha();
  f.movePr(2, "late.txt");
  for (const apply of [false, true]) {
    const l = land({ ...ctx(f), id: b.id, apply, sleep });
    assert.equal(l.code, 1);
    assert.match(l.lines.join("\n"), /#2 head moved since the build/);
  }
  assert.equal(f.mainSha(), before, "main untouched");
  assert.equal(f.writeCalls().filter((c) => c.includes("PUT")).length, 0, "no merge call was made");
}));

test("PR 2 fails (409): land stops after PR 1, and a rerun resumes from PR 2", { tags: ["integration"] }, withFixture((f) => {
  three(f);
  const b = builtAndGated(f, [1, 2, 3]);
  f.setDb((d) => { d.failPut = { 2: { status: 409 } }; });
  const l1 = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(l1.code, 1);
  assert.match(l1.lines.join("\n"), /#2 was not merged: its head moved/);
  assert.deepEqual(loadBatch(f.stateDir, b.id).batch.landed.map((x) => x.n), [1]);
  assert.equal(f.writeCalls().filter((c) => c.includes("pulls/3/merge")).length, 0, "PR 3 was never attempted");
  f.setDb((d) => { d.failPut = {}; });
  const puts = () => f.writeCalls().filter((c) => c.includes("PUT")).length;
  const before = puts();
  const l2 = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(l2.code, 0, l2.lines.join("\n"));
  assert.equal(puts() - before, 2, "the rerun merged only PR 2 and PR 3, not PR 1 again");
  assert.equal(f.mainTree(), b.trees[2]);
}));

test("a squash that does not equal the batch tree stops at that PR and names the difference", { tags: ["integration"] }, withFixture((f) => {
  three(f);
  const b = builtAndGated(f, [1, 2, 3]);
  f.setDb((d) => { d.extraFile = { 2: "surprise.txt" }; });
  const l = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(l.code, 1, "a main tree that is not the batch tree must fail the land");
  const text = l.lines.join("\n");
  assert.match(text, /#2 merged, but main's tree/);
  assert.match(text, /surprise\.txt/);
  assert.equal(f.writeCalls().filter((c) => c.includes("pulls/3/merge")).length, 0, "stopped at the first mismatch, PR 3 not merged");
  const rec = loadBatch(f.stateDir, b.id).batch;
  assert.equal(rec.landed.at(-1).tree_ok, false);
  const again = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(again.code, 1);
  assert.match(again.lines.join("\n"), /did not match the batch tree/, "a rerun does not walk past a mismatch");
}));

test("a gate record for another tree, a missing gate, a red suite: nothing lands, nothing is recorded", { tags: ["integration"] }, withFixture((f) => {
  three(f);
  const bb = build({ ...ctx(f), prs: [1, 2, 3] });
  const batch = loadBatch(f.stateDir, bb.batch.id).batch;
  assert.match(land({ ...ctx(f), id: batch.id, apply: true, sleep }).lines.join("\n"), /has not been gated/);
  const red = gate({ run, stateDir: f.stateDir, queueDirPath: f.queueDir, id: batch.id, runQueue: () => ({ exit: 1 }) });
  assert.equal(red.code, 1);
  assert.match(red.lines[0], /^red:/);
  assert.equal(existsSync(path.join(f.stateDir, "gates")), false, "a red run records no gate pass");
  f.fakeRun(batch, { tree: "0".repeat(40) });
  const ok = gate({ run, stateDir: f.stateDir, queueDirPath: f.queueDir, id: batch.id, runQueue: () => ({ exit: 0 }) });
  assert.equal(ok.code, 0, ok.lines.join("\n"));
  const pre = landPreflight({ ...ctx(f), id: batch.id });
  assert.equal(pre.code, 1);
  assert.match(pre.lines.join("\n"), /not the batch tree/);
  f.fakeRun(batch, { dirty: true });
  const dirty = gate({ run, stateDir: f.stateDir, queueDirPath: f.queueDir, id: batch.id, runQueue: () => ({ exit: 0 }) });
  assert.equal(dirty.code, 1, "a dirty run is not a gate");
}));

test("main moved since the build: land refuses", { tags: ["integration"] }, withFixture((f) => {
  three(f);
  const b = builtAndGated(f, [1, 2, 3]);
  g(f.repo, "fetch", "-q", "origin");
  g(f.repo, "push", "-q", "origin", `${g(f.repo, "commit-tree", "-p", "origin/main", "-m", "moved", "origin/main^{tree}")}:refs/heads/main`);
  const l = land({ ...ctx(f), id: b.id, apply: true, sleep });
  assert.equal(l.code, 1);
  assert.match(l.lines.join("\n"), /main moved/);
}));

test("mergeable not yet computed: land polls, then proceeds; a PR that stays unknown stops", { tags: ["integration"] }, withFixture((f) => {
  three(f);
  const b = builtAndGated(f, [1, 2, 3]);
  f.setDb((d) => { d.mergeableNullFor = { 1: 1000 }; });
  let t = 0;
  // A 20 s step reaches the 60 s bound in a few polls; each poll spawns the gh stub (#668).
  const stuck = land({ ...ctx(f), id: b.id, apply: true, sleep: () => { t += 20_000; }, clock: () => t });
  assert.equal(stuck.code, 1);
  assert.match(stuck.lines.join("\n"), /did not compute mergeable within 60 s/);
  assert.equal(f.writeCalls().filter((c) => c.includes("PUT")).length, 0, "nothing merged while mergeable was unknown");
  f.setDb((d) => { d.mergeableNullFor = { 1: 4 }; });
  t = 0;
  const l = land({ ...ctx(f), id: b.id, apply: true, sleep: () => { t += 2000; }, clock: () => t });
  assert.equal(l.code, 0, l.lines.join("\n"));
  assert.ok(t >= 2000, "it waited");
}));

test("dry runs write nothing: state dir, local refs, worktrees, remote refs and gh writes are byte-identical", { tags: ["integration"] }, withFixture((f) => {
  three(f);
  const b = builtAndGated(f, [1, 2, 3]);
  const before = f.snapshot();
  const callsBefore = f.calls().length;
  const d = dryRun({ ...ctx(f), prs: [1, 2, 3] });
  assert.equal(d.code, 0, d.lines.join("\n"));
  const l = land({ ...ctx(f), id: b.id, apply: false, sleep });
  assert.equal(l.code, 0, l.lines.join("\n"));
  assert.match(l.lines.join("\n"), /dry run/);
  assert.equal(f.snapshot(), before, "a dry run changed something");
  assert.ok(f.calls().length > callsBefore, "the dry runs did read through gh (the snapshot is able to see calls)");
  assert.equal(f.calls().slice(callsBefore).filter((c) => c.includes("-X")).length, 0, "no non-GET call");
  // and before any build exists, the dry run also leaves nothing behind
  const f2 = makeFixture();
  try {
    f2.addPr(1, { "a.txt": "a\n" });
    const s = f2.snapshot();
    assert.equal(dryRun({ ...ctx(f2), prs: [1] }).code, 0);
    assert.equal(f2.snapshot(), s);
  } finally { f2.cleanup(); }
}));

test("a conflict outside CHANGELOG.md aborts the merge, leaves the worktree clean and writes the resolver record", { tags: ["integration"] }, withFixture((f) => {
  // a file in one PR and a directory of the same name in the other: different paths, so the plan passes, and the merge conflicts
  f.addPr(1, { "d": "a file\n" });
  f.addPr(2, { "d/x.txt": "x\n" });
  assert.equal(planBatch({ gh: f.gh, repo: REPO, prs: [1, 2] }).ok, true);
  const r = build({ ...ctx(f), prs: [1, 2] });
  assert.equal(r.code, 1, r.lines.join("\n"));
  assert.match(r.lines.join("\n"), /conflict merging #2/);
  const id = readdirSync(path.join(f.stateDir, "merge-batches")).find((n) => n.endsWith(".json")).slice(0, -5);
  const rec = loadBatch(f.stateDir, id).batch;
  assert.equal(rec.status, "conflict");
  assert.equal(rec.conflict.pr, 2);
  assert.ok(rec.conflict.files.length > 0);
  assert.equal(g(rec.worktree, "status", "--porcelain"), "", "the merge was aborted, the worktree is clean");
  assert.match(gate({ run, stateDir: f.stateDir, queueDirPath: f.queueDir, id, runQueue: () => ({ exit: 0 }) }).lines.join("\n"), /conflict/);
}));

test("unionConflicts keeps both sides in order and refuses a leftover marker", { tags: ["integration"] }, () => {
  assert.equal(unionConflicts("a\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> pr\nb\n"), "a\nours\ntheirs\nb\n");
  assert.equal(unionConflicts("a\n<<<<<<< HEAD\nours\n=======\ntheirs\n"), null, "an unclosed block is not a resolution");
});

test("the CLI: a bad invocation exits 2 with usage, through cli.mjs and through mergeCmd", { tags: ["integration"] }, async () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "cli.mjs");
  const r = spawnSync(process.execPath, [cli, "merge", "batch", "abc"], { encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: tmpdir() } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /merge: usage/);
  const errs = [];
  assert.equal(await mergeCmd(["nope"], { err: (s) => errs.push(s) }), 2);
  assert.equal(await mergeCmd(["batch", "gate"], { err: (s) => errs.push(s), root: ".", repo: "o/r" }), 2);
  assert.ok(errs.length >= 2);
});
