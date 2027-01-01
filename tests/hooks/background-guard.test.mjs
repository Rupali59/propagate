// background-guard (propagate#224): rule:background-long-runs and rule:delegation-criteria §3 as a PreToolUse check.
// Inputs are literal payloads, never built through a helper that could only express valid ones.
import { hermeticEnv } from "../helpers/hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readFileSync, readdirSync, existsSync } from "node:fs";

import { decide, HEAVY, networkPatterns } from "../../hooks/background-guard.mjs";
import { COMMANDS } from "../../lib/core/commands.mjs";

// HERMETIC (#633): the bare-runner rule is active only with `test-queue` on PATH and neither CI nor TEST_QUEUE_HELD set,
// and this file itself usually runs inside a held queue run. A stub shim on PATH makes every machine judge the same way;
// spawned hooks inherit it.
const SHIM = mkdtempSync(path.join(tmpdir(), "tq-shim-"));
writeFileSync(path.join(SHIM, "test-queue"), "#!/bin/sh\n", { mode: 0o755 });
delete process.env.CI;
delete process.env.TEST_QUEUE_HELD;
process.env.PATH = `${SHIM}${path.delimiter}${process.env.PATH}`;

const NEUTRAL = mkdtempSync(path.join(tmpdir(), "guard-cwd-"));
const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "background-guard.mjs");
const main = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command, ...extra } });
const sub = (command, extra = {}) => ({ tool_name: "Bash", agent_id: "agent-abc123", agent_type: "general-purpose", tool_input: { command, ...extra } });

test("the heavy list has a floor, and every entry matches its own example (a blind list denies nothing)", { tags: ["integration"] }, async () => {
  assert.ok(HEAVY.length >= 5, `only ${HEAVY.length} heavy entries: the list has gone empty, it has not found nothing`);
  for (const h of HEAVY) {
    assert.ok(h.label && h.example, `entry ${JSON.stringify(h.label)} lacks a label or example`);
    const at = (p) => ({ ...p, cwd: NEUTRAL });
    const d = await decide(at(main(h.example)));
    assert.equal(d.deny, true, `heavy entry "${h.label}" does not deny its own example "${h.example}"`);
    assert.match(d.reason, /run_in_background: true/);
    assert.equal((await decide(at(main(h.example, { run_in_background: true })))).deny, false, `"${h.label}" must pass when backgrounded`);
    // a gate run is the one heavy command a subagent may NOT run at all (#428): see the test-queue tests below
    assert.equal((await decide(at(sub(h.example, { timeout: 600000 })))).deny, h.gate === true, `"${h.label}" in a subagent foreground (rule 4; gates are denied, #428)`);
  }
});

// ── the network commands are DERIVED from COMMANDS, never listed here (propagate#224, rule:derive-dont-curate) ──
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("the derivation has a floor, and every network command is denied in the foreground, in both spellings", { tags: ["integration"] }, async () => {
  const NETWORK = await networkPatterns();
  assert.ok(NETWORK.length >= 5, `only ${NETWORK.length} network commands are marked in lib/core/commands.mjs: the derivation has gone blind, it has not found nothing`);
  for (const [name, c] of Object.entries(COMMANDS).filter(([, c]) => c.network === true)) {
    for (const spelling of [`propagate ${name}`, `node /x/propagate/cli.mjs ${name} --json`, `FOO=1 propagate ${name}`]) {
      const d = await decide(main(spelling));
      assert.equal(d.deny, true, `network command "${name}" is not denied in the foreground: ${spelling}`);
      assert.equal((await decide(main(spelling, { run_in_background: true }))).deny, false, `"${spelling}" must pass backgrounded`);
      assert.equal((await decide(sub(spelling, { timeout: 600000 }))).deny, c.gate === true, `"${spelling}" in a subagent foreground (only a gate: true command is denied, #510)`);
    }
    assert.equal((await decide(main(`git commit -m "propagate ${name}"`))).deny, false, `a quoted mention of "${name}" must not count`);
    for (const f of c.offline ?? []) assert.equal((await decide(main(`propagate ${name} ${f}`))).deny, false, `"${name} ${f}" skips GitHub and must pass`);
  }
  assert.equal((await decide(main("propagate goals check-done"))).deny, false, "goals check-done is not goals check");
});

// propagate#434: the longest registered command name decides the class, not its network parent.
test("a registered multi-word command is classed by its own entry, not by its network parent", { tags: ["integration"] }, async () => {
  for (const c of ["node /x/propagate/cli.mjs waiting gate-pass abc --suite s --no-run-evidence y", "propagate waiting gate-pass abc --suite s --run r1", "propagate kb survey verify x"]) {
    assert.equal((await decide(main(c))).deny, false, `non-network child must pass in the foreground: ${c}`);
  }
  for (const c of ["node /x/propagate/cli.mjs waiting", "propagate waiting --json", "propagate kb survey"]) {
    assert.equal((await decide(main(c))).deny, true, `network parent must stay denied: ${c}`);
  }
  const fake = async () => ({ a: { network: true }, "a b": { network: true }, "a c": {} });
  assert.equal((await decide(main("propagate a b"), fake)).deny, true);
  assert.equal((await decide(main("propagate a c"), fake)).deny, false);
  assert.equal((await decide(main("propagate a"), fake)).deny, true);
});

test("a command that cannot name propagate never loads COMMANDS (the hook runs on every Bash call)", { tags: ["integration"] }, async () => {
  let loads = 0;
  const load = async () => { loads++; return COMMANDS; };
  for (const c of ["git status", "npm run lint", "ls -la", "npm test", "node --test tests/x.test.mjs"]) await decide(main(c), load);
  assert.equal(loads, 0, "COMMANDS was loaded for a command that names neither propagate nor cli.mjs");
  assert.equal((await decide(main("propagate broadcast new"), load)).deny, true);
  assert.equal(loads, 1, "a propagate command must load COMMANDS exactly once (the counter proves the test can see a load)");
});

// A module that calls GitHub, whose command is not marked, is the broadcast case. The scan is: for each cli/<word>.mjs,
// its own text plus the relative modules it imports one level deep; a hit means <word> must have a network entry.
const GH_CALL = /\bghFetcher\b|\bmakeGh\b|\bdefaultGh\b|\brefreshTrackers\b|broadcast\/gh\.mjs|spawnSync\(\s*gh\b|\bgraphql\b/;
// Exempt, with the reason: `ui` is a long-lived server whose gh refresh is a click-driven side path, never a foreground run.
const NOT_A_RUN = new Map([["ui", "a server, started once and left running"]]);
const reachesGh = (file) => {
  const text = readFileSync(file, "utf8");
  if (GH_CALL.test(text)) return true;
  for (const m of text.matchAll(/from\s+["'](\.[^"']+\.mjs)["']/g)) {
    const dep = path.resolve(path.dirname(file), m[1]);
    if (existsSync(dep) && GH_CALL.test(readFileSync(dep, "utf8"))) return true;
  }
  return false;
};

test("a cli module that reaches GitHub has its command marked network (mutation: unmark broadcast new and this goes red)", { tags: ["integration"] }, () => {
  const files = readdirSync(path.join(ROOT, "cli")).filter((f) => f.endsWith(".mjs"));
  const hits = files.filter((f) => reachesGh(path.join(ROOT, "cli", f)));
  assert.ok(hits.length >= 4, `only ${hits.length} of ${files.length} cli modules were found to reach GitHub: the scan has gone blind`);
  for (const f of hits) {
    const word = f.replace(/\.mjs$/, "");
    if (NOT_A_RUN.has(word)) continue;
    const entries = Object.entries(COMMANDS).filter(([n]) => n.split(" ")[0] === word);
    assert.ok(entries.length, `cli/${f} reaches GitHub but no COMMANDS entry starts with "${word}"`);
    assert.ok(entries.some(([, c]) => c.network === true), `cli/${f} reaches GitHub but none of ${entries.map(([n]) => `"${n}"`).join(", ")} is marked network: true in lib/core/commands.mjs`);
  }
  // `broadcast` is the case that shipped the defect: its two subcommands must each be marked, not just one.
  for (const n of ["broadcast new", "broadcast status"]) assert.equal(COMMANDS[n]?.network, true, `"${n}" must be marked network: true`);
});

const DENY = [
  // rule 1: main session, foreground
  [main("npm run lint", { timeout: 120000 }), /foreground timeout of 120000/],
  [main("sleep 5", { timeout: 500000 }), /foreground timeout/],
  [main("npm test"), /npm test/],
  [main("cd x && npm test"), /npm test/],
  [main("FOO=1 npm run test:record"), /test:record/],
  [main("node cli.mjs release --check"), /release --check/],
  [main("propagate doctor"), /doctor/],
  [main("node cli.mjs make-public Rupali59/x --check"), /make-public/],
  // rule 2: a shell & or nohup, in any session
  [main("npm run build &"), /shell `&`/],
  [main("npm test > log 2>&1 &", { run_in_background: true }), /shell `&`/],
  [main("a & b"), /shell `&`/],
  [main("sleep 5 &"), /shell `&`/],
  [main("cmd & other"), /shell `&`/],
  [main("cat > f <<'EOF'\nplain\nEOF\nsleep 5 &"), /shell `&`/], // a real & after a heredoc still denies
  [sub("npm run build &"), /shell `&`/],
  [main("nohup node server.mjs"), /nohup/],
  [sub("nohup node server.mjs"), /nohup/],
  // rule 3: a subagent that backgrounds
  [sub("npm test", { run_in_background: true }), /FOREGROUND/],
  [sub("sleep 400", { run_in_background: true }), /FOREGROUND/],
];
const ALLOW = [
  [main("git log && npm run lint"), "&& is not a background"],
  [main("cmd 2>&1 | head"), "2>&1 is a redirection"],
  [main("echo x >&2"), ">&2 is a redirection"],
  [main("cmd &> out.log"), "&> is a redirection"],
  // propagate#420: an ampersand that is data, not a background
  [main("python3 - <<'PY'\nprint(\"x\")\n# Elevation & shape\nPY"), "an & in a python3 heredoc body"],
  [main("node -e 's.replace(/x/g,\"$&\")'"), "$& inside a quoted node -e argument"],
  [main("cat > f <<'EOF'\nprice is $&\nEOF\nls"), "$& in a heredoc body, then a command"],
  [main("echo $& done"), "an unquoted $& is a match reference, not a background"],
  [main("npm run test:record", { run_in_background: true }), "main session heavy command, backgrounded"],
  [main("npm run lint", { timeout: 119999 }), "timeout under the limit"],
  [main("npm run lint", { timeout: 600000, run_in_background: true }), "long timeout, backgrounded"],
  [sub("npm run test:record", { timeout: 600000 }), "subagent foreground heavy command (rule 4)"],
  [main("propagate doctor --quick"), "doctor --quick"],
  [main("git commit -m 'fix a && b & c'"), "ampersands inside quotes"],
  [main('echo "nohup & friends"'), "nohup and & inside quotes"],
  [main('git commit -m "npm test and doctor"'), "a heavy command named inside quotes"],
  // propagate#410: a bare `node --test` in this checkout is a G56 deny, so the allowed form carries a scoped state dir
  [main("PROPAGATE_STATE_DIR=$(mktemp -d) test-queue run --profile lane -- node --test tests/hooks/x.test.mjs"), "one test file, through the queue"],
  [{ tool_name: "Edit", tool_input: { file_path: "a" } }, "not Bash"],
  [{}, "empty payload"],
];

// propagate#300: propagate invoked by a path (any directory whose basename is exactly `propagate`) is the same command.
test("path-invoked propagate doctor (/abs/bin/propagate) is denied in the foreground in the main session", { tags: ["integration"] }, async () => {
  const d = await decide(main("/abs/bin/propagate doctor"));
  assert.equal(d.deny, true, "a path-invoked doctor must be denied, not run unflagged");
  assert.match(d.reason, /doctor/);
  assert.equal((await decide(main("/abs/bin/propagate doctor", { run_in_background: true }))).deny, false, "backgrounded must pass");
});

test("path-invoked propagate backlog (./bin/propagate) is denied in the foreground (status is not heavy, so backlog stands in)", { tags: ["integration"] }, async () => {
  const d = await decide(main("./bin/propagate backlog"));
  assert.equal(d.deny, true, "a relative-path network command must be denied");
  assert.match(d.reason, /backlog/);
  assert.equal((await decide(main("./bin/propagate backlog", { run_in_background: true }))).deny, false, "backgrounded must pass");
});

test("a path whose basename is not exactly propagate is not propagate (/x/propagate-notes.sh doctor)", { tags: ["integration"] }, async () => {
  assert.deepEqual(await decide(main("/x/propagate-notes.sh doctor")), { deny: false });
  assert.deepEqual(await decide(main("./propagate.bak doctor")), { deny: false });
});

for (const [input, why] of DENY) {
  test(`denies: ${input.agent_id ? "[subagent] " : ""}${input.tool_input.command} ${JSON.stringify({ ...input.tool_input, command: undefined })}`, async () => {
    const d = await decide({ ...input, cwd: NEUTRAL });
    assert.equal(d.deny, true, "expected a deny");
    assert.match(d.reason, why);
  });
}
for (const [input, why] of ALLOW) {
  test(`allows: ${why}`, async () => assert.deepEqual(await decide(input), { deny: false }));
}

// Always a throwaway state dir: a deny now appends a guard-log row, which must never land in a real ~/.propagate.
const run = (stdin) => spawnSync(process.execPath, [HOOK], { input: stdin, encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: mkdtempSync(path.join(tmpdir(), "guard-run-")) } });

test("real process: a denied payload prints the deny JSON and exits 0", { tags: ["integration"] }, () => {
  const r = run(JSON.stringify(main("npm test")));
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /run_in_background: true/);
});

test("real process: an allowed payload is silent and exits 0", { tags: ["integration"] }, () => {
  const r = run(JSON.stringify(main("git status")));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
});

test("real process: a subagent foreground heavy command is silent", { tags: ["integration"] }, () => {
  const r = run(JSON.stringify(sub("npm run test:record", { timeout: 600000 })));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("real process: an unreadable payload fails open, silently", { tags: ["integration"] }, () => {
  for (const junk of ["not json{", "", "[1,2"]) {
    const r = run(junk);
    assert.equal(r.status, 0, `exit for ${JSON.stringify(junk)}`);
    assert.equal(r.stdout, "");
  }
});

// ── propagate#294: the guard log. One row per deny and per allow-bg, never any command text ─────────────────────────
import { mkdtempSync, writeFileSync, mkdirSync as mkdirSyncFs } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { respond, guardRow, programOf } from "../../hooks/background-guard.mjs";
import { pruneGuard } from "../../lib/guard/log.mjs";
import { computeGlance } from "../../lib/glance/compute.mjs";

const ROW_KEYS = ["command_hash", "event", "label", "program", "rule", "session", "timeout_ms", "ts"];
const tmpState = () => mkdtempSync(path.join(tmpdir(), "guard-log-"));
const runIn = (stateDir, stdin) => spawnSync(process.execPath, [HOOK], { input: stdin, encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: stateDir } });
const guardBytes = (stateDir) => {
  const d = path.join(stateDir, "guard");
  if (!existsSync(d)) return "";
  return readdirSync(d).map((f) => readFileSync(path.join(d, f), "utf8")).join("");
};
const guardRows = (stateDir) => guardBytes(stateDir).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const withSession = (input) => ({ session_id: "sess-0001", ...input });

test("T-G1 a deny writes exactly one row with exactly the stated keys, and stdout is unchanged", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const r = runIn(dir, JSON.stringify(withSession(main("npm run test:record"))));
  assert.equal(r.status, 0);
  const plain = run(JSON.stringify(withSession(main("npm run test:record"))));
  assert.equal(r.stdout, plain.stdout, "the deny JSON on stdout must be byte-identical with or without a log");
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
  const rows = guardRows(dir);
  assert.equal(rows.length, 1, "one deny, one row");
  assert.deepEqual(Object.keys(rows[0]).sort(), ROW_KEYS);
  assert.equal(rows[0].event, "deny");
  assert.equal(rows[0].rule, "heavy");
  assert.equal(rows[0].label, "npm run test:record");
  assert.equal(rows[0].program, "npm");
  assert.equal(rows[0].session, "sess-0001");
  assert.equal(rows[0].timeout_ms, null);
  assert.match(rows[0].command_hash, /^[0-9a-f]{16}$/);
  assert.equal(rows[0].command_hash, createHash("sha256").update("npm run test:record").digest("hex").slice(0, 16));
  const month = rows[0].ts.slice(0, 7);
  assert.ok(existsSync(path.join(dir, "guard", `${month}.jsonl`)), "the row lands in the UTC month file of its ts");
});

test("T-G1 every deny rule names itself: timeout, heavy, shell-bg, sub-bg", { tags: ["integration"] }, () => {
  const dir = tmpState();
  for (const p of [main("sleep 5", { timeout: 500000 }), main("npm run build &"), sub("sleep 400", { run_in_background: true })]) runIn(dir, JSON.stringify(withSession(p)));
  const rows = guardRows(dir);
  assert.deepEqual(rows.map((r) => [r.event, r.rule]), [["deny", "timeout"], ["deny", "shell-bg"], ["deny", "sub-bg"]]);
  assert.equal(rows[0].timeout_ms, 500000);
  assert.equal(rows[1].label, "&");
});

test("T-G2 a backgrounded heavy call writes an allow-bg row; a plain command writes nothing", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const bg = runIn(dir, JSON.stringify(withSession(main("npm run test:record", { run_in_background: true }))));
  assert.equal(bg.stdout, "", "a backgrounded call is still allowed silently");
  const bgTimeout = runIn(dir, JSON.stringify(withSession(main("sleep 5", { run_in_background: true, timeout: 600000 }))));
  assert.equal(bgTimeout.stdout, "");
  for (const c of ["git status", "ls -la"]) runIn(dir, JSON.stringify(withSession(main(c))));
  runIn(dir, JSON.stringify(withSession(main("ls -la", { run_in_background: true }))));
  runIn(dir, JSON.stringify(withSession(sub("npm run test:record", { timeout: 600000 }))));
  const rows = guardRows(dir);
  assert.deepEqual(rows.map((r) => [r.event, r.rule, r.label]), [["allow-bg", "heavy", "npm run test:record"], ["allow-bg", "timeout", null]],
    "only the two backgrounded calls that match a rule are logged; plain, plain-backgrounded and subagent-foreground calls write nothing");
});

test("T-G2 a backgrounded plain command never loads COMMANDS, and a backgrounded network command does", { tags: ["integration"] }, async () => {
  let loads = 0;
  const load = async () => { loads++; return COMMANDS; };
  const rows = [];
  const io = { load, write: () => {}, append: (row) => rows.push(row) };
  for (const c of ["git status", "npm run lint", "npm run test:record"]) await respond(withSession(main(c, { run_in_background: true })), io);
  assert.equal(loads, 0, "COMMANDS was loaded for a backgrounded command that names neither propagate nor cli.mjs");
  await respond(withSession(main("propagate broadcast new", { run_in_background: true })), io);
  assert.equal(loads, 1);
  assert.deepEqual(rows.map((r) => [r.event, r.label]), [["allow-bg", "npm run test:record"], ["allow-bg", "broadcast new (reaches GitHub)"]]);
});

test("T-G3 secrets never reach disk: no NAME=value value, no header, no token", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const cases = [
    main("SECRET=hunter2 npm run test:record"),
    main("DOPPLER_TOKEN=s3cr3t npm run test:record"),
    main(`curl -H "Authorization: Bearer abc" https://example.invalid`, { timeout: 600000 }),
    main(`curl -H 'Authorization: Bearer abc' x`, { timeout: 600000 }),
    main("SECRET=hunter2 npm run test:record", { run_in_background: true }),
  ];
  for (const p of cases) {
    const r = runIn(dir, JSON.stringify(withSession(p)));
    assert.equal(r.status, 0);
  }
  const rows = guardRows(dir);
  assert.equal(rows.length, cases.length, "every case was logged, so the absence below is not an empty file");
  const bytes = guardBytes(dir);
  for (const s of ["hunter2", "s3cr3t", "Bearer", "abc", "Authorization", "SECRET", "DOPPLER_TOKEN", "example.invalid"]) {
    assert.ok(!bytes.includes(s), `the guard log contains ${JSON.stringify(s)}`);
  }
  assert.deepEqual(rows.map((r) => r.program), ["npm", "npm", "curl", "curl", "npm"], "program is the bare program after VAR=value prefixes");
});

test("programOf: the first word after every NAME=value, kept only when it is a bare name", { tags: ["integration"] }, () => {
  assert.equal(programOf("A=1 B=two npm run test:record"), "npm");
  assert.equal(programOf("  git status"), "git");
  assert.equal(programOf("node ./cli.mjs doctor"), "node");
  assert.equal(programOf("SECRET=hunter2"), null, "only assignments: no program, and never the value");
  assert.equal(programOf(`"quoted thing" x`), null);
  assert.equal(programOf("x".repeat(33)), null, "over 32 characters is not a bare name");
  assert.equal(programOf(""), null);
  assert.equal(programOf("/usr/local/bin/npm run test:record"), "npm", "a path is reduced to its basename");
  assert.equal(programOf("./scripts/run.sh"), "run.sh");
});

test("a command that starts with an absolute path logs only the basename: no home directory or username on disk", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const r = runIn(dir, JSON.stringify(withSession(main("/home/someone/bin/tool run", { timeout: 600000 }))));
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
  const rows = guardRows(dir);
  assert.equal(rows.length, 1, "the call was logged, so the absence below is not an empty file");
  assert.equal(rows[0].program, "tool");
  for (const s of ["someone", "/home"]) assert.ok(!guardBytes(dir).includes(s), `the guard log contains ${JSON.stringify(s)}`);
});

test("guardRow hashes the whitespace-normalised command and stores nothing else of it", { tags: ["integration"] }, () => {
  const a = guardRow(main("npm   run   test:record\n"), { event: "deny", rule: "heavy", label: "npm run test:record" }, new Date("2026-11-30T23:59:00Z"));
  const b = guardRow(main("npm run test:record"), { event: "deny", rule: "heavy", label: "npm run test:record" }, new Date("2026-11-30T23:59:00Z"));
  assert.equal(a.command_hash, b.command_hash);
  assert.equal(a.ts, "2026-11-30T23:59:00.000Z");
  assert.equal(a.session, null, "no session_id in the payload is null, not a guess");
});

test("T-G4 a failing append still yields the same deny, exit 0 (guard/ is a file, so the append throws)", { tags: ["integration"] }, () => {
  const dir = tmpState();
  writeFileSync(path.join(dir, "guard"), "not a directory");
  const r = runIn(dir, JSON.stringify(withSession(main("npm run test:record"))));
  const plain = run(JSON.stringify(withSession(main("npm run test:record"))));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, plain.stdout, "a failed append changed the decision output");
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(r.stderr, "");
  assert.equal(readFileSync(path.join(dir, "guard"), "utf8"), "not a directory", "the blocking file is untouched");
});

test("T-G4 a failing append on an unwritable guard/ directory still yields the same deny", { tags: ["integration"], skip: process.getuid?.() === 0 ? "root ignores directory modes" : false }, async () => {
  const { chmodSync } = await import("node:fs");
  const dir = tmpState();
  mkdirSyncFs(path.join(dir, "guard"));
  chmodSync(path.join(dir, "guard"), 0o500);
  try {
    const r = runIn(dir, JSON.stringify(withSession(main("npm run test:record"))));
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.equal(readdirSync(path.join(dir, "guard")).length, 0, "the probe proves the append really failed");
  } finally {
    chmodSync(path.join(dir, "guard"), 0o700);
  }
});

test("T-G4 the decision is written before the row is appended, and a throwing append is swallowed", { tags: ["integration"] }, async () => {
  const order = [];
  const io = { write: () => order.push("write"), append: () => { order.push("append"); throw new Error("disk full"); } };
  const d = await respond(withSession(main("npm run test:record")), io);
  assert.equal(d.deny, true);
  assert.deepEqual(order, ["write", "append"], "the deny must be on stdout before the log append is attempted");
});

test("T-G5 the month file is the UTC month of ts", { tags: ["integration"] }, async () => {
  const dir = tmpState();
  const io = { write: () => {}, stateDir: dir, now: () => new Date("2026-11-30T23:59:00Z") };
  await respond(withSession(main("npm run test:record")), io);
  assert.deepEqual(readdirSync(path.join(dir, "guard")), ["2026-11.jsonl"]);
});

test("T-G6 prune removes only month files that ended more than 90 days ago", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const g = path.join(dir, "guard");
  mkdirSyncFs(g);
  for (const f of ["2026-07.jsonl", "2026-08.jsonl", "2026-10.jsonl", "notes.txt", "2026-13.jsonl"]) writeFileSync(path.join(g, f), "{}\n");
  const removed = pruneGuard(dir, Date.parse("2026-11-16T12:00:00Z"));
  assert.deepEqual(removed, ["2026-07.jsonl"]);
  assert.deepEqual(readdirSync(g).sort(), ["2026-08.jsonl", "2026-10.jsonl", "2026-13.jsonl", "notes.txt"]);
});

test("T-G6 prune with no guard/ directory removes nothing and creates nothing (an install from before #294)", { tags: ["integration"] }, () => {
  const dir = tmpState();
  assert.deepEqual(pruneGuard(dir, Date.now()), []);
  assert.equal(existsSync(path.join(dir, "guard")), false);
});

test("T-G6 prune reads the same file names the hook writes", { tags: ["integration"] }, async () => {
  const dir = tmpState();
  await respond(withSession(main("npm run test:record")), { write: () => {}, stateDir: dir, now: () => new Date("2026-01-15T00:00:00Z") });
  assert.deepEqual(pruneGuard(dir, Date.parse("2026-11-16T00:00:00Z")), ["2026-01.jsonl"]);
});

test("T-G6/T-G7 the hook never prunes and statically reaches only node builtins and six small local modules (plus the lazy COMMANDS and gates)", { tags: ["integration"] }, () => {
  const src = readFileSync(HOOK, "utf8");
  for (const fn of ["readdirSync", "unlinkSync", "rmSync", "rmdirSync"]) assert.ok(!src.includes(fn), `the hook mentions ${fn}: pruning belongs to the CLI`);
  const specs = [...src.matchAll(/^import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(specs.length >= 3, `only ${specs.length} imports found: the scan has gone blind`);
  // the whole static graph, not the first level: a helper that pulls in a tree would cost every Bash call the same
  let reached = new Set();
  const walk = (file) => {
    for (const [, s] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/gm)) {
      if (s.startsWith("node:")) continue;
      const next = path.resolve(path.dirname(file), s);
      const rel = path.relative(path.join(path.dirname(HOOK), ".."), next);
      if (!reached.has(rel)) { reached.add(rel); walk(next); }
    }
  };
  walk(HOOK);
  assert.deepEqual([...reached].sort(), ["lib/core/is-main.mjs", "lib/core/launch.mjs", "lib/core/paths.mjs", "lib/core/shell.mjs", "lib/core/subagent.mjs", "lib/guard/coordinator.mjs"]);
  const dynamic = [...src.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(dynamic, ["../lib/core/commands.mjs", "../lib/guard/land.mjs", "../lib/guard/instance.mjs", "../lib/guard/branch.mjs"]);
  // #644: the gates load only behind a text check, and reach builtins and these modules only: never lib/core/config.mjs,
  // whose import runs workspace discovery (~0.47 s).
  reached = new Set();
  walk(path.join(path.dirname(HOOK), "..", "lib", "guard", "land.mjs"));
  assert.deepEqual([...reached].sort(), ["lib/core/branch-names.mjs", "lib/core/hub-root.mjs", "lib/core/paths.mjs", "lib/core/shell.mjs", "lib/guard/coordinator.mjs", "lib/guard/registry.mjs", "lib/guard/walk.mjs", "lib/sessions/derive.mjs"]);
  reached = new Set();
  walk(path.join(path.dirname(HOOK), "..", "lib", "guard", "instance.mjs"));
  assert.deepEqual([...reached].sort(), ["lib/core/branch-names.mjs", "lib/core/hub-root.mjs", "lib/core/launch.mjs", "lib/core/paths.mjs", "lib/core/shell.mjs", "lib/guard/coordinator.mjs", "lib/guard/registry.mjs", "lib/guard/walk.mjs", "lib/sessions/derive.mjs"]);
  reached = new Set();
  walk(path.join(path.dirname(HOOK), "..", "lib", "guard", "branch.mjs"));
  assert.deepEqual([...reached].sort(), ["lib/core/branch-names.mjs", "lib/core/paths.mjs", "lib/core/shell.mjs", "lib/guard/coordinator.mjs", "lib/guard/walk.mjs"]);
});

// ── propagate#410: G72 and G56 are denies. Literal payloads, no machine paths ───────────────────────────────────────
// A fake propagate checkout: a temp dir whose package.json carries the real name field.
const fakeTree = (name) => { const d = mkdtempSync(path.join(tmpdir(), "g56-tree-")); writeFileSync(path.join(d, "package.json"), JSON.stringify({ name })); return d; };
const propTree = fakeTree("claude-propagate");
const otherTree = fakeTree("something-else");
const CC_HEREDOC = 'git commit -m "$(cat <<\'EOF\'\nfix: x; y\n\nbody line && more\nCo-Authored-By: A <a@b.c>\nEOF\n)"';

const G72_DENY = [
  ["git commit -m x; git push", "a semicolon after the commit"],
  ["npm test | tail -3 && git push", "&& after a pipe without pipefail"],
  ["git commit -m x\ngit push", "a newline after the commit"],
  ["set -o pipefail; npm test | tail; git push", "pipefail alone does not stop a ';' push"],
  ["git commit -m x || echo no && git push", "an || fallback that does not exit"],
  [`${CC_HEREDOC}\ngit push`, "the Claude Code heredoc commit, then a newline push"],
  ["bash -c 'git commit -m x; git push'", "bash -c whose script has no set -e (the script is judged as a script)"],
  ["test-queue run --profile lane -- npm test; git push", "a step wrapped in test-queue, then a ';' push (#633)"],
];
for (const [command, why] of G72_DENY) {
  test(`G72 denies: ${why}`, async () => {
    const d = await decide(main(command));
    assert.equal(d.deny, true, command);
    assert.match(d.reason, /G72/);
  });
}
const G72_ALLOW = [
  ["git commit -m x && git push", "a plain && chain"],
  ["set -e; git commit -m x; git push", "set -e before the commit"],
  ["set -euo pipefail; npm test | tail; git push", "set -euo pipefail before the test"],
  ["set -o errexit\ngit commit -m x\ngit push", "set -o errexit"],
  ["git commit -m x || exit 1; git push", "|| exit on the step"],
  [`${CC_HEREDOC} && git push`, "the Claude Code heredoc commit, then && push"],
  ["git commit -F - <<'EOF' && git push\nmsg; with semicolon\nsecond line\nEOF", "-F - heredoc, && on the opener line"],
  ["git commit -F - <<'EOF'\nmsg; with semicolon\nsecond line\nEOF\n&& git push", "-F - heredoc, && after the terminator"],
  ["git commit -m 'a; b\nc' && git push", "a quoted message with ; and a newline"],
  ['git commit -m "$(cat <<\'EOF\'\nsay "hi; there\nthen\ngit push soon\nEOF\n)" && git push', "a heredoc body with an odd quote, a ; and a push-looking line"],
  ["git commit -F - <<'EOF' && git push\nit's done; really\ngit push\nEOF", "a -F - body with an apostrophe and a push-looking line"],
  ["git commit -m x; git push # G72-ok: the commit is best-effort here", "the escape comment"],
  ["git add f; git status; git push", "no commit or test before the push"],
  // propagate#420: set -e at the start of a bash -c script, with a '"'"'EOF'"'"' heredoc inside it
  ["bash -c 'set -euo pipefail; git commit -m x\ncat > f <<'\"'\"'EOF'\"'\"'\nbody; with semicolon\nEOF\ngit push'", "bash -c with set -euo pipefail, the quoted-idiom heredoc, then a later push"],
  ["bash -c 'set -e; git commit -m x; git push'", "bash -c whose own script starts with set -e"],
];
for (const [command, why] of G72_ALLOW) {
  // run_in_background keeps the unrelated heavy rule (npm test) out of the way: only G72 is under test
  test(`G72 allows: ${why}`, async () => assert.deepEqual(await decide({ ...main(command, { run_in_background: true }), cwd: NEUTRAL }), { deny: false }, command));
}
test("G72 escape needs a reason: a bare `# G72-ok:` still denies", { tags: ["integration"] }, async () => {
  assert.equal((await decide(main("git commit -m x; git push # G72-ok:"))).deny, true);
});
test("G72 also applies in a subagent", { tags: ["integration"] }, async () => {
  assert.equal((await decide(sub("git commit -m x; git push", { timeout: 60000 }))).deny, true);
});

test("G56 denies node --test with cwd in a propagate checkout and no state dir", { tags: ["integration"] }, async () => {
  const d = await decide({ ...main("node --test tests/unit/a.test.mjs"), cwd: propTree });
  assert.equal(d.deny, true);
  assert.match(d.reason, /G56/);
  assert.match(d.reason, /scripts\/queued-test\.sh/);
  assert.doesNotMatch(d.reason, /test:propagate|node --test \.\.\./);
});
test("G56 denies when only the target path is inside the checkout", { tags: ["integration"] }, async () => {
  const d = await decide({ ...main(`node --test ${propTree}/tests/a.test.mjs`), cwd: otherTree });
  assert.equal(d.deny, true);
});
test("G56 denies an EMPTY PROPAGATE_STATE_DIR (it falls back to production)", { tags: ["integration"] }, async () => {
  for (const c of ["PROPAGATE_STATE_DIR= node --test tests/a.test.mjs", 'PROPAGATE_STATE_DIR="" node --test tests/a.test.mjs']) {
    assert.equal((await decide({ ...main(c), cwd: propTree })).deny, true, c);
  }
});
const G56_ALLOW = [
  ["PROPAGATE_STATE_DIR=$(mktemp -d) test-queue run -- node --test tests/a.test.mjs", propTree, "a non-empty state dir"],
  ["npm test", propTree, "npm test is scoped by its script"],
  ["npm run test:propagate", propTree, "npm run test:* is scoped by its script"],
  ["test-queue run -- node --test tests/a.test.mjs", otherTree, "a tree that is not propagate"],
  ["test-queue run -- node --test tests/a.test.mjs # G56-ok: reads nothing from the ledger", propTree, "the escape comment"],
];
for (const [command, cwd, why] of G56_ALLOW) {
  test(`G56 allows: ${why}`, async () => {
    const d = await decide({ ...main(command, command === "npm test" || command.startsWith("npm run") ? { run_in_background: true } : {}), cwd });
    assert.equal(d.deny, false, command);
  });
}

test("real process: G72 and G56 deny and allow through the hook binary", { tags: ["integration"] }, () => {
  const out = (p) => (p.stdout ? JSON.parse(p.stdout).hookSpecificOutput.permissionDecision : "allow");
  assert.equal(out(run(JSON.stringify(main("git commit -m x; git push")))), "deny");
  assert.equal(out(run(JSON.stringify(main(`${CC_HEREDOC} && git push`)))), "allow");
  assert.equal(out(run(JSON.stringify({ ...main("node --test tests/a.test.mjs"), cwd: propTree }))), "deny");
  assert.equal(out(run(JSON.stringify({ ...main("PROPAGATE_STATE_DIR=$(mktemp -d) test-queue run -- node --test tests/a.test.mjs"), cwd: propTree }))), "allow");
});
test("fail-open: a malformed payload allows, and a payload with a non-string command does not throw", { tags: ["integration"] }, async () => {
  assert.equal(run("not json{").stdout, "");
  assert.deepEqual(await decide({ tool_name: "Bash", tool_input: { command: { x: 1 } } }), { deny: false });
  assert.deepEqual(await decide({ tool_name: "Bash", tool_input: null }), { deny: false });
});

// ── propagate#428 (E3): test-queue gates are HEAVY, lanes are not ────────────────────────────────────────────────────
import { mkdirSync as mkdirSyncE3 } from "node:fs";
const at = (cwd, payload) => ({ ...payload, cwd });
const hookOut = (payload) => { const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: mkdtempSync(path.join(tmpdir(), "tq-state-")) } }); return r.stdout ? JSON.parse(r.stdout) : null; };

for (const c of ["test-queue run --profile gate -- npm test", "test-queue run --profile=full -- npm test", "test-queue run -- npm test --profile gate", "propagate test-queue run --profile gate -- x", "scripts/test.sh gate", "bash tool/test.sh full", "./scripts/test.sh full"]) {
  test(`E3: main-session foreground gate is denied, backgrounded is allowed: ${c}`, async () => {
    const d = await decide(main(c));
    assert.equal(d.deny, true);
    assert.match(d.reason, /run_in_background: true/);
    assert.equal((await decide(main(c, { run_in_background: true }))).deny, false);
  });
}

for (const c of ["test-queue run --profile lane -- node --test x # G56-ok: fixture", "test-queue run --profile lane -- npx vitest run", "scripts/test.sh lane", "scripts/test.sh"]) {
  test(`E3: a lane stays foreground-allowed, main and subagent: ${c}`, async () => {
    assert.equal((await decide(main(c))).deny, false);
    assert.equal((await decide(sub(c, { timeout: 300000 }))).deny, false);
  });
}

test("E3: a subagent running a gate profile is denied, backgrounded or not", { tags: ["integration"] }, async () => {
  for (const c of ["test-queue run --profile gate -- npm test", "test-queue run --profile full -- x"]) {
    for (const extra of [{}, { timeout: 300000 }, { run_in_background: true }]) {
      const d = await decide(sub(c, extra));
      assert.equal(d.deny, true, c);
      assert.match(d.reason, /gates run only in the coordinator's main session \(#428\)/);
    }
  }
});

test("E3: the live-smoke verdict on the hook binary, gate foreground and bg", { tags: ["integration"] }, () => {
  const deny = hookOut(main("test-queue run --profile gate -- npm test"));
  assert.equal(deny.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(hookOut(main("test-queue run --profile gate -- npm test", { run_in_background: true })), null);
});

test("E3: G56 still denies a bare node --test in a propagate checkout, ahead of the bare-runner deny", { tags: ["integration"] }, async () => {
  const d = mkdtempSync(path.join(tmpdir(), "tq-prop-")); mkdirSyncE3(path.join(d, ".git")); writeFileSync(path.join(d, ".test-queue"), ""); writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "claude-propagate" }));
  const r = await decide(at(d, main("node --test tests/x.test.mjs")));
  assert.equal(r.deny, true);
  assert.match(r.reason, /G56/);
});

// ── propagate#559: `pgrep -f` in an until/while condition matches the loop's own shell and never ends ──
test("pgrep -f in an until/while condition is denied, with the way out", { tags: ["integration"] }, async () => {
  for (const c of [
    'until ! pgrep -f "flutter test x"; do sleep 5; done',
    'while pgrep -f "npm test" >/dev/null; do sleep 2; done',
  ]) {
    const d = await decide(main(c));
    assert.equal(d.deny, true, c);
    assert.match(d.reason, /pgrep-loop/);
    assert.match(d.reason, /kill -0/);
    assert.match(d.reason, /pgrep -x/);
    assert.match(d.reason, /pgrep-ok/);
    assert.equal((await decide(sub(c))).deny, true, `a subagent too: ${c}`);
  }
});

test("pgrep outside a loop condition, pgrep -x in a loop, kill -0 and the escape are allowed", { tags: ["integration"] }, async () => {
  for (const c of [
    "while kill -0 123; do sleep 5; done",
    "pgrep -f node | head",
    "until ! pgrep -x node; do sleep 1; done",
    'until ! pgrep -f "flutter test x"; do sleep 5; done # pgrep-ok: testing',
  ]) {
    assert.equal((await decide(main(c))).deny, false, c);
  }
  assert.equal((await decide(main('until ! pgrep -f "x"; do sleep 5; done # pgrep-ok:'))).deny, true, "a bare escape still denies");
});

// ── propagate#633: a test runner outside `test-queue run` is a deny ─────────────────────────────────────────────────
const tmp = (p = "tq-") => mkdtempSync(path.join(tmpdir(), p));
const put = (dir, name, text) => { const f = path.join(dir, name); mkdirSyncE3(path.dirname(f), { recursive: true }); writeFileSync(f, text, { mode: 0o755 }); return dir; };
const judged = (command, { cwd = NEUTRAL, payload = main, env } = {}) => decide({ ...payload(command), cwd }, undefined, env);
const isBare = (d) => d.deny === true && /propagate#633/.test(d.reason);

const RUNNERS = [
  "vitest", "vitest run", "npx vitest run", "npx -y vitest", "npm exec vitest", "npm exec -- vitest", "pnpm vitest", "pnpm exec vitest", "pnpm dlx vitest", "yarn vitest",
  "bunx vitest", "./node_modules/.bin/vitest run", "npx vitest@3 run", "jest", "npx jest tests/a", "yarn jest", "playwright test", "npx playwright test --repeat-each=60",
  "pnpm exec playwright test", "node --test tests/a.test.mjs", "node --import tsx --test tests/a.test.ts", "flutter test", "flutter drive --target x", "dart test",
  // prefix wrappers
  "env A=1 npx vitest", "time vitest", "timeout 600 npx vitest", "nice -n 10 vitest", "nice vitest", "caffeinate -i vitest", "caffeinate -t 100 vitest",
  "cross-env CI=1 jest", "npx cross-env X=1 jest", "doppler run --project x -- npx vitest", "dotenv -e .env -- jest", "A=$(mktemp -d) node --test tests/x", 'B="a b" vitest',
];
const COMPOUND = [
  "cd web && npx vitest", "npx vitest \\\n run", "(cd x && vitest)", "test-queue status && npx vitest", "test-queue run -- vitest && npx jest",
  // a mention of test-queue is not the exemption
  "npx vitest run # test-queue", "echo test-queue; vitest", "vitest run --reporter test-queue", "TEST_QUEUE_DIR=/x vitest",
  "for f in a; do npx vitest $f; done",
  "bash -c 'npx vitest'", 'bash -lc "cd a && vitest"', "cd x && bash -c 'vitest'", "bash <<'EOF'\nnpx vitest run\nEOF", "bash -s <<EOF\nvitest\nEOF", "cat <<'EOF' | sh\njest\nEOF",
];

test("#633: every runner form and prefix wrapper is denied bare and allowed through test-queue run", { tags: ["integration"] }, async () => {
  assert.ok(RUNNERS.length >= 35, `only ${RUNNERS.length} runner rows: the table has gone blind`);
  for (const c of RUNNERS) {
    for (const payload of [main, sub]) assert.ok(isBare(await judged(c, { payload })), `bare must deny: ${c}`);
    const wrapped = `test-queue run --profile lane -- ${c}`;
    assert.deepEqual(await judged(wrapped), { deny: false }, `wrapped must pass: ${wrapped}`);
    assert.deepEqual(await judged(`/x/bin/test-queue run -- ${c}`), { deny: false }, c);
  }
});

test("#633: compound commands, substring mentions, bash -c and heredoc scripts are denied", { tags: ["integration"] }, async () => {
  assert.ok(COMPOUND.length >= 14, `only ${COMPOUND.length} compound rows: the table has gone blind`);
  for (const c of COMPOUND) assert.ok(isBare(await judged(c)), `must deny: ${JSON.stringify(c)}`);
});

const HARMLESS = [
  "vitest --version", "npx jest --help", "npx playwright test --list", "vitest list", "jest --listTests", "echo vitest", "npx playwright install", "flutter --version",
  "node --version", "node script.mjs", "git commit -m 'npx vitest'", 'echo "a && vitest"', "command -v vitest", "bash -n -c 'vitest'", "cat > notes <<'EOF'\nnpx vitest\nEOF",
  "test-queue run -- bash -c 'cd a && npx vitest'", "bash -c 'test-queue run -- vitest'", "test-queue run -- bash <<'EOF'\nvitest\nEOF", "test-queue run --profile lane -- \\\n npx vitest",
  "git status # npx vitest", "turbo run test",
];
test("#633: read-only calls, mentions and wrapped scripts are allowed", { tags: ["integration"] }, async () => {
  assert.ok(HARMLESS.length >= 18, `only ${HARMLESS.length} allow rows: the table has gone blind`);
  for (const c of HARMLESS) assert.deepEqual(await judged(c), { deny: false }, JSON.stringify(c));
});

test("#633: bash <file> and ./<file>.sh are read; a script that names test-queue, is large or is missing passes", { tags: ["integration"] }, async () => {
  const d = tmp();
  put(d, "bare.sh", "#!/bin/sh\nset -e\nexec npx vitest run\n");
  put(d, "queued.sh", "#!/bin/sh\nif command -v test-queue; then test-queue run -- node x; fi\nexec node --test a\n");
  put(d, "big.sh", `vitest\n${"# pad\n".repeat(12000)}`);
  for (const c of ["bash bare.sh", "sh bare.sh a b", "zsh ./bare.sh", "./bare.sh", "bash -x bare.sh", `bash ${d}/bare.sh`, `cd ${d} && ./bare.sh`, "bash < bare.sh", "timeout 60 ./bare.sh"]) {
    assert.ok(isBare(await judged(c, { cwd: d })), `must deny: ${c}`);
  }
  for (const c of ["bash queued.sh", "./queued.sh", "bash big.sh", "bash missing.sh", "bash -n bare.sh", "cat bare.sh", "test-queue run -- ./bare.sh"]) {
    assert.deepEqual(await judged(c, { cwd: d }), { deny: false }, c);
  }
});

test("#633: a package script is denied only when its body is a bare runner that does not queue itself", { tags: ["integration"] }, async () => {
  const d = put(tmp(), "package.json", JSON.stringify({ name: "x", scripts: {
    test: "vitest run", e2e: "playwright test", queued: "test-queue run -- vitest", wrapper: "bash scripts/test.sh lane", gate: "vitest && ./gate.sh", latest: "vitest run && sh scripts/latest.sh", build: "next build", turbo: "turbo run test",
    chain: "npm run test", twice: "npm run chain", guarded: "node scripts/guard.mjs node --test a", tool: "node tool.mjs --test",
  } }));
  put(d, "pkg/package.json", JSON.stringify({ name: "pkg", scripts: { unit: "jest" } }));
  put(d, "src/a.txt", "");
  const deny = ["npm test", "npm t", "npm run test", "npm run -s e2e", "pnpm test", "pnpm e2e", "yarn test", "yarn run e2e", "bun run test", "npm run -w pkg unit", "npm run unit --workspace=pkg", "pnpm -C pkg unit", "npm --prefix pkg run unit", "npm test -- --bail", "npm run gate", "npm run latest", "npm run chain", "npm run guarded"];
  const allow = ["npm run queued", "npm run wrapper", "npm run build", "npm run turbo", "npm run twice", "npm run tool", "npm run nope", "npm install", "pnpm --filter some-name test", "test-queue run -- npm test"];
  assert.ok(deny.length >= 10 && allow.length >= 8, "the package-script table has gone blind");
  for (const c of deny) assert.ok(isBare(await judged(c, { cwd: d })), `must deny: ${c}`);
  for (const c of allow) assert.deepEqual(await judged(c, { cwd: d }), { deny: false }, c);
  // a read-only call is not a bare runner (the main session's HEAVY `npm test` rule still applies to it)
  assert.deepEqual(await judged("npm test -- --list", { cwd: d, payload: sub }), { deny: false });
  assert.ok(isBare(await judged("npm test", { cwd: path.join(d, "src") })), "the nearest package.json above the cwd");
  assert.ok(isBare(await judged(`npm --prefix ${d} test`)), "--prefix from elsewhere");
  assert.ok(isBare(await judged(`cd ${d} && npm test`)), "a leading cd");
  assert.deepEqual(await judged("npm test", { cwd: put(tmp(), "package.json", "{ not json"), payload: sub }), { deny: false }, "unreadable package.json fails open");
});

test("#633: inactive with CI, TEST_QUEUE_HELD or no test-queue on PATH", { tags: ["integration"] }, async () => {
  const env = { PATH: SHIM };
  assert.ok(isBare(await judged("npx vitest", { env })), "the control: this env is active");
  for (const off of [{ ...env, CI: "true" }, { ...env, TEST_QUEUE_HELD: "1:lane" }, { PATH: tmp() }, {}]) {
    assert.deepEqual(await judged("npx vitest", { env: off }), { deny: false }, JSON.stringify(Object.keys(off)));
  }
});

test("#633: .test-queue-off needs a reason on its first line; a pass it lets through is logged", { tags: ["integration"] }, async () => {
  const repo = (text) => { const d = tmp(); mkdirSyncE3(path.join(d, ".git")); put(d, ".test-queue-off", text); put(d, "a/b/x", ""); return d; };
  const off = repo("vendor suite runs its own lock\n");
  for (const [c, cwd] of [["npx vitest", off], ["npx vitest", path.join(off, "a", "b")], [`cd ${off} && npx vitest`, NEUTRAL]]) {
    const rows = [];
    const r = await respond({ ...main(c), cwd }, { write: () => assert.fail("an opted-out run writes nothing"), append: (row) => rows.push(row) });
    assert.equal(r.deny, false, c);
    assert.deepEqual(rows.map((x) => [x.event, x.rule, x.label]), [["allow-escape", "bare-runner", null]], c);
  }
  for (const empty of ["", "\n", "   \nreason on the second line\n"]) assert.ok(isBare(await judged("npx vitest", { cwd: repo(empty) })), `no reason: ${JSON.stringify(empty)}`);
  const rows = [];
  await respond({ ...main("npm run test:record"), cwd: off }, { write: () => {}, append: (row) => rows.push(row) });
  assert.deepEqual(rows.map((x) => x.event), ["deny"], "a command with no runner is not an opt-out pass");
});

test("#633: `# tq-ok: why` passes in the main session only, and is logged without command text", { tags: ["integration"] }, async () => {
  const dir = tmpState();
  const c = "SECRET=hunter2 npx vitest # tq-ok: the queue itself is under test";
  await respond({ ...main(c), cwd: NEUTRAL }, { write: () => assert.fail("an escaped run writes nothing"), stateDir: dir });
  assert.deepEqual(guardRows(dir).map((x) => [x.event, x.rule, x.label]), [["allow-escape", "bare-runner", null]]);
  assert.ok(!guardBytes(dir).includes("hunter2"));
  assert.ok(isBare(await judged(c, { payload: sub })), "a subagent has no escape");
  assert.ok(isBare(await judged("npx vitest # tq-ok:")), "a bare escape still denies");
});

test("#633: an escaped call that a later rule denies logs only the deny; a backgrounded one keeps allow-bg too", { tags: ["integration"] }, async () => {
  const events = async (payload) => { const rows = []; await respond({ ...payload, cwd: NEUTRAL }, { write: () => {}, append: (row) => rows.push(row.event) }); return rows; };
  const c = "npx vitest # tq-ok: why";
  assert.deepEqual(await events(main(c, { timeout: 600000 })), ["deny"]);
  assert.deepEqual(await events(main(c, { run_in_background: true, timeout: 600000 })), ["allow-bg", "allow-escape"]);
});

test("#633: the deny is logged as bare-runner with no label and no command text, and precedes the timeout and HEAVY rules", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const r = runIn(dir, JSON.stringify(withSession({ ...main("SECRET=hunter2 npx vitest", { timeout: 600000 }), cwd: NEUTRAL })));
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.deepEqual(guardRows(dir).map((x) => [x.event, x.rule, x.label]), [["deny", "bare-runner", null]]);
  assert.ok(!guardBytes(dir).includes("hunter2"));
});

test("#633: the deny names the final form for who is asking", { tags: ["integration"] }, async () => {
  const s = (await judged("npx vitest", { payload: sub })).reason;
  assert.match(s, /test-queue run --profile lane --max-run 540 -- <cmd>/);
  assert.doesNotMatch(s, /tq-ok/);
  const m = (await judged("npx vitest")).reason;
  assert.match(m, /--profile lane -- <cmd>/);
  assert.match(m, /--profile gate -- <cmd> with run_in_background: true/);
  for (const r of [s, m]) {
    assert.match(r, /calls a runner internally, a pre-push hook, next build or dev servers/);
    assert.doesNotMatch(r, /\.$|workers=2/);
  }
  assert.match((await judged("node --test tests/x # G56-ok: fixture", { cwd: propTree })).reason, /scripts\/queued-test\.sh/);
  assert.match((await judged("npx playwright test --repeat-each=60")).reason, /--workers=2 -x/);
});

test("#633: the glance does not count a bare-runner deny as 'not re-run'", { tags: ["integration"] }, () => {
  const dir = tmpState();
  const now = Date.parse("2026-11-16T12:00:00Z");
  const row = (rule, hash) => JSON.stringify({ ts: new Date(now - 3600000).toISOString(), session: "s1", event: "deny", rule, label: null, program: "npx", command_hash: hash, timeout_ms: null });
  mkdirSyncE3(path.join(dir, "guard"));
  writeFileSync(path.join(dir, "guard", "2026-11.jsonl"), [row("bare-runner", "a"), row("bare-runner", "b"), row("heavy", "c")].join("\n") + "\n");
  const it = computeGlance({ dir, now }).glance.items.find((x) => x.signal === "guard");
  assert.equal(it.failures_today, 1, "only the heavy deny is a block that was not re-run");
});

// ── #633 review findings ────────────────────────────────────────────────────────────────────────────────────────────
const each = async (rows, floor, want, opts) => {
  assert.ok(rows.length >= floor, `only ${rows.length} rows: the table has gone blind`);
  for (const c of rows) assert.equal(isBare(await judged(c, opts)), want, `${want ? "must deny" : "must allow"}: ${JSON.stringify(c)}`);
};

test("#633: a runner inside $(...) or backticks is denied; in single quotes or a comment it is text", { tags: ["integration"] }, async () => {
  await each(["out=$(npx vitest run)", 'echo "$(npx vitest run)"', "echo `npx vitest`", 'X="`jest`"', "echo $(echo $(vitest))", 'n=$(bash -c "vitest" | wc -l)', 'x=$(cd "a b" && vitest)'], 7, true);
  await each(["echo '$(npx vitest)'", "echo \\$(vitest)", "ls # $(vitest)", "out=$(test-queue run -- npx vitest)", "X=$(mktemp -d) test-queue run -- vitest", "echo $((1+2))"], 6, false);
});

test("#633: --test counts only before node's script path", { tags: ["integration"] }, async () => {
  await each(["node --test", "node --import tsx --test a", "node -r ts-node/register --test a", "node --test-reporter spec --test a", "node scripts/guard.mjs node --test a"], 5, true);
  await each(["node x.mjs --test", "node tool.mjs --test", "node --import tsx x.mjs --test", "node -- x.mjs --test"], 4, false);
});

test("#633: a here-string fed to a shell is its script, and is not read as a heredoc", { tags: ["integration"] }, async () => {
  await each(["bash <<< 'npx vitest run'", "bash <<<'vitest'", 'sh -s <<< "cd a && jest"', "cat <<< x\nnpx vitest"], 4, true);
  await each(["cat <<< 'npx vitest run'", "bash x.sh <<< 'vitest'", "grep a <<< 'vitest'", "test-queue run -- bash <<< 'vitest'"], 4, false);
});

test("#633: the opt-out and the propagate message follow the directory the runner is in", { tags: ["integration"] }, async () => {
  const root = tmp();
  for (const name of ["off", "on"]) mkdirSyncE3(path.join(root, name, ".git"), { recursive: true });
  put(path.join(root, "off"), ".test-queue-off", "own lock\n");
  put(path.join(root, "off"), "package.json", JSON.stringify({ scripts: { test: "vitest" } }));
  const off = path.join(root, "off"), on = path.join(root, "on");
  await each(["git pull && cd ../on && npx vitest", "(cd ../on && vitest)", "npm --prefix ../on exec vitest; cd ../on && vitest", "(cd ../on && true); vitest; cd ../on && jest", "bash -c 'cd ../on && vitest'", "x=$(cd ../on && vitest)"], 6, true, { cwd: off });
  await each(["git pull && cd ../off && npx vitest", "(cd ../off && vitest)", "npm --prefix ../off test", "cd ../off && bash <<EOF\nvitest\nEOF", "bash -c 'cd ../off && vitest'"], 5, false, { cwd: on });
  await each(["(cd ../off && true); vitest"], 1, true, { cwd: on });
  assert.match((await judged(`git status && cd ${propTree} && npx vitest`)).reason, /scripts\/queued-test\.sh/);
});

test("#633: bun test is a runner", { tags: ["integration"] }, async () => {
  await each(["bun test", "bun test tests/a", "timeout 60 bun test"], 3, true);
  await each(["bun install", "bun test --help", "test-queue run -- bun test"], 3, false);
});
