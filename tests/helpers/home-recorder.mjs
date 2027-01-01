/**
 * Preload for the HOME guard (#668), on the pattern of scripts/test-impact/record.mjs. scripts/home-guard.mjs puts
 * it in NODE_OPTIONS; every node process a test starts then logs (owner test file, argv[1], HOME).
 *
 * Two rows per risk: the child logs itself, and a process that spawns node with an env that drops this preload or
 * the owner logs that spawn on the child's behalf, so a clean env cannot hide.
 *
 * A no-op without PROPAGATE_HOME_GUARD_DIR. Writes only there, prints nothing, never throws.
 */
import fs from "node:fs";
import cp from "node:child_process";
import moduleMod from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = process.env.PROPAGATE_HOME_GUARD_DIR;

if (DIR) {
  try {
    install();
  } catch {
    // A recorder fault loses rows, and the guard's floor reports that; it must not fail the observed process.
  }
}

function install() {
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  // The runner (`node --test`) is not a child of any test.
  if (process.execArgv.includes("--test")) return;

  const rel = (p) => {
    const abs = path.resolve(p);
    return abs.startsWith(REPO + path.sep) ? abs.slice(REPO.length + 1).split(path.sep).join("/") : abs;
  };
  const entry = process.argv[1] ? rel(process.argv[1]) : "";
  if (!process.env.PROPAGATE_HOME_GUARD_OWNER && process.env.NODE_TEST_CONTEXT && /\.test\.mjs$/.test(entry)) {
    process.env.PROPAGATE_HOME_GUARD_OWNER = entry;
  }
  const owner = process.env.PROPAGATE_HOME_GUARD_OWNER;
  if (!owner) return; // the wrapper chain and npm own no test

  const append = fs.appendFileSync;
  const out = path.join(DIR, `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
  const log = (row) => {
    try {
      append(out, JSON.stringify({ owner, ...row }) + "\n");
    } catch {
      // see above
    }
  };

  // `node -e` has no argv[1]; the test file process itself is the runner's child, not a test's.
  if (entry !== owner) log({ argv1: entry || `node ${process.execArgv.filter((a) => a.startsWith("-") && !a.startsWith("--import")).join(" ")}`, home: os.homedir() });

  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork", "exec", "execSync"]) {
    const orig = cp[name];
    const wrapped = function (...args) {
      try {
        const [cmd] = args;
        const argv = Array.isArray(args[1]) ? args[1] : [];
        const opts = args.find((a, i) => i > 0 && a && typeof a === "object" && !Array.isArray(a));
        const env = opts?.env;
        const node = name === "fork" || cmd === process.execPath || /(^|[\\/])node$/.test(String(cmd));
        const seen = env && env.PROPAGATE_HOME_GUARD_OWNER && String(env.NODE_OPTIONS || "").includes("home-recorder.mjs");
        if (node && env && !seen) log({ argv1: rel(String(argv.find((a) => !String(a).startsWith("-")) ?? cmd)), home: env.HOME || os.userInfo().homedir });
      } catch {
        // see above
      }
      return orig.apply(this, args);
    };
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(orig));
    cp[name] = wrapped;
  }
  moduleMod.syncBuiltinESMExports();
}
