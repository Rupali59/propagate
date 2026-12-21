// doctor's `# Design` section (propagate#528 step 3): the impeccable install, adoption, and its own doctor. Report only.
// Fixtures are in-memory: a checkout list, an `io` that answers existence, tracking and the launcher run. The real binary is never run.
import { test } from "node:test";
import assert from "node:assert/strict";

import { Reporter } from "../../lib/report/doctor/reporter.mjs";
import { checkDesign, compareVersions, impeccableEntries, renderingRepos, launcherFor, SEVERITY } from "../../lib/report/doctor/design.mjs";

const entry = (scope, version, installPath = `/plug/${version}`) => ({ scope, version, installPath });
const installed = (...e) => ({ version: 2, plugins: { "impeccable@mk": e } });
const known = { mk: { installLocation: "/mk" } };
const listing = (version) => JSON.stringify({ plugins: [{ name: "impeccable", version }] });

/** A world: roots with their files; `repo` per checkout; which config files are tracked. */
function world({ roots, tracked = [], doctor = () => ({ status: 0, stdout: JSON.stringify({ findings: [] }), error: null }), latest = "4.12.1", launcher = true }) {
  const files = new Map();
  for (const [root, list] of Object.entries(roots)) for (const f of list) files.set(`${root}/${f}`, f === "pubspec.yaml" ? "flutter:\n  uses-material-design: true\n" : "x");
  files.set("/mk/.claude-plugin/marketplace.json", listing(latest));
  const calls = [];
  const io = {
    exists: (p) => files.has(p) || (launcher && p.endsWith("/skills/impeccable/scripts/impeccable")),
    readFile: (p) => {
      if (!files.has(p)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(p);
    },
    list: (d) => [...files.keys()].filter((k) => k.startsWith(`${d}/`) && !k.slice(d.length + 1).includes("/")).map((k) => k.slice(d.length + 1)),
    isPrimary: (p) => !p.includes("-wt"),
    tracked: (root, f) => tracked.includes(`${root}/${f}`),
    runDoctor: (l, root) => {
      calls.push(root);
      return doctor(root);
    },
    now: (() => { let t = 0; return () => (t += 500); })(),
  };
  return { io, calls };
}

const run = async (opts) => {
  const reporter = new Reporter();
  await checkDesign({ reporter, ...opts });
  return reporter;
};
const text = (r) => r.entries.map((e) => `${e.kind}: ${e.label} ${e.detail}`).join("\n");

// Six rendering repos (one also present as a worktree), plus an archived repo and one under .templates.
const R = (n) => `/ws/r${n}`;
const ROOTS = {
  [R(1)]: ["DESIGN.md"], [R(2)]: ["next.config.mjs"], [R(3)]: ["pubspec.yaml"], [R(4)]: ["DESIGN.md", ".impeccable/config.json"],
  [R(5)]: ["DESIGN.md", ".impeccable/config.json"], [R(6)]: ["DESIGN.md", ".impeccable/config.json"],
  "/ws/r6-wt": ["DESIGN.md", ".impeccable/config.json"],
  "/ws/old": ["DESIGN.md", "ARCHIVED.md"], "/ws/.templates/t": ["DESIGN.md"],
};
const CHECKOUTS = [
  ...[1, 2, 3, 4, 5, 6].map((n) => ({ path: R(n), repo: `o/r${n}` })),
  { path: "/ws/r6-wt", repo: "o/r6" },
  { path: "/ws/old", repo: "o/old" },
  { path: "/ws/.templates/t", repo: "o/t" },
  { path: "/ws/plain", repo: "o/plain" },
];

test("adoption names the three repos without a tracked config, counting the worktree once and skipping archived and template repos", { tags: ["unit"] }, async () => {
  const { io } = world({ roots: ROOTS, tracked: [`${R(5)}/.impeccable/config.json`, `${R(6)}/.impeccable/config.json`] });
  const r = await run({ installed: installed(entry("user", "4.12.1")), known, checkouts: CHECKOUTS, io });
  const warn = r.entries.find((e) => e.label === "impeccable not adopted");
  assert.ok(warn, text(r));
  assert.match(warn.detail, /^4 of 6 rendering repos/);
  for (const n of [1, 2, 3]) assert.ok(warn.detail.includes(R(n)), `r${n} listed`);
  assert.ok(warn.detail.includes(R(4)), "r4 has a config file that git does not track, so it is listed too");
  assert.ok(!warn.detail.includes(R(5)) && !warn.detail.includes("/ws/old") && !warn.detail.includes(".templates") && !warn.detail.includes("r6-wt"));
});

test("exactly the fixture's counts: 3 missing when 3 are tracked", { tags: ["unit"] }, async () => {
  const tracked = [4, 5, 6].map((n) => `${R(n)}/.impeccable/config.json`);
  const { io } = world({ roots: ROOTS, tracked });
  const r = await run({ installed: installed(entry("user", "4.12.1")), known, checkouts: CHECKOUTS, io });
  assert.match(r.entries.find((e) => e.label === "impeccable not adopted").detail, /^3 of 6 rendering repos/);
});

test("a population under five prints `scan blind` and no verdict", { tags: ["unit"] }, async () => {
  const { io } = world({ roots: ROOTS });
  const r = await run({ installed: installed(entry("user", "4.12.1")), known, checkouts: CHECKOUTS.slice(0, 3), io });
  assert.match(text(r), /scan blind/);
  assert.ok(!r.entries.some((e) => e.label === "impeccable not adopted"));
  assert.ok(!r.entries.some((e) => /^impeccable doctor/.test(e.label)));
});

test("two installed scopes at different versions are reported, and one below the marketplace's latest is stale", { tags: ["unit"] }, async () => {
  const { io } = world({ roots: {}, latest: "4.13.0" });
  const r = await run({ installed: installed(entry("project", "4.10.0"), entry("user", "4.12.1")), known, checkouts: [], io });
  assert.match(text(r), /warn: impeccable scopes differ project 4\.10\.0, user 4\.12\.1/);
  assert.match(text(r), /warn: impeccable is stale project 4\.10\.0, user 4\.12\.1 below the marketplace's 4\.13\.0/);
});

test("every entry is read, not the first only: a stale second entry is found", { tags: ["unit"] }, async () => {
  const { io } = world({ roots: {}, latest: "4.12.1" });
  const r = await run({ installed: installed(entry("user", "4.12.1"), entry("project", "4.9.0")), known, checkouts: [], io });
  assert.match(text(r), /impeccable is stale project 4\.9\.0 below/);
});

test("a current install says so, an unreadable listing says why, and a missing install is attributable", { tags: ["unit"] }, async () => {
  const w = world({ roots: {} });
  assert.match(text(await run({ installed: installed(entry("user", "4.12.1")), known, checkouts: [], io: w.io })), /info: impeccable install 1 entry, all at 4\.12\.1/);
  assert.match(text(await run({ installed: installed(entry("user", "4.12.1")), known: {}, checkouts: [], io: w.io })), /impeccable latest unknown .*not in known_marketplaces/);
  assert.match(text(await run({ installed: { plugins: {} }, known, checkouts: [], io: w.io })), /no entry for impeccable/);
  assert.match(text(await run({ installed: null, known, checkouts: [], io: w.io })), /could not be read/);
});

test("impeccable doctor runs on the adopted repos only, one process each, and prints count and wall time", { tags: ["unit"] }, async () => {
  const tracked = [4, 5, 6].map((n) => `${R(n)}/.impeccable/config.json`);
  const w = world({
    roots: ROOTS, tracked,
    doctor: (root) => ({ status: 0, stdout: JSON.stringify({ findings: root === R(5) ? [{ id: "a-1" }, { id: "b-2" }] : [] }), error: null }),
  });
  const r = await run({ installed: installed(entry("user", "4.12.1")), known, checkouts: CHECKOUTS, io: w.io });
  assert.deepEqual(w.calls.sort(), [R(4), R(5), R(6)]);
  assert.match(text(r), new RegExp(`warn: impeccable doctor ${R(5)}: 2 finding\\(s\\): a-1, b-2`));
  assert.match(text(r), /info: impeccable doctor 3 repo\(s\) run, 1 with findings \(2 in all\), \d+\.\d s/);
});

test("a failing or unreadable impeccable doctor is a warning naming the repo; a missing launcher is said", { tags: ["unit"] }, async () => {
  const tracked = [4, 5, 6].map((n) => `${R(n)}/.impeccable/config.json`);
  const bad = world({ roots: ROOTS, tracked, doctor: (root) => (root === R(4) ? { status: 1, stdout: "", error: null } : root === R(5) ? { status: 0, stdout: "{}", error: null } : { status: null, stdout: "", error: "timed out after 30 s" }) });
  const r = await run({ installed: installed(entry("user", "4.12.1")), known, checkouts: CHECKOUTS, io: bad.io });
  assert.match(text(r), new RegExp(`impeccable doctor failed ${R(4)}: exit 1`));
  assert.match(text(r), new RegExp(`impeccable doctor unreadable ${R(5)}`));
  assert.match(text(r), /timed out after 30 s/);
  const none = world({ roots: ROOTS, tracked, launcher: false });
  assert.match(text(await run({ installed: installed(entry("user", "4.12.1")), known, checkouts: CHECKOUTS, io: none.io })), /impeccable doctor not run no launcher found/);
  assert.deepEqual(none.calls, []);
});

test("report only: nothing in the section votes, whatever it finds", { tags: ["unit"] }, async () => {
  const w = world({ roots: ROOTS, doctor: () => ({ status: 1, stdout: "", error: "boom" }), latest: "9.0.0" });
  const r = await run({ installed: installed(entry("project", "1.0.0"), entry("user", "2.0.0")), known, checkouts: CHECKOUTS, io: w.io });
  assert.equal(r.problems, 0);
  assert.ok(r.entries.every((e) => ["header", "info", "warn"].includes(e.kind)), r.entries.map((e) => e.kind).join(","));
  assert.equal(SEVERITY, "S3");
});

test("helpers: version compare, entry listing, launcher choice prefers the user scope, the worktree dedupe keeps the primary", { tags: ["unit"] }, () => {
  assert.ok(compareVersions("4.9.0", "4.12.1") < 0);
  assert.equal(compareVersions("4.12", "4.12.0"), 0);
  assert.equal(compareVersions("beta", "4.0.0"), null);
  assert.equal(impeccableEntries({ plugins: { "impeccable@a": [entry("user", "1")], "other@a": [entry("user", "2")] } }).length, 1);
  assert.equal(launcherFor([entry("project", "1.0.0", "/p"), entry("user", "1.0.0", "/u")], () => true), "/u/skills/impeccable/scripts/impeccable");
  assert.equal(launcherFor([entry("user", "1", "/u")], () => false), null);
  const { io } = world({ roots: ROOTS });
  const { population } = renderingRepos([{ path: "/ws/r6-wt", repo: "o/r6" }, { path: R(6), repo: "o/r6" }], io);
  assert.deepEqual(population.map((p) => p.root), [R(6)]);
});
