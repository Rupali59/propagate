/**
 * `readActiveLines` — the one C2 hygiene lib C1d.4 genuinely depends on.
 *
 * WHY IT CANNOT WAIT. `is_active_line` is a field `docs/REFERENCE.md:106-110`
 * requires, and it is NOT derivable from git: it says which branch a project
 * deploys from, which is a decision recorded in
 * `docs/conventions/CONTEXT-BUDGET.md` under `[active_lines]`.
 *
 * astro-platform's live snapshot flags 7 refs correctly. Regenerating without
 * this reader emits `null` for all 36 — a file that passes conformance and is
 * quietly worse than the one it replaced.
 *
 * `rule:conventions/WORKTREES.md` is explicit that the active line comes from
 * this config and NOT from probing, and records an incident where a probe named
 * a stale, long-abandoned branch as the active one.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readActiveLines } from "../../lib/refs/active-lines.mjs";
import { realWorkspace } from "../helpers/real-workspace.mjs";

async function workspaceWith(t, budgetBody) {
  const root = await mkdtemp(path.join(tmpdir(), "active-lines-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  if (budgetBody !== null) {
    await mkdir(path.join(root, "docs", "conventions"), { recursive: true });
    await writeFile(path.join(root, "docs", "conventions", "CONTEXT-BUDGET.md"), budgetBody);
  }
  return root;
}

const BUDGET = `# Context budget

Some prose first.

\`\`\`toml
[caps]
"CLAUDE.md" = 220

[active_lines]
workspace = "main"
astro-platform = "production"
"astro-platform-mb" = "main"
astro-compute = "main"

[canonical_paths]
foo = "bar"
\`\`\`
`;

test("reads [active_lines], tolerating quoted and bare keys alike", { tags: ["unit"] }, async (t) => {
  const root = await workspaceWith(t, BUDGET);
  const r = readActiveLines(root);
  assert.deepEqual(r.lines, {
    workspace: "main",
    "astro-platform": "production",
    "astro-platform-mb": "main",
    "astro-compute": "main",
  });
  assert.ok(r.source.endsWith("CONTEXT-BUDGET.md"));
  assert.equal(r.reason, undefined, "a successful read carries no reason");
});

test("stops at the next section — [canonical_paths] is not an active line", { tags: ["unit"] }, async (t) => {
  const root = await workspaceWith(t, BUDGET);
  const r = readActiveLines(root);
  assert.ok(!("foo" in r.lines), `bled into the next section: ${JSON.stringify(r.lines)}`);
});

test("NO CONFIG is an attributable absence, not an empty result", { tags: ["unit"] }, async (t) => {
  // Most workspaces have no CONTEXT-BUDGET.md. That is a normal state, and it
  // must be distinguishable from "the file exists and declares nothing" —
  // otherwise every ref silently gets is_active_line: null and nobody can say
  // whether that is correct (rule:discernment-checks §2).
  const root = await workspaceWith(t, null);
  const r = readActiveLines(root);
  assert.deepEqual(r.lines, {});
  assert.match(r.reason, /not found|no CONTEXT-BUDGET/i, `must say WHY: ${JSON.stringify(r)}`);
});

test("a config with no [active_lines] section is a DIFFERENT absence", { tags: ["unit"] }, async (t) => {
  const root = await workspaceWith(t, "# Budget\n\n```toml\n[caps]\nx = 1\n```\n");
  const r = readActiveLines(root);
  assert.deepEqual(r.lines, {});
  assert.match(r.reason, /active_lines/i, "the file was read; the section is what is missing");
});

test("a malformed config yields a reason, never a throw", { tags: ["unit"] }, async (t) => {
  // A throw here would take doctor and migrate-refs down with it.
  const root = await workspaceWith(t, "# Budget\n\nno fenced block at all\n");
  let r;
  assert.doesNotThrow(() => { r = readActiveLines(root); });
  assert.deepEqual(r.lines, {});
  assert.ok(r.reason, "and it must say what it could not find");
});

test("the REAL astro-platform config yields the 8 projects its snapshot flags", { tags: ["unit"] }, (t) => {
  // The live case this exists for. If this drifts, the regenerated snapshot
  // silently loses flags and nothing else notices.
  //
  // THE COUNT IS A TRIPWIRE, NOT AN INCIDENTAL. It is hardcoded on purpose, so
  // that onboarding a project to the workspace fails here and someone looks. It
  // has fired once and worked: `obsidian-vk-publish` joined on 2026-09-22
  // (`b809bae`) and this test was the only thing that said so. When it goes red
  // again, confirm the new key is genuinely declared in that workspace's
  // `[active_lines]` block, then bump the number and NAME the newcomer below —
  // do not derive the count, or the next silent arrival goes unnoticed.
  //
  // 9 keys = 8 projects + the `workspace` key, which is not a project. Fired again on
  // 2026-12-20 (#583): one project retired, two joined; `manuscript-mcp` is the 8th.
  const real = realWorkspace("astro-platform");
  if (real.skip) return t.skip(real.skip); // not this machine
  const r = readActiveLines(real.root);
  if (r.reason) return t.skip(`the real config could not be read: ${r.reason}`);
  assert.equal(Object.keys(r.lines).length, 9, `expected 9 declared active lines (8 projects + workspace), got ${JSON.stringify(r.lines)}`);
  assert.ok(real.names.some((n) => r.lines[n] === "production"), `none of the real spellings is declared "production": ${JSON.stringify(r.lines)}`);
  assert.equal(r.lines.workspace, "main");
  assert.equal(r.lines["obsidian-vk-publish"], "main", "the 7th project, onboarded 2026-09-22 — named so its removal is also caught");
  assert.equal(r.lines["manuscript-mcp"], "main", "the 8th project, onboarded 2026-12-20 (#583) — named so its removal is also caught");
});
