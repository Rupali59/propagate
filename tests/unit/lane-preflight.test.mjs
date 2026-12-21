// `propagate lane-preflight` probes (propagate#351). Fixtures are real `git worktree add` worktrees in a temp directory whose path
// contains a space, so a path that is split or percent-decoded wrongly fails here. Python environments are hand-built (files only).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runPreflight, renderPreflight, realIo } from "../../lib/lanes/preflight.mjs";

const GENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR"]) delete GENV[k];
const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GENV });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const put = (p, body = "x\n") => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, body); };

/** tmp (with a space) / "main repo" with tracked package.json and pyproject.toml, and a linked worktree nested under it. */
function fx({ uvLock = false, pkg = { dependencies: { a: "1" } }, tracked = {}, py = true } = {}) {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "pf test-")));
  const main = path.join(tmp, "main repo");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  put(path.join(main, "package.json"), JSON.stringify(pkg));
  if (py) put(path.join(main, "pyproject.toml"), "[project]\nname='p'\n");
  for (const [rel, body] of Object.entries(tracked)) put(path.join(main, rel), body);
  if (uvLock) put(path.join(main, "uv.lock"), "v\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "init");
  const wt = (name, base = path.join(main, ".claude", "worktrees")) => {
    const p = path.join(base, name);
    mkdirSync(base, { recursive: true });
    git(main, "worktree", "add", "-q", "-b", `b-${name.replace(/\W/g, "-")}`, p);
    return realpathSync(p);
  };
  return { tmp, main, wt, lane: wt("lane one"), done: () => rmSync(tmp, { recursive: true, force: true }) };
}
const run = (f, o = {}) => runPreflight({ dir: f.lane, env: {}, ...o });
const get = (r, prefix) => r.lines.find((l) => l.probe.startsWith(prefix));

// ------------------------------------------------------------------ node
test("node: a symlink to the main checkout's node_modules is a leak", { tags: ["integration"] }, () => {
  const f = fx();
  put(path.join(f.main, "node_modules", "a", "i.js"));
  symlinkSync(path.join(f.main, "node_modules"), path.join(f.lane, "node_modules"));
  const r = run(f);
  assert.equal(get(r, "node").verdict, "leak");
  assert.equal(r.exit, 1);
  f.done();
});

test("node: a symlink to a sibling worktree's node_modules is a leak", { tags: ["integration"] }, () => {
  const f = fx();
  const sib = f.wt("sibling");
  put(path.join(sib, "node_modules", "a", "i.js"));
  symlinkSync(path.join(sib, "node_modules"), path.join(f.lane, "node_modules"));
  assert.equal(get(run(f), "node").verdict, "leak");
  f.done();
});

test("node: walking up into the main checkout is a leak, and says it walked", { tags: ["integration"] }, () => {
  const f = fx();
  put(path.join(f.main, "node_modules", "a", "i.js"));
  const l = get(run(f), "node");
  assert.equal(l.verdict, "leak");
  assert.match(l.note, /walked up/);
  f.done();
});

test("node: walking up into a different repo's tree is outside, not a failure", { tags: ["integration"] }, () => {
  const f = fx();
  const outer = path.join(f.tmp, "outer repo");
  mkdirSync(outer);
  git(outer, "init", "-q");
  put(path.join(outer, "node_modules", "a", "i.js"));
  const w = f.wt("far lane", path.join(outer, "trees"));
  const r = runPreflight({ dir: w, env: {} });
  assert.equal(get(r, "node").verdict, "outside");
  assert.equal(r.exit, 2, "only the python probe could not check: outside is not a failure");
  f.done();
});

test("node: a copied node_modules is own, and so is a link to a store no checkout owns", { tags: ["integration"] }, () => {
  const f = fx();
  put(path.join(f.lane, "node_modules", "a", "i.js"));
  assert.equal(get(run(f), "node").verdict, "own");
  rmSync(path.join(f.lane, "node_modules"), { recursive: true });
  put(path.join(f.tmp, "store", "nm", "a", "i.js"));
  symlinkSync(path.join(f.tmp, "store", "nm"), path.join(f.lane, "node_modules"));
  assert.equal(get(run(f), "node").verdict, "own");
  f.done();
});

test("node: a first-level entry linked to the main checkout inside a real node_modules is a leak", { tags: ["integration"] }, () => {
  const f = fx();
  put(path.join(f.main, "pkgs", "shared", "i.js"));
  put(path.join(f.lane, "node_modules", "other", "i.js"));
  symlinkSync(path.join(f.main, "pkgs", "shared"), path.join(f.lane, "node_modules", "shared"));
  assert.equal(get(run(f), "node").verdict, "leak");
  f.done();
});

test("containment: a worktree nested inside this one is not own, and a missing worktree entry does not crash", { tags: ["integration"] }, () => {
  const f = fx();
  const nested = f.wt("nested", path.join(f.lane, "inner"));
  put(path.join(nested, "node_modules", "a", "i.js"));
  symlinkSync(path.join(nested, "node_modules"), path.join(f.lane, "node_modules"));
  assert.equal(get(run(f), "node").verdict, "leak", "the longest match owns the path, so the nested worktree does");
  const gone = f.wt("vanishing");
  rmSync(gone, { recursive: true, force: true });
  assert.doesNotThrow(() => run(f));
  f.done();
});

test("a main checkout is not a linked worktree: exit 0 and says so", { tags: ["integration"] }, () => {
  const f = fx();
  const r = runPreflight({ dir: f.main, env: {} });
  assert.equal(r.exit, 0);
  assert.equal(r.linked, false);
  assert.match(renderPreflight(r).join("\n"), /not a linked worktree/);
  f.done();
});

// ---------------------------------------------------------------- python
/** An environment under `dir` with a pyvenv.cfg and an empty site-packages; returns the site-packages path. */
function venv(dir) {
  put(path.join(dir, "pyvenv.cfg"), "home = /usr/bin\n");
  const sp = path.join(dir, "lib", "python3.12", "site-packages");
  mkdirSync(sp, { recursive: true });
  return sp;
}
const directUrl = (sp, dist, target, top) => {
  const di = path.join(sp, `${dist}-1.0.dist-info`);
  put(path.join(di, "direct_url.json"), JSON.stringify({ url: pathToFileURL(target).href, dir_info: { editable: true } }));
  if (top) put(path.join(di, "top_level.txt"), `${top}\n`);
};

test("python: an editable install of the main checkout is a package leak, the environment itself own", { tags: ["integration"] }, () => {
  const f = fx();
  directUrl(venv(path.join(f.lane, ".venv")), "pkg", f.main, "pkg");
  const r = run(f);
  assert.equal(get(r, "environment").verdict, "own");
  const p = get(r, "package");
  assert.equal(p.verdict, "leak");
  assert.ok(p.path.includes("main repo"), "the percent-encoded space in the URL is decoded");
  assert.equal(r.exit, 1);
  f.done();
});

test("python: an editable install of this worktree is own; of a submodule of main, a leak; of a missing target, could-not-check", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  directUrl(sp, "pkg", f.lane, "pkg");
  assert.equal(get(run(f), "package").verdict, "own");
  rmSync(path.join(sp, "pkg-1.0.dist-info"), { recursive: true });
  const sub = path.join(f.main, "vendor sub", "mod");
  mkdirSync(sub, { recursive: true });
  directUrl(sp, "pkg", sub, "mod");
  assert.equal(get(run(f), "package").verdict, "leak");
  rmSync(path.join(sp, "pkg-1.0.dist-info"), { recursive: true });
  directUrl(sp, "pkg", path.join(f.tmp, "does not exist"), "x");
  const r = run(f);
  assert.equal(get(r, "package").verdict, "could-not-check");
  assert.equal(r.exit, 2);
  f.done();
});

test("python: a finder-module editable whose package differs from its distribution leaks, and PYTHONPATH exempts only the package", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  mkdirSync(path.join(f.main, "src", "realpkg"), { recursive: true });
  directUrl(sp, "my_dist", f.main); // no top_level.txt: the finder's MAPPING names the package
  put(path.join(sp, "__editable___my_dist_1_0_finder.py"), `MAPPING: dict[str, str] = {'realpkg': '${path.join(f.main, "src", "realpkg")}'}\n`);
  assert.equal(get(run(f), "package").verdict, "leak");
  mkdirSync(path.join(f.lane, "src", "my_dist"), { recursive: true }); // the DISTRIBUTION's name is not the package
  assert.equal(get(run(f, { env: { PYTHONPATH: path.join(f.lane, "src") } }), "package").verdict, "leak");
  mkdirSync(path.join(f.lane, "src", "realpkg"), { recursive: true });
  assert.equal(get(run(f, { env: { PYTHONPATH: path.join(f.lane, "src") } }), "package").verdict, "own");
  f.done();
});

test("python: --python naming the main checkout's environment is an environment leak even with no editable install", { tags: ["integration"] }, () => {
  const f = fx();
  venv(path.join(f.main, ".venv"));
  const r = run(f, { python: path.join(f.main, ".venv", "bin", "python") });
  assert.equal(get(r, "environment").verdict, "leak");
  assert.equal(get(r, "package").verdict, "none");
  assert.equal(r.exit, 1);
  const r2 = run(f, { python: path.join(f.main, ".venv", "bin", "python"), env: { PYTHONPATH: f.lane } });
  assert.equal(get(r2, "environment").verdict, "leak", "PYTHONPATH never clears the environment line");
  f.done();
});

test("python: a hatchling-style editable (a .pth path line only) reports both lines, with and without PYTHONPATH", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  mkdirSync(path.join(f.main, "src", "hpkg"), { recursive: true });
  put(path.join(f.main, "src", "hpkg", "__init__.py"), "");
  put(path.join(sp, "_editable_impl_hpkg.pth"), `${path.join(f.main, "src")}\n`);
  put(path.join(sp, "zz.pth"), "import sys\n# comment\n");
  const r = run(f);
  assert.equal(get(r, "environment").verdict, "own");
  assert.equal(get(r, "package").verdict, "leak");
  mkdirSync(path.join(f.lane, "src", "hpkg"), { recursive: true });
  put(path.join(f.lane, "src", "hpkg", "__init__.py"), ""); // the main copy has one, so ours must too
  const r2 = run(f, { env: { PYTHONPATH: path.join(f.lane, "src") } });
  assert.equal(get(r2, "environment").verdict, "own");
  assert.equal(get(r2, "package").verdict, "own");
  f.done();
});

test("python: a root conftest.py adds the pytest note and the leak still stands", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  for (const root of [f.main, f.lane]) put(path.join(root, "cpkg", "__init__.py"), "");
  put(path.join(f.lane, "conftest.py"), "");
  put(path.join(sp, "_editable_impl_cpkg.pth"), `${f.main}\n`);
  const r = run(f);
  const p = get(r, "package");
  assert.equal(p.verdict, "leak");
  assert.match(p.note, /pytest in prepend mode uses your copy; scripts do not/);
  assert.equal(r.exit, 1);
  f.done();
});

test("python: a .venv-x environment is found", { tags: ["integration"] }, () => {
  const f = fx();
  venv(path.join(f.lane, ".venv-x"));
  const r = run(f);
  assert.equal(get(r, "environment").probe, "environment .venv-x");
  f.done();
});

test("python: no environment is exit 2, with and without a uv.lock", { tags: ["integration"] }, () => {
  for (const uvLock of [false, true]) {
    const f = fx({ uvLock });
    put(path.join(f.lane, "node_modules", "a", "i.js"));
    const r = run(f);
    const l = get(r, "python");
    assert.equal(l.verdict, "could-not-check");
    assert.match(l.note, /pass --python/);
    assert.equal(r.exit, 2);
    f.done();
  }
});

test("exit: a leak plus a could-not-check is 1, and both are printed", { tags: ["integration"] }, () => {
  const f = fx();
  put(path.join(f.main, "node_modules", "a", "i.js")); // node leak by walking up; python has no environment
  const r = run(f);
  assert.equal(r.exit, 1);
  const text = renderPreflight(r).join("\n");
  assert.match(text, /LEAK\s+node/);
  assert.match(text, /COULD-NOT-CHECK\s+python/);
  f.done();
});

// ---------------------------------------------------------------- deploy
const PROJECT_JSON = JSON.stringify({ projectId: "prj_1", orgId: "team_1" });
test("deploy: the env pair is own; project.json in the working directory is own even with a repo.json above", { tags: ["integration"] }, () => {
  const f = fx();
  const d = (o = {}) => get(run(f, { deploy: true, home: f.tmp, ...o }), "deploy");
  assert.equal(d({ env: { VERCEL_ORG_ID: "o", VERCEL_PROJECT_ID: "p" } }).verdict, "own");
  put(path.join(f.main, ".vercel", "repo.json"), "{}");
  put(path.join(f.lane, ".vercel", "project.json"), PROJECT_JSON);
  assert.equal(d().verdict, "own");
  f.done();
});

test("deploy: project.json at the root while deploying from a subdirectory is no link", { tags: ["integration"] }, () => {
  const f = fx();
  put(path.join(f.lane, ".vercel", "project.json"), PROJECT_JSON);
  mkdirSync(path.join(f.lane, "sub dir"));
  const r = run(f, { deploy: true, home: f.tmp, cwd: path.join(f.lane, "sub dir") });
  const l = get(r, "deploy");
  assert.equal(l.verdict, "leak");
  assert.match(l.note, /no link: the CLI will create a new project/);
  assert.equal(r.exit, 1);
  f.done();
});

test("deploy: a repo.json in the main checkout is a leak; one in the home directory is not used", { tags: ["integration"] }, () => {
  const f = fx();
  put(path.join(f.main, ".vercel", "repo.json"), "{}");
  const l = get(run(f, { deploy: true, home: f.tmp }), "deploy");
  assert.equal(l.verdict, "leak");
  assert.match(l.path, /main repo/);
  rmSync(path.join(f.main, ".vercel"), { recursive: true });
  put(path.join(f.tmp, ".vercel", "repo.json"), "{}");
  const h = get(run(f, { deploy: true, home: f.tmp }), "deploy");
  assert.equal(h.verdict, "leak");
  assert.match(h.note, /no link/);
  f.done();
});

test("deploy: not asked for, it is reported as not run", { tags: ["integration"] }, () => {
  const f = fx();
  const r = run(f);
  assert.equal(get(r, "deploy"), undefined);
  assert.ok(r.skipped.some((s) => s.startsWith("deploy")));
  f.done();
});

// ============================================================ review round 1 (hub-20): every unreadable or undecidable input is could-not-check
const worst = (r, prefix) => r.lines.filter((l) => l.probe.startsWith(prefix));
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

test("node: a declared dependency found nowhere is could-not-check, with or without any node_modules", { tags: ["integration"] }, () => {
  const f = fx();
  assert.equal(get(run(f), "node").verdict, "could-not-check", "no node_modules anywhere");
  put(path.join(f.lane, "node_modules", "other", "i.js"));
  const r = run(f);
  assert.equal(get(r, "node").verdict, "could-not-check", "a node_modules without the dependency");
  assert.equal(r.exit, 2);
  f.done();
});

test("node: optional and peer dependencies are not required", { tags: ["integration"] }, () => {
  const f = fx({ pkg: { optionalDependencies: { o: "1" }, peerDependencies: { p: "1" } } });
  assert.equal(get(run(f), "node").verdict, "none");
  f.done();
});

test("node: a dependency resolves as node does, to the first node_modules/<name> walking up, and that is what is judged", { tags: ["integration"] }, () => {
  const f = fx({ pkg: { dependencies: { a: "1", b: "1", c: "1" } } });
  put(path.join(f.lane, "node_modules", "a", "i.js"));
  put(path.join(f.lane, "node_modules", "c", "i.js"));
  put(path.join(f.main, "node_modules", "b", "i.js"));
  const r = run(f);
  const nodes = worst(r, "node");
  assert.equal(nodes.length, 1, "one line per package.json, not one per dependency");
  assert.equal(nodes[0].verdict, "leak");
  assert.match(nodes[0].note, /3 dependencies/);
  assert.match(nodes[0].note, /leak: b\b/);
  f.done();
});

test("node: .pnpm, .bin and a scope directory linked into another checkout are leaks even inside a real node_modules", { tags: ["integration"] }, () => {
  for (const entry of [".pnpm", ".bin", "@scope"]) {
    const f = fx();
    put(path.join(f.main, "elsewhere", "i.js"));
    put(path.join(f.lane, "node_modules", "a", "i.js"));
    symlinkSync(path.join(f.main, "elsewhere"), path.join(f.lane, "node_modules", entry));
    assert.equal(get(run(f), "node").verdict, "leak", entry);
    f.done();
  }
});

test("node: a link one level inside .pnpm or a scope directory is a leak", { tags: ["integration"] }, () => {
  for (const dir of [".pnpm", "@scope"]) {
    const f = fx();
    put(path.join(f.main, "elsewhere", "i.js"));
    put(path.join(f.lane, "node_modules", "a", "i.js"));
    mkdirSync(path.join(f.lane, "node_modules", dir), { recursive: true });
    symlinkSync(path.join(f.main, "elsewhere"), path.join(f.lane, "node_modules", dir, "x"));
    assert.equal(get(run(f), "node").verdict, "leak", dir);
    f.done();
  }
});

test("node: an unreadable node_modules is could-not-check, never own", { tags: ["integration"], skip: isRoot && "root reads everything" }, () => {
  const f = fx();
  put(path.join(f.lane, "node_modules", "a", "i.js"));
  chmodSync(path.join(f.lane, "node_modules"), 0o111);
  try {
    assert.equal(get(run(f), "node").verdict, "could-not-check");
  } finally {
    chmodSync(path.join(f.lane, "node_modules"), 0o755);
    f.done();
  }
});

test("node: a package.json tracked under node_modules is skipped, an invalid one is could-not-check", { tags: ["integration"] }, () => {
  const f = fx({ tracked: { "vendor/node_modules/x/package.json": JSON.stringify({ dependencies: { zzz: "1" } }), "bad/package.json": "{ not json" } });
  put(path.join(f.lane, "node_modules", "a", "i.js"));
  const r = run(f);
  assert.equal(worst(r, "node").some((l) => l.probe.includes("vendor/node_modules")), false);
  assert.equal(get(r, "node bad/package.json").verdict, "could-not-check");
  assert.equal(r.exit, 2);
  f.done();
});

// ---- python
test("python: an editable of this worktree listed before one of the main checkout is still a leak, in either order", { tags: ["integration"] }, () => {
  for (const [laneName, mainName] of [["a", "z"], ["z", "a"]]) {
    const f = fx();
    const sp = venv(path.join(f.lane, ".venv"));
    directUrl(sp, laneName, f.lane, "p1");
    directUrl(sp, mainName, f.main, "p2");
    assert.equal(get(run(f), "package").verdict, "leak", `lane ${laneName}, main ${mainName}`);
    f.done();
  }
});

test("python: PYTHONPATH exempts a package only when every package of the target is found and the first entry holding it is ours", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  for (const n of ["realpkg", "otherpkg"]) mkdirSync(path.join(f.main, "src", n), { recursive: true });
  directUrl(sp, "d", f.main);
  put(path.join(sp, "__editable___d_1_0_finder.py"), `MAPPING = {'realpkg': '${path.join(f.main, "src", "realpkg")}', 'otherpkg': '${path.join(f.main, "src", "otherpkg")}'}\n`);
  mkdirSync(path.join(f.lane, "src", "realpkg"), { recursive: true });
  const py = (...dirs) => run(f, { env: { PYTHONPATH: dirs.join(path.delimiter) } });
  assert.equal(get(py(path.join(f.lane, "src")), "package").verdict, "leak", "otherpkg is not found anywhere on PYTHONPATH");
  mkdirSync(path.join(f.lane, "src", "otherpkg"), { recursive: true });
  assert.equal(get(py(path.join(f.lane, "src")), "package").verdict, "own");
  assert.equal(get(py(path.join(f.main, "src"), path.join(f.lane, "src")), "package").verdict, "leak", "the first entry holding the package is the main checkout's");
  assert.equal(get(py(path.join(f.lane, "src"), path.join(f.main, "src")), "package").verdict, "own", "the first entry is ours");
  f.done();
});

test("python: a PYTHONPATH entry in another checkout is itself a leak, with no editable install at all", { tags: ["integration"] }, () => {
  const f = fx();
  venv(path.join(f.lane, ".venv"));
  mkdirSync(path.join(f.main, "src"), { recursive: true });
  const r = run(f, { env: { PYTHONPATH: path.join(f.main, "src") } });
  assert.equal(get(r, "pythonpath").verdict, "leak");
  assert.equal(r.exit, 1);
  f.done();
});

test("python: an unreadable site-packages is could-not-check", { tags: ["integration"], skip: isRoot && "root reads everything" }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  chmodSync(sp, 0o111);
  try {
    assert.equal(get(run(f), "package").verdict, "could-not-check");
  } finally {
    chmodSync(sp, 0o755);
    f.done();
  }
});

test("python: a corrupt direct_url.json is could-not-check; a finder MAPPING is a record on its own without one", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  put(path.join(sp, "bad-1.0.dist-info", "direct_url.json"), "{ not json");
  assert.equal(get(run(f), "package").verdict, "could-not-check");
  rmSync(path.join(sp, "bad-1.0.dist-info"), { recursive: true });
  mkdirSync(path.join(f.main, "src", "mp"), { recursive: true });
  put(path.join(sp, "__editable___mp_1_0_finder.py"), `MAPPING = {'mp': '${path.join(f.main, "src", "mp")}'}\n`);
  assert.equal(get(run(f), "package").verdict, "leak");
  f.done();
});

test("python: a site-packages that is a link into another checkout makes the environment line a leak", { tags: ["integration"] }, () => {
  const f = fx();
  const msp = venv(path.join(f.main, ".venv"));
  put(path.join(f.lane, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
  mkdirSync(path.join(f.lane, ".venv", "lib", "python3.12"), { recursive: true });
  symlinkSync(msp, path.join(f.lane, ".venv", "lib", "python3.12", "site-packages"));
  const r = run(f);
  assert.equal(get(r, "environment").verdict, "leak");
  assert.equal(r.exit, 1);
  f.done();
});

test("python: an explicit --python always runs the probe, whatever files are tracked", { tags: ["integration"] }, () => {
  const f = fx({ py: false });
  venv(path.join(f.main, ".venv"));
  assert.equal(get(run(f), "python").verdict, "none", "nothing tracked, nothing asked");
  const r = run(f, { python: path.join(f.main, ".venv", "bin", "python") });
  assert.equal(get(r, "environment").verdict, "leak");
  assert.equal(r.exit, 1);
  f.done();
});

test("python: every non-own package line is printed, not only the worst", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  mkdirSync(path.join(f.main, "x1"), { recursive: true });
  mkdirSync(path.join(f.main, "x2"), { recursive: true });
  directUrl(sp, "one", path.join(f.main, "x1"), "one");
  directUrl(sp, "two", path.join(f.main, "x2"), "two");
  const lines = worst(run(f), "package").filter((l) => l.verdict === "leak");
  assert.equal(lines.length, 2);
  assert.notEqual(lines[0].path, lines[1].path);
  f.done();
});

test("python: $VIRTUAL_ENV is the interpreter source when set, and a relative --python or PYTHONPATH entry resolves against the process working directory", { tags: ["integration"] }, () => {
  const f = fx();
  venv(path.join(f.main, ".venv"));
  venv(path.join(f.lane, ".venv"));
  assert.equal(get(run(f, { env: { VIRTUAL_ENV: path.join(f.main, ".venv") } }), "environment").verdict, "leak");
  assert.equal(get(run(f, { env: { VIRTUAL_ENV: path.join(f.lane, ".venv") } }), "environment").verdict, "own");
  const prev = process.cwd();
  try {
    process.chdir(f.main);
    assert.equal(get(run(f, { python: ".venv/bin/python" }), "environment").verdict, "leak");
    mkdirSync(path.join(f.main, "src"), { recursive: true });
    assert.equal(get(run(f, { env: { PYTHONPATH: "src" } }), "pythonpath").verdict, "leak");
  } finally {
    process.chdir(prev);
    f.done();
  }
});

test("python: several environments each get their lines; CRLF and relative .pth lines are read", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  const msp = venv(path.join(f.main, ".venv"));
  void msp;
  symlinkSync(path.join(f.main, ".venv"), path.join(f.lane, ".venv-x"));
  mkdirSync(path.join(f.main, "src"), { recursive: true });
  put(path.join(sp, "rel.pth"), `# c\r\n${path.relative(sp, path.join(f.main, "src"))}\r\n`);
  const r = run(f);
  assert.equal(get(r, "environment .venv-x").verdict, "leak");
  assert.equal(r.lines.find((l) => l.probe === "environment .venv").verdict, "own");
  const pkg = r.lines.find((l) => l.probe === "package .venv");
  assert.equal(pkg.verdict, "leak");
  assert.equal(pkg.path, path.join(f.main, "src"));
  f.done();
});

test("a git failure is exit 2 with a reason, never a pass", { tags: ["integration"] }, () => {
  const f = fx();
  const real = realIo();
  const r = runPreflight({ dir: f.lane, env: {} }, { ...real, git: (cwd, args) => (args[0] === "worktree" ? null : real.git(cwd, args)) });
  assert.equal(r.exit, 2);
  assert.match(r.reason, /worktree list failed/);
  assert.equal(runPreflight({ dir: f.tmp, env: {} }).exit, 2);
  f.done();
});

test("a submodule checkout is could-not-check and names the superproject", { tags: ["integration"] }, () => {
  const f = fx();
  const src = path.join(f.tmp, "sub src");
  mkdirSync(src);
  git(src, "init", "-q", "-b", "main");
  put(path.join(src, "f.txt"));
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "i");
  git(f.main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, "vendor sub");
  const r = runPreflight({ dir: path.join(f.main, "vendor sub"), env: {} });
  assert.equal(r.exit, 2);
  assert.match(r.reason, /submodule/);
  assert.ok(r.reason.includes(f.main), "names the superproject to run it on");
  f.done();
});

test("realpath is the platform's canonical (native) one", { tags: ["integration"] }, () => {
  const f = fx();
  mkdirSync(path.join(f.tmp, "CaseDir"));
  const lower = path.join(f.tmp, "casedir");
  if (existsSync(lower)) assert.equal(realIo().realpath(lower), path.join(f.tmp, "CaseDir"));
  assert.equal(realIo().realpath(path.join(f.tmp, "CaseDir")), path.join(f.tmp, "CaseDir"));
  f.done();
});

// ---- deploy
test("deploy: an invalid project.json, or one without projectId and orgId, is could-not-check; so is an invalid repo.json", { tags: ["integration"] }, () => {
  const f = fx();
  const d = () => get(run(f, { deploy: true, home: f.tmp }), "deploy");
  const pj = path.join(f.lane, ".vercel", "project.json");
  put(pj, "{ nope");
  assert.equal(d().verdict, "could-not-check");
  put(pj, JSON.stringify({ projectId: "p" }));
  assert.equal(d().verdict, "could-not-check");
  put(pj, PROJECT_JSON);
  assert.equal(d().verdict, "own");
  rmSync(path.join(f.lane, ".vercel"), { recursive: true });
  put(path.join(f.lane, ".vercel", "repo.json"), "{ nope");
  assert.equal(d().verdict, "could-not-check");
  f.done();
});

test("deploy: exactly one of the two Vercel variables set is could-not-check", { tags: ["integration"] }, () => {
  const f = fx();
  for (const env of [{ VERCEL_ORG_ID: "o" }, { VERCEL_PROJECT_ID: "p" }]) {
    assert.equal(get(run(f, { deploy: true, home: f.tmp, env }), "deploy").verdict, "could-not-check");
  }
  f.done();
});

test("deploy: home and the working directory are compared by real path", { tags: ["integration"] }, () => {
  const f = fx();
  const homeLink = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "pf link-"))), "home link");
  symlinkSync(f.tmp, homeLink);
  put(path.join(f.tmp, ".vercel", "repo.json"), "{}");
  const l = get(run(f, { deploy: true, home: homeLink }), "deploy");
  assert.equal(l.verdict, "leak");
  assert.match(l.note, /no link/);
  f.done();
});

// ============================================================ review round 2 (hub-23)
const mkdir = (p) => mkdirSync(p, { recursive: true });

test("node: an optional-only package, and an optional or peer dependency resolved from another checkout, are judged", { tags: ["integration"] }, () => {
  const f = fx({ pkg: { optionalDependencies: { a: "1" } } });
  put(path.join(f.main, "node_modules", "a", "i.js"));
  symlinkSync(path.join(f.main, "node_modules"), path.join(f.lane, "node_modules"));
  assert.equal(get(run(f), "node").verdict, "leak", "optional-only package, node_modules linked to main");
  f.done();
  const g = fx({ pkg: { dependencies: { a: "1" }, peerDependencies: { p: "1" }, optionalDependencies: { o: "1" } } });
  put(path.join(g.lane, "node_modules", "a", "i.js"));
  put(path.join(g.main, "node_modules", "p", "i.js"));
  const l = get(run(g), "node");
  assert.equal(l.verdict, "leak", "a peer dependency found beside an own node_modules, in main");
  assert.match(l.note, /leak: p\b/);
  g.done();
  const h = fx({ pkg: { dependencies: { a: "1" }, optionalDependencies: { o: "1" } } });
  put(path.join(h.lane, "node_modules", "a", "i.js"));
  assert.equal(get(run(h), "node").verdict, "own", "an absent optional dependency is ignored");
  h.done();
});

test("python: an editable with unknown package names is not absorbed by one that has them, so PYTHONPATH cannot exempt both", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  mkdir(path.join(f.main, "libs", "b", "b"));
  directUrl(sp, "dista", f.main); // names unknown
  directUrl(sp, "distb", path.join(f.main, "libs", "b"), "b");
  mkdir(path.join(f.lane, "src", "b"));
  const r = run(f, { env: { PYTHONPATH: path.join(f.lane, "src") } });
  assert.ok(worst(r, "package").some((l) => l.verdict === "leak"));
  assert.equal(r.exit, 1);
  f.done();
});

test("a linked worktree of a submodule: a leak into the submodule's checkout is a leak, never outside", { tags: ["integration"] }, () => {
  const f = fx();
  const src = path.join(f.tmp, "sub src");
  mkdir(src);
  git(src, "init", "-q", "-b", "main");
  put(path.join(src, "package.json"), JSON.stringify({ dependencies: { a: "1" } }));
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "i");
  git(f.main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, "vendor sub");
  const sub = path.join(f.main, "vendor sub");
  const w = path.join(f.tmp, "sub wt");
  git(sub, "worktree", "add", "-q", "-b", "wtb", w);
  put(path.join(sub, "node_modules", "a", "i.js"));
  symlinkSync(path.join(sub, "node_modules"), path.join(w, "node_modules"));
  const r = runPreflight({ dir: realpathSync(w), env: {} });
  const v = r.reason ? "could-not-check" : get(r, "node").verdict;
  assert.equal(v, "leak", `got ${v}: ${r.reason ?? ""}`);
  assert.notEqual(v, "outside");
  assert.notEqual(v, "own");
  f.done();
});

test("python: with no project file tracked, a leaking environment, $VIRTUAL_ENV or PYTHONPATH is still exit 1", { tags: ["integration"] }, () => {
  const f = fx({ py: false });
  venv(path.join(f.main, ".venv"));
  mkdir(path.join(f.main, "src"));
  symlinkSync(path.join(f.main, ".venv"), path.join(f.lane, ".venv"));
  const a = run(f);
  assert.equal(get(a, "environment").verdict, "leak", "a .venv linked to main");
  assert.equal(a.exit, 1);
  rmSync(path.join(f.lane, ".venv"));
  assert.equal(run(f, { env: { VIRTUAL_ENV: path.join(f.main, ".venv") } }).exit, 1, "$VIRTUAL_ENV");
  const b = run(f, { env: { PYTHONPATH: path.join(f.main, "src") } });
  assert.equal(get(b, "pythonpath").verdict, "leak", "PYTHONPATH");
  assert.equal(b.exit, 1);
  assert.equal(get(run(f), "python").verdict, "none", "nothing in play");
  f.done();
});

test("python: PYTHONPATH judges the package's own real path, requires __init__.py when the other copy has one, and counts .py modules as names", { tags: ["integration"] }, () => {
  const f = fx();
  const sp = venv(path.join(f.lane, ".venv"));
  mkdir(path.join(f.main, "src", "foo"));
  put(path.join(f.main, "src", "foo", "__init__.py"), "");
  put(path.join(sp, "_editable_impl_foo.pth"), `${path.join(f.main, "src")}\n`);
  const py = () => run(f, { env: { PYTHONPATH: path.join(f.lane, "src") } });
  mkdir(path.join(f.lane, "src"));
  symlinkSync(path.join(f.main, "src", "foo"), path.join(f.lane, "src", "foo"));
  assert.equal(get(py(), "package").verdict, "leak", "lane/src/foo is a link into main");
  rmSync(path.join(f.lane, "src", "foo"));
  mkdir(path.join(f.lane, "src", "foo"));
  assert.equal(get(py(), "package").verdict, "leak", "no __init__.py, though the main copy has one");
  put(path.join(f.lane, "src", "foo", "__init__.py"), "");
  assert.equal(get(py(), "package").verdict, "own");
  put(path.join(f.main, "src", "mod.py"), "");
  assert.equal(get(py(), "package").verdict, "leak", "mod.py is a name too, and is not found");
  put(path.join(f.lane, "src", "mod.py"), "");
  assert.equal(get(py(), "package").verdict, "own");
  f.done();
});

test("node: links inside a real .bin and inside .pnpm/<x>/node_modules are leaks", { tags: ["integration"] }, () => {
  for (const rel of [[".bin", "tool"], [".pnpm", "x@1", "node_modules", "foo"]]) {
    const f = fx();
    put(path.join(f.main, "elsewhere", "i.js"));
    put(path.join(f.lane, "node_modules", "a", "i.js"));
    mkdir(path.dirname(path.join(f.lane, "node_modules", ...rel)));
    symlinkSync(path.join(f.main, "elsewhere"), path.join(f.lane, "node_modules", ...rel));
    assert.equal(get(run(f), "node").verdict, "leak", rel[0]);
    f.done();
  }
});

test("node: a node_modules linked elsewhere is judged even when package.json declares nothing; a nested .venv beside an own root one is judged", { tags: ["integration"] }, () => {
  const f = fx({ pkg: { name: "x" } });
  put(path.join(f.main, "node_modules", "a", "i.js"));
  symlinkSync(path.join(f.main, "node_modules"), path.join(f.lane, "node_modules"));
  assert.equal(get(run(f), "node").verdict, "leak");
  f.done();
  const g = fx({ tracked: { "sub/pyproject.toml": "[project]\nname='s'\n" } });
  venv(path.join(g.lane, ".venv"));
  venv(path.join(g.main, ".venv"));
  mkdir(path.join(g.lane, "sub"));
  symlinkSync(path.join(g.main, ".venv"), path.join(g.lane, "sub", ".venv"));
  const r = run(g);
  assert.equal(r.lines.find((l) => l.probe === "environment .venv").verdict, "own");
  assert.equal(r.lines.find((l) => l.probe === "environment sub/.venv").verdict, "leak");
  g.done();
});

test("node: an uninstalled package.json says it may be a fixture; Yarn PnP is named and not supported; both stay exit 2", { tags: ["integration"] }, () => {
  const f = fx();
  const r = run(f);
  assert.match(get(r, "node").note, /fixture/);
  put(path.join(f.lane, ".pnp.cjs"), "");
  const p = run(f);
  assert.equal(get(p, "node").verdict, "could-not-check");
  assert.match(get(p, "node").note, /Yarn Plug'n'Play/);
  assert.equal(p.exit, 2);
  f.done();
});

test("a failing git ls-files, an unreadable package.json, and a leak link inside a walked-up node_modules are all judged", { tags: ["integration"] }, () => {
  const f = fx();
  const real = realIo();
  const noLs = runPreflight({ dir: f.lane, env: {} }, { ...real, git: (cwd, args) => (args[0] === "ls-files" ? null : real.git(cwd, args)) });
  assert.equal(get(noLs, "node").verdict, "could-not-check");
  assert.equal(get(noLs, "python").verdict, "could-not-check");
  assert.equal(noLs.exit, 2);
  put(path.join(f.lane, "node_modules", "a", "i.js"));
  const unreadable = runPreflight({ dir: f.lane, env: {} }, { ...real, readFile: (p) => (p.endsWith("package.json") ? null : real.readFile(p)) });
  assert.equal(get(unreadable, "node").verdict, "could-not-check");
  assert.match(get(unreadable, "node").note, /could not be read/);
  f.done();
  const g = fx();
  const outer = path.join(g.tmp, "outer repo");
  mkdir(outer);
  git(outer, "init", "-q");
  put(path.join(outer, "node_modules", "a", "i.js"));
  put(path.join(g.main, "elsewhere", "i.js"));
  symlinkSync(path.join(g.main, "elsewhere"), path.join(outer, "node_modules", "shared"));
  const w = g.wt("far lane", path.join(outer, "trees"));
  assert.equal(get(runPreflight({ dir: w, env: {} }), "node").verdict, "leak", "an entry of the walked-up node_modules links into a sibling checkout");
  g.done();
});
