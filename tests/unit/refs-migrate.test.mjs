/**
 * `migrateRefs` — adopt a v1 branch registry without an inconsistent window.
 *
 * ORDER IS THE WHOLE DESIGN (plan amendment A1):
 *
 *     read v1 -> convert IN MEMORY -> diff vs fresh -> append events -> THEN write
 *
 * Never build -> write -> diff. The previous snapshot is the ONLY record of the
 * prior state, so overwriting it before diffing loses every change since the
 * last capture. On astro-platform that is currently 12 real prunes.
 *
 * Dry-run by default, mirroring `relocateLedger` and `migrate` rather than
 * inventing a third preview mechanism.
 */
// @size medium — starts processes (CLI or script); run when affected

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, utimes } from "node:fs/promises";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { migrateRefs } from "../../lib/refs/migrate-refs.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

/** Every byte under a tree, so a dry run can be proven inert. */
function treeSnapshot(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === ".git") continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else out.push(`${path.relative(root, abs)}::${readFileSync(abs, "utf8")}`);
    }
  };
  walk(root);
  return out.join("\n");
}

/** A workspace repo with a v1 snapshot naming `branches`, some of which are gone. */
async function fixture(t, { v1Branches = ["main", "gone-feat"], realBranches = ["main"] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "mrefs-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  // Pin the initial branch name explicitly. `git init` with no `-b` falls back
  // to whatever `init.defaultBranch` (or git's compiled-in default) says, which
  // is "main" only because this machine's Apple-CLT git ships a SYSTEM gitconfig
  // setting it — verified via GIT_CONFIG_NOSYSTEM=1, which reproduces plain
  // git's "master" default. The fixture below hardcodes "main" as the branch
  // name throughout, so the repo must actually have one, on every machine.
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { stdio: ["ignore", "pipe", "pipe"] });
  git("config", "user.email", "t@e.st");
  git("config", "user.name", "t");
  await writeFile(path.join(root, "f.txt"), "x\n");
  git("add", "-A");
  git("commit", "-qm", "seed");
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  for (const b of realBranches) if (b !== "main") git("branch", b);

  const refs = {};
  for (const b of v1Branches) {
    refs[b] = {
      head: head.slice(0, 7),
      is_active_line: b === "main",
      last_commit_iso: "2026-08-01T00:00:00Z",
      merge_state: b === "main" ? "same" : "unmerged",
      upstream: null,
      upstream_track: "",
      worktrees: b === "main" ? [root] : [],
    };
  }
  await mkdir(path.join(root, "propagation", "refs"), { recursive: true });
  await writeFile(
    path.join(root, "propagation", "refs", "snapshot.json"),
    JSON.stringify({ schema_version: 1, captured_at: "2026-08-24T00:00:00Z", captured_by: "hygiene/branch-registry",
                     projects: { workspace: { base_ref: "origin/main", refs } } }, null, 2) + "\n",
  );
  await writeFile(path.join(root, "propagation", "refs", "lifecycle.jsonl"),
    JSON.stringify({ type: "branch_lifecycle", event: "baseline", project: "workspace", ref_count: v1Branches.length }) + "\n");
  return root;
}

test("dry run writes NOTHING — asserted on the tree, not on the return value", { tags: ["integration"] }, async (t) => {
  const root = await fixture(t);
  const before = treeSnapshot(root);
  const r = await migrateRefs({ workspace: root, now: "2026-08-24T07:00:00Z" });
  assert.equal(r.applied, false);
  assert.deepEqual(treeSnapshot(root), before, "a preview that writes is not a preview");
});

test("the dry run SHOWS the prunes, before anything is written", { tags: ["integration"] }, async (t) => {
  // The 12 real prunes on astro-platform are the reason this order exists. They
  // must be visible for a person to read BEFORE the write, not discoverable
  // afterwards in a log.
  const root = await fixture(t);
  const r = await migrateRefs({ workspace: root, now: "2026-08-24T07:00:00Z" });
  const pruned = r.events.filter((e) => e.type === "pruned");
  assert.equal(pruned.length, 1, `gone-feat must be pruned, got ${JSON.stringify(r.events.map((e) => e.type))}`);
  assert.equal(pruned[0].ref, "gone-feat");
  assert.ok(pruned[0].work, "with its work verdict");
  assert.equal(pruned[0].window_seconds, 7 * 3600, "and the window it could have happened in");
});

test("--apply writes the v2 snapshot AND appends the events, in that order", { tags: ["integration"] }, async (t) => {
  const root = await fixture(t);
  const r = await migrateRefs({ workspace: root, apply: true, now: "2026-08-24T07:00:00Z" });
  assert.equal(r.applied, true);

  const snap = JSON.parse(readFileSync(path.join(root, "propagation", "refs", "snapshot.json"), "utf8"));
  assert.equal(snap.schema_version, 2);
  assert.equal(snap.captured_by, "propagate/refs");

  const log = readFileSync(path.join(root, "propagation", "refs", "lifecycle.jsonl"), "utf8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(log.length, 2, "the v1 baseline stays, the new prune is appended");
  assert.equal(log[0].type, "branch_lifecycle", "frozen v1 history is never rewritten");
  assert.equal(log[1].schema, 2);
  assert.equal(log[1].type, "pruned");
});

test("is_active_line SURVIVES the conversion", { tags: ["integration"] }, async (t) => {
  // E1: the flag comes from config, not git. A conversion that drops it produces
  // a file that passes conformance and is worse than the one it replaced.
  const root = await fixture(t);
  await mkdir(path.join(root, "docs", "conventions"), { recursive: true });
  await writeFile(path.join(root, "docs", "conventions", "CONTEXT-BUDGET.md"),
    '# B\n\n```toml\n[active_lines]\nworkspace = "main"\n```\n');

  await migrateRefs({ workspace: root, apply: true, now: "2026-08-24T07:00:00Z" });
  const snap = JSON.parse(readFileSync(path.join(root, "propagation", "refs", "snapshot.json"), "utf8"));
  assert.equal(snap.projects.workspace.refs.main.is_active_line, true, "the declared active line must still be flagged");
});

test("a workspace with NO snapshot is a first run, not an error", { tags: ["integration"] }, async (t) => {
  // E4: the other six workspaces have no file at all.
  const root = await mkdtemp(path.join(tmpdir(), "mrefs-none-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.email", "t@e.st"]);
  execFileSync("git", ["-C", root, "config", "user.name", "t"]);
  await writeFile(path.join(root, "f.txt"), "x\n");
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "seed"]);

  const r = await migrateRefs({ workspace: root, now: "2026-08-24T07:00:00Z" });
  assert.equal(r.previous, "absent", "absence is a named state, not a failure");
  assert.deepEqual(r.events.map((e) => e.type), ["baseline"], "everything is a baseline, nothing is `created`");
});

test("re-running on an ALREADY-v2 workspace is idempotent", { tags: ["integration"] }, async (t) => {
  // E4: a second run must append nothing and leave the snapshot byte-identical.
  const root = await fixture(t);
  await migrateRefs({ workspace: root, apply: true, now: "2026-08-24T07:00:00Z" });
  const after1 = treeSnapshot(root);

  const r2 = await migrateRefs({ workspace: root, apply: true, now: "2026-08-24T08:00:00Z" });
  assert.deepEqual(r2.events, [], `a second run must find nothing, got ${JSON.stringify(r2.events)}`);
  assert.deepEqual(treeSnapshot(root), after1, "and must not rewrite a byte");
});

test("a snapshot that changed under us ABORTS the write", { tags: ["integration"] }, async (t) => {
  // E5: `run_lib` removal stops future collect runs, but one already in flight
  // still writes. Same before/after discipline relocateLedger uses, pointed at a
  // concurrent writer instead of at our own dry run.
  const root = await fixture(t);
  const snapPath = path.join(root, "propagation", "refs", "snapshot.json");
  await assert.rejects(
    () => migrateRefs({
      workspace: root, apply: true, now: "2026-08-24T07:00:00Z",
      // Fires after the read, before the write — exactly the race being guarded.
      _afterRead: async () => {
        const t2 = new Date(Date.now() + 60_000);
        await utimes(snapPath, t2, t2);
      },
    }),
    /changed while|concurrent|abort/i,
    "a writer racing us must abort the run, not silently win or lose",
  );
});

/**
 * THE CLI PATH, not the library path.
 *
 * `migrateRefs` shipped correct, tested across six behaviours, and reachable
 * from NOTHING outside this file — the first live conversion ran from an ad-hoc
 * script. `rule:enforcement-watches-itself` instance 6 exactly: correct, tested,
 * unreachable, and its tests pass either way.
 *
 * So the wrapper gets its own dry-run assertion rather than inheriting the
 * library's. `rule:safety-flag-needs-a-test` §"Find every call site": all three
 * armed-dry-run instances in this tree were ONE guarded path plus ONE unguarded
 * path in the same command. A new entry point is a new unguarded path until
 * something asserts otherwise, and the assertion is on the TREE, never on
 * stdout — a guard that trusts the tool's own description of itself is the
 * failure it exists to catch.
 */
test("`migrate-refs` WITHOUT --apply leaves the tree byte-identical", { tags: ["integration"] }, async (t) => {
  const root = await fixture(t);
  const before = treeSnapshot(root);
  const cli = path.join(import.meta.dirname, "..", "..", "cli.mjs");

  const out = execFileSync("node", [cli, "migrate-refs", root], { env: hermeticEnv(), encoding: "utf8" });

  assert.equal(treeSnapshot(root), before, "the dry run touched the workspace");
  assert.match(out, /would apply/, "and it must say so, rather than reporting a write");
});

test("`migrate-refs --apply` DOES write — so the test above can fail", { tags: ["integration"] }, async (t) => {
  // Without this, the assertion above passes on a command that does nothing at
  // all, which is `rule:discernment-checks` §1: a check that cannot fail
  // reports success forever.
  const root = await fixture(t);
  const before = treeSnapshot(root);
  const cli = path.join(import.meta.dirname, "..", "..", "cli.mjs");

  execFileSync("node", [cli, "migrate-refs", root, "--apply"], { env: hermeticEnv(), encoding: "utf8" });

  assert.notEqual(treeSnapshot(root), before, "--apply wrote nothing — the dry-run test proves nothing");
});

/* ── N55: the argument is resolved, so --apply cannot strew a stray tree ── */

test("`migrate-refs <bare-name> --apply` on an UNKNOWN name creates nothing", { tags: ["integration"] }, async (t) => {
  // THE SHARPEST CASE. `refsDir()` joins `propagation/refs` onto its argument
  // and `migrate-refs.mjs:158` does `mkdirSync(dir, {recursive: true})`, so an
  // unresolved name used to mean: create `./<name>/propagation/refs/` in the
  // working directory, write a snapshot into it, and leave the real registry
  // untouched -- at exit 0. Now it is refused before any of that.
  const { mkdtemp, rm, readdir } = await import("node:fs/promises");
  const cwd = await mkdtemp(path.join(tmpdir(), "refs-stray-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const cli = path.join(import.meta.dirname, "..", "..", "cli.mjs");
  const before = (await readdir(cwd)).sort();

  const r = spawnSync("node", [cli, "migrate-refs", "NoSuchWorkspaceXyz", "--apply"], {
    env: hermeticEnv(),
    cwd, encoding: "utf8",
  });

  assert.equal(r.status, 2, `expected a refusal, got ${r.status}: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /no workspace named/);
  assert.deepEqual((await readdir(cwd)).sort(), before,
    "a refused migrate-refs created something in the working directory");
});

test("`migrate-refs <known-name>` resolves — the form the usage line documents", { tags: ["integration"] }, async (t) => {
  // The positive control, and the defect itself: a bare name used to report
  // `previous: absent, 0 projects, 0 refs` at exit 0. It is only meaningful
  // beside the test above; on its own it would pass with no resolution at all
  // as long as the command exited 0.
  const root = await fixture(t);
  const cli = path.join(import.meta.dirname, "..", "..", "cli.mjs");

  // The fixture is not a discovered workspace, so it is addressed by PATH —
  // which the resolver accepts at face value when it exists on disk.
  const out = execFileSync("node", [cli, "migrate-refs", root, "--json"], { env: hermeticEnv(), encoding: "utf8" });
  const plan = JSON.parse(out);
  assert.notEqual(plan.previous, "absent", "the fixture HAS a snapshot; 'absent' means it was not found");
  assert.ok(plan.projects > 0, `expected projects, got ${plan.projects} — the argument did not resolve`);
});
