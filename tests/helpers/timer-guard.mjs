/**
 * timer-guard.mjs — preload that fails a unit or component test file when it really waits (#668 stage 2).
 *
 * Usage: node --import ./tests/helpers/timer-guard.mjs --test <files>   (node --test passes --import to each file)
 * The suite scripts do not pass it yet, so it guards only a run that asks for it.
 *
 * A setTimeout, setInterval or node:timers/promises timer of LIMIT_MS or more that FIRES is a violation. A timer that
 * is cleared never fires, so a bounding timeout that is not reached costs nothing and is not reported. mock.timers
 * replaces the patched functions, so a mocked timer is not a wait either.
 *
 * Only a file tagged unit or component, and not integration, load or slow, is checked (FILE_KINDS_EXEMPT). NOT covered:
 * waits in a subprocess, Atomics.wait, and synchronous spawns.
 *
 * Wall ceiling: tests/kinds.json may declare `ceilingsMs: { unit: N, component: N }`; a checked file whose process
 * runs longer fails. With no `ceilingsMs` there is no ceiling check.
 */
import { createRequire, syncBuiltinESMExports } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LIMIT_MS = 100;
const CHECKED = ["unit", "component"];
const FILE_KINDS_EXEMPT = ["integration", "load", "slow"];

/** The tags a test file declares, from its `tags: [...]` options. */
export function tagsOf(src) {
  return new Set([...src.matchAll(/\btags:\s*\[([^\]]*)\]/g)].flatMap((m) => [...m[1].matchAll(/["']([^"']+)["']/g)].map((t) => t[1])));
}

/** The kind to hold a file to, or null when the guard does not apply. */
export function checkedKind(tags) {
  if (FILE_KINDS_EXEMPT.some((k) => tags.has(k))) return null;
  return CHECKED.find((k) => tags.has(k)) ?? null;
}

function install(file, kind) {
  const require = createRequire(import.meta.url);
  const timers = require("node:timers");
  const promises = require("node:timers/promises");
  const fired = [];
  const note = (ms, where) => {
    if (ms >= LIMIT_MS) fired.push(`${ms} ms timer fired, set at ${where}`);
  };
  const callSite = () => (new Error().stack.split("\n").slice(3).find((l) => !l.includes("node:")) ?? "unknown").trim().replace(/^at /, "");

  for (const name of ["setTimeout", "setInterval"]) {
    const original = timers[name];
    const wrapped = (fn, ms, ...rest) => {
      if (typeof fn !== "function" || !(ms >= LIMIT_MS)) return original(fn, ms, ...rest);
      const where = callSite();
      return original(function (...args) {
        note(ms, where);
        return fn.apply(this, args);
      }, ms, ...rest);
    };
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
    timers[name] = wrapped;
    globalThis[name] = wrapped;
  }
  const originalPromise = promises.setTimeout;
  promises.setTimeout = (ms, ...rest) => {
    const where = callSite();
    return originalPromise(ms, ...rest).then((v) => (note(ms, where), v));
  };
  syncBuiltinESMExports();

  process.on("exit", () => {
    const problems = [...new Set(fired)];
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const kindsFile = process.env.PROPAGATE_TIMER_GUARD_KINDS || path.join(root, "kinds.json");
    const ceiling = JSON.parse(readFileSync(kindsFile, "utf8")).ceilingsMs?.[kind];
    const wall = Math.round(process.uptime() * 1000);
    if (ceiling !== undefined && wall > ceiling) problems.push(`wall time ${wall} ms is over the ${kind} ceiling of ${ceiling} ms`);
    if (!problems.length) return;
    process.stderr.write(`timer-guard: ${path.basename(file)} (${kind}) really waits. Inject the sleep or use mock.timers.\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
    process.exitCode = 1;
  });
}

const entry = process.argv[1];
if (entry?.endsWith(".test.mjs")) {
  const kind = checkedKind(tagsOf(readFileSync(entry, "utf8")));
  if (kind) install(entry, kind);
}
