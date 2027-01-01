// lib/guard/registry.mjs — the hub registries the Bash gates read (propagate#644). Builtins only, no YAML library: only
// the two-level shape `<section>:` / `  <key>:` / `    <field>: <scalar>` is read, which is all the gates need.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { originRepo } from "../sessions/derive.mjs";
import { gitRoot, mainCheckout } from "./coordinator.mjs";

export const real = (p) => { try { return realpathSync(p); } catch { return p; } };

const scalar = (v) => v.replace(/(^|\s)#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");

/** The entries of one top-level section as `{key, fields}`. Deeper lines (folded notes, nested maps) are skipped. */
export function yamlSection(text, section) {
  const out = [];
  let inside = false;
  for (const line of String(text).split("\n")) {
    if (/^[^\s#]/.test(line)) { inside = line.replace(/\s+(#.*)?$/, "") === `${section}:`; continue; }
    if (!inside) continue;
    const key = /^ {2}([^\s#][^:]*):\s*(#.*)?$/.exec(line);
    if (key) { out.push({ key: key[1].replace(/^(["'])(.*)\1$/, "$2"), fields: {} }); continue; }
    const field = /^ {4}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (field && out.length) out.at(-1).fields[field[1]] = scalar(field[2]);
  }
  return out;
}

export const MIN_DEPLOYING = 3;

/**
 * The deploying repos, from `scripts/execution/deploy.yml` at the hub root: each `deployments:` key that is a path names
 * the repo holding it (the nearest `.git` at or above it, never the hub itself), and a `github:` field names a repo by
 * slug. `{roots: Map<repo root, key>, slugs: Map<lower-case owner/repo, key>}`, or `{blind: why}` when the file cannot be
 * read or fewer than MIN_DEPLOYING repos come out of it: a scan that found nothing is not an empty gate.
 */
export function deployingRepos(hubRoot) {
  if (!hubRoot) return { blind: "no-hub" };
  const hub = real(hubRoot);
  let text;
  try { text = readFileSync(path.join(hub, "scripts", "execution", "deploy.yml"), "utf8"); } catch { return { blind: "no-registry" }; }
  const roots = new Map(), slugs = new Map();
  let slugOnly = 0;
  for (const { key, fields } of yamlSection(text, "deployments")) {
    let root = null;
    const at = path.join(hub, key);
    if (!key.startsWith("vercel-only/") && existsSync(at)) {
      const found = gitRoot(real(at));
      if (found && found !== hub) root = real(mainCheckout(found) ?? found);
    }
    if (root && root !== hub) {
      roots.set(root, key);
      const slug = originRepo(root);
      if (slug) slugs.set(slug.toLowerCase(), key);
    }
    if (fields.github) {
      slugs.set(fields.github.toLowerCase(), key);
      if (!root) slugOnly++;
    }
  }
  const found = roots.size + slugOnly;
  return found < MIN_DEPLOYING ? { blind: `only ${found} repos` } : { roots, slugs };
}
