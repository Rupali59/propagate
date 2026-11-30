#!/usr/bin/env node
/**
 * scrub-identity.mjs — replace every real client, person and workspace name in the given
 * files with its identity-map pseudonym (#486). propagate is a PUBLIC repository.
 *
 *   node scripts/scrub-identity.mjs <paths...>            dry run: per-file counts only
 *   node scripts/scrub-identity.mjs <paths...> --apply    rewrite the files
 *
 * The map is operator-local: $PROPAGATE_STATE_DIR/identity-map.json (default
 * ~/.propagate). Output carries counts and paths, NEVER a term. Exit 2 with no usable map.
 * A name embedded in a longer identifier is not matched (word-bounded); the check in
 * tests/unit/no-identity-names.test.mjs matches by substring and so names what is left.
 */
import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { normalizeMap, scrubEntries, scrubWords } from "../lib/core/public-scrub.mjs";

const STATE = process.env.PROPAGATE_STATE_DIR || path.join(os.homedir(), ".propagate");
const MAP_PATH = path.join(STATE, "identity-map.json");

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const files = args.filter((a) => !a.startsWith("--"));

if (!existsSync(MAP_PATH)) {
  console.error(`no identity map at ${MAP_PATH}; nothing can be scrubbed`);
  process.exit(2);
}
const entries = scrubEntries(normalizeMap(JSON.parse(readFileSync(MAP_PATH, "utf8"))).names);
if (!entries.length) {
  console.error("identity map holds no names: could not check, not clean");
  process.exit(2);
}

let hitFiles = 0;
let hits = 0;
let scanned = 0;
for (const f of files) {
  let st;
  try { st = statSync(f); } catch { continue; }
  if (!st.isFile()) continue;
  const buf = readFileSync(f);
  if (buf.includes(0)) continue; // binary
  scanned++;
  const { text, count } = scrubWords(buf.toString("utf8"), entries);
  if (!count) continue;
  hitFiles++;
  hits += count;
  console.log(`${String(count).padStart(4)}  ${f}`);
  if (apply) writeFileSync(f, text);
}
console.log(`${apply ? "applied" : "dry run"}: ${hitFiles} files with hits, ${hits} replacements, ${scanned} files scanned`);
