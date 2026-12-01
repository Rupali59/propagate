/**
 * machine.mjs — `propagate machine export|import` (propagate#485): carry the durable records to a
 * second machine as one tar. Rendering only; the set and the checks live in `lib/machine/bundle.mjs`.
 *
 * Dry run by default; `--apply` writes. `secrets` lists, copies (--copy) or pastes (--paste) the four hand-copied files.
 * Exit: 0 done (or planned), 1 refused, 2 usage or could not run (no clipboard helper).
 */
import { listSecrets, copySecret, pasteSecret } from "../lib/machine/secrets.mjs";
import { exportBundle, importBundle, recordImportRefusal, resolveStateDir, BUNDLE_SET } from "../lib/machine/bundle.mjs";

const USAGE = `usage:
  propagate machine export <file.tar.gz> [--apply] [--json]   write the durable records (dry run unless --apply)
  propagate machine import <file.tar.gz> [--apply] [--json]   restore them into an empty events/ (dry run unless --apply)
  propagate machine secrets [--json]                          list the hand-copied files (presence and size, never contents)
  propagate machine secrets --copy <name>                     copy ONE file to the clipboard (pbcopy, macOS)
  propagate machine secrets --paste <name> [--apply] [--replace]   validate the clipboard, write it 0600 (dry run unless --apply)

joining a second machine, in order (docs/REFERENCE.md "Joining a second machine"):
  1. propagate setup --hub <hub dir>      2. propagate machine secrets --paste <name> --apply   (each listed file)
  3. propagate machine import <export> --apply      4. propagate doctor`;

function out(json, obj, lines) {
  if (json) console.log(JSON.stringify(obj, null, 2));
  else for (const l of lines) console.log(l);
}

export async function machineCmd(args, env = process.env) {
  const json = args.includes("--json");
  const apply = args.includes("--apply");
  const replace = args.includes("--replace");
  // --copy and --paste take the file name as their value, so it is not a positional.
  const valued = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--copy" || args[i] === "--paste") { valued[args[i]] = args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : ""; }
    else rest.push(args[i]);
  }
  const pos = rest.filter((a) => !a.startsWith("--"));
  const [sub, file] = pos;
  const unknown = rest.filter((a) => a.startsWith("--") && !["--json", "--apply", "--replace"].includes(a));
  if (unknown.length) { console.error(`propagate machine: unknown flag ${unknown[0]}\n${USAGE}`); return 2; }
  const stateDir = resolveStateDir(env);

  if (sub === "export") {
    if (!file) { console.error(USAGE); return 2; }
    const r = exportBundle({ stateDir, outFile: file, apply });
    if (!r.ok) { out(json, r, [`machine export refused: ${r.refused}`]); return 1; }
    const m = r.manifest;
    out(json, r, [
      `${r.applied ? "wrote" : "would write"} ${r.out}`,
      `state dir: ${r.stateDir}`,
      ...BUNDLE_SET.map((e) => {
        const n = m.entries.filter((x) => x.path === e.path || x.path.startsWith(e.path + "/"));
        return `  ${e.path.padEnd(26)} ${m.absent.includes(e.path) ? "absent" : `${n.length} file${n.length === 1 ? "" : "s"}, ${n.reduce((s, x) => s + x.size, 0)} bytes`}`;
      }),
      ...(r.skipped.length ? [`not bundled (links or special files): ${r.skipped.join(", ")}`] : []),
      `total: ${m.counts.files} files, ${m.counts.bytes} bytes, ${m.counts.absent} absent`,
      ...(r.applied ? [] : ["dry run: nothing written. Re-run with --apply to write the file."]),
    ]);
    return 0;
  }

  if (sub === "import") {
    if (!file) { console.error(USAGE); return 2; }
    const r = importBundle({ stateDir, inFile: file, apply });
    if (!r.ok) {
      // A refusal of a real (--apply) import leaves one durable record; a dry run stays write-free.
      let logged = null;
      if (apply) {
        try { logged = recordImportRefusal({ stateDir, inFile: file, result: r, exitCode: 1 }); }
        catch (e) { console.error(`warning: could not log this refusal: ${e.message}`); }
      }
      out(json, r, [`machine import refused: ${r.refused}`, ...(logged ? [`refusal logged in ${logged}`] : [])]);
      return 1;
    }
    out(json, r, [
      `${r.applied ? "restored" : "would restore"} ${r.files} files, ${r.bytes} bytes into ${r.stateDir}`,
      `bundle made by propagate ${r.manifest.propagateVersion} at ${r.manifest.exportedAt}; every sha256 verified`,
      ...(r.applied ? [] : ["dry run: nothing written. Re-run with --apply to restore."]),
      "next steps:",
      ...r.nextSteps.map((s, i) => `  ${i + 1}. ${s}`),
    ]);
    return 0;
  }

  if (sub === "secrets") {
    const copy = valued["--copy"], paste = valued["--paste"];
    if (copy !== undefined && paste !== undefined) { console.error(`propagate machine secrets: use --copy or --paste, not both\n${USAGE}`); return 2; }
    if (copy !== undefined || paste !== undefined) {
      const name = copy ?? paste;
      if (!name) { console.error(`propagate machine secrets: ${copy !== undefined ? "--copy" : "--paste"} needs a file name (run \`machine secrets\` to list them)`); return 2; }
      const r = copy !== undefined ? copySecret({ stateDir, name, env }) : pasteSecret({ stateDir, name, apply, replace, env });
      if (!r.ok) {
        const msg = r.unavailable ?? r.refused;
        out(json, r, [`machine secrets ${r.unavailable ? "could not run" : "refused"}: ${msg}`]);
        return r.unavailable || r.usage ? 2 : 1;
      }
      if (copy !== undefined) out(json, r, [`copied ${r.name} (${r.bytes} bytes) to the clipboard; contents not shown`, "paste it on the other machine with: propagate machine secrets --paste " + r.name + " --apply"]);
      else out(json, r, [
        `${r.applied ? "wrote" : "would write"} ${r.name} (${r.bytes} bytes, mode 0600) in ${stateDir}`,
        ...(r.backup ? [`${r.applied ? "kept" : "would keep"} the old file as ${r.backup}`] : []),
        ...(r.applied ? [] : ["dry run: nothing written. Re-run with --apply to write."]),
      ]);
      return 0;
    }
    if (file) { console.error(`propagate machine secrets: unexpected argument\n${USAGE}`); return 2; }
    const rows = listSecrets({ stateDir });
    out(json, { ok: true, stateDir, files: rows }, [
      `state dir: ${stateDir}`,
      ...rows.map((x) => `  ${x.name.padEnd(22)} ${x.shape.padEnd(5)} ${x.present ? `${x.size} bytes` : "absent"}`),
      "copy one with: propagate machine secrets --copy <name>   (contents are never printed)",
    ]);
    return 0;
  }
  console.error(USAGE);
  return 2;
}
