/**
 * gotcha-guard — behaviour tests.
 *
 * Run: `npm test`, or `node --test hooks/gotcha-guard.test.mjs` for this file alone.
 * NOT `node --test hooks/` — Node 25 resolves a bare directory as a module and dies
 * with MODULE_NOT_FOUND before running anything. And until 2026-08-22 these tests were
 * outside `npm test`'s glob entirely, so all nine passed locally and ran nowhere.
 *
 * WHY THIS FILE EXISTS. The guard shipped 2026-08-17 with a `--selftest` that
 * checked *index integrity* — every trigger compiles, every trigger matches its
 * own `**Fires on:**` literal — and nothing that checked what the operator
 * actually receives. So a `.slice(0, 6)` on the body went out truncating entries
 * mid-sentence and **dropping the `**Instead:**` remedy line entirely**: the
 * guard spent the interruption and withheld the payoff. The fix for that then
 * introduced a second bug, reordering multi-line remedies above their own
 * heading. Neither was caught by the selftest, because the selftest never looked
 * at the rendered output.
 *
 * `rule:safety-flag-needs-a-test`: a claim about behaviour ships with a test
 * that constructs the input making it fail. These go through stdin/stdout — the
 * real interface — rather than importing internals, so they test delivery and
 * not just parsing.
 */
// @size medium — starts processes (CLI or script); run when affected

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hermeticEnv } from "../tests/helpers/hermetic-env.mjs";

const GUARD = fileURLToPath(new URL("./gotcha-guard.mjs", import.meta.url));

/** Run the guard against a fixture index, isolated from the real one. */
function fire(command, { globalIndex, ceiling, tool = "Bash" }) {
  const input = tool === "Bash"
    ? { tool_name: "Bash", tool_input: { command } }
    : { tool_name: tool, tool_input: { file_path: command } };
  const r = spawnSync(process.execPath, [GUARD], {
    input: JSON.stringify(input),
    encoding: "utf8",
    cwd: ceiling,
    env: {
      ...hermeticEnv(),
      GOTCHA_GUARD_GLOBAL: globalIndex,
      GOTCHA_GUARD_CEILING: ceiling,
      GOTCHA_GUARD_LOG: path.join(ceiling, "log"),
    },
  });
  let payload = null;
  if (r.stdout.trim()) { try { payload = JSON.parse(r.stdout); } catch { /* leave null */ } }
  return { status: r.status, text: payload?.systemMessage ?? "", payload };
}

async function fixture(body) {
  const dir = await mkdtemp(path.join(tmpdir(), "gg-test-"));
  const globalIndex = path.join(dir, "index.md");
  await writeFile(globalIndex, body);
  return { dir, globalIndex, ceiling: dir };
}

const ENTRY_WITH_LONG_REMEDY = `# fixture

### F1 · a hazard with a long body and a two-line remedy
**Trigger:** \`dangercmd\`
**Fires on:** \`dangercmd --now\`
line one of the explanation
line two of the explanation
line three of the explanation
line four of the explanation
line five of the explanation
line six of the explanation
line seven of the explanation
line eight of the explanation
line nine of the explanation
**Instead:** do the safe thing, which takes two lines to describe
and this is the second line of that remedy.
`;

// ---------------------------------------------------------------------------
// The bug that shipped
// ---------------------------------------------------------------------------

test("the remedy survives truncation of a long body", async (t) => {
  const f = await fixture(ENTRY_WITH_LONG_REMEDY);
  t.after(() => rm(f.dir, { recursive: true, force: true }));

  const { text } = fire("dangercmd --now", f);

  // FAILING INPUT: restore `.slice(0, 6)` over the whole body. The nine
  // explanation lines fill the budget and **Instead:** never appears — which is
  // exactly what shipped.
  assert.match(text, /\*\*Instead:\*\* do the safe thing/, "the remedy must be delivered");
  assert.match(text, /second line of that remedy/, "including its continuation lines");
});

/**
 * SHORT body, multi-line remedy — the shape of the real G-G entry, and the only
 * shape that exercises ORDERING.
 *
 * With a long body the filter-based bug shows up as a *dropped* continuation
 * (the budget eats it) and the ordering assertion fails for the wrong reason.
 * Nine explanation lines hid the defect this test is named after; three do not.
 */
const ENTRY_SHORT_BODY_LONG_REMEDY = `# fixture

### F5 · short body, two-line remedy
**Trigger:** \`reordercmd\`
**Fires on:** \`reordercmd\`
**Signal:** something visible.
**Cost:** one afternoon.
**Instead:** do the safe thing, and when a sweep says something implausible
about a repo you know is fine, suspect the path base.
`;

test("a multi-line remedy is not reordered above its own heading", async (t) => {
  const f = await fixture(ENTRY_SHORT_BODY_LONG_REMEDY);
  t.after(() => rm(f.dir, { recursive: true, force: true }));

  const { text } = fire("reordercmd", f);
  const headingAt = text.indexOf("**Instead:**");
  const continuationAt = text.indexOf("suspect the path base");

  // FAILING INPUT: classify remedy lines with `.filter(isRemedy)` instead of
  // slicing from the first marker. The continuation is not itself a marker, so
  // it lands in `rest` and prints ABOVE the heading — nonsense, and it is what
  // the first fix did.
  assert.ok(headingAt !== -1 && continuationAt !== -1, "both parts present");
  assert.ok(headingAt < continuationAt, "the remedy heading must precede its continuation");
});

const ENTRY_LONG_NO_REMEDY = `# fixture

### F6 · long body, no remedy
**Trigger:** \`noremedycmd\`
**Fires on:** \`noremedycmd --now\`
line one of the explanation
line two of the explanation
line three of the explanation
line four of the explanation
line five of the explanation
line six of the explanation
line seven of the explanation
line eight of the explanation
line nine of the explanation
line ten of the explanation
`;

test("truncation is announced, never silent (full form, an entry with no remedy)", async (t) => {
  const f = await fixture(ENTRY_LONG_NO_REMEDY);
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const { text } = fire("noremedycmd --now", f);
  assert.match(text, /more line\(s\)/, "a dropped line must say it was dropped (G2)");
});

test("a short entry with no remedy is delivered whole, with no truncation notice", async (t) => {
  const f = await fixture(
    "### F2 · short\n**Trigger:** `shortcmd`\n**Fires on:** `shortcmd`\nonly one line.\n**Cost:** one afternoon.\n",
  );
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const { text } = fire("shortcmd", f);
  assert.match(text, /only one line/);
  assert.match(text, /\*\*Cost:\*\* one afternoon/);
  assert.doesNotMatch(text, /more line\(s\)/, "nothing was dropped, so say nothing");
});

// ---------------------------------------------------------------------------
// Delivery contract
// ---------------------------------------------------------------------------

test("output goes to stdout as PreToolUse additionalContext, not stderr", async (t) => {
  const f = await fixture(ENTRY_WITH_LONG_REMEDY);
  t.after(() => rm(f.dir, { recursive: true, force: true }));

  // Measured 2026-08-17: stderr on exit 0 reaches nobody. The hook fired,
  // matched, logged `hits=1`, and the model saw nothing.
  const { payload, status } = fire("dangercmd --now", f);
  assert.equal(status, 0, "informs, never blocks");
  assert.ok(payload, "stdout must be JSON");
  assert.equal(payload.hookSpecificOutput?.hookEventName, "PreToolUse");
  assert.ok(payload.hookSpecificOutput?.additionalContext, "the model-facing channel");
  assert.ok(payload.systemMessage, "and the human-facing one");
  assert.equal(
    payload.hookSpecificOutput.additionalContext,
    payload.systemMessage,
    "both parties get the same text — a hazard delivered to one only is half-delivered",
  );
});

test("no match produces no output and exit 0", async (t) => {
  const f = await fixture(ENTRY_WITH_LONG_REMEDY);
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const r = fire("ls -la", f);
  assert.equal(r.status, 0);
  assert.equal(r.text, "", "silence is correct for the overwhelming majority of calls");
});

test("a malformed payload never blocks the tool call", async () => {
  const r = spawnSync(process.execPath, [GUARD], { env: hermeticEnv(), input: "not json", encoding: "utf8" });
  assert.equal(r.status, 0, "fail open — this guard must never be why a command did not run");
});

test("Edit and Write match on file_path, not command", async (t) => {
  const f = await fixture("### F3 · path hazard\n**Trigger:** `atom\\.js`\n**Fires on:** `src/lib/atom.js`\nhazard.\n**Do:** care.\n");
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  assert.match(fire("src/lib/atom.js", { ...f, tool: "Edit" }).text, /path hazard/);
  assert.equal(fire("src/lib/other.js", { ...f, tool: "Write" }).text, "", "non-matching path is silent");
});

test("an unknown tool is ignored rather than matched against an empty subject", async (t) => {
  const f = await fixture("### F4 · matches empty\n**Trigger:** `.*`\n**Fires on:** `anything`\nbody.\n**Do:** x.\n");
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [GUARD], {
    input: JSON.stringify({ tool_name: "WebFetch", tool_input: { url: "https://x" } }),
    encoding: "utf8",
    env: { ...hermeticEnv(), GOTCHA_GUARD_GLOBAL: f.globalIndex, GOTCHA_GUARD_CEILING: f.ceiling, GOTCHA_GUARD_LOG: path.join(f.dir, "log") },
  });
  assert.equal(r.stdout.trim(), "", "a `.*` trigger must not fire on a tool with no subject");
});

// ---------------------------------------------------------------------------
// module hygiene — importing the hook must not RUN the hook
// ---------------------------------------------------------------------------

test("importing the guard does not execute it", async () => {
  // The guard runs `main()` at module scope, which reads stdin and calls
  // process.exit. An `isDirectRun` check gates that, so the reconcile path can
  // import the module for its exports.
  //
  // Without the gate the failure is not an error, it is a HANG: an importer has
  // no hook payload to send, so `readFileSync(0)` blocks forever and takes the
  // importing process (doctor) with it. A hang reads as "slow", gets retried,
  // and is diagnosed last — so it is asserted with a hard timeout rather than
  // trusted to fail fast.
  const r = spawnSync(
    process.execPath,
    ["-e", `import(${JSON.stringify(GUARD)}).then(() => { console.log("IMPORTED"); });`],
    { env: hermeticEnv(), encoding: "utf8", timeout: 10_000, input: "" },
  );
  assert.equal(r.signal, null, "importing the guard timed out — the entrypoint gate is not holding");
  assert.equal(r.status, 0, `import exited ${r.status}: ${r.stderr}`);
  assert.match(r.stdout, /IMPORTED/, "the import must resolve, not exit early");
});

// ---------------------------------------------------------------------------
// The entrypoint guard must survive a symlinked invocation
// ---------------------------------------------------------------------------

test("invoked through a SYMLINK the guard still runs — it must not decide it was imported", async (t) => {
  // The defect this pins, found by review 2026-08-23 and reproduced before fixing:
  // Node's ESM loader realpaths `import.meta.url` but leaves `process.argv[1]` as
  // typed, so `path.resolve(argv[1]) === fileURLToPath(import.meta.url)` was FALSE
  // through a symlink. The guard concluded "imported", ran nothing, and exited 0.
  //
  // That is the served path, not a hypothetical: `skills-marketplace/propagate` is a
  // symlink to `../propagate`, and hooks.json invokes
  // `${CLAUDE_PLUGIN_ROOT}/hooks/gotcha-guard.mjs`. Both the guard and its own
  // --selftest liveness probe were dead there, reporting success.
  //
  // Asserts OUTPUT, not exit code: the broken version also exited 0. Exit code was
  // exactly what made it invisible (rule:discernment-checks §1).
  const { mkdtemp, symlink, rm } = await import("node:fs/promises");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const { fileURLToPath } = await import("node:url");

  const real = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
  const dir = await mkdtemp(path.join(tmpdir(), "guard-symlink-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Symlink the whole hooks dir, mirroring how the marketplace links the plugin root.
  const link = path.join(dir, "hooks-link");
  await symlink(real, link);

  const viaLink = execFileSync(process.execPath, [path.join(link, "gotcha-guard.mjs"), "--selftest"], {
    encoding: "utf8",
    env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: dir },
  });
  assert.match(
    viaLink,
    /entries|guard can fire|source/i,
    "a symlinked invocation produced NO output — the entrypoint guard treated it as an import",
  );
});


// ---------------------------------------------------------------------------
// A public repo keeps POINTER STUBS where its state used to be (propagate #12)
// ---------------------------------------------------------------------------

const STUB_TEXT = "# GOTCHAS.md — moved\n\nThis is a **pointer stub**, not the content. It lives in the private hub.\n";
const LIVE_TEXT = "# live\n\n### L1 · a hazard\n**Trigger:** `dangercmd`\n**Fires on:** `dangercmd --now`\nbody\n";

/** `<ws>/propagate/propagation/state/workspace/GOTCHAS.md` (stub) + optional `<ws>/propagation/state/propagate/GOTCHAS.md`. */
async function stubTree({ withHub }) {
  const { mkdir } = await import("node:fs/promises");
  const ws = await mkdtemp(path.join(tmpdir(), "gg-stub-"));
  const repo = path.join(ws, "propagate");
  await mkdir(path.join(repo, "propagation", "state", "workspace"), { recursive: true });
  await writeFile(path.join(repo, "propagation", "state", "workspace", "GOTCHAS.md"), STUB_TEXT);
  if (withHub) {
    await mkdir(path.join(ws, "propagation", "state", "propagate"), { recursive: true });
    await writeFile(path.join(ws, "propagation", "state", "propagate", "GOTCHAS.md"), LIVE_TEXT);
  }
  return { ws, repo };
}

function selftestIn(cwd, ceiling) {
  return spawnSync(process.execPath, [GUARD, "--selftest"], {
    encoding: "utf8",
    cwd,
    env: {
      ...hermeticEnv(),
      GOTCHA_GUARD_GLOBAL: path.join(ceiling, "no-such-global-index.md"),
      GOTCHA_GUARD_CEILING: ceiling,
      GOTCHA_GUARD_LOG: path.join(ceiling, "log"),
    },
  });
}

test("a stub-only tree SKIPS the selftest with a stated reason — it must not claim the guard can fire", async (t) => {
  const { ws, repo } = await stubTree({ withHub: false });
  t.after(() => rm(ws, { recursive: true, force: true }));
  const r = selftestIn(repo, ws);
  assert.equal(r.status, 0, `a stub-only tree is a legitimate state, not a failure: ${r.stderr}`);
  assert.match(r.stdout, /skipped/, "must say it skipped");
  assert.match(r.stdout, /NOT a pass/, "must say the skip is not a pass");
  assert.doesNotMatch(r.stdout, /the guard can fire/, "claiming it can fire from stubs alone is the silent pass this prevents");
});

test("the hub copy is listed BEFORE the nearer pointer stub, and the probe runs on it", async (t) => {
  const { ws, repo } = await stubTree({ withHub: true });
  t.after(() => rm(ws, { recursive: true, force: true }));
  const r = selftestIn(repo, ws);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const hub = r.stdout.indexOf(path.join("propagation", "state", "propagate", "GOTCHAS.md"));
  const stub = r.stdout.indexOf(path.join("propagate", "propagation", "state", "workspace", "GOTCHAS.md"));
  assert.ok(hub > -1 && stub > -1, `both sources must be listed:\n${r.stdout}`);
  assert.ok(hub < stub, "the live hub file must outrank the inert stub (render() truncates by position)");
  assert.match(r.stdout, /the guard can fire/);
});

test("a trigger in the hub copy FIRES for a cwd inside the repo", async (t) => {
  const { ws, repo } = await stubTree({ withHub: true });
  t.after(() => rm(ws, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [GUARD], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "dangercmd --now" } }),
    encoding: "utf8",
    cwd: repo,
    env: {
      ...hermeticEnv(),
      GOTCHA_GUARD_GLOBAL: path.join(ws, "none.md"),
      GOTCHA_GUARD_CEILING: ws,
      GOTCHA_GUARD_LOG: path.join(ws, "log"),
    },
  });
  assert.match(r.stdout, /L1/, `the hazard in propagation/state/propagate/GOTCHAS.md was not delivered: ${r.stdout}`);
});


// ---------------------------------------------------------------------------
// Compact form (propagate #225): every hit still reminds, but the body stops repeating
// ---------------------------------------------------------------------------

test("a hit on an entry WITH a remedy is compact: title, remedy and pointer, not the body", async (t) => {
  const f = await fixture(ENTRY_WITH_LONG_REMEDY);
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const { text } = fire("dangercmd --now", f);

  // FAILING INPUT: render the full body unconditionally. The nine explanation lines come back,
  // the text passes 400 chars, and the pointer is replaced by the source path.
  assert.ok(text.length < 400, `compact hit must be under 400 chars, got ${text.length}:\n${text}`);
  assert.match(text, /^gotcha · F1 · a hazard with a long body/, "the title");
  assert.match(text, /\*\*Instead:\*\* do the safe thing, which takes two lines to describe/, "the remedy");
  assert.match(text, /and this is the second line of that remedy\./, "the remedy's continuation line");
  assert.match(text, /full entry: .*index\.md#F1/, "the pointer to the full entry");
  assert.doesNotMatch(text, /line one of the explanation/, "the body must not repeat on every hit");
  assert.doesNotMatch(text, /more line\(s\)/, "nothing was truncated, so there is no truncation notice");
});

test("an entry with NO remedy keeps the full form, source line included", async (t) => {
  const f = await fixture(ENTRY_LONG_NO_REMEDY);
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const { text } = fire("noremedycmd --now", f);

  // FAILING INPUT: drop the remedy-less fallback so every entry renders compact. With no remedy
  // there is nothing to show but a title and a pointer, and the hazard body is withheld entirely.
  assert.match(text, /line one of the explanation/, "the body is all there is to deliver");
  assert.match(text, /line eight of the explanation/);
  assert.doesNotMatch(text, /full entry:/, "the compact pointer belongs to the compact form");
  assert.match(text, /— .*index\.md/, "the full form ends in its source path");
});

test("a remedy over the cap is cut on a whole line and ends in an ellipsis", async (t) => {
  const long = (n) => `remedy line ${n} ` + "x".repeat(100);
  const f = await fixture(
    `### F7 · very long remedy\n**Trigger:** \`longremedy\`\n**Fires on:** \`longremedy\`\nhazard.\n` +
      `**Instead:** ${long(1)}\n${long(2)}\n${long(3)}\n${long(4)}\n`,
  );
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const { text } = fire("longremedy", f);
  assert.match(text, /remedy line 1 /, "the first lines survive");
  assert.doesNotMatch(text, /remedy line 4 /, "a line past the cap is dropped whole, not split");
  assert.match(text, /x…\n/, "the cut is announced with an ellipsis directly after a complete line");
  assert.ok(text.length < 600, `compact hit stays small, got ${text.length}`);
});

test("compact form: both channels carry the same text", async (t) => {
  const f = await fixture(ENTRY_WITH_LONG_REMEDY);
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const { payload } = fire("dangercmd --now", f);
  assert.match(payload.hookSpecificOutput.additionalContext, /full entry:/);
  assert.equal(payload.hookSpecificOutput.additionalContext, payload.systemMessage);
});

// ---------------------------------------------------------------------------
// Triage (propagate #216): a superseded or retired entry delivers nothing
// ---------------------------------------------------------------------------

const withStatus = (id, status) =>
  `### ${id} · a hazard marked ${id}\n**Trigger:** \`statuscmd\`\n**Fires on:** \`statuscmd\`\n` +
  (status === null ? "" : `**Status:** ${status}\n`) +
  `the hazard.\n**Instead:** do the other thing.\n`;

test("an entry whose Status is retired or superseded delivers NOTHING, even though its trigger matches", async (t) => {
  // FAILING INPUT: make the guard ignore Status. Both entries then match `statuscmd` and the text is non-empty.
  const f = await fixture(
    withStatus("S1", "retired 2026-11-09 — superseded by S9: no longer true") + "\n" + withStatus("S2", "superseded by S9"),
  );
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const r = fire("statuscmd", f);
  assert.equal(r.status, 0);
  assert.equal(r.text, "", `a retired/superseded entry must deliver nothing, got:\n${r.text}`);
  assert.equal(r.payload, null, "no output at all, not an empty message");
});

test("resolved, live, absent and unknown Status still deliver", async (t) => {
  // Two fixtures: the guard shows at most 3 entries at once, so four would hide the fourth.
  for (const ids of [["R1", "L1"], ["A1", "U1"]]) {
    const bodies = { R1: withStatus("R1", "resolved — fixed in abc123"), L1: withStatus("L1", "live"), A1: withStatus("A1", null), U1: withStatus("U1", "bogus") };
    const f = await fixture(ids.map((i) => bodies[i]).join("\n"));
    t.after(() => rm(f.dir, { recursive: true, force: true }));
    const { text } = fire("statuscmd", f);
    for (const id of ids) assert.match(text, new RegExp(`gotcha · ${id} `), `${id} must still deliver`);
  }
});

test("a retired entry does not use up a MAX_SHOWN slot: the live ones behind it are shown", async (t) => {
  const f = await fixture(
    [withStatus("T1", "retired 2026-11-09 — gone"), withStatus("T2", "retired 2026-11-09 — gone"), withStatus("T3", "retired 2026-11-09 — gone"), withStatus("T4", "live")].join("\n"),
  );
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const { text } = fire("statuscmd", f);
  assert.match(text, /gotcha · T4 /);
  assert.doesNotMatch(text, /gotcha · T[123] /);
  assert.doesNotMatch(text, /more matched/);
});

test("triage: both channels carry the same text", async (t) => {
  const f = await fixture(withStatus("B1", "retired 2026-11-09 — gone") + "\n" + withStatus("B2", "resolved — done"));
  t.after(() => rm(f.dir, { recursive: true, force: true }));
  const { payload } = fire("statuscmd", f);
  assert.match(payload.systemMessage, /gotcha · B2 /);
  assert.equal(payload.hookSpecificOutput.additionalContext, payload.systemMessage);
});
