/**
 * #591: team-rules/ is a public, self-contained rule set copied into collaborators' repos.
 * Lint: frontmatter, size budget, no private or hub-only references, links resolve inside the
 * set, and a floor so an empty scan reads as blind. The private-name half needs this machine's
 * identity map and hub directory names; elsewhere it skips with a stated reason.
 *
 * RULES_DIR may be overridden so the planted-fault demonstrations run on a temp copy.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeMap, findIdentityHits } from "../../lib/core/public-scrub.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIR = process.env.TEAM_RULES_DIR || path.join(REPO, "team-rules");
const BUDGET = 24 * 1024;
const FLOOR = 10;

const files = () => readdirSync(DIR).filter((f) => /^team-.+\.md$/.test(f)).sort();
const read = (f) => readFileSync(path.join(DIR, f), "utf8");

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  return m ? m[1] : null;
}

test("the scan is not blind: at least the floor of rule files", { tags: ["config"] }, () => {
  assert.ok(existsSync(DIR), `${DIR} is missing`);
  assert.ok(files().length >= FLOOR, `only ${files().length} team-*.md files: the scan has gone blind, it has not found nothing`);
});

test("every rule has frontmatter inside --- with team_rule matching its filename and an integer team_version", { tags: ["config"] }, () => {
  for (const f of files()) {
    const fm = frontmatter(read(f));
    assert.ok(fm, `${f}: no frontmatter between --- lines at the top`);
    const id = /^team_rule: (.+)$/m.exec(fm)?.[1]?.trim();
    assert.equal(`team-${id}.md`, f, `${f}: team_rule must be the filename without team- and .md`);
    assert.match(fm, /^team_version: \d+$/m, `${f}: team_version must be an integer`);
    if (/^paths:/m.test(fm)) assert.match(fm, /^paths:\n(  - ".+"\n?)+$/m, `${f}: paths: must be a list of quoted globs`);
  }
});

test("total size of the set is within the budget", { tags: ["config"] }, () => {
  const all = [...files(), ...(existsSync(path.join(DIR, "README.md")) ? ["README.md"] : [])];
  const total = all.reduce((n, f) => n + statSync(path.join(DIR, f)).size, 0);
  assert.ok(total <= BUDGET, `team-rules is ${total} bytes, over the ${BUDGET} byte budget`);
});

test("no hub-only, private or machine-path references", { tags: ["config"] }, () => {
  const forbidden = [["conventions/", /conventions\//], ["~/", /~\//], ["/Users/", /\/Users\//], ["rule:", /\brule:/]];
  const bad = [];
  for (const f of [...files(), "README.md"]) {
    if (!existsSync(path.join(DIR, f))) continue;
    const t = read(f);
    for (const [label, re] of forbidden) if (re.test(t)) bad.push(`${f}: contains "${label}"`);
  }
  assert.deepEqual(bad, []);
});

test("every team-*.md link resolves to a file inside the set", { tags: ["config"] }, () => {
  const present = new Set(files());
  const bad = [];
  let seen = 0;
  for (const f of files()) {
    for (const m of read(f).matchAll(/`?(team-[A-Za-z0-9-]+\.md)`?/g)) {
      seen++;
      if (!present.has(m[1])) bad.push(`${f}: ${m[1]} is not in the set`);
    }
    for (const m of read(f).matchAll(/\]\(([^)#]+)\)/g)) if (m[1].includes("/") || m[1].startsWith("..")) bad.push(`${f}: link ${m[1]} leaves the set`);
  }
  assert.ok(seen >= 1, "no cross-reference was scanned: the scan has gone blind");
  assert.deepEqual(bad, []);
});

function privateNames() {
  const map = [process.env.PROPAGATE_IDENTITY_MAP, path.join(os.homedir(), ".propagate", "identity-map.json")].filter(Boolean).find((p) => existsSync(p));
  let hub = process.env.PROPAGATE_HUB_ROOT || null;
  // Walk up from the clone (a worktree sits several levels down) to the directory holding a CLAUDE.md and a propagate/ child.
  for (let d = REPO; !hub && d !== path.dirname(d); d = path.dirname(d)) {
    if (existsSync(path.join(d, "CLAUDE.md")) && existsSync(path.join(d, "propagate"))) hub = d;
  }
  const names = {};
  if (map) for (const k of Object.keys(normalizeMap(JSON.parse(readFileSync(map, "utf8"))).names)) names[k] = "x";
  let dirs = 0;
  if (hub && existsSync(path.join(hub, "CLAUDE.md"))) {
    for (const e of readdirSync(hub, { withFileTypes: true })) {
      // Capitalised top-level directories are workspaces; lower-case ones are generic words (scripts, rules).
      if (e.isDirectory() && /^[A-Z]/.test(e.name)) { names[e.name] = "x"; dirs++; }
    }
  }
  return { names, mapFound: !!map, dirs };
}

test("no private name from the identity map or the hub's workspace directories", { tags: ["config"] }, (t) => {
  const { names, mapFound, dirs } = privateNames();
  if (!mapFound && dirs === 0) {
    t.skip("could not check: no identity map and no hub directory around this clone");
    return;
  }
  assert.ok(Object.keys(names).length >= 1, "the name list is empty: the scan has gone blind");
  const hits = findIdentityHits(files().concat(["README.md"]).filter((f) => existsSync(path.join(DIR, f))), names, (f) => read(f));
  assert.deepEqual(hits, [], `team-rules names private identities (file, count; names withheld): ${JSON.stringify(hits)}`);
});
