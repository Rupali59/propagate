/**
 * #581: every script that hooks/hooks.json registers must ship in the npm package, so an
 * install from the registry does not carry a registered hook whose file is missing.
 *
 * The list of scripts is DERIVED from hooks.json (each `command` string, with
 * ${CLAUDE_PLUGIN_ROOT} stripped), never curated. A floor fails the test when the scan
 * finds too few scripts: that is a blind scan, not a clean result (rule:derive-dont-curate).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FLOOR = 15;
const ROOT_TOKEN = "${CLAUDE_PLUGIN_ROOT}/";

/** Every script path a hooks.json `command` string registers, relative to the plugin root. */
function registeredScripts(root = REPO) {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "hooks/hooks.json"), "utf8"));
  const out = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (key === "command" && typeof value === "string") {
          const at = value.indexOf(ROOT_TOKEN);
          if (at === -1) continue;
          const rest = value.slice(at + ROOT_TOKEN.length);
          const rel = rest.split(/[\s"']/)[0];
          if (rel) out.add(rel);
        } else {
          visit(value);
        }
      }
    }
  };
  visit(cfg.hooks);
  return [...out].sort();
}

/** True when one `files` entry ships the given relative path: exact, a directory prefix, or a glob. */
function entryCovers(entry, rel) {
  if (entry === rel) return true;
  if (entry.endsWith("/")) return rel.startsWith(entry);
  if (entry.includes("*")) {
    const re = new RegExp(
      "^" + entry.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$",
    );
    return re.test(rel);
  }
  return false;
}

function packageFiles(root = REPO) {
  return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).files ?? [];
}

test("hooks.json registers a derived set of scripts, above the blind-scan floor", { tags: ["config"] }, () => {
  const scripts = registeredScripts();
  assert.ok(
    scripts.length >= FLOOR,
    `only ${scripts.length} registered scripts found, floor ${FLOOR}: the scan has gone blind, it has not found nothing`,
  );
});

test("every script hooks.json registers exists on disk", { tags: ["config"] }, () => {
  const missing = registeredScripts().filter((rel) => !fs.existsSync(path.join(REPO, rel)));
  assert.deepEqual(missing, [], "registered scripts missing from the tree");
});

test("every script hooks.json registers is covered by package.json files", { tags: ["config"] }, () => {
  const entries = packageFiles();
  const uncovered = registeredScripts().filter((rel) => !entries.some((e) => entryCovers(e, rel)));
  assert.deepEqual(
    uncovered,
    [],
    `registered by hooks.json but not shipped by package.json "files": ${uncovered.join(", ")}`,
  );
});
