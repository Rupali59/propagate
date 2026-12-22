/** Shared by the panel tests: fixtures and the mutation helper. Not a test file. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PANEL = path.join(REPO, "propagate-panel");
export const NOW = Date.parse("2026-12-22T10:00:00Z");

export const item = (signal, verdict, over = {}) => ({
  id: `${signal}:${over.n ?? 1}`, signal, kind: "heartbeat", verdict, flag: null, owner: "you", subject: signal, what: `${signal} is ${verdict}`,
  fix: { text: "look at it", command: null }, ...over,
});
export const glanceDoc = (items, over = {}) => ({
  schema_version: 1, generatedAt: new Date(NOW - 5 * 60000).toISOString(), stale_after_s: 21600, verdict: "broken", signals_checked: 9, items, ...over,
});
export const text = (doc) => ({ kind: "text", text: JSON.stringify(doc) });

/**
 * Copy a panel module with ONE textual mutation applied and import the copy. Throws when the mutation matched nothing:
 * a mutation that changed nothing would pass every test it was meant to break (rule:discernment-checks section 1).
 */
export async function mutated(file, from, to) {
  const src = fs.readFileSync(path.join(PANEL, file), "utf8");
  if (!src.includes(from)) throw new Error(`mutation did not apply: ${JSON.stringify(from)} is not in ${file}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "panel-mut-"));
  const out = path.join(dir, file);
  fs.writeFileSync(out, src.replace(from, to));
  return import(`${pathToFileURL(out).href}?m=${Math.random()}`);
}
