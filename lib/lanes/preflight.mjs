/**
 * lib/lanes/preflight.mjs — `propagate lane-preflight` (propagate#351): did what this lane just ran resolve inside its OWN
 * worktree, or inside another checkout of the same repo?
 *
 * REPORTS ONLY. Nothing here refuses, blocks or writes. A lane runs it once, after installs and before reporting, and pastes the
 * verdict lines. Refusal inside `lane-checks` and a deploy hook are a later stage, decided on what this finds in real lanes.
 *
 * PURE over an injected `io` ({git, realpath, exists, isSymlink, readFile, readdir}); `realIo()` is the real one. Verdicts:
 *   own            resolved inside this worktree (or a store no checkout owns)
 *   leak           resolved inside ANOTHER checkout of the same repo (the main checkout, a sibling worktree)
 *   outside        resolved inside a different git repo's tree (shown, not a failure)
 *   none           nothing to resolve
 *   could-not-check  the probe could not decide; never read as a pass
 * Exit: 0 no leak and nothing unchecked, 1 a leak, 2 could not check (a leak outranks it; both are printed).
 * THE RULE for every probe: something it could not read or decide is `could-not-check`, never `own` and never `none`.
 * LIMIT: only worktrees of THIS repo's git common directory are known. A second, independent clone of the same repo is not seen,
 * so a path inside it reads as `outside`, not `leak`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubGitLocationEnv } from "../core/git-location-env.mjs";

export const VERDICTS = Object.freeze(["own", "leak", "outside", "none", "could-not-check"]);

/** The real filesystem and git. Every method returns null/false on failure; none throws. */
export function realIo() {
  const safe = (f, d = null) => { try { return f(); } catch { return d; } };
  return {
    git: (cwd, args) => {
      const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 15000, env: scrubGitLocationEnv(), maxBuffer: 64 * 1024 * 1024 });
      return r.error || r.status !== 0 ? null : String(r.stdout);
    },
    realpath: (p) => safe(() => realpathSync.native(p)),
    exists: (p) => safe(() => existsSync(p), false),
    isSymlink: (p) => safe(() => lstatSync(p).isSymbolicLink(), false),
    readFile: (p) => safe(() => readFileSync(p, "utf8")),
    readdir: (p) => safe(() => readdirSync(p)),
  };
}

const within = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const line = (probe, verdict, p, extra = {}) => ({ probe, verdict, path: p ?? null, ...extra });

/**
 * Who owns a real path: the LONGEST matching entry of `git worktree list` (so a worktree nested in this one is not this one).
 * @returns {{verdict: "own"|"leak"|"outside", path: string, owner: string|null}}
 */
export function classify(real, ctx, io) {
  let owner = null;
  for (const w of ctx.worktrees) if (within(real, w) && (owner === null || w.length > owner.length)) owner = w;
  if (owner !== null) return { verdict: owner === ctx.root ? "own" : "leak", path: real, owner };
  // Owned by no worktree entry: inside another git repo's tree (a Homebrew prefix is one) is `outside`, else a global store.
  let d = path.dirname(real);
  for (;;) {
    if (io.exists(path.join(d, ".git"))) return { verdict: "outside", path: real, owner: d };
    const up = path.dirname(d);
    if (up === d) return { verdict: "own", path: real, owner: null };
    d = up;
  }
}

/** Resolve the worktree context. @returns {{ok: false, reason: string}|{ok: true, root, linked, worktrees}} */
export function worktreeContext(dir, io) {
  const top = io.git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel"]);
  if (top === null) return { ok: false, reason: `${dir} is not inside a git repo` };
  const root = io.realpath(top.trim()) ?? top.trim();
  const sup = (io.git(root, ["rev-parse", "--show-superproject-working-tree"]) ?? "").trim();
  if (sup) return { ok: false, reason: `${root} is a submodule checkout, not a worktree of its own repo: run lane-preflight on its superproject ${io.realpath(sup) ?? sup}` };
  const gd = io.git(root, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  const cd = io.git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (gd === null || cd === null) return { ok: false, reason: `git could not report the git dir of ${root}` };
  const linked = (io.realpath(gd.trim()) ?? gd.trim()) !== (io.realpath(cd.trim()) ?? cd.trim());
  const list = io.git(root, ["worktree", "list", "--porcelain"]);
  if (list === null) return { ok: false, reason: `git worktree list failed in ${root}` };
  const worktrees = new Set([root]);
  for (const l of list.split("\n")) {
    if (!l.startsWith("worktree ")) continue;
    const real = io.realpath(l.slice("worktree ".length)); // a missing directory is skipped
    if (real) worktrees.add(real);
  }
  // A linked worktree of a SUBMODULE: `git worktree list` names the module's git directory, not its checkout. The checkout
  // is `core.worktree` of the shared config; without it the owner of a path cannot be established, and that is never `outside`.
  const commonReal = io.realpath(cd.trim()) ?? cd.trim();
  const cw = (io.git(root, ["config", "--file", path.join(commonReal, "config"), "--get", "core.worktree"]) ?? "").trim();
  const primary = cw ? io.realpath(path.resolve(commonReal, cw)) : null;
  if (primary) worktrees.add(primary);
  else if (/[\\/]modules[\\/]/.test(commonReal)) return { ok: false, reason: `${root} is a worktree of a submodule and the checkout that owns it could not be established from ${commonReal}, so no path can be judged` };
  return { ok: true, root, linked, worktrees: [...worktrees] };
}

const LEAK_FIX = {
  node: "install dependencies inside this worktree (a real node_modules, not a link or a parent's)",
  environment: "create an environment of this worktree's own (for example `uv venv` here, then install the project into it) and run the tests with it; PYTHONPATH does not change which environment's packages load",
  package: "reinstall the project editable from this worktree into its own environment, or put this worktree's source directory first on PYTHONPATH",
  pythonpath: "remove that directory from PYTHONPATH, or point it at this worktree's own source",
  deploy: "link this worktree (`vercel link` run in it), or set VERCEL_ORG_ID and VERCEL_PROJECT_ID, before deploying",
};

const RANK = ["own", "none", "outside", "could-not-check", "leak"];
const worstOf = (items) => items.reduce((w, i) => (RANK.indexOf(i.verdict) > RANK.indexOf(w.verdict) ? i : w), items[0]);
const names = (items, v) => [...new Set(items.filter((i) => i.verdict === v).map((i) => i.name))];
const list = (xs) => (xs.length > 8 ? `${xs.slice(0, 8).join(", ")} +${xs.length - 8} more` : xs.join(", "));

/** Every tracked file matching the pathspecs, or null when git failed. */
export const tracked = (ctx, io, patterns) => {
  const out = io.git(ctx.root, ["ls-files", "-z", "--", ...patterns.map((n) => `:(glob)**/${n}`)]);
  return out === null ? null : out.split("\0").filter(Boolean);
};

// ---------------------------------------------------------------- node
/** The first node_modules/<name> found walking up from `dir`, as node resolves it. */
function resolveDep(dir, name, io) {
  for (let d = dir; ; d = path.dirname(d)) {
    const cand = path.join(d, "node_modules", name);
    if (io.exists(cand)) return { nm: path.join(d, "node_modules"), cand };
    if (path.dirname(d) === d) return null;
  }
}

/** Judge one node_modules directory and every entry in it: links, `.bin`, `.pnpm` (and the `node_modules` inside each package there) and scope directories. */
function scanModules(nm, ctx, io) {
  const items = [];
  const real = io.realpath(nm);
  if (!real) return [{ name: "node_modules", verdict: "could-not-check", path: nm }];
  const c = classify(real, ctx, io);
  items.push({ name: "node_modules", verdict: c.verdict, path: c.path });
  const top = io.readdir(nm);
  if (top === null) return [...items, { name: "node_modules", verdict: "could-not-check", path: nm, unreadable: true }];
  /** Judge one entry; "dir" means a real directory (or a link that stays ours) that may be descended. */
  const entry = (ep, name) => {
    if (!io.isSymlink(ep)) return "dir";
    if (!io.exists(ep)) return "dangling"; // resolves nowhere, so it cannot mislead
    const r = io.realpath(ep);
    if (!r) { items.push({ name, verdict: "could-not-check", path: ep }); return "skip"; }
    const ec = classify(r, ctx, io);
    items.push({ name, verdict: ec.verdict, path: ec.path });
    return ec.verdict === "leak" ? "skip" : "dir";
  };
  const scanDir = (dir, label, scopes) => {
    const ls = io.readdir(dir);
    if (ls === null) { items.push({ name: label || "node_modules", verdict: "could-not-check", path: dir }); return; }
    for (const e of ls) {
      const ep = path.join(dir, e);
      if (entry(ep, `${label}${e}`) === "dir" && scopes && e.startsWith("@")) scanDir(ep, `${label}${e}/`, false);
    }
  };
  scanDir(nm, "", true);
  for (const e of top) {
    const ep = path.join(nm, e);
    if (io.isSymlink(ep)) continue; // already judged, and a leak is not descended
    if (e === ".bin") scanDir(ep, ".bin/", false);
    if (e === ".pnpm") {
      scanDir(ep, ".pnpm/", false);
      for (const child of io.readdir(ep) ?? []) {
        const inner = path.join(ep, child, "node_modules");
        if (!io.isSymlink(path.join(ep, child)) && io.exists(inner)) scanDir(inner, `.pnpm/${child}/`, true);
      }
    }
  }
  return items;
}

/** The nearest `.pnp.cjs` (Yarn Plug'n'Play) at or above `dir`, or null. */
function findPnp(dir, io) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (io.exists(path.join(d, ".pnp.cjs"))) return path.join(d, ".pnp.cjs");
    if (path.dirname(d) === d) return null;
  }
}

export function probeNode(ctx, io) {
  const files = tracked(ctx, io, ["package.json"]);
  if (files === null) return [line("node", "could-not-check", null, { note: "git ls-files failed" })];
  const lines = [];
  const scanned = new Map();
  for (const rel of files) {
    if (/(^|\/)node_modules\//.test(rel)) continue; // a vendored package.json is not this project's
    const label = `node ${rel}`;
    const text = io.readFile(path.join(ctx.root, rel));
    let pkg = null;
    try { pkg = text === null ? null : JSON.parse(text); } catch { pkg = null; }
    if (!pkg || typeof pkg !== "object") { lines.push(line(label, "could-not-check", null, { note: text === null ? "package.json could not be read" : "invalid package.json" })); continue; }
    const req = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    const opt = Object.keys({ ...pkg.optionalDependencies, ...pkg.peerDependencies }).filter((n) => !req.includes(n));
    const dir = path.join(ctx.root, path.dirname(rel));
    const ownNm = path.join(dir, "node_modules");
    const items = [];
    const used = new Set();
    let walked = false;
    let optFound = 0;
    if (io.exists(ownNm)) used.add(ownNm); // its own, even when it lacks a dependency or package.json declares none
    // Required dependencies must be found; optional and peer ones are judged when found and ignored when absent.
    for (const [name, required] of [...req.map((n) => [n, true]), ...opt.map((n) => [n, false])]) {
      const r = resolveDep(dir, name, io);
      if (!r) { if (required) items.push({ name, verdict: "could-not-check", path: null }); continue; }
      if (!required) optFound++;
      used.add(r.nm);
      if (r.nm !== ownNm) walked = true;
      const real = io.realpath(r.cand);
      if (!real) { items.push({ name, verdict: "could-not-check", path: r.cand }); continue; }
      const c = classify(real, ctx, io);
      items.push({ name, verdict: c.verdict, path: c.path });
    }
    if (!req.length && !used.size) continue; // declares nothing and installs nothing: nothing to resolve
    for (const nm of used) {
      if (!scanned.has(nm)) scanned.set(nm, scanModules(nm, ctx, io));
      items.push(...scanned.get(nm));
    }
    const w = worstOf(items);
    const parts = [`${req.length} dependencies${optFound ? ` and ${optFound} optional or peer found` : ""}`];
    for (const v of ["leak", "could-not-check", "outside"]) { const n = names(items, v); if (n.length) parts.push(`${v}: ${list(n)}`); }
    if (walked) parts.push("walked up");
    if (items.some((i) => i.verdict === "could-not-check" && i.path === null)) {
      parts.push(findPnp(dir, io) ? "a dependency was found in no node_modules and Yarn Plug'n'Play (.pnp.cjs) is in use, which is not supported" : "a dependency was found in no node_modules (if this package.json is a test fixture, nothing is expected to be installed for it)");
    }
    lines.push(line(label, w.verdict, w.path, { note: parts.join("; "), ...(w.verdict === "leak" ? { fix: LEAK_FIX.node } : {}) }));
  }
  if (!lines.length) return [line("node", "none", null, { note: "no tracked package.json with dependencies or a node_modules" })];
  return lines;
}

// -------------------------------------------------------------- python
export const PY_FILES = Object.freeze(["pyproject.toml", "setup.py", "setup.cfg"]);
/** The pathspecs that decide "is this a Python repo", shared with `propagate brief`. */
export const PY_PATHSPECS = Object.freeze(PY_FILES.map((n) => `:(glob)**/${n}`));
const overlaps = (a, b) => within(a, b) || within(b, a);

/** @returns {{sps: string[], unreadable: string[]}} */
function sitePackagesOf(env, io) {
  const sps = [];
  const unreadable = [];
  const dir = path.join(env, "lib");
  const ls = io.readdir(dir);
  if (ls === null) { if (io.exists(dir)) unreadable.push(dir); }
  else for (const n of ls) if (/^python/.test(n)) sps.push(path.join(dir, n, "site-packages"));
  return { sps: sps.filter((p) => io.exists(p)), unreadable };
}

const norm = (x) => x.toLowerCase().replace(/[-_.]+/g, "_");

/**
 * Editable sources read from site-packages files only: direct_url.json, `.pth` path lines and each finder MAPPING target.
 * Every record carries the DISTRIBUTION it belongs to (a finder or .pth is attributed to the editable distribution whose
 * normalised name is a whole token of its file name, else it is a distribution of its own), so names are tracked per distribution.
 */
function editables(sps, io) {
  const recs = [];
  const bad = [];
  const dists = new Set();
  const later = [];
  for (const sp of sps) {
    const ls = io.readdir(sp);
    if (ls === null) { bad.push(`${sp} could not be read`); continue; }
    for (const n of ls) {
      const f = path.join(sp, n);
      if (n.endsWith(".dist-info")) {
        const du = path.join(f, "direct_url.json");
        if (!io.exists(du)) continue;
        const text = io.readFile(du);
        let j = null;
        try { j = text === null ? null : JSON.parse(text); } catch { j = null; }
        if (!j || typeof j !== "object") { bad.push(`${du} is unreadable or not JSON`); continue; }
        if (j.dir_info?.editable !== true) continue;
        let target = null;
        try { target = typeof j.url === "string" && j.url.startsWith("file:") ? fileURLToPath(j.url) : null; } catch { target = null; }
        if (!target) { bad.push(`${du} has an editable url that is not a file: url`); continue; }
        const top = (io.readFile(path.join(f, "top_level.txt")) ?? "").split("\n").map((x) => x.trim()).filter(Boolean);
        const id = norm(n.replace(/-[^-]*\.dist-info$/, ""));
        dists.add(id);
        recs.push({ target: path.resolve(target), dist: id, packages: new Set(top) });
      } else if ((/^__editable__.*\.py$/.test(n)) || n.endsWith(".pth")) later.push({ sp, n, f });
    }
  }
  const attribute = (n) => {
    const nb = norm(n.replace(/\.(py|pth)$/, ""));
    const hit = [...dists].filter((id) => new RegExp(`(^|_)${id}(_|$)`).test(nb)).sort((x, y) => y.length - x.length)[0];
    return hit ?? `file:${n}`;
  };
  for (const { sp, n, f } of later) {
    const text = io.readFile(f);
    if (text === null) { bad.push(`${f} could not be read`); continue; }
    const dist = attribute(n);
    if (n.endsWith(".pth")) {
      for (const raw of text.split(/\r?\n/)) {
        const l = raw.trim();
        if (!l || l.startsWith("#") || /^import[ \t]/.test(l)) continue;
        const target = path.resolve(sp, l);
        const pk = new Set();
        for (const e of io.readdir(target) ?? []) {
          if (io.exists(path.join(target, e, "__init__.py"))) pk.add(e);
          else if (/\.py$/.test(e) && !["setup.py", "conftest.py", "__init__.py"].includes(e)) pk.add(e.slice(0, -3)); // top-level modules are names too
        }
        recs.push({ target, dist, packages: pk });
      }
    } else {
      const m = /MAPPING[^=\n]*=\s*(\{[\s\S]*?\})/.exec(text);
      if (m) for (const kv of m[1].matchAll(/['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g)) recs.push({ target: path.resolve(kv[2]), dist, packages: new Set([kv[1]]) });
    }
  }
  return { recs, bad };
}

function probePythonEnv(envDir, label, ctx, io, pyPath) {
  const envReal = io.realpath(envDir);
  if (!envReal) return [line(`environment ${label}`, "could-not-check", envDir, { note: "environment could not be resolved" })];
  const out = [];
  const { sps, unreadable } = sitePackagesOf(envReal, io);
  const envItems = [{ ...classify(envReal, ctx, io), what: "environment" }];
  for (const sp of sps) {
    const r = io.realpath(sp);
    envItems.push(r ? { ...classify(r, ctx, io), what: "site-packages" } : { verdict: "could-not-check", path: sp, what: "site-packages" });
  }
  for (const u of unreadable) envItems.push({ verdict: "could-not-check", path: u, what: "lib directory" });
  const ew = worstOf(envItems);
  out.push(line(`environment ${label}`, ew.verdict, ew.path, ew.verdict === "leak" ? { fix: LEAK_FIX.environment, note: `its ${ew.what === "environment" ? "packages are" : "site-packages are"} that checkout's` } : ew.verdict === "could-not-check" ? { note: `${ew.what} could not be read` } : {}));
  if (!sps.length) { out.push(line(`package ${label}`, "could-not-check", envReal, { note: "no site-packages found in the environment" })); return out; }
  const { recs, bad } = editables(sps, io);
  const results = bad.map((b) => line(`package ${label}`, "could-not-check", null, { note: b }));
  // Group records only when they overlap AND have the same owner: a worktree nested in the main checkout overlaps it.
  const groups = [];
  for (const r of recs) {
    const real = io.exists(r.target) ? io.realpath(r.target) : null;
    const c = real ? classify(real, ctx, io) : null;
    const key = c ? `${c.verdict}|${c.owner ?? ""}` : `missing|${r.target}`;
    const hit = groups.find((g) => g.key === key && overlaps(g.target, r.target));
    if (hit) hit.recs.push(r); else groups.push({ key, c, target: r.target, recs: [r] });
  }
  /** Is package `p` supplied by the FIRST PYTHONPATH entry holding it, from this worktree's own real path, as complete as the other copy? */
  const supplied = (p, g) => {
    const e = pyPath.find((x) => io.exists(path.join(x, p)) || io.exists(path.join(x, `${p}.py`)));
    if (!e) return false;
    const isDir = io.exists(path.join(e, p));
    const cand = isDir ? path.join(e, p) : path.join(e, `${p}.py`);
    const real = io.realpath(cand);
    if (!real || classify(real, ctx, io).verdict !== "own") return false;
    const otherInit = g.recs.some((r) => io.exists(path.join(r.target, p, "__init__.py")) || (path.basename(r.target) === p && io.exists(path.join(r.target, "__init__.py"))));
    return !(isDir && otherInit && !io.exists(path.join(cand, "__init__.py")));
  };
  for (const g of groups) {
    if (!g.c) { results.push(line(`package ${label}`, "could-not-check", g.target, { note: "the editable install's target does not exist" })); continue; }
    if (g.c.verdict !== "leak") { results.push(line(`package ${label}`, g.c.verdict, g.c.path)); continue; }
    // Exempt only when EVERY distribution in the group has known names and EVERY name is supplied first from this worktree.
    const byDist = new Map();
    for (const r of g.recs) byDist.set(r.dist, new Set([...(byDist.get(r.dist) ?? []), ...r.packages]));
    const all = [...byDist.values()];
    const exempt = all.every((set) => set.size > 0 && [...set].every((p) => supplied(p, g)));
    const pk = [...new Set(all.flatMap((x) => [...x]))];
    if (exempt) { results.push(line(`package ${label}`, "own", g.c.path, { note: `editable target is another checkout, but PYTHONPATH supplies ${pk.join(", ")} first from this worktree` })); continue; }
    let note = null;
    if (pk.some((p) => io.exists(path.join(ctx.root, p, "__init__.py")) || io.exists(path.join(ctx.root, `${p}.py`))) && io.exists(path.join(ctx.root, "conftest.py"))) {
      note = "pytest in prepend mode uses your copy; scripts do not";
    }
    results.push(line(`package ${label}`, "leak", g.c.path, { fix: LEAK_FIX.package, ...(note ? { note } : {}) }));
  }
  if (!results.length) { out.push(line(`package ${label}`, "none", null, { note: "no editable install" })); return out; }
  const notOwn = results.filter((r) => r.verdict !== "own");
  out.push(...(notOwn.length ? notOwn : [results[0]]));
  return out;
}

export function probePython(ctx, io, { python = null, env = {} } = {}) {
  const files = tracked(ctx, io, PY_FILES);
  if (files === null) return [line("python", "could-not-check", null, { note: "git ls-files failed" })];
  // Relative --python and PYTHONPATH entries resolve against the process working directory, as the interpreter would.
  const pyPath = String(env.PYTHONPATH ?? "").split(path.delimiter).filter(Boolean).map((p) => path.resolve(p)).filter((p) => io.exists(p));
  const lead = [];
  for (const e of pyPath) {
    const real = io.realpath(e);
    if (!real) { lead.push(line(`pythonpath ${e}`, "could-not-check", e, { note: "PYTHONPATH entry could not be resolved" })); continue; }
    const c = classify(real, ctx, io);
    if (c.verdict === "leak") lead.push(line(`pythonpath ${e}`, "leak", c.path, { fix: LEAK_FIX.pythonpath }));
  }
  const cands = [];
  const hasCfg = (d) => io.exists(path.join(d, "pyvenv.cfg"));
  if (python) {
    const env0 = path.dirname(path.dirname(path.resolve(python))); // beside the UNRESOLVED path: the interpreter links to a shared base
    cands.push({ dir: env0, label: path.relative(ctx.root, env0) || env0, ok: hasCfg(env0), why: `${python} has no pyvenv.cfg beside it` });
  } else if (env.VIRTUAL_ENV) {
    const d = path.resolve(env.VIRTUAL_ENV);
    cands.push({ dir: d, label: "$VIRTUAL_ENV", ok: hasCfg(d), why: `VIRTUAL_ENV ${d} has no pyvenv.cfg` });
  } else {
    // Environments beside the root and beside every tracked Python project file (a nested sub/.venv is not the root's).
    const dirs = [...new Set(["", ...files.map((f) => path.dirname(f)).filter((d) => d !== ".")])];
    for (const rd of dirs) {
      for (const n of (io.readdir(path.join(ctx.root, rd)) ?? []).filter((x) => x.startsWith(".venv") || x === "venv").sort()) {
        const d = path.join(ctx.root, rd, n);
        if (hasCfg(d)) cands.push({ dir: d, label: path.join(rd, n), ok: true });
      }
    }
  }
  const usable = cands.filter((c) => c.ok);
  const inPlay = files.length > 0 || python || env.VIRTUAL_ENV || usable.length > 0;
  if (!inPlay) return lead.length ? lead : [line("python", "none", null, { note: "no tracked pyproject.toml, setup.py or setup.cfg, no environment, and no --python or $VIRTUAL_ENV" })];
  if (!usable.length) {
    const why = cands[0]?.why ?? "no .venv* or venv environment in this worktree";
    return [...lead, line("python", "could-not-check", null, { note: `${why}; pass --python with the interpreter you ran; if you used \`uv run\`, say so in the lane's report` })];
  }
  return [...lead, ...usable.flatMap((c) => probePythonEnv(c.dir, c.label, ctx, io, pyPath))];
}

// -------------------------------------------------------------- deploy
export function probeDeploy(ctx, io, { cwd, env = {}, home = os.homedir() } = {}) {
  const org = env.VERCEL_ORG_ID;
  const pid = env.VERCEL_PROJECT_ID;
  if (org && pid) return [line("deploy", "own", null, { note: "VERCEL_ORG_ID and VERCEL_PROJECT_ID are set; no link file is read" })];
  if (org || pid) return [line("deploy", "could-not-check", null, { note: `only ${org ? "VERCEL_ORG_ID" : "VERCEL_PROJECT_ID"} is set; the CLI needs both or neither, so which project it deploys to is undecided` })];
  const cwdReal = io.realpath(path.resolve(cwd));
  if (!cwdReal) return [line("deploy", "could-not-check", cwd, { note: "the working directory could not be resolved" })];
  const homeReal = home ? (io.realpath(path.resolve(home)) ?? path.resolve(home)) : null;
  const judge = (file, kind, note) => {
    const text = io.readFile(file);
    let j = null;
    try { j = text === null ? null : JSON.parse(text); } catch { j = null; }
    const okShape = j && typeof j === "object" && (kind === "repo" || (typeof j.projectId === "string" && j.projectId && typeof j.orgId === "string" && j.orgId));
    if (!okShape) return line("deploy", "could-not-check", file, { note: `${path.basename(file)} is ${text === null ? "unreadable" : kind === "project" ? "invalid or has no projectId and orgId" : "invalid"}` });
    const real = io.realpath(file);
    if (!real) return line("deploy", "could-not-check", file, { note: "link file could not be resolved" });
    const c = classify(real, ctx, io);
    return line("deploy", c.verdict, c.path, { note, ...(c.verdict === "leak" ? { fix: LEAK_FIX.deploy } : {}) });
  };
  const pj = path.join(cwdReal, ".vercel", "project.json");
  if (io.exists(pj)) return [judge(pj, "project", ".vercel/project.json in the working directory")];
  for (let d = cwdReal; ; d = path.dirname(d)) {
    if (homeReal && d === homeReal) break;
    const rj = path.join(d, ".vercel", "repo.json");
    if (io.exists(rj)) return [judge(rj, "repo", "nearest .vercel/repo.json above the working directory")];
    if (path.dirname(d) === d) break;
  }
  return [line("deploy", "leak", null, { note: "no link: the CLI will create a new project", fix: LEAK_FIX.deploy })];
}

// ----------------------------------------------------------------- run
/**
 * @param {object} o {dir, python?, deploy?, env?, home?, cwd?}
 * @returns {{exit: 0|1|2, reason?: string, root?: string, linked?: boolean, lines: object[], ran: string[], skipped: string[]}}
 */
export function runPreflight(o, io = realIo()) {
  const ctx = worktreeContext(o.dir, io);
  if (!ctx.ok) return { exit: 2, reason: ctx.reason, lines: [], ran: [], skipped: [] };
  if (!ctx.linked) return { exit: 0, root: ctx.root, linked: false, reason: "not a linked worktree: nothing to compare against", lines: [], ran: [], skipped: ["node", "python", "deploy"] };
  const env = o.env ?? process.env;
  const lines = [];
  const ran = [];
  const skipped = [];
  const take = (name, ls) => { (ls.length === 1 && ls[0].verdict === "none" ? skipped : ran).push(name); lines.push(...ls); };
  take("node", probeNode(ctx, io));
  take("python", probePython(ctx, io, { python: o.python ?? null, env }));
  if (o.deploy) take("deploy", probeDeploy(ctx, io, { cwd: path.resolve(o.cwd ?? o.dir), env, home: o.home }));
  else skipped.push("deploy (pass --deploy)");
  const exit = lines.some((l) => l.verdict === "leak") ? 1 : lines.some((l) => l.verdict === "could-not-check") ? 2 : 0;
  return { exit, root: ctx.root, linked: true, lines, ran, skipped };
}

/** Text lines for a result. */
export function renderPreflight(r) {
  const out = [];
  if (r.reason && r.exit === 2) return [`lane-preflight: ${r.reason}`];
  if (!r.linked) return [`lane-preflight: ${r.reason} (exit 0)`];
  out.push(`lane-preflight: ${r.root} (linked worktree)`);
  for (const l of r.lines) {
    out.push(`${l.verdict.toUpperCase().padEnd(15)} ${l.probe}${l.path ? `  ${l.path}` : ""}${l.note ? `  (${l.note})` : ""}`);
    if (l.fix) out.push(`${" ".repeat(16)}fix: ${l.fix}`);
  }
  out.push(`lane-preflight: probes run: ${r.ran.join(", ") || "none"}; nothing to check: ${r.skipped.join(", ") || "none"} (exit ${r.exit})`);
  return out;
}
