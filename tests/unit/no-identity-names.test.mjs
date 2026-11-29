/**
 * #486: propagate is a PUBLIC repository, so no tracked file may name a real client, person
 * or workspace. The names are in the operator-local identity map, never in this repo, so the
 * check can only run where that map exists.
 *
 *   no map                  SKIP, with the reason (CI has none)
 *   a map with no names     FAIL: "could not check", never a pass
 *   a name in a tracked file FAIL, naming the file and how many names, never the name
 *
 * `tests/**` is allowlisted until Q2 of plan Q rewrites the test files, after #473 lands.
 * Q2 deletes the ALLOW entry below, and then the check covers every tracked file.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeMap, findIdentityHits } from "../../lib/core/public-scrub.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ALLOW = [{ prefix: "tests/", why: "Q2, after #473" }];

function mapPath() {
  // The suite runs with PROPAGATE_STATE_DIR pointed at a temp dir, so look past it to the real one.
  const candidates = [
    process.env.PROPAGATE_IDENTITY_MAP,
    process.env.PROPAGATE_STATE_DIR && path.join(process.env.PROPAGATE_STATE_DIR, "identity-map.json"),
    path.join(os.homedir(), ".propagate", "identity-map.json"),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

function trackedFiles() {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 26 });
  return out.split("\0").filter(Boolean);
}

function readText(rel) {
  try {
    const buf = readFileSync(path.join(REPO, rel));
    return buf.includes(0) ? null : buf.toString("utf8");
  } catch {
    return null;
  }
}

describe("no real client or workspace names in tracked files (#486)", { tags: ["config"] }, () => {
  test("every tracked file outside the allowlist is free of identity-map names", (t) => {
    const mp = mapPath();
    if (!mp) {
      t.skip("could not check: no identity map (set PROPAGATE_IDENTITY_MAP or create ~/.propagate/identity-map.json)");
      return;
    }
    const { names } = normalizeMap(JSON.parse(readFileSync(mp, "utf8")));
    assert.ok(Object.keys(names).length >= 1, "could not check: the identity map holds no names, so this scan has gone blind, it has not found nothing");
    const all = trackedFiles();
    assert.ok(all.length >= 300, `only ${all.length} tracked files: the scan has gone blind`);
    const files = all.filter((f) => !ALLOW.some((a) => f.startsWith(a.prefix)));
    assert.ok(files.length >= 100, `only ${files.length} files left after the allowlist: the scan has gone blind`);
    const hits = findIdentityHits(files, names, readText);
    assert.deepEqual(
      hits,
      [],
      `${hits.length} tracked file(s) name a real client or workspace; run: node scripts/scrub-identity.mjs <file> --apply\n` +
        hits.map((h) => `  ${h.file} (${h.terms} name${h.terms === 1 ? "" : "s"})`).join("\n"),
    );
  });

  test("the scan itself can fail: a name in a file is found, and reported without the name", () => {
    const hits = findIdentityHits(["a.txt", "b.txt"], { "Secret Corp": "alias-x" }, (f) => (f === "a.txt" ? "we met secret corp today" : "clean"));
    assert.deepEqual(hits, [{ file: "a.txt", terms: 1 }]);
    assert.ok(!JSON.stringify(hits).toLowerCase().includes("secret"));
  });
});
