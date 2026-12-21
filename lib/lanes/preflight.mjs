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
    realpath: (p) => safe(() => realpathSync(p)),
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
  return { ok: true, root, linked, worktrees: [...worktrees] };
}

const LEAK_FIX = {
  node: "install dependencies inside this worktree (a real node_modules, not a link or a parent's)",
  environment: "create an environment of this worktree's own (for example `uv venv` here, then install the project into it) and run the tests with it; PYTHONPATH does not change which environment's packages load",
  package: "reinstall the project editable from this worktree into its own environment, or put this worktree's source directory on PYTHONPATH",
  deploy: "link this worktree (`vercel link` run in it), or set VERCEL_ORG_ID and VERCEL_PROJECT_ID, before deploying",
};

function trackedFiles(ctx, io, names) {
  const out = io.git(ctx.root, ["ls-files", "-z", "--", ...names.map((n) => `:(glob)**/${n}`)]);
  return out === null ? null : out.split("\0").filter(Boolean);
}

// ---------------------------------------------------------------- node
export function probeNode(ctx, io) {
  const files = trackedFiles(ctx, io, ["package.json"]);
  if (files === null) return [line("node", "could-not-check", null, { note: "git ls-files failed" })];
  const lines = [];
  for (const rel of files) {
    let pkg;
    try { pkg = JSON.parse(io.readFile(path.join(ctx.root, rel)) ?? ""); } catch { continue; }
    const deps = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.optionalDependencies });
    if (!deps.length) continue;
    const dir = path.join(ctx.root, path.dirname(rel));
    const label = `node ${rel}`;
    const nm = path.join(dir, "node_modules");
    if (io.exists(nm)) {
      const real = io.realpath(nm);
      if (!real) { lines.push(line(label, "could-not-check", nm, { note: "node_modules could not be resolved" })); continue; }
      let c = classify(real, ctx, io);
      if (c.verdict === "own") {
        // First-level entries: a link to another checkout inside a real node_modules is still a leak.
        for (const e of io.readdir(nm) ?? []) {
          if (e.startsWith(".")) continue;
          const ep = path.join(nm, e);
          const subs = e.startsWith("@") ? (io.readdir(ep) ?? []).map((s) => path.join(ep, s)) : [ep];
          for (const sp of subs) {
            if (!io.isSymlink(sp)) continue;
            const r = io.realpath(sp);
            if (!r) continue;
            const ec = classify(r, ctx, io);
            if (ec.verdict === "leak") { c = ec; break; }
          }
          if (c.verdict === "leak") break;
        }
      }
      lines.push(line(label, c.verdict, c.path, c.verdict === "leak" ? { fix: LEAK_FIX.node } : {}));
      continue;
    }
    // No node_modules here: the first one found walking up is what node would resolve.
    let found = null;
    for (let d = path.dirname(dir); ; d = path.dirname(d)) {
      if (io.exists(path.join(d, "node_modules"))) { found = path.join(d, "node_modules"); break; }
      if (path.dirname(d) === d) break;
    }
    if (!found) { lines.push(line(label, "none", null, { note: "no node_modules here or above" })); continue; }
    const real = io.realpath(found);
    if (!real) { lines.push(line(label, "could-not-check", found, { note: "node_modules could not be resolved" })); continue; }
    const c = classify(real, ctx, io);
    lines.push(line(label, c.verdict, c.path, { note: "walked up", ...(c.verdict === "leak" ? { fix: LEAK_FIX.node } : {}) }));
  }
  if (!lines.length) return [line("node", "none", null, { note: "no tracked package.json with dependencies" })];
  return lines;
}

// -------------------------------------------------------------- python
const PY_FILES = ["pyproject.toml", "setup.py", "setup.cfg"];
const overlaps = (a, b) => within(a, b) || within(b, a);

function sitePackagesOf(env, io) {
  const out = [];
  for (const lib of ["lib", "lib64"]) for (const n of io.readdir(path.join(env, lib)) ?? []) if (/^python/.test(n)) out.push(path.join(env, lib, n, "site-packages"));
  out.push(path.join(env, "Lib", "site-packages"));
  return out.filter((p) => io.exists(p));
}

/** Editable sources read from site-packages, files only: direct_url.json (editable) and .pth path lines, merged where they overlap. */
function editables(sps, io) {
  const recs = [];
  for (const sp of sps) {
    const names = io.readdir(sp) ?? [];
    const finders = [];
    for (const n of names) if (/^__editable__.*\.py$/.test(n)) finders.push(io.readFile(path.join(sp, n)) ?? "");
    const mapping = [];
    for (const f of finders) {
      const m = /MAPPING[^=\n]*=\s*(\{[\s\S]*?\})/.exec(f);
      if (m) for (const kv of m[1].matchAll(/['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g)) mapping.push([kv[1], path.resolve(kv[2])]);
    }
    for (const n of names) {
      if (n.endsWith(".dist-info")) {
        const du = io.readFile(path.join(sp, n, "direct_url.json"));
        if (!du) continue;
        let j; try { j = JSON.parse(du); } catch { continue; }
        if (j?.dir_info?.editable !== true || typeof j.url !== "string" || !j.url.startsWith("file:")) continue;
        let target; try { target = fileURLToPath(j.url); } catch { continue; }
        const top = (io.readFile(path.join(sp, n, "top_level.txt")) ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
        recs.push({ target: path.resolve(target), dist: n.replace(/-[^-]*\.dist-info$/, ""), packages: new Set(top), mapping });
      } else if (n.endsWith(".pth")) {
        for (const raw of (io.readFile(path.join(sp, n)) ?? "").split(/\r?\n/)) {
          const l = raw.trim();
          if (!l || l.startsWith("#") || /^import[ \t]/.test(l)) continue;
          const target = path.resolve(sp, l);
          const pk = new Set();
          for (const e of io.readdir(target) ?? []) if (io.exists(path.join(target, e, "__init__.py"))) pk.add(e);
          recs.push({ target, dist: n, packages: pk, mapping });
        }
      }
    }
  }
  const merged = [];
  for (const r of recs) {
    for (const [k, v] of r.mapping) if (overlaps(v, r.target)) r.packages.add(k);
    const hit = merged.find((m) => overlaps(m.target, r.target));
    if (hit) for (const p of r.packages) hit.packages.add(p); else merged.push({ target: r.target, dist: r.dist, packages: new Set(r.packages) });
  }
  return merged;
}

function probePythonEnv(envDir, label, ctx, io, env) {
  const envReal = io.realpath(envDir);
  if (!envReal) return [line(`environment ${label}`, "could-not-check", envDir, { note: "environment could not be resolved" })];
  const out = [];
  const ec = classify(envReal, ctx, io);
  out.push(line(`environment ${label}`, ec.verdict, ec.path, ec.verdict === "leak" ? { fix: LEAK_FIX.environment, note: "its packages are that checkout's" } : {}));
  const sps = sitePackagesOf(envReal, io);
  if (!sps.length) { out.push(line(`package ${label}`, "could-not-check", envReal, { note: "no site-packages found in the environment" })); return out; }
  const recs = editables(sps, io);
  if (!recs.length) { out.push(line(`package ${label}`, "none", null, { note: "no editable install" })); return out; }
  const pyPath = String(env.PYTHONPATH ?? "").split(path.delimiter).filter(Boolean).map((p) => io.realpath(path.resolve(p))).filter(Boolean);
  const results = [];
  for (const r of recs) {
    const real = io.exists(r.target) ? io.realpath(r.target) : null;
    if (!real) { results.push(line(`package ${label}`, "could-not-check", r.target, { note: "the editable install's target does not exist" })); continue; }
    const c = classify(real, ctx, io);
    if (c.verdict !== "leak") { results.push(line(`package ${label}`, c.verdict, c.path)); continue; }
    // Exempt only when PYTHONPATH names a directory of THIS worktree holding the package itself (never the distribution name).
    const pk = [...r.packages];
    const own = pyPath.filter((d) => classify(d, ctx, io).verdict === "own");
    const exempt = pk.find((p) => own.some((d) => io.exists(path.join(d, p)) || io.exists(path.join(d, `${p}.py`))));
    if (exempt) { results.push(line(`package ${label}`, "own", c.path, { note: `editable target is another checkout, but PYTHONPATH supplies ${exempt} from this worktree` })); continue; }
    let note = null;
    if (pk.some((p) => io.exists(path.join(ctx.root, p, "__init__.py")) || io.exists(path.join(ctx.root, `${p}.py`))) && io.exists(path.join(ctx.root, "conftest.py"))) {
      note = "pytest in prepend mode uses your copy; scripts do not";
    }
    results.push(line(`package ${label}`, "leak", c.path, { fix: LEAK_FIX.package, ...(note ? { note } : {}) }));
  }
  const worst = results.find((r) => r.verdict === "leak") ?? results.find((r) => r.verdict === "could-not-check") ?? results.find((r) => r.verdict === "outside") ?? results[0];
  out.push(worst);
  return out;
}

export function probePython(ctx, io, { python = null, env = {} } = {}) {
  const files = trackedFiles(ctx, io, PY_FILES);
  if (files === null) return [line("python", "could-not-check", null, { note: "git ls-files failed" })];
  if (!files.length) return [line("python", "none", null, { note: "no tracked pyproject.toml, setup.py or setup.cfg" })];
  const cands = [];
  const hasCfg = (d) => io.exists(path.join(d, "pyvenv.cfg"));
  if (python) {
    const env0 = path.dirname(path.dirname(path.resolve(python))); // beside the UNRESOLVED path: the interpreter links to a shared base
    cands.push({ dir: env0, label: path.relative(ctx.root, env0) || env0, ok: hasCfg(env0), why: `${python} has no pyvenv.cfg beside it` });
  } else if (env.VIRTUAL_ENV) {
    const d = path.resolve(env.VIRTUAL_ENV);
    cands.push({ dir: d, label: "$VIRTUAL_ENV", ok: hasCfg(d), why: `VIRTUAL_ENV ${d} has no pyvenv.cfg` });
  } else {
    for (const n of (io.readdir(ctx.root) ?? []).filter((x) => x.startsWith(".venv")).sort()) {
      const d = path.join(ctx.root, n);
      if (hasCfg(d)) cands.push({ dir: d, label: n, ok: true });
    }
  }
  const usable = cands.filter((c) => c.ok);
  if (!usable.length) {
    const why = cands[0]?.why ?? "no .venv* environment in this worktree";
    return [line("python", "could-not-check", null, { note: `${why}; pass --python with the interpreter you ran; if you used \`uv run\`, say so in the lane's report` })];
  }
  return usable.flatMap((c) => probePythonEnv(c.dir, c.label, ctx, io, env));
}

// -------------------------------------------------------------- deploy
export function probeDeploy(ctx, io, { cwd, env = {}, home = os.homedir() } = {}) {
  if (env.VERCEL_ORG_ID && env.VERCEL_PROJECT_ID) return [line("deploy", "own", null, { note: "VERCEL_ORG_ID and VERCEL_PROJECT_ID are set; no link file is read" })];
  const judge = (file, note) => {
    const real = io.realpath(file);
    if (!real) return line("deploy", "could-not-check", file, { note: "link file could not be resolved" });
    const c = classify(real, ctx, io);
    return line("deploy", c.verdict, c.path, { note, ...(c.verdict === "leak" ? { fix: LEAK_FIX.deploy } : {}) });
  };
  const pj = path.join(cwd, ".vercel", "project.json");
  if (io.exists(pj)) return [judge(pj, ".vercel/project.json in the working directory")];
  const homeReal = home ? path.resolve(home) : null;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (homeReal && d === homeReal) break;
    const rj = path.join(d, ".vercel", "repo.json");
    if (io.exists(rj)) return [judge(rj, "nearest .vercel/repo.json above the working directory")];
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
