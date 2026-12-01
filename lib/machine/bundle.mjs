/**
 * lib/machine/bundle.mjs — the machine bundle: the durable records that move to a second
 * machine as one tar (propagate#485).
 *
 * WHAT TRAVELS is the single constant BUNDLE_SET; WHAT NEVER TRAVELS is NEVER_BUNDLED. Every
 * other place (export, import, the doctor-side checks of later lanes, the tests) reads those two,
 * so the decided list lives once.
 *
 * Why events/ is special: `bootstrap --baseline-from-git` cannot rebuild a person's judgements, so
 * import restores events BEFORE any bootstrap and refuses when the target already holds one.
 *
 * Safety: `exportBundle` and `importBundle` write nothing unless `apply` is true (tested by
 * snapshotting every byte, not by reading stdout). Tar is run through execFileSync with an
 * argument array. Paths resolve from the state dir (PROPAGATE_STATE_DIR, else the default).
 */
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, copyFileSync,
  writeFileSync, appendFileSync, rmSync, linkSync, symlinkSync, unlinkSync, readSync, openSync, closeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STATE_DIR_DEFAULT } from "../core/paths.mjs";

/** The decided set. `dir` entries are walked recursively, `file` entries are one file. */
export const BUNDLE_SET = Object.freeze([
  { path: "events", kind: "dir" },
  { path: "costs", kind: "dir" },
  { path: "claims", kind: "dir" },
  { path: "kb/fetched", kind: "dir" },
  { path: "runs", kind: "dir" },
  { path: "metrics.jsonl", kind: "file" },
  { path: "release-checks.jsonl", kind: "file" },
  { path: "SKILLS_LIFECYCLE.jsonl", kind: "file" },
  { path: "plans/approvals.jsonl", kind: "file" },
]);

/**
 * Entries that never travel: per-machine state, trust and secrets (copied by the person),
 * and anything regenerable. Not read by export (it only walks BUNDLE_SET); import refuses a
 * manifest that names one, and the tests assert export leaves them out when present.
 */
export const NEVER_BUNDLED = Object.freeze([
  "lanes", "attention", "ui-token", "ui-pid", "cleaner", "config.yml", "identity-map.json",
  "goals/trusted.json", "cross-allow.yml", "index.db", "graph-index.db", "snapshots", "day", "logs",
]);

export const MANIFEST_NAME = "manifest.json";
const MANIFEST_FORMAT = 1;

/** The state dir this process would use, without creating it (config.mjs would mkdir). */
export function resolveStateDir(env = process.env) {
  return env.PROPAGATE_STATE_DIR ? path.resolve(env.PROPAGATE_STATE_DIR) : STATE_DIR_DEFAULT;
}

export function propagateVersion() {
  try {
    return readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "VERSION"), "utf8").trim();
  } catch {
    return "unknown";
  }
}

function sha256File(file) {
  const h = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

/** True when `rel` is one of the set's entries or lies under a `dir` entry. */
export function inBundleSet(rel) {
  return BUNDLE_SET.some((e) => rel === e.path || (e.kind === "dir" && rel.startsWith(e.path + "/")));
}

function walkFiles(root, relDir, out, skipped) {
  for (const name of readdirSync(path.join(root, relDir)).sort()) {
    const rel = `${relDir}/${name}`;
    const st = lstatSync(path.join(root, rel));
    if (st.isDirectory()) walkFiles(root, rel, out, skipped);
    else if (st.isFile()) out.push(rel);
    else skipped.push(rel); // symlink, socket, fifo: never followed, never bundled, always reported
  }
}

/**
 * Read the bundle set from a state dir. Returns entries (path, size, sha256), `absent`
 * (set members with nothing on disk) and `skipped` (non-regular files that were not bundled).
 */
export function collectBundle(stateDir) {
  const entries = [];
  const absent = [];
  const skipped = [];
  for (const m of BUNDLE_SET) {
    const abs = path.join(stateDir, m.path);
    if (!existsSync(abs)) { absent.push(m.path); continue; }
    const st = lstatSync(abs);
    const rels = [];
    if (m.kind === "file") {
      if (st.isFile()) rels.push(m.path); else skipped.push(m.path);
    } else if (st.isDirectory()) {
      walkFiles(stateDir, m.path, rels, skipped);
      if (rels.length === 0) absent.push(m.path);
    } else {
      skipped.push(m.path);
    }
    for (const rel of rels) {
      if (/[\n\r]/.test(rel)) { skipped.push(rel); continue; }
      entries.push({ path: rel, size: lstatSync(path.join(stateDir, rel)).size, sha256: sha256File(path.join(stateDir, rel)) });
    }
  }
  return { entries, absent, skipped };
}

export function buildManifest({ entries, absent }, now = new Date()) {
  return {
    format: MANIFEST_FORMAT,
    propagateVersion: propagateVersion(),
    exportedAt: now.toISOString(),
    counts: { files: entries.length, bytes: entries.reduce((n, e) => n + e.size, 0), absent: absent.length },
    bundleSet: BUNDLE_SET.map((e) => e.path),
    absent,
    entries,
  };
}

/**
 * Export. Without `apply` this reads the state dir and returns the plan; it writes nothing.
 * Refuses (exit-1 style `refused`) when the target file exists.
 */
export function exportBundle({ stateDir, outFile, apply = false, now = new Date() }) {
  const out = path.resolve(outFile);
  if (existsSync(out)) return { ok: false, refused: `${out} already exists; export never overwrites, pick a new name or remove it yourself` };
  if (!existsSync(stateDir)) return { ok: false, refused: `state dir ${stateDir} does not exist, so there is nothing to export` };
  const collected = collectBundle(stateDir);
  const manifest = buildManifest(collected, now);
  const result = { ok: true, applied: false, out, stateDir, manifest, skipped: collected.skipped };
  if (!apply) return result;

  if (!existsSync(path.dirname(out))) return { ok: false, refused: `the folder for ${out} does not exist` };
  const stage = mkdtempSync(path.join(tmpdir(), "propagate-export-"));
  try {
    writeFileSync(path.join(stage, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + "\n");
    // Everything is named relative to ONE root: a farm of symlinks to the state dir's files beside the
    // manifest, archived with -h (follow links). bsdtar reads -T lazily after a later -C, so mixing two
    // roots on one command line is not reliable; one root is.
    const farm = path.join(stage, "root");
    mkdirSync(farm);
    copyFileSync(path.join(stage, MANIFEST_NAME), path.join(farm, MANIFEST_NAME));
    for (const e of collected.entries) {
      mkdirSync(path.dirname(path.join(farm, e.path)), { recursive: true });
      symlinkSync(path.join(stateDir, e.path), path.join(farm, e.path));
    }
    const list = path.join(stage, "files.txt");
    writeFileSync(list, [MANIFEST_NAME, ...collected.entries.map((e) => e.path)].join("\n") + "\n");
    const tmpOut = path.join(stage, "bundle.tar.gz");
    execFileSync("tar", ["-czhf", tmpOut, "-C", farm, "-T", list], { stdio: ["ignore", "ignore", "pipe"] });
    // linkSync fails with EEXIST if the file appeared since the check above: no overwrite, ever.
    linkSync(tmpOut, out);
    unlinkSync(tmpOut);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  result.applied = true;
  return result;
}

function tarList(file) {
  return execFileSync("tar", ["-tzf", file], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").filter(Boolean);
}

/** A tar member name is safe when it is relative, has no `..` segment and no NUL. */
export function unsafeTarName(name) {
  return name.startsWith("/") || name.includes("\0") || name.split("/").includes("..") || /^[A-Za-z]:/.test(name);
}

function eventFilesWithContent(stateDir) {
  const dir = path.join(stateDir, "events");
  if (!existsSync(dir)) return [];
  const found = [];
  const rels = [];
  const skipped = [];
  walkFiles(stateDir, "events", rels, skipped);
  for (const rel of rels) if (lstatSync(path.join(stateDir, rel)).size > 0) found.push(rel);
  return found.concat(skipped);
}

export const NEXT_STEPS = Object.freeze([
  "run `propagate doctor` against the restored state",
  "run `propagate bootstrap` only after this import (events are restored first, so bootstrap cannot overwrite a judgement)",
  "copy the secrets and trust files by hand: identity-map.json, goals/trusted.json, config.yml, cross-allow.yml",
]);

/** Where refused imports are logged: beside the other append-only records in the state dir (cf. release-checks.jsonl). Not in BUNDLE_SET, so it never travels. */
export const IMPORT_LOG_FILE = "machine-import-refusals.jsonl";

/**
 * One JSON line per refused `import --apply`: {ts, event, file, stateDir, reason, cause, exitCode}. The log is the
 * only thing a refusal writes to the state dir; it never touches events/ or any bundle-set file. THROWS on failure;
 * the command wraps it so a failed write is a warning and the exit code stays 1.
 */
export function recordImportRefusal({ stateDir, inFile, result, exitCode = 1, now = new Date() }) {
  const file = path.join(stateDir, IMPORT_LOG_FILE);
  mkdirSync(stateDir, { recursive: true });
  const rec = { ts: now.toISOString(), event: "import-refused", file: path.resolve(inFile), stateDir, reason: result.refused, cause: result.cause ?? null, exitCode };
  appendFileSync(file, JSON.stringify(rec) + "\n");
  return file;
}

/**
 * Import. Without `apply` it verifies and reports; the target state dir is not touched
 * (the tar is unpacked into a temp dir outside it).
 */
export function importBundle({ stateDir, inFile, apply = false }) {
  const src = path.resolve(inFile);
  if (!existsSync(src)) return { ok: false, refused: `${src} does not exist` };

  let names;
  try { names = tarList(src); } catch (e) { return { ok: false, refused: `${src} is not a readable tar.gz (${String(e.message).split("\n")[0]})` }; }
  const bad = names.filter(unsafeTarName);
  if (bad.length) return { ok: false, refused: `the tar holds an absolute or ".." entry, refusing to unpack: ${bad.slice(0, 5).join(", ")}` };

  const stage = mkdtempSync(path.join(tmpdir(), "propagate-import-"));
  try {
    execFileSync("tar", ["-xzf", src, "-C", stage], { stdio: ["ignore", "ignore", "pipe"] });

    const staged = [];
    const nonRegular = [];
    const walkStage = (rel) => {
      for (const n of readdirSync(path.join(stage, rel)).sort()) {
        const r = rel ? `${rel}/${n}` : n;
        const st = lstatSync(path.join(stage, r));
        if (st.isDirectory()) walkStage(r);
        else if (st.isFile()) staged.push(r);
        else nonRegular.push(r);
      }
    };
    walkStage("");
    if (nonRegular.length) return { ok: false, refused: `the tar holds a link or special file, refusing: ${nonRegular.slice(0, 5).join(", ")}` };

    if (!staged.includes(MANIFEST_NAME)) return { ok: false, refused: `the tar has no ${MANIFEST_NAME}, so nothing in it can be verified` };
    let manifest;
    try { manifest = JSON.parse(readFileSync(path.join(stage, MANIFEST_NAME), "utf8")); } catch (e) { return { ok: false, refused: `${MANIFEST_NAME} is not valid JSON (${e.message})` }; }
    if (manifest?.format !== MANIFEST_FORMAT || !Array.isArray(manifest.entries)) {
      return { ok: false, refused: `${MANIFEST_NAME} is not a format-${MANIFEST_FORMAT} bundle manifest` };
    }

    const declared = new Set();
    for (const e of manifest.entries) {
      if (typeof e?.path !== "string" || unsafeTarName(e.path)) return { ok: false, refused: `manifest names an unsafe path: ${JSON.stringify(e?.path)}` };
      if (!inBundleSet(e.path)) return { ok: false, refused: `manifest names ${e.path}, which is outside the bundle set (identity, trust and per-machine files never travel)` };
      declared.add(e.path);
    }
    const extra = staged.filter((f) => f !== MANIFEST_NAME && !declared.has(f));
    if (extra.length) return { ok: false, refused: `the tar holds files the manifest does not list: ${extra.slice(0, 5).join(", ")}` };

    const mismatched = [];
    for (const e of manifest.entries) {
      const f = path.join(stage, e.path);
      if (!existsSync(f)) { mismatched.push(`${e.path} (missing from the tar)`); continue; }
      if (sha256File(f) !== e.sha256) mismatched.push(`${e.path} (sha256 differs from the manifest)`);
    }
    if (mismatched.length) return { ok: false, refused: `manifest verification failed: ${mismatched.slice(0, 5).join("; ")}` };

    const held = eventFilesWithContent(stateDir);
    if (held.length) {
      return { ok: false, cause: { kind: "events-present", eventFiles: held.length }, refused: `the target state dir ${stateDir} already holds events (${held.length} file${held.length === 1 ? "" : "s"} under events/). Events must be restored BEFORE any bootstrap, into an empty events/; importing over existing events could drop or double a person's judgements. Use a fresh PROPAGATE_STATE_DIR.` };
    }
    const clash = manifest.entries.filter((e) => existsSync(path.join(stateDir, e.path))).map((e) => e.path);
    if (clash.length) return { ok: false, cause: { kind: "path-clash", paths: clash.length }, refused: `import never overwrites; these already exist in ${stateDir}: ${clash.slice(0, 5).join(", ")}${clash.length > 5 ? ` (+${clash.length - 5} more)` : ""}` };

    const result = { ok: true, applied: false, stateDir, manifest, files: manifest.entries.length, bytes: manifest.counts?.bytes ?? manifest.entries.reduce((n, e) => n + e.size, 0), nextSteps: NEXT_STEPS };
    if (!apply) return result;

    for (const e of manifest.entries) {
      const dst = path.join(stateDir, e.path);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(path.join(stage, e.path), dst);
    }
    result.applied = true;
    return result;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
