#!/usr/bin/env node
/**
 * SessionEnd — append ONE end record for the session to `$STATE/sessions/ends.jsonl` (propagate#523, D1.6).
 *
 * Claude Code cancels a SessionEnd hook at about 1.5 s, so this process does no work of its own: it hands the payload to a
 * DETACHED copy of itself (`--write`) and exits at once, the same fix as hub#191. The child does the file reads and the append.
 * A failed write is one line in `$STATE/sessions/errors.log`, so "no record" is attributable.
 *
 * The record also says which servers are still LISTENING (propagate#647, report only, lib/sessions/listening.mjs). The one
 * thing only this process can do is read the process table while the session is still there, so it takes a `ps` snapshot
 * and hands it to the child with the payload.
 *
 * Contract: exit 0 ALWAYS with nothing on stdout, garbage stdin included. Needs /reload-plugins after hooks.json changes.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stateDir } from "../lib/core/paths.mjs";
import { isMain } from "../lib/core/is-main.mjs";

async function write(text) {
  const dir = stateDir();
  try {
    const { appendEnd, buildEndRecord } = await import("../lib/sessions/ends.mjs");
    const input = JSON.parse(text || "{}");
    if (!input?.session_id) throw new Error("payload has no session_id");
    const record = buildEndRecord(input, { dir });
    try {
      const { sessionListeners } = await import("../lib/sessions/listening.mjs");
      const { sessionWorktrees } = await import("../lib/worktrees/owner.mjs");
      Object.assign(record, sessionListeners({ ps: input._ps ?? null, sessionPid: record.pid, cwd: record.cwd, worktrees: sessionWorktrees(dir, record.session_id) }));
    } catch (e) {
      Object.assign(record, { listening: null, listening_unknown: String(e?.message ?? e).slice(0, 200) });
    }
    appendEnd(dir, record);
  } catch (e) {
    try {
      mkdirSync(path.join(dir, "sessions"), { recursive: true });
      appendFileSync(path.join(dir, "sessions", "errors.log"), `${new Date().toISOString()} session-end: ${e?.message ?? e}\n`);
    } catch {
      /* nothing more to do */
    }
  }
}

/** `[pid, ppid, comm]` for every process, or null. Bounded well under the SessionEnd cancel. */
function processTable() {
  const r = spawnSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 500, maxBuffer: 8 * 1024 * 1024 });
  if (r.status !== 0) return null;
  const rows = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push([Number(m[1]), Number(m[2]), path.basename(m[3].trim()).slice(0, 64)]);
  }
  return { hook: process.pid, rows };
}

/** The payload with the snapshot in it; a payload that does not parse goes through untouched, for the child to report. */
function withSnapshot(payload) {
  try {
    return JSON.stringify({ ...JSON.parse(payload || "{}"), _ps: processTable() });
  } catch {
    return payload;
  }
}

if (isMain(import.meta.url)) {
  try {
    if (process.argv[2] === "--write") {
      await write(readFileSync(0, "utf8"));
    } else {
      const payload = readFileSync(0, "utf8");
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--write"], { detached: true, stdio: ["pipe", "ignore", "ignore"], env: process.env });
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      await new Promise((r) => child.stdin.end(withSnapshot(payload), r)); // the payload is in the pipe before this process exits
      child.unref();
    }
  } catch {
    /* an end record must never wedge a shutdown */
  }
  process.exit(0);
}
