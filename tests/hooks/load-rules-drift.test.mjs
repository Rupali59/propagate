/**
 * The SessionStart hook detects rule restatements — and says nothing when
 * there are none.
 *
 * `rules check` existed and worked for weeks while sitting in NO gate: not
 * doctor, not CI, not the release gates. A drift detector computed only when
 * someone asks is indistinguishable from one that does not exist
 * (rule:enforcement-watches-itself #5). It now runs from the one thing that
 * already walks the rules directory every session.
 *
 * THE SILENCE TEST IS THE LOAD-BEARING ONE. This hook's output lands in every
 * session's context. A detector that speaks when there is nothing to say
 * becomes the thing everyone scrolls past — which is exactly how the
 * monitor's `info` line went unread for hours while the agent was dead. So
 * "fires on a real restatement" and "silent on a clean tree" are equally
 * required, and the second is the one that would rot first.
 */
// @size medium — starts processes (CLI or script); run when affected

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = fileURLToPath(new URL("../../hooks/load-rules.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../../cli.mjs", import.meta.url));

const RULE = `---
id: fixture-rule
scope: global
status: active
fingerprint: "the sky is plaid on tuesdays"
supersedes: []
---

**the sky is plaid on tuesdays.** This is a fixture rule; its fingerprint is a
phrase no real file would contain by accident.
`;

/**
 * A scoped HOME (so RULES_DIR resolves into the fixture) plus a scoped search
 * root (so the detector scans only the fixture's CLAUDE.md files).
 */
async function withFixture(fn) {
  const home = await mkdtemp(path.join(tmpdir(), "load-rules-home-"));
  const roots = await mkdtemp(path.join(tmpdir(), "load-rules-roots-"));
  await mkdir(path.join(home, ".claude", "rules"), { recursive: true });
  await writeFile(path.join(home, ".claude", "rules", "fixture-rule.md"), RULE);
  try {
    return await fn({ home, roots });
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    await rm(roots, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function fixtureEnv({ home, roots }) {
  return {
    ...hermeticEnv(),
    HOME: home,
    PROPAGATE_SEARCH_ROOTS: roots,
    PROPAGATE_STATE_DIR: path.join(home, ".propagate"),
  };
}

/**
 * The hook READS a census that `propagate rules check` writes (#283); it no longer scans. So a
 * fixture that expects a finding must compute the census first, as a user's CLI run would.
 * `cached: false` skips that, to test the no-cache path.
 */
function runHook({ home, roots }, { cached = true } = {}) {
  if (cached) spawnSync(process.execPath, [CLI, "rules", "check"], { encoding: "utf8", env: fixtureEnv({ home, roots }) });
  const r = spawnSync(process.execPath, [HOOK], {
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup" }),
    env: fixtureEnv({ home, roots }),
  });
  let ctx = "";
  try {
    ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  } catch {
    ctx = `((unparseable stdout: ${r.stdout.slice(0, 200)} stderr: ${r.stderr.slice(0, 200)}))`;
  }
  return { ...r, ctx };
}

test("SILENT when no CLAUDE.md restates a rule — the property that would rot first", { tags: ["integration"] }, async () => {
  await withFixture(async ({ home, roots }) => {
    await writeFile(path.join(roots, "CLAUDE.md"), "# A project\n\nNothing here restates anything.\n");
    const { ctx } = runHook({ home, roots });
    // Was `/Canonical rules/` — an assertion that the hook had emitted the rule
    // BODIES. It stopped doing that on 2026-08-29 (Claude Code loads
    // ~/.claude/rules/ natively; this hook was a second copy). The property that
    // replaced it is ATTRIBUTABILITY, not delivery: this hook cannot observe the
    // native memory load and must not assert one. What it must still do is say how
    // many rule files parsed and by what mechanism they arrive, so that "no bodies
    // visible, by design" cannot be mistaken for "the rules layer is broken".
    assert.match(ctx, /\b1 canonical rule file\(s\) parsed\b/, "must state how many rule files parsed");
    assert.match(ctx, /delivered natively/, "must name the delivery mechanism, not leave it implied");
    // And it must NOT go back to shipping bodies — this is the regression guard for
    // the 51,112-byte duplication, which was invisible for two weeks precisely
    // because nothing asserted its absence.
    assert.doesNotMatch(ctx, /^### rule:/m, `must not re-inject rule bodies:\n${ctx.slice(0, 300)}`);
    assert.doesNotMatch(ctx, /RESTATEMENT/, `must not speak when clean:\n${ctx.slice(-400)}`);
    assert.doesNotMatch(ctx, /did not run|could not run/, `the check must have actually run:\n${ctx.slice(-400)}`);
  });
});

test("the summary splits always-loaded from path-scoped, and counts an id-less scoped companion", { tags: ["integration"] }, async () => {
  await withFixture(async ({ home, roots }) => {
    await writeFile(path.join(roots, "CLAUDE.md"), "# A project\n");
    const rules = path.join(home, ".claude", "rules");
    // id + paths: -> scoped. (scope: next-projects would be dropped by the legacy cwd filter; the
    // summary must still count it, because native loading ignores `scope:`.)
    await writeFile(path.join(rules, "scoped.md"), `---\nid: scoped-rule\nscope: next-projects\nstatus: active\nfingerprint: "zzz scoped zzz"\npaths:\n  - "**/package.json"\n---\n\nbody\n`);
    // no id, paths: -> a scoped companion
    await writeFile(path.join(rules, "scoped.evidence.md"), `---\npaths:\n  - "**/*.test.*"\n---\n\nbody\n`);
    const { ctx } = runHook({ home, roots });
    assert.match(ctx, /3 canonical rule file\(s\) parsed/, ctx.slice(0, 300));
    assert.match(ctx, /\(1 always-loaded \+ 2 path-scoped\)/, ctx.slice(0, 300));
  });
});

test("FIRES on a real restatement, and names the file", { tags: ["integration"] }, async () => {
  await withFixture(async ({ home, roots }) => {
    await writeFile(
      path.join(roots, "CLAUDE.md"),
      "# A project\n\nRemember: the sky is plaid on tuesdays, always.\n",
    );
    const { ctx } = runHook({ home, roots });
    assert.match(ctx, /RESTATEMENT/, `must fire on a copied rule:\n${ctx.slice(-600)}`);
    // Must match the FINDING line, not the rules listing. `/fixture-rule/`
    // alone passes vacuously: this hook prints every rule body, so the id
    // appears whether or not a restatement was detected. That weak assertion
    // let a wrong field name (f.id, when the detector emits f.rule) survive
    // here and be caught only by the doctor test, which prints no bodies.
    assert.match(ctx, /restates rule:fixture-rule/, "must name WHICH rule, on the finding line");
    assert.match(ctx, /CLAUDE\.md/, "must name the offending file");
    // Attribution of scope, not just of the finding: "2 restatements" without
    // "across N files scanned" cannot be checked against later.
    assert.match(ctx, /file\(s\) scanned/);
  });
});

test("a DECLARED deviation is not a restatement", { tags: ["integration"] }, async () => {
  await withFixture(async ({ home, roots }) => {
    await writeFile(
      path.join(roots, "CLAUDE.md"),
      "# A project\n\n**`overrides: fixture-rule`** — this project genuinely differs, and says so.\n" +
        "the sky is plaid on tuesdays here for a stated reason.\n",
    );
    const { ctx } = runHook({ home, roots });
    assert.doesNotMatch(
      ctx,
      /RESTATEMENT/,
      `a declared deviation is the supported escape hatch, not drift:\n${ctx.slice(-600)}`,
    );
  });
});

test("a check that CANNOT run says so — it must never read as no-drift", { tags: ["integration"] }, async () => {
  await withFixture(async ({ home }) => {
    // A search root that does not EXIST -> `roots-missing`: the scan was
    // incomplete, which warns. Distinct from a root that exists and holds no
    // CLAUDE.md -> `no-files-scanned`, which is silent (next test). Collapsing
    // those two is what broke two doctor fixtures on this check's first run.
    const { ctx } = runHook({ home, roots: path.join(tmpdir(), "load-rules-absent-root-xyz") });
    assert.match(ctx, /could not run|did not run/, `absence must be attributable:\n${ctx.slice(-400)}`);
    assert.match(
      ctx,
      /scan was INCOMPLETE/i,
      "must say the scan was incomplete — 'roots-missing' is a DIFFERENT fact from having nothing to scan",
    );
  });
});

test("SILENT when a root exists but holds no CLAUDE.md — nothing to check is not a failure", { tags: ["integration"] }, async () => {
  // Every scoped test fixture and every fresh install looks like this. A
  // SessionStart warning here would train the reader to ignore the one that
  // matters, which is the failure mode this hook's silence exists to avoid.
  await withFixture(async ({ home, roots }) => {
    const { ctx } = runHook({ home, roots }); // roots exists, contains nothing
    assert.doesNotMatch(ctx, /RULES CHECK could not run/, `an empty root must be silent:\n${ctx.slice(-400)}`);
    assert.doesNotMatch(ctx, /RESTATEMENT/, "and must not claim findings either");
  });
});

test("NO cached census: one attributable line, never silence and never a scan (#283)", { tags: ["integration"] }, async () => {
  await withFixture(async ({ home, roots }) => {
    // A restating file exists, but with no census the hook must not go find it.
    await writeFile(path.join(roots, "CLAUDE.md"), "# P\n\nthe sky is plaid on tuesdays.\n");
    const { ctx } = runHook({ home, roots }, { cached: false });
    assert.match(ctx, /RULES CHECK not computed: no cached census/, ctx.slice(-400));
    assert.match(ctx, /propagate rules check/, "must name the command that writes it");
    assert.doesNotMatch(ctx, /RESTATEMENT/, "the hook must not scan at session start");
  });
});

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
function timeRun(cmd, args, opts) {
  const t = process.hrtime.bigint();
  spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return Number(process.hrtime.bigint() - t) / 1e6;
}

test("hook latency: median over 10 real runs adds under 300 ms over bare node startup (#283)", { tags: ["integration"] }, async () => {
  await withFixture(async ({ home, roots }) => {
    await writeFile(path.join(roots, "CLAUDE.md"), "# P\n\nthe sky is plaid on tuesdays.\n");
    // A tree big enough that an inline scan is visible: 80 nested CLAUDE.md of ~40 KB each.
    const filler = "Some ordinary project prose that restates nothing at all.\n".repeat(700);
    for (let i = 0; i < 80; i++) {
      const d = path.join(roots, `p${i}`, "sub");
      await mkdir(d, { recursive: true });
      await writeFile(path.join(d, "CLAUDE.md"), filler);
    }
    const env = fixtureEnv({ home, roots });
    spawnSync(process.execPath, [CLI, "rules", "check"], { encoding: "utf8", env });
    const input = JSON.stringify({ hook_event_name: "SessionStart", source: "startup" });
    const hook = [], bare = [];
    for (let i = 0; i < 10; i++) {
      hook.push(timeRun(process.execPath, [HOOK], { env, input }));
      bare.push(timeRun(process.execPath, ["-e", ""], { env }));
    }
    // Why relative: interpreter startup alone is machine-dependent (1.1 s on a loaded laptop), and
    // not the hook's to fix. What this guards is the hook's own work. The pre-fix hook added 24-27 s
    // (restatement scan at every session start), so 300 ms is generous for CI noise and still ~80x
    // under the regression.
    const added = median(hook) - median(bare);
    assert.ok(added < 300, `hook adds ${added.toFixed(0)} ms over bare node (hook median ${median(hook).toFixed(0)}, bare ${median(bare).toFixed(0)})`);
  });
});

test("a check that DID NOT RUN records that, never a count (#283)", { tags: ["integration"] }, async () => {
  const home = await mkdtemp(path.join(tmpdir(), "load-rules-home-"));
  const roots = await mkdtemp(path.join(tmpdir(), "load-rules-roots-"));
  try {
    // A rule with an id but no fingerprint is inert: the hook counts the file, the scanner has no rules.
    await mkdir(path.join(home, ".claude", "rules"), { recursive: true });
    await writeFile(path.join(home, ".claude", "rules", "inert.md"), "---\nid: inert\nscope: global\nstatus: active\n---\n\nbody\n");
    await writeFile(path.join(roots, "CLAUDE.md"), "# P\n");
    const { ctx } = runHook({ home, roots });
    assert.match(ctx, /RULES CHECK did not run at \d{4}-\d\d-\d\dT/, ctx.slice(-400));
    assert.doesNotMatch(ctx, /rules census from/, "a run that did not happen must not carry a census age");
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(roots, { recursive: true, force: true });
  }
});

test("a census that scanned nothing renders as a blind scan, never clean (#283)", { tags: ["integration"] }, async () => {
  const { renderCensus } = await import("../../lib/rules/census-cache.mjs");
  const rec = { status: "ran", at: new Date().toISOString(), census: { diagnostic: "no-files-scanned", missing: [], filesScanned: 0, failing: [], acceptedCount: 0, stale: [] } };
  const out = renderCensus(rec);
  assert.match(out, /RULES CHECK scanned nothing/);
  assert.match(out, /blind scan/);
});

test("census age is always shown, and past 24 h it says it may be stale (injected clock)", { tags: ["integration"] }, async () => {
  const { renderCensus } = await import("../../lib/rules/census-cache.mjs");
  const at = "2026-11-15T00:00:00.000Z";
  const rec = { status: "ran", at, census: { diagnostic: "ok", missing: [], filesScanned: 5, failing: [], acceptedCount: 0, stale: [] } };
  const t = (h) => new Date(Date.parse(at) + h * 3600e3);
  assert.match(renderCensus(rec, t(3)), /rules census from 3h ago\._/);
  assert.doesNotMatch(renderCensus(rec, t(3)), /stale/);
  assert.match(renderCensus(rec, t(30)), /from 30h ago — may be stale: run propagate rules check/);
});

test("no accepted-findings registry: the hook says the registry, not 'scanned nothing' (#283)", { tags: ["integration"] }, async () => {
  await withFixture(async ({ home, roots }) => {
    // The CLI also scans the global CLAUDE.md (the hook does not), so with one present the CLI's scan
    // succeeds and reaches the registry check, which is the live case. Root empty, no registry set.
    await writeFile(path.join(home, ".claude", "CLAUDE.md"), "# global\n");
    // Empty root, empty state dir, no registry configured: `rules check` itself reports "did not run".
    const { ctx } = runHook({ home, roots });
    assert.match(ctx, /RULES CHECK did not run at .*accepted-findings registry is unavailable/, ctx.slice(-500));
    assert.doesNotMatch(ctx, /scanned nothing/);
  });
});
