/**
 * run.mjs — `propagate spare-quota` (propagate#551): on the weekly reset morning, when the week has room, start
 * the configured background sessions. This repo holds the mechanism only; the config lives outside it.
 *
 * The only thing started is `propagate sessions new ... --apply`, the existing path. Never `claude` directly,
 * never a bypass flag. Dry run by default: it prints the exact command and runs nothing. Every run, dry or
 * applied, appends one line to `$PROPAGATE_STATE_DIR/spare-quota.jsonl` (the run record the platform-core
 * convention asks of a scheduled job).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import { DEFAULT_MAX_SAMPLE_AGE_MIN, DEFAULT_THRESHOLD, decide, latestOkSample } from "./decide.mjs";

const TAIL_BYTES = 256 * 1024;
const ITEM_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/;
const GOAL_RE = /^G\d+$/;

/** The sampler file: PROPAGATE_USAGE_SAMPLES overrides (tests), else the usage widget's default location. */
export function samplesPath(env = process.env) {
  return env.PROPAGATE_USAGE_SAMPLES || path.join(os.homedir(), ".local", "state", "claude-usage-widget", "samples.jsonl");
}

/** The config file: --config, PROPAGATE_SPARE_QUOTA_CONFIG, else `<hub>/scripts/execution/spare-quota.yml`; null with no hub. */
export function defaultConfigPath({ env = process.env, hubRoot = null } = {}) {
  if (env.PROPAGATE_SPARE_QUOTA_CONFIG) return env.PROPAGATE_SPARE_QUOTA_CONFIG;
  return hubRoot ? path.join(hubRoot, "scripts", "execution", "spare-quota.yml") : null;
}

/** Read the last TAIL_BYTES of the sampler: the latest sample is at the end, and the file grows without bound. */
export function readSamplerTail(file) {
  let size;
  try { size = statSync(file).size; } catch (e) { return { text: "", unreadable: e.code === "ENOENT" ? `no sampler file at ${file}` : `sampler file unreadable: ${e.message}` }; }
  if (size === 0) return { text: "", unreadable: `sampler file is empty: ${file}` };
  try {
    const start = Math.max(0, size - TAIL_BYTES);
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      let text = buf.toString("utf8");
      if (start > 0) text = text.slice(text.indexOf("\n") + 1); // drop the partial first line
      return { text, unreadable: null };
    } finally { closeSync(fd); }
  } catch (e) { return { text: "", unreadable: `sampler file unreadable: ${e.message}` }; }
}

/**
 * Parse and validate the config. Returns {config} or {error}. A job whose fields could be read as a flag is refused:
 * the values go into an argv array, and a leading dash would be taken for an option.
 */
export function parseConfig(text) {
  let raw;
  try { raw = parseYaml(text); } catch (e) { return { error: `config is not valid YAML or JSON: ${e.message}` }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "config must be a mapping with a `jobs` list" };
  const threshold = raw.threshold ?? DEFAULT_THRESHOLD;
  const maxAge = raw.max_sample_age_min ?? DEFAULT_MAX_SAMPLE_AGE_MIN;
  if (typeof threshold !== "number" || threshold < 0 || threshold > 100) return { error: "threshold must be a number from 0 to 100" };
  if (typeof maxAge !== "number" || maxAge <= 0) return { error: "max_sample_age_min must be a positive number" };
  if (!Array.isArray(raw.jobs)) return { error: "config needs a `jobs` list" };
  const jobs = [];
  for (const [i, j] of raw.jobs.entries()) {
    const at = `jobs[${i}]`;
    if (!j || typeof j !== "object") return { error: `${at} must be a mapping` };
    if (typeof j.from !== "string" || !j.from || j.from.startsWith("-")) return { error: `${at}.from must be an owner/repo#n item or a folder` };
    if (typeof j.goal !== "string" || !GOAL_RE.test(j.goal)) return { error: `${at}.goal must look like G1` };
    if (typeof j.item !== "string" || !ITEM_RE.test(j.item)) return { error: `${at}.item must look like owner/repo#n` };
    if (ITEM_RE.test(j.from) && j.from !== j.item) return { error: `${at}.from names ${j.from} but item is ${j.item}; use the same item, or a folder in from` };
    if (j.name !== undefined && (typeof j.name !== "string" || !j.name || j.name.startsWith("-"))) return { error: `${at}.name must be a non-empty string` };
    jobs.push({ from: j.from, goal: j.goal, item: j.item, ...(j.name ? { name: j.name } : {}) });
  }
  return { config: { threshold, maxAgeMin: maxAge, jobs } };
}

/**
 * The exact argv (after `cli.mjs`) the job runs for one configured item. `sessions new` has two forms: `--from <item>`,
 * which refuses `--item`, and `<folder> --item <item>`. Mixing them exits 2 and starts nothing.
 */
export function sessionsNewArgs(job) {
  const work = ITEM_RE.test(job.from) ? ["--from", job.from, "--goal", job.goal] : [job.from, "--goal", job.goal, "--item", job.item];
  return ["sessions", "new", ...work, ...(job.name ? ["--name", job.name] : []), "--apply"];
}

/** Default runner: this same cli.mjs, argv array, no shell. */
export function defaultRunner(args, { cliPath, env = process.env } = {}) {
  const r = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", env, timeout: 120000, stdio: ["ignore", "pipe", "pipe"] });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error ? r.error.message : null };
}

/** Append one run record. A record that cannot be written is reported, not swallowed. */
export function appendRunLine(file, record) {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + "\n");
}

/**
 * @param {object} o
 * @param {boolean} o.apply
 * @param {string|null} o.configPath
 * @param {string} o.samplesFile
 * @param {string} o.logFile
 * @param {Date} o.now
 * @param {(args: string[]) => {status: number|null, stdout: string, stderr: string, error: string|null}} o.runner
 * @returns {{exit: number, record: object}}
 */
export function runSpareQuota({ apply, configPath, samplesFile, logFile, now, runner }) {
  const base = { ts: now.toISOString(), mode: apply ? "apply" : "dry-run" };
  const finish = (record, exit) => {
    const full = { ...base, ...record };
    try { appendRunLine(logFile, full); } catch (e) { full.log_error = e.message; exit = exit || 2; }
    return { exit, record: full };
  };

  if (!configPath || !existsSync(configPath)) {
    return finish({ decision: "skipped", why: "no-config", reason: `skipped: no config at ${configPath ?? "(no hub configured and no --config)"}` }, 0);
  }
  let parsed;
  try { parsed = parseConfig(readFileSync(configPath, "utf8")); } catch (e) { parsed = { error: `config unreadable: ${e.message}` }; }
  if (parsed.error) return finish({ decision: "error", why: "bad-config", reason: `config error: ${parsed.error}`, config: configPath }, 2);
  const { config } = parsed;

  const { text, unreadable } = readSamplerTail(samplesFile);
  const { sample } = unreadable ? { sample: null } : latestOkSample(text);
  const d = decide({ sample, unreadable, now, threshold: config.threshold, maxAgeMin: config.maxAgeMin });
  if (d.decision !== "start") return finish({ decision: d.decision, why: d.why, reason: d.reason, reading: d.reading, commands: [] }, 0);

  const commands = config.jobs.map(sessionsNewArgs);
  if (!apply) return finish({ decision: "start", why: d.why, reason: d.reason, reading: d.reading, commands: commands.map((c) => ["propagate", ...c]), executed: false }, 0);

  const results = [];
  let exit = 0;
  for (const args of commands) {
    const r = runner(args);
    results.push({ args: ["propagate", ...args], exit: r.status, error: r.error ?? null, stderr: r.status === 0 ? "" : (r.stderr ?? "").slice(0, 400) });
    if (r.status !== 0) exit = 1;
  }
  return finish({ decision: "start", why: d.why, reason: d.reason, reading: d.reading, commands: commands.map((c) => ["propagate", ...c]), executed: true, results }, exit);
}
