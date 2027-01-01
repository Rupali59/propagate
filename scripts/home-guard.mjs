#!/usr/bin/env node
/**
 * home-guard.mjs — run a command (the test suite) and FAIL if any node process a test started had the runner's
 * real HOME (#668).
 *
 * Usage: node scripts/home-guard.mjs [--floor N] [--allow FILE] -- <command> [args...]
 *
 * Why a wrapper: `node --test` runs files concurrently, so no test file can run last and see every child. A static
 * scan of spawn sites cannot do it either (spread order, inherited env, shell wrappers).
 *
 * Exit: the command's own code when it failed; else 96 for a child at the real HOME, or 95 when fewer than
 * --floor children were observed (default 100: the recorder has gone blind, which is not a clean result).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMain } from "../lib/core/is-main.mjs";

export const EXIT_REAL_HOME = 96;
export const EXIT_BLIND = 95;
export const DEFAULT_FLOOR = 100;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RECORDER = path.join(REPO, "tests", "helpers", "home-recorder.mjs");

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Allowlist entries are { owner, argv1?, reason }. An entry without a reason is refused. */
export function loadAllow(file) {
  const entries = JSON.parse(readFileSync(file, "utf8")).allow;
  for (const e of entries) {
    if (!e.owner || !e.reason?.trim()) throw new Error(`home-guard allowlist: an entry needs an owner and a reason: ${JSON.stringify(e)}`);
  }
  return entries;
}

/** Pure: rows from the recorder, the runner's HOME, the allowlist and the floor give the verdict. */
export function verdict(rows, runnerHome, allow, floor) {
  if (rows.length < floor) {
    return { code: EXIT_BLIND, msg: `only ${rows.length} child processes observed, floor ${floor}: the guard has gone blind, it has not found nothing` };
  }
  const realHome = real(runnerHome);
  const bad = rows.filter((r) => real(r.home) === realHome && !allow.some((a) => a.owner === r.owner && (!a.argv1 || a.argv1 === r.argv1)));
  if (bad.length === 0) return { code: 0, msg: `${rows.length} child processes observed, none at the real HOME` };
  const byOwner = new Map();
  for (const r of bad) byOwner.set(r.owner, (byOwner.get(r.owner) ?? new Set()).add(r.argv1));
  const lines = [...byOwner].sort().map(([o, a]) => `  ${o} -> ${[...a].sort().join(", ")}`);
  return {
    code: EXIT_REAL_HOME,
    msg: `${bad.length} of ${rows.length} child processes ran with the real HOME. Pass env: hermeticEnv() (tests/helpers/hermetic-env.mjs).\n${lines.join("\n")}`,
  };
}

function readRows(dir) {
  return readdirSync(dir).flatMap((f) => readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
}

function main(argv) {
  let floor = DEFAULT_FLOOR;
  let allowFile = path.join(REPO, "tests", "home-guard-allow.json");
  let i = 0;
  for (; i < argv.length && argv[i] !== "--"; i += 2) {
    if (argv[i] === "--floor") floor = Number(argv[i + 1]);
    else if (argv[i] === "--allow") allowFile = argv[i + 1];
    else break;
  }
  const cmd = argv.slice(i + 1);
  if (argv[i] !== "--" || cmd.length === 0 || !Number.isInteger(floor)) {
    process.stderr.write("usage: home-guard.mjs [--floor N] [--allow FILE] -- <command> [args...]\n");
    return 2;
  }
  const allow = loadAllow(allowFile);
  const runnerHome = os.homedir();
  const dir = mkdtempSync(path.join(os.tmpdir(), "home-guard-"));
  try {
    // An outer guard's preload is dropped, so a nested run records only into its own directory.
    const inherited = (process.env.NODE_OPTIONS || "").replace(/--import=\S*home-recorder\.mjs/g, "").trim();
    const env = {
      ...process.env,
      NODE_OPTIONS: `${inherited} --import=${pathToFileURL(RECORDER).href}`.trim(),
      PROPAGATE_HOME_GUARD_DIR: dir,
    };
    delete env.PROPAGATE_HOME_GUARD_OWNER;
    const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit", env });
    const v = verdict(readRows(dir), runnerHome, allow, floor);
    process.stderr.write(`\nhome-guard: ${v.msg}\n`);
    return r.status !== 0 ? r.status ?? 1 : v.code;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
