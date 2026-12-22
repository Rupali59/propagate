/**
 * The panel plugin's manifests and its constraints as files (propagate#571): one version drives both plugins, the
 * pure modules import nothing from Node, and the panel never submits or writes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PANEL, REPO } from "./panel-helpers.mjs";

const json = (p) => JSON.parse(fs.readFileSync(path.join(REPO, p), "utf8"));
const read = (p) => fs.readFileSync(path.join(PANEL, p), "utf8");

test("one version: VERSION, both plugin.json files and both marketplace entries agree", { tags: ["config"] }, () => {
  const version = fs.readFileSync(path.join(REPO, "VERSION"), "utf8").trim();
  const market = json(".claude-plugin/marketplace.json").plugins;
  const panel = market.find((p) => p.name === "propagate-panel");
  assert.ok(panel, "the marketplace lists propagate-panel");
  assert.equal(panel.source, "./propagate-panel");
  assert.equal(panel.version, version);
  assert.equal(json("propagate-panel/.claude-plugin/plugin.json").version, version);
  assert.equal(json("propagate-panel/.claude-plugin/plugin.json").name, "propagate-panel");
  assert.equal(market.find((p) => p.name === "propagate").version, version);
  assert.equal(json(".claude-plugin/plugin.json").version, version);
});

test("the panel registers only a hooks module, and no command hooks", { tags: ["config"] }, () => {
  const hooks = json("propagate-panel/hooks/hooks.json");
  assert.deepEqual(Object.keys(hooks), ["modules"]);
  assert.deepEqual(hooks.modules, ["./register.tsx"]);
  assert.ok(fs.existsSync(path.join(PANEL, "hooks/register.tsx")));
});

const NODE_IMPORT = /(^|\n)\s*import\s[^;\n]*from\s+["'](node:|fs|path|os|child_process|url)|\bimport\s*\(|\brequire\s*\(|(^|[^$\w.])process\./;
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
test("the pure modules have no Node imports and no import()", { tags: ["config"] }, () => {
  const pure = ["glance-view.mjs", "surface-view.mjs", "panel-core.mjs"];
  assert.ok(pure.length >= 3, "the scan has gone blind");
  for (const f of pure) assert.doesNotMatch(code(read(f)), NODE_IMPORT, f);
  assert.doesNotMatch(read("hooks/register.tsx"), /\bimport\s*\(|\brequire\(/);
  // The detector itself fires on what it is meant to catch.
  for (const bad of ['import fs from "node:fs"', 'const m = await import("x")', "require('x')", "process.env.X"]) assert.match(bad, NODE_IMPORT);
});

test("the panel writes nothing and never submits: no fs write, no prompt submit, fill is append mode only", { tags: ["config"] }, () => {
  const src = read("hooks/register.tsx");
  const fills = [...src.matchAll(/\$\.prompt\.fill\(([^)]*)\)/g)].map((m) => m[1]);
  assert.ok(fills.length >= 1, "the scan has gone blind");
  for (const m of fills) assert.match(m, /mode:\s*'append'/);
  for (const forbidden of [/\$\.fs\.write/, /\$\.prompt\.submit/, /\$\.session\.send/]) assert.doesNotMatch(src, forbidden);
  // No automatic opening (M6): $.ui.open appears once, inside the /propagate-now handler.
  assert.equal([...src.matchAll(/\$\.ui\.open\(/g)].length, 1);
  assert.ok(src.indexOf("$.ui.open(") > src.indexOf("on('command.run'"), "open is reached only from /propagate-now");
});
