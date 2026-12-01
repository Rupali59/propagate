/**
 * lib/machine/secrets.mjs — the clipboard helper for the files a person copies by hand (propagate#485).
 *
 * These files hold secrets or grant trust, so `machine export` never bundles them (NEVER_BUNDLED).
 * This module moves ONE at a time through the clipboard (`pbcopy` / `pbpaste`, macOS) and never
 * prints, logs or returns their contents: results carry names, sizes and paths only. Error text is
 * fixed strings, because a parser's message quotes the offending input.
 *
 * `pasteSecret` validates the shape (JSON or YAML) BEFORE it touches the target, writes through a
 * temp file plus rename with mode 0600, refuses an existing target without `replace`, and keeps the
 * old file as `<name>.bak`. It writes nothing unless `apply` is true.
 */
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, chmodSync, statSync, rmSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { parseDocument } from "yaml";

/** The one list: name (relative to the state dir) and the shape its content must have. */
export const SECRET_FILES = Object.freeze([
  { name: "identity-map.json", shape: "json" },
  { name: "goals/trusted.json", shape: "json" },
  { name: "config.yml", shape: "yaml" },
  { name: "cross-allow.yml", shape: "yaml" },
]);

const find = (name) => SECRET_FILES.find((f) => f.name === name);
const target = (stateDir, name) => path.join(stateDir, name);

/** Presence and size of each file; never contents. */
export function listSecrets({ stateDir }) {
  return SECRET_FILES.map((f) => {
    const p = target(stateDir, f.name);
    const present = existsSync(p) && statSync(p).isFile();
    return { name: f.name, shape: f.shape, present, size: present ? statSync(p).size : null };
  });
}

/** `{ok:true}` when the text has the file's shape: a JSON object or array, or a YAML mapping. Fixed messages only. */
export function validateShape(shape, text) {
  if (!text.trim()) return { ok: false, reason: "the clipboard is empty" };
  if (shape === "json") {
    let v;
    try { v = JSON.parse(text); } catch { return { ok: false, reason: "the clipboard is not valid JSON" }; }
    if (v === null || typeof v !== "object") return { ok: false, reason: "the clipboard JSON is not an object or array" };
    return { ok: true };
  }
  let doc;
  try { doc = parseDocument(text); } catch { return { ok: false, reason: "the clipboard is not valid YAML" }; }
  if (doc.errors.length) return { ok: false, reason: "the clipboard is not valid YAML" };
  const v = doc.toJSON();
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, reason: "the clipboard YAML is not a mapping" };
  return { ok: true };
}

/** Run a clipboard binary found on PATH. ENOENT (no pbcopy/pbpaste, e.g. not macOS) is `unavailable`, never success. */
function runClip(bin, input, env) {
  const r = spawnSync(bin, [], { input, env, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) {
    return r.error.code === "ENOENT"
      ? { unavailable: `${bin} not found: the clipboard helper needs macOS` }
      : { unavailable: `${bin} could not run (${r.error.code || "error"})` };
  }
  if (r.status !== 0) return { unavailable: `${bin} exited ${r.status}` };
  return { stdout: r.stdout };
}

/** Copy one file's exact bytes to the clipboard. The contents go to pbcopy's stdin and nowhere else. */
export function copySecret({ stateDir, name, env = process.env }) {
  const f = find(name);
  if (!f) return { ok: false, usage: true, refused: `unknown secret file "${String(name).slice(0, 60)}"; names: ${SECRET_FILES.map((x) => x.name).join(", ")}` };
  const p = target(stateDir, f.name);
  if (!existsSync(p) || !statSync(p).isFile()) return { ok: false, refused: `${f.name} is not present in the state dir` };
  const bytes = readFileSync(p);
  const c = runClip("pbcopy", bytes, env);
  if (c.unavailable) return { ok: false, unavailable: c.unavailable };
  return { ok: true, name: f.name, bytes: bytes.length };
}

/** Write the clipboard into place after validating it. Dry run unless `apply`. */
export function pasteSecret({ stateDir, name, apply = false, replace = false, env = process.env }) {
  const f = find(name);
  if (!f) return { ok: false, usage: true, refused: `unknown secret file "${String(name).slice(0, 60)}"; names: ${SECRET_FILES.map((x) => x.name).join(", ")}` };
  const c = runClip("pbpaste", undefined, env);
  if (c.unavailable) return { ok: false, unavailable: c.unavailable };
  const text = c.stdout.toString("utf8");
  const v = validateShape(f.shape, text);
  if (!v.ok) return { ok: false, refused: `${v.reason}; nothing was written` };
  const dest = target(stateDir, f.name);
  const exists = existsSync(dest);
  if (exists && !replace) return { ok: false, refused: `${f.name} already exists; re-run with --replace to overwrite it (the old file is kept as ${f.name}.bak)` };
  const bytes = c.stdout.length;
  const res = { ok: true, name: f.name, bytes, applied: false, replaced: exists, backup: exists ? `${f.name}.bak` : null };
  if (!apply) return res;
  mkdirSync(path.dirname(dest), { recursive: true });
  if (exists) { copyFileSync(dest, `${dest}.bak`); chmodSync(`${dest}.bak`, 0o600); }
  const tmp = `${dest}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, c.stdout, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    return { ok: false, refused: `could not write ${f.name} (${e.code || "error"}); the existing file is untouched` };
  }
  return { ...res, applied: true };
}
