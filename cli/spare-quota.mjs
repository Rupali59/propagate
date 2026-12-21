/**
 * `propagate spare-quota [--apply] [--json] [--config <path>] [--install]` (propagate#551).
 *
 * EXIT CODES. 0 started, dry run, or skipped for a stated reason; 1 a session start failed; 2 bad config, or the run
 * record could not be written. `--install` writes the launchd plist FILE and stops: loading it is a human step.
 */
import { fileURLToPath } from "node:url";

import { HUB_ROOT } from "../lib/core/config.mjs";
import { stateDir } from "../lib/core/paths.mjs";
import { defaultConfigPath, defaultRunner, runSpareQuota, samplesPath } from "../lib/spare-quota/run.mjs";
import path from "node:path";

const CLI_PATH = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const USAGE = "usage: propagate spare-quota [--apply] [--json] [--config <path>] [--install]";

/**
 * @param {string[]} argv everything after `spare-quota`
 * @param {object} [inject] tests: runner, now, io
 */
export async function spareQuotaCmd(argv = [], inject = {}) {
  const io = inject.io ?? console;
  let apply = false, json = false, install = false, config = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") apply = true;
    else if (a === "--json") json = true;
    else if (a === "--install") install = true;
    else if (a === "--config") { config = argv[++i]; if (!config || config.startsWith("--")) { io.error(`spare-quota: --config needs a value\n${USAGE}`); return 2; } }
    else { io.error(`spare-quota: unknown argument ${a}\n${USAGE}`); return 2; }
  }

  if (install) {
    const { writeSpareQuotaPlist, SPARE_QUOTA_LABEL } = await import("../lib/core/plist.mjs");
    const res = await writeSpareQuotaPlist();
    io.log(`wrote ${res.path}`);
    io.log("\n  Not loaded. To arm it:");
    io.log(`    launchctl bootstrap gui/$(id -u) ${JSON.stringify(res.path)}`);
    io.log("  To disarm:");
    io.log(`    launchctl bootout gui/$(id -u)/${SPARE_QUOTA_LABEL}`);
    return 0;
  }

  const logFile = path.join(stateDir(), "spare-quota.jsonl");
  const { exit, record } = runSpareQuota({
    apply,
    configPath: config ?? defaultConfigPath({ hubRoot: HUB_ROOT }),
    samplesFile: samplesPath(),
    logFile,
    now: inject.now ?? new Date(),
    runner: inject.runner ?? ((args) => defaultRunner(args, { cliPath: CLI_PATH })),
  });

  if (json) io.log(JSON.stringify({ ...record, log: logFile }, null, 2));
  else {
    io.log(`spare-quota (${record.mode}): ${record.reason}`);
    if (record.reading) io.log(`  reading: week ${record.reading.week_pct}% at ${record.reading.t} (${record.reading.age_min} min old), resets ${record.reading.week_resets_at}`);
    for (const c of record.commands ?? []) io.log(`  ${record.executed ? "ran" : "would run"}: ${c.join(" ")}`);
    for (const r of record.results ?? []) {
      if (r.exit === 0) continue;
      io.error(`  failed (exit ${r.exit ?? "none"}${r.error ? `: ${r.error}` : ""}): ${r.args.join(" ")}`);
      if (r.stderr?.trim()) io.error(`    ${r.stderr.trim()}`);
    }
    if (record.log_error) io.error(`  run record not written: ${record.log_error}`);
  }
  return exit;
}
