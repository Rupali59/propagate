#!/usr/bin/env node
/**
 * Capture what each Bash guard prints on the fixed corpus (propagate#659, the byte oracle).
 *
 *   node scripts/bench/capture-bash-corpus.mjs --root <checkout> --label <sha> [--update]
 *
 * Spawns `<root>/hooks/<guard>.mjs` for all five guards on EVERY payload, whatever hooks.json's `if`s would admit; those
 * `if`s are frozen into the fixture beside the outputs. `<root>` may be an export with no `.git`, placed under this
 * repo's `.worktrees/` so its imports resolve. Without `--update` an existing fixture is not overwritten.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "../../lib/core/is-main.mjs";
import { GUARDS, INSTANCE_ROW, PAYLOADS, buildFixture } from "../../tests/helpers/bash-corpus-env.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const FIXTURE = path.join(REPO, "tests", "fixtures", "bash-corpus", "8abd376.json");

/** The Bash PreToolUse registrations of the five guards in `<root>/hooks/hooks.json`. */
export function bashRegistrations(root) {
  const { hooks } = JSON.parse(readFileSync(path.join(root, "hooks", "hooks.json"), "utf8"));
  return hooks.PreToolUse.filter((g) => g.matcher.split("|").includes("Bash")).flatMap((g) =>
    g.hooks.flatMap((h) => {
      const m = /\/hooks\/([\w-]+)\.mjs"\s*(.*)$/.exec(h.command);
      return m && GUARDS.includes(m[1]) ? [{ guard: m[1], matcher: g.matcher, if: h.if ?? null, args: m[2] }] : [];
    }),
  );
}

const jsonlRows = (dir) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
};

/**
 * Run the corpus against `root`. `rows` hold each payload's output per guard, or `skipped` with the reason. `problems`
 * is everything that makes the run unfit to be a reference; it never hides a row, so a caller can still compare bytes.
 */
export async function captureCorpus(root) {
  const fx = await buildFixture();
  const problems = [];
  const state = fx.env.PROPAGATE_STATE_DIR;
  try {
    const rows = [];
    for (const p of PAYLOADS) {
      if (p.name === INSTANCE_ROW && fx.noListener) {
        rows.push({ ...p, skipped: fx.noListener });
        continue;
      }
      const input = fx.fill(p.payload);
      const outputs = {};
      let skipped = null;
      for (const guard of GUARDS) {
        rmSync(path.join(state, "guard"), { recursive: true, force: true });
        const r = spawnSync(process.execPath, [path.join(root, "hooks", `${guard}.mjs`)], { cwd: input.cwd, env: fx.env, input: JSON.stringify(input), timeout: 30_000 });
        const text = String(r.stdout ?? "");
        if (!Buffer.from(text).equals(r.stdout ?? Buffer.alloc(0))) problems.push(`${guard} × ${p.name}: stdout is not UTF-8`);
        if (r.status !== 0) problems.push(`${guard} × ${p.name}: exit ${r.status} ${String(r.stderr).split("\n").slice(0, 8).join(" | ")}`);
        outputs[guard] = { exit: r.status, stdout: fx.normalise(text) };
        // A blind gate prints nothing, which reads the same as "nothing to say". lsof is timing-dependent: skip that row.
        for (const b of jsonlRows(path.join(state, "guard")).filter((x) => x.event === "blind")) {
          if (b.rule === "instance-check" && b.why === "lsof unavailable") skipped = "lsof unavailable (blind instance check)";
          else problems.push(`${guard} × ${p.name}: blind gate ${b.rule} (${b.why}): the fixture is broken`);
        }
      }
      if (skipped) {
        rows.push({ ...p, skipped });
        continue;
      }
      const fired = GUARDS.filter((g) => outputs[g].stdout !== "");
      if (p.expect !== (fired.length ? "fires" : "silent") || fired.join() !== GUARDS.filter((g) => p.by.includes(g)).join()) {
        problems.push(`${p.name}: expected ${p.expect} [${p.by.join(", ")}], got [${fired.join(", ")}]`);
      }
      if (Object.values(outputs).some((o) => o.stdout.includes(os.homedir()))) problems.push(`${p.name}: output holds the real home directory`);
      rows.push({ ...p, outputs });
    }
    const errors = path.join(state, "broadcast", "hook-errors.jsonl");
    if (existsSync(errors)) problems.push(`a guard logged an error: ${readFileSync(errors, "utf8").trim()}`);
    return { rows, problems };
  } finally {
    fx.close();
  }
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const root = value("--root");
  const label = value("--label");
  if (!root || !label) {
    console.error("usage: capture-bash-corpus.mjs --root <checkout> --label <sha> [--update]");
    process.exit(2);
  }
  if (existsSync(FIXTURE) && !argv.includes("--update")) {
    console.error("the fixture exists: pass --update to overwrite it, then review the JSON diff");
    process.exit(2);
  }
  const { rows, problems } = await captureCorpus(path.resolve(root));
  for (const r of rows.filter((x) => x.skipped)) console.log(`skipped ${r.name}: ${r.skipped}`);
  if (problems.length) {
    console.error(`not written:\n${problems.join("\n")}`);
    process.exit(1);
  }
  writeFileSync(FIXTURE, `${JSON.stringify({ capturedAt: label, registrations: bashRegistrations(path.resolve(root)), rows }, null, 2)}\n`);
  console.log(`wrote ${rows.length} payloads x ${GUARDS.length} guards, ${rows.filter((r) => r.skipped).length} skipped`);
}
