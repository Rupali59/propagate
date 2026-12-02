#!/usr/bin/env node
/**
 * SessionEnd — append ONE end record for the session to `$STATE/sessions/ends.jsonl` (propagate#523, D1.6).
 *
 * Claude Code cancels a SessionEnd hook at about 1.5 s, so this process does no work of its own: it hands the payload to a
 * DETACHED copy of itself (`--write`) and exits at once, the same fix as hub#191. The child does the file reads and the append.
 * A failed write is one line in `$STATE/sessions/errors.log`, so "no record" is attributable.
 *
 * Contract: exit 0 ALWAYS with nothing on stdout, garbage stdin included. Needs /reload-plugins after hooks.json changes.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stateDir } from "../lib/core/paths.mjs";

async function write(text) {
  const dir = stateDir();
  try {
    const { appendEnd, buildEndRecord } = await import("../lib/sessions/ends.mjs");
    const input = JSON.parse(text || "{}");
    if (!input?.session_id) throw new Error("payload has no session_id");
    appendEnd(dir, buildEndRecord(input, { dir }));
  } catch (e) {
    try {
      mkdirSync(path.join(dir, "sessions"), { recursive: true });
      appendFileSync(path.join(dir, "sessions", "errors.log"), `${new Date().toISOString()} session-end: ${e?.message ?? e}\n`);
    } catch {
      /* nothing more to do */
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "--write") {
      await write(readFileSync(0, "utf8"));
    } else {
      const payload = readFileSync(0, "utf8");
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--write"], { detached: true, stdio: ["pipe", "ignore", "ignore"], env: process.env });
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      await new Promise((r) => child.stdin.end(payload, r)); // the payload is in the pipe before this process exits
      child.unref();
    }
  } catch {
    /* an end record must never wedge a shutdown */
  }
  process.exit(0);
}
