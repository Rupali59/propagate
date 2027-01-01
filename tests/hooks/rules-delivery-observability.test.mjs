// Rule-delivery observability (propagate#543): trigger coverage, the InstructionsLoaded log, trace fields on the guard logs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { triggerCoverage, HOOKS_JSON } from "../../lib/rules/trigger-coverage.mjs";
import { buildLoadedRow, loadedLogFiles } from "../../lib/rules/loaded-log.mjs";
import { pruneGuard, pruneLogFile, traceFields, GUARD_RETENTION_DAYS } from "../../lib/guard/log.mjs";
import { calibrate, createBudgetModel } from "../../lib/report/instructions.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const LOADED_HOOK = path.join(ROOT, "hooks", "instructions-loaded.mjs");
const RULE_GUARD = path.join(ROOT, "hooks", "rule-guard.mjs");
const GOTCHA_GUARD = path.join(ROOT, "hooks", "gotcha-guard.mjs");

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "rules-obs-")));
let n = 0;
const fresh = () => {
  const d = path.join(scratch, `t${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const write = (p, text) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
};
const rule = (id, trigger, fires) => `---\nid: ${id}\ntrigger: '${trigger}'\nfires_on: '${fires}'\nalert: 'alert for ${id}'\n---\nbody\n`;

/** A fake HOME holding ~/.claude/rules with a doppler rule (Bash) and a dispatch rule (Agent). */
function fakeHome() {
  const home = fresh();
  write(path.join(home, ".claude", "rules", "doppler.md"), rule("doppler-holds-config", "\\bdoppler\\b[^\\n|;&]*\\bsecrets\\s+(set|upload)\\b", "doppler secrets set X --silent"));
  write(path.join(home, ".claude", "rules", "agent.md"), rule("agent-rule", "Agent model=\\S+ subagent_type=\\S+ :: [\\s\\S]*\\brefactor", "Agent model=sonnet subagent_type=general-purpose :: refactor the module"));
  return home;
}
const rulesOf = (home) => path.join(home, ".claude", "rules");

// ── 1. registration coverage ────────────────────────────────────────────────

test("coverage: every triggered rule's fires_on is admitted by the shipped hooks.json", { tags: ["config"] }, () => {
  const r = triggerCoverage({ rulesDir: rulesOf(fakeHome()), hooksFile: HOOKS_JSON });
  assert.equal(r.count, 2);
  assert.deepEqual(r.problems, []);
});

test("coverage MUTATION: narrowing the doppler registration's `if` back to vercel turns it red, naming the rule", { tags: ["config"] }, () => {
  const manifest = JSON.parse(readFileSync(HOOKS_JSON, "utf8"));
  let narrowed = 0;
  for (const g of manifest.hooks.PreToolUse) {
    for (const h of g.hooks) {
      if (h.if === "Bash(*doppler*)") { h.if = "Bash(*vercel*)"; narrowed++; }
    }
  }
  assert.equal(narrowed, 1, "the mutation must have applied: exactly one doppler registration exists");
  const mutated = write(path.join(fresh(), "hooks.json"), JSON.stringify(manifest));
  const r = triggerCoverage({ rulesDir: rulesOf(fakeHome()), hooksFile: mutated });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /^doppler-holds-config: no hooks.json registration admits its fires_on/);
});

test("coverage: the Agent matcher is checked too, and a rules dir with no trigger reads as a blind scan, not clean", { tags: ["config"] }, () => {
  const manifest = JSON.parse(readFileSync(HOOKS_JSON, "utf8"));
  for (const g of manifest.hooks.PreToolUse) if (g.matcher === "Agent|Task|ExitPlanMode") g.matcher = "ExitPlanMode";
  const mutated = write(path.join(fresh(), "hooks.json"), JSON.stringify(manifest));
  const r = triggerCoverage({ rulesDir: rulesOf(fakeHome()), hooksFile: mutated });
  assert.match(r.problems.join("\n"), /agent-rule: no hooks.json registration admits/);

  const empty = path.join(fresh(), "rules");
  mkdirSync(empty);
  const blind = triggerCoverage({ rulesDir: empty, hooksFile: HOOKS_JSON });
  assert.equal(blind.count, 0);
  assert.match(blind.problems[0], /gone blind/);
});

test("coverage LIVE: a real Bash PreToolUse payload for `doppler secrets set` reaches rule-guard and is answered", { tags: ["integration"] }, () => {
  const home = fakeHome();
  const payload = { session_id: "sess-live", tool_name: "Bash", tool_input: { command: "doppler secrets set X --silent" } };
  const r = spawnSync(process.execPath, [RULE_GUARD, "--for", "doppler"], { input: JSON.stringify(payload), encoding: "utf8", env: { ...hermeticEnv(), HOME: home } });
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /doppler-holds-config/);
});

// ── 2. the InstructionsLoaded hook ──────────────────────────────────────────

const runLoaded = (input, stateDir) =>
  spawnSync(process.execPath, [LOADED_HOOK], { input, encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: stateDir } });

test("instructions-loaded: a payload becomes one row with the documented fields, in the month file", { tags: ["integration"] }, () => {
  const dir = fresh();
  const r = runLoaded(JSON.stringify({ session_id: "s1", agent_id: "a1", cwd: "/w", hook_event_name: "InstructionsLoaded", file_path: "/w/CLAUDE.md", memory_type: "Project", load_reason: "path_glob_match" }), dir);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "", "observability only: nothing on stdout");
  const files = loadedLogFiles(dir);
  assert.equal(files.length, 1);
  assert.match(path.basename(files[0]), /^loaded-\d{4}-\d{2}\.jsonl$/);
  const row = JSON.parse(readFileSync(files[0], "utf8").trim());
  assert.deepEqual(Object.keys(row).sort(), ["agent_id", "cwd", "file_path", "load_reason", "memory_type", "session_id", "ts"]);
  assert.equal(row.session_id, "s1");
  assert.equal(row.agent_id, "a1");
  assert.equal(row.load_reason, "path_glob_match");
  assert.equal(buildLoadedRow({ session_id: "s" }), null, "no file_path, no row");
  assert.equal(buildLoadedRow({ file_path: "/x" }).agent_id, null, "a main-session load has a null agent_id");
});

test("instructions-loaded: garbage stdin and an unwritable state dir exit 0, silently, and the failure is logged where possible", { tags: ["integration"] }, () => {
  const dir = fresh();
  const g = runLoaded("not json {{{", dir);
  assert.equal(g.status, 0);
  assert.equal(g.stdout, "");
  assert.match(readFileSync(path.join(dir, "rules", "errors.log"), "utf8"), /instructions-loaded:/);
  // the state dir is a FILE: mkdir and append both fail; the hook must still exit 0 with no output
  const blocked = write(path.join(fresh(), "afile"), "x");
  const b = runLoaded(JSON.stringify({ session_id: "s", file_path: "/x", load_reason: "session_start" }), blocked);
  assert.equal(b.status, 0);
  assert.equal(b.stdout, "");
  assert.equal(b.stderr, "");
});

test("calibrate reads the new location alongside the old one, and a `ts` row counts like a `logged_at` row", { tags: ["component"] }, () => {
  const home = fresh();
  write(path.join(home, ".claude", "CLAUDE.md"), "x");
  const user = path.join(home, ".claude", "CLAUDE.md");
  const model = createBudgetModel({ home, managedDir: null });
  const dir = fresh();
  const legacy = write(path.join(dir, "instructions-loaded.jsonl"), `${JSON.stringify({ session_id: "old", cwd: home, file_path: user, load_reason: "session_start", logged_at: "2026-10-02T00:00:00Z" })}\n`);
  write(path.join(dir, "rules", "loaded-2026-12.jsonl"), `${JSON.stringify({ ts: "2026-12-02T00:00:00Z", session_id: "new", agent_id: null, cwd: home, file_path: user, load_reason: "session_start" })}\n`);
  const both = calibrate({ logPath: legacy, logPaths: [legacy, ...loadedLogFiles(dir)], model });
  assert.equal(both.status, "ok");
  assert.equal(both.sessions, 2, "the legacy session and the new-hook session are both read");
  assert.equal(both.mismatches, 0);
  const oldOnly = calibrate({ logPath: legacy, model });
  assert.equal(oldOnly.sessions, 1, "without the new files only the legacy session is seen (this is what the mutation removes)");
});

// ── 3. guard logs: trace fields and retention ───────────────────────────────

test("traceFields: session_id and rule_id are appended after the original fields; absent ones are omitted", { tags: ["component"] }, () => {
  assert.equal(traceFields({ session_id: "s" }, [{ id: "a" }, { id: "G80" }]), " session_id=s rule_id=a,G80");
  assert.equal(traceFields({}, []), "");
  assert.equal(traceFields({ session_id: "s" }, []), " session_id=s");
});

test("rule-guard and gotcha-guard log lines keep their leading fields and gain session_id and rule_id", { tags: ["integration"] }, () => {
  const home = fakeHome();
  const ruleLog = path.join(home, ".claude", "rule-guard.log");
  const payload = { session_id: "sess-42", tool_name: "Bash", tool_input: { command: "doppler secrets set X --silent" } };
  const rg = spawnSync(process.execPath, [RULE_GUARD], { input: JSON.stringify(payload), encoding: "utf8", env: { ...hermeticEnv(), HOME: home } });
  assert.equal(rg.status, 0);
  const line = readFileSync(ruleLog, "utf8").trim().split("\n").pop();
  assert.match(line, /^\S+ tool=Bash rules=2 bad=0 hits=1 session_id=sess-42 rule_id=doppler-holds-config$/);

  const gdir = fresh();
  const index = write(path.join(gdir, "index.md"), "### G9 — a hazard\n**Trigger:** `\\bdangerous\\b`\n**Fires on:** `dangerous thing`\n**Instead:** do not.\n");
  const gl = path.join(gdir, "log");
  const gg = spawnSync(process.execPath, [GOTCHA_GUARD], { input: JSON.stringify({ session_id: "sess-43", tool_name: "Bash", tool_input: { command: "dangerous thing" } }), encoding: "utf8", cwd: gdir, env: { ...hermeticEnv(), GOTCHA_GUARD_GLOBAL: index, GOTCHA_GUARD_CEILING: gdir, GOTCHA_GUARD_LOG: gl } });
  assert.equal(gg.status, 0);
  const gline = readFileSync(gl, "utf8").trim().split("\n").pop();
  assert.match(gline, /^\S+ tool=Bash sources=\d+ entries=\d+ bad=0 hits=1 session_id=sess-43 rule_id=G9$/);
});

test("retention: flat guard logs drop lines older than the window, keep recent and undated lines; rules/ month files are pruned", { tags: ["component"] }, () => {
  const dir = fresh();
  const now = Date.parse("2026-12-02T00:00:00Z");
  const old = new Date(now - (GUARD_RETENTION_DAYS + 5) * 86400000).toISOString();
  const recent = new Date(now - 5 * 86400000).toISOString();
  const log = write(path.join(dir, "rule-guard.log"), `${old} tool=Bash hits=0\n${recent} tool=Bash hits=1\nundated line\n`);
  assert.equal(pruneLogFile(log, now), 1);
  assert.equal(readFileSync(log, "utf8"), `${recent} tool=Bash hits=1\nundated line\n`);
  assert.equal(pruneLogFile(log, now), 0, "nothing due, nothing rewritten");
  assert.equal(pruneLogFile(path.join(dir, "absent.log"), now), 0);

  write(path.join(dir, "rules", "loaded-2026-01.jsonl"), "{}\n");
  write(path.join(dir, "rules", "loaded-2026-12.jsonl"), "{}\n");
  write(path.join(dir, "rules", "errors.log"), "x\n");
  assert.deepEqual(pruneGuard(dir, now, "rules"), ["loaded-2026-01.jsonl"]);
  assert.ok(existsSync(path.join(dir, "rules", "errors.log")), "a non-month name is never touched");
});
