#!/usr/bin/env node
/**
 * Lists every test node skipped, with its reason, as Markdown for the CI job summary (#511).
 * A skip is never silent (rule:discernment-checks §2): the hosted runner skips tests that need macOS or the
 * author's workspace tree, and this is where a reader sees which, and why.
 *
 * Usage: node scripts/ci-skip-summary.mjs <suite.tap>   (Markdown on stdout; exit 2 on an unreadable or blind scan)
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ESC = String.fromCharCode(27);

/** @returns {{ total: number, skipped: { name: string, reason: string }[] }} */
export function parseTap(text) {
  const clean = String(text).split(ESC).join("\u0000").replace(/\u0000\[[0-9;]*m/g, "");
  let total = 0;
  const skipped = [];
  for (const line of clean.split("\n")) {
    const m = /^(?:not )?ok \d+ - (.*)$/.exec(line);
    if (!m) continue; // only top-level lines: subtests are indented
    total += 1;
    const s = /^(.*?) # SKIP\b ?(.*)$/.exec(m[1]);
    if (s) skipped.push({ name: s[1], reason: s[2].trim() || "no reason given" });
  }
  return { total, skipped };
}

export function renderSummary({ total, skipped }) {
  const out = [`### Tests skipped on this runner: ${skipped.length} of ${total}`, ""];
  if (skipped.length === 0) out.push("None.");
  else {
    out.push("| test | reason |", "|---|---|");
    for (const s of skipped) out.push(`| ${s.name.replace(/\|/g, "\\|")} | ${s.reason.replace(/\|/g, "\\|")} |`);
  }
  return out.join("\n") + "\n";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let text;
  try {
    text = readFileSync(process.argv[2], "utf8");
  } catch (e) {
    console.error(`ci-skip-summary: cannot read ${process.argv[2]}: ${e.message}`);
    process.exit(2);
  }
  const r = parseTap(text);
  if (r.total === 0) {
    console.error("ci-skip-summary: 0 test lines found in the TAP file — the scan has gone blind, it has not found nothing");
    process.exit(2);
  }
  process.stdout.write(renderSummary(r));
}
