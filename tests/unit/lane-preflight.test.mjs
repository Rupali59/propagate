// `propagate lane-preflight` probes (propagate#351). Fixtures are real `git worktree add` worktrees in a temp directory whose path
// contains a space, so a path that is split or percent-decoded wrongly fails here. Python environments are hand-built (files only).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runPreflight, renderPreflight } from "../../lib/lanes/preflight.mjs";

const GENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR"]) delete GENV[k];
const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GENV });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const put = (p, body = "x\n") => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, body); };

/** tmp (with a space) / "main repo" with tracked package.json and pyproject.toml, and a linked worktree nested under it. */
function fx({ uvLock = false } = {}) {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "pf test-")));
  const main = path.join(tmp, "main repo");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  put(path.join(main, "package.json"), JSON.stringify({ dependencies: { left: "1" } }));
  put(path.join(main, "pyproject.toml"), "[project]\nname='p'\n");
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
test("deploy: the env pair is own; project.json in the working directory is own even with a repo.json above", { tags: ["integration"] }, () => {
  const f = fx();
  const d = (o = {}) => get(run(f, { deploy: true, home: f.tmp, ...o }), "deploy");
  assert.equal(d({ env: { VERCEL_ORG_ID: "o", VERCEL_PROJECT_ID: "p" } }).verdict, "own");
  put(path.join(f.main, ".vercel", "repo.json"), "{}");
  put(path.join(f.lane, ".vercel", "project.json"), "{}");
  assert.equal(d().verdict, "own");
  f.done();
});

test("deploy: project.json at the root while deploying from a subdirectory is no link", { tags: ["integration"] }, () => {
  const f = fx();
  put(path.join(f.lane, ".vercel", "project.json"), "{}");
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
