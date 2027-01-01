/**
 * One local instance per project (propagate#645): a dev or production server start is refused when it would add a second
 * listener for a project in the hub's port registry, or when it names a port that is not the project's. Any session,
 * because this is a rule about the machine. A start on the port the project is already served on is a restart, allowed.
 *
 * WHAT COUNTS AS A START: `next dev|start`, `vite` (not `vite build`), `astro dev|preview`, `next-dev.sh`,
 * `scripts/dev.sh`, `scripts/dev-up.sh`, and a package script (or launcher: npx, pnpm exec …) that runs one of these.
 * NOT SEEN: `make dev`, `flutter run`, `portless`, another script file, a server a program starts itself.
 *
 * WHAT COUNTS AS RUNNING: a listener whose working directory is in the project (or a worktree of it), and that listens on
 * a port the registry gives the project, or is a known web server on a non-ephemeral port. Never claude, mongod, postgres
 * or redis, never a port of an `infra` or test-only entry.
 *
 * FAILS OPEN: no registry, no lsof, or a bug here writes a row and allows. Builtins only; lsof runs only after a start
 * and a registered project are found.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { hubRootOf } from "../core/hub-root.mjs";
import { launched, packageScript } from "../core/launch.mjs";
import { SHELLS, baseName, dropHeredocs, escapeOk, programAt, shellOperand } from "../core/shell.mjs";
import { gitRoot, logCoordinatorError, mainCheckout } from "./coordinator.mjs";
import { real, registeredServices } from "./registry.mjs";
import { resolveDir, simpleCommands } from "./walk.mjs";

const VALUE_FLAGS = new Set(["-p", "--port", "-H", "--hostname", "--host", "-m", "--mode", "-c", "--config", "--base"]);
const WRAPPER = /(?:^|\/)(?:next-dev\.sh|scripts\/(?:dev|dev-up)\.sh)$/;
const DEFAULT_PORT = { next: 3000, vite: 5173, astro: 4321 };
const NEVER = /^(?:claude|mongod|mongos|postgres|postmaster|redis)/i;
const SERVER = /^(?:next-server|vite|astro)/;
const SERVER_ARGS = /(?:^|[\s/])(?:next|vite|astro)(?:\.m?js)?(?=\s|\/|$)/;
const EPHEMERAL = 49152;
export const LSOF_TIMEOUT_MS = 1500;

/** A port from a word: a number, or the default of `${VAR:-N}` (the assigned `PORT` wins over its own default). */
function portOf(word, env = {}) {
  const v = String(word ?? "");
  if (/^\d{2,5}$/.test(v)) return Number(v);
  const m = /^\$\{([A-Za-z_]+):-(\d{2,5})\}$/.exec(v);
  if (!m) return null;
  return /^\d+$/.test(env[m[1]] ?? "") ? Number(env[m[1]]) : Number(m[2]);
}

/** The last port flag among `args`: `-p N`, `-pN`, `--port N`, `--port=N`. */
function flagPort(args, env) {
  let found = null;
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    const v = a === "-p" || a === "--port" ? args[j + 1] : /^--port=(.*)$/.exec(a)?.[1] ?? /^-p(\d+)$/.exec(a)?.[1];
    if (v !== undefined) found = portOf(v, env) ?? found;
  }
  return found;
}

/** Assignments of the inner command over the outer ones; `PORT=${PORT:-n}` keeps an outer numeric PORT. */
function mergeEnv(outer, inner) {
  const env = { ...outer, ...inner };
  for (const k of ["PORT", "NEXT_DEV_FORCE_PORT"]) {
    const p = portOf(env[k], outer);
    if (p !== null) env[k] = String(p);
    else delete env[k];
  }
  return env;
}

/** The server starts of one simple command: `{tool, dir, env, flag, script?, preview?}`. */
function startsOf(c, outerEnv, depth) {
  if (depth > 4 || !c.at) return [];
  const env = mergeEnv(outerEnv, c.env);
  let w = c.w, i = c.i;
  for (let n = 0; n < 6 && i < w.length; n++) {
    const name = baseName(w[i]);
    const args = w.slice(i + 1);
    const pos = [];
    for (let j = 0; j < args.length; j++) {
      if (VALUE_FLAGS.has(args[j])) j++;
      else if (!args[j].startsWith("-")) pos.push(args[j]);
    }
    const start = (tool, dir, extra = {}) => [{ tool, dir, env, flag: flagPort(args, env), ...extra }];
    const informational = args.some((a) => a === "--help" || a === "--version" || a === "-h");
    if (name === "next" || name === "vite" || name === "astro") {
      if (informational) return [];
      const sub = pos[0];
      const starts = name === "next" ? sub === "dev" || sub === "start"
        : name === "astro" ? sub === "dev" || sub === "preview"
          : !["build", "optimize", "test", "help"].includes(sub);
      if (!starts) return [];
      const dir = name === "next" && pos[1] ? resolveDir(c.at, pos[1]) ?? c.at : c.at;
      return start(name, dir, { preview: sub === "preview" });
    }
    const wrapper = (file, rest) => {
      if (["build", "stop", "test", "lint", "help", "--help", "-h"].includes(rest.find((a) => a !== "") ?? "")) return [];
      return [{ tool: "wrapper", dir: c.at, env, flag: flagPort(rest, env), script: resolveDir(c.at, file) }];
    };
    if (WRAPPER.test(w[i])) return wrapper(w[i], args);
    if (SHELLS.has(name)) {
      const op = shellOperand(w, i);
      return op.file && WRAPPER.test(op.file) ? wrapper(op.file, w.slice(w.indexOf(op.file, i) + 1)) : [];
    }
    // `npm start`, `bun dev`: the same script as `run`
    let words = w;
    if ((name === "npm" && pos[0] === "start") || (name === "bun" && ["dev", "start", "preview"].includes(pos[0]))) {
      words = [...w.slice(0, i + 1), "run", ...args];
    }
    const script = packageScript(words, i, c.at);
    if (script) {
      const own = flagPort(args, env);
      return simpleCommands(script.body, script.dir)
        .flatMap((s) => startsOf(s, env, depth + 1))
        .map((s) => (own === null ? s : { ...s, flag: own }));
    }
    const next = launched(w, i);
    if (next === null) break;
    i = programAt(w, next);
  }
  return [];
}

const within = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const readText = (f) => { try { return readFileSync(f, "utf8"); } catch { return null; } };

/** `PORT=` from the env files next-dev.sh reads, in its order; null when none declares it. */
function envFilePort(dir) {
  for (const f of [".env.local", ".env.development.local", ".env.development", ".env"]) {
    const m = /^\s*PORT\s*=\s*["']?(\d+)/m.exec(readText(path.join(dir, f)) ?? "");
    if (m) return Number(m[1]);
  }
  return null;
}

/** The longest registry base whose directory holds `dir` (and, with `under`, sits inside that root). */
function keyFor(reg, dir, under = null) {
  let best = null;
  for (const s of reg.services) {
    const at = path.join(reg.hub, s.base);
    if (within(dir, at) && (!under || within(at, under)) && (!best || s.base.length > best.length)) best = s.base;
  }
  return best;
}

/** `{base, linked}` for a start in `dir`: a worktree uses its own key, else its main checkout's. */
function projectOf(reg, dir) {
  const root = gitRoot(dir);
  const main = root ? mainCheckout(root) : null;
  if (!main) return { base: keyFor(reg, dir), linked: false };
  const own = keyFor(reg, dir, real(root));
  if (own) return { base: own, linked: false };
  return { base: keyFor(reg, path.join(real(main), path.relative(real(root), dir))), linked: true };
}

/** The project's directory in its main checkout and in every worktree of that repo. */
function checkoutDirs(reg, base) {
  const dir = real(path.join(reg.hub, base));
  const out = [dir];
  const root = gitRoot(dir);
  // a key that names a linked worktree is that one directory, not every checkout of the repo
  if (!root || mainCheckout(root)) return out;
  const main = real(root);
  const rel = path.relative(real(root), dir);
  const common = path.join(main, ".git", "worktrees");
  let names = [];
  try { names = readdirSync(common); } catch { /* no worktrees */ }
  for (const n of names) {
    const link = readText(path.join(common, n, "gitdir"))?.trim();
    if (link) out.push(path.join(real(path.dirname(path.resolve(common, n, link))), rel));
  }
  return [...new Set(out)];
}

/** Run a read-only process tool. Only a spawn error or a timeout is an error: lsof exits 1 with good output. */
export function runTool(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: LSOF_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
  if (r.error) throw r.error;
  return r.stdout ?? "";
}
const LSOF = () => (existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof");

/** `[{pid, command, ports, cwd}]` for the TCP listeners on a port that `mayMatter`. */
export function listeners(run = runTool, lsof = LSOF()) {
  const procs = new Map();
  let p = null;
  for (const line of run(lsof, ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]).split("\n")) {
    const v = line.slice(1);
    if (line[0] === "p") procs.set(v, (p = { pid: Number(v), command: "", ports: [], cwd: null }));
    else if (line[0] === "c" && p) p.command = v;
    else if (line[0] === "n" && p) {
      const port = Number(/:(\d+)$/.exec(v)?.[1]);
      if (port && !p.ports.includes(port)) p.ports.push(port);
    }
  }
  const live = [...procs.values()].filter((x) => x.ports.length && !NEVER.test(x.command));
  if (!live.length) return [];
  let pid = null;
  for (const line of run(lsof, ["-a", "-p", live.map((x) => x.pid).join(","), "-d", "cwd", "-Fpn"]).split("\n")) {
    if (line[0] === "p") pid = line.slice(1);
    else if (line[0] === "n" && procs.has(pid)) procs.get(pid).cwd = line.slice(1);
  }
  return live.filter((x) => x.cwd);
}

/** The listeners that are instances of `base`, as `{pid, port, cwd}`. */
function instancesOf(reg, base, run) {
  const dirs = checkoutDirs(reg, base);
  const home = real(path.join(reg.hub, base));
  const narrower = reg.services.filter((s) => s.base !== base && within(path.join(reg.hub, s.base), path.join(reg.hub, base))).map((s) => real(path.join(reg.hub, s.base)));
  const skip = new Set(reg.services.filter((s) => s.kind === "infra" || /test-only/i.test(s.notes)).map((s) => s.port));
  const mine = new Set(reg.services.filter((s) => s.base === base).map((s) => s.port));
  const out = [];
  for (const l of listeners(run)) {
    const cwd = real(l.cwd);
    if (!dirs.some((d) => within(cwd, d)) || narrower.some((d) => d !== home && within(cwd, d))) continue;
    const ports = l.ports.filter((x) => !skip.has(x));
    let port = ports.find((x) => mine.has(x));
    if (port === undefined) {
      port = ports.find((x) => x < EPHEMERAL);
      const web = SERVER.test(l.command) || (l.command === "node" && port !== undefined && SERVER_ARGS.test(run("ps", ["-o", "args=", "-p", String(l.pid)])));
      if (!web) port = undefined;
    }
    if (port !== undefined) out.push({ pid: l.pid, port, cwd });
  }
  return out;
}

const usesNextDev = (s) => s.script !== null && (baseName(s.script ?? "") === "next-dev.sh" || (readText(s.script) ?? "").includes("next-dev.sh"));

/** The port a start will bind (`bound`, null: unpredictable) and the one its command names (`named`). */
function portsOf(s, registered, portless) {
  const forced = s.env.NEXT_DEV_FORCE_PORT ? Number(s.env.NEXT_DEV_FORCE_PORT) : null;
  const envPort = s.env.PORT ? Number(s.env.PORT) : null;
  if (s.tool === "wrapper") {
    const file = envFilePort(s.dir);
    const named = forced ?? s.flag ?? (file === null ? envPort : null);
    return { named, bound: named ?? (portless ? null : file ?? registered), forced };
  }
  const named = forced ?? s.flag ?? (s.tool === "next" ? envPort : null);
  const usual = s.tool === "vite" && s.preview ? 4173 : DEFAULT_PORT[s.tool];
  return { named, bound: named ?? (portless ? null : usual), forced };
}

/**
 * The verdict on one start: `{deny}` or `{warn}` or null.
 * `run` runs lsof and ps; a test injects it.
 */
function judgeStart(s, reg, run) {
  const dir = real(s.dir);
  const { base, linked } = projectOf(reg, dir);
  if (!base) return { warn: within(dir, reg.hub) ? "project not in the port registry" : "outside the hub", rel: within(dir, reg.hub) ? path.relative(reg.hub, dir) : null };
  const accepted = reg.services.filter((x) => x.base === base && x.port && x.kind !== "infra");
  const registered = (accepted.find((x) => x.key === base) ?? accepted[0])?.port;
  if (!registered) return null;
  const portless = [dir, path.join(reg.hub, base)].some((d) => existsSync(path.join(d, ".portlessrc")));
  const p = portsOf(s, registered, portless);
  if (!portless) {
    if (p.named !== null && !accepted.some((x) => x.port === p.named)) {
      return { rel: base, deny: `${base} is registered to port ${registered} in the hub port registry, not ${p.named}: start it on ${registered}` };
    }
    if (linked && s.tool === "wrapper" && p.forced === null && usesNextDev(s)) {
      return { rel: base, deny: `this worktree of ${base} would get its own port from next-dev.sh, a second instance: run it with NEXT_DEV_FORCE_PORT=${registered}` };
    }
  }
  const running = instancesOf(reg, base, run);
  if (!running.length || running.some((x) => x.port === p.bound)) return null;
  const one = running[0];
  const from = path.relative(reg.hub, one.cwd);
  return {
    rel: base,
    deny: `${base} already has a running instance (pid ${one.pid}, port ${one.port}, in ${from.startsWith("..") ? base : from || "."}) and this starts another${p.bound ? ` on port ${p.bound}` : ""}. If it is not yours, report it; do not stop it; hot reload covers edits`,
  };
}

/** @returns {{decision: "deny"|null, reason?: string, rule: "instance-check", extra: object, rows: object[]}} */
export function instanceGate(input, { env = process.env, stateDirPath, isSub = false, run = runTool } = {}) {
  const none = { decision: null, rule: "instance-check", extra: {}, rows: [] };
  const row = (event, extra = {}) => ({ event, rule: "instance-check", extra });
  try {
    const command = String(input?.tool_input?.command ?? "");
    const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const starts = simpleCommands(command, cwd).flatMap((c) => startsOf(c, {}, 0));
    if (!starts.length) return none;
    const reg = registeredServices(hubRootOf(stateDirPath, env));
    if (reg.blind) return { ...none, rows: [row("blind", { why: reg.blind })] };
    const rows = [];
    for (const s of starts) {
      const v = judgeStart(s, reg, run);
      if (!v) continue;
      const at = v.rel ? { repo_rel: v.rel } : {};
      if (v.warn) { rows.push(row("warn", { ...at, why: v.warn })); continue; }
      if (!isSub && escapeOk(dropHeredocs(command), "instance")) return { ...none, rows: [...rows, row("allow-escape", at)] };
      return { decision: "deny", rule: "instance-check", extra: at, rows, reason: `${v.deny}${isSub ? "; report to the coordinator" : " (escape: # instance-ok: why)"}` };
    }
    return { ...none, rows };
  } catch (e) {
    logCoordinatorError(stateDirPath, e, "instance-check");
    return { ...none, rows: [row("blind", { why: e?.code === "ETIMEDOUT" || e?.code === "ENOENT" ? "lsof unavailable" : "error" })] };
  }
}
