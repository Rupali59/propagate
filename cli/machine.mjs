/**
 * machine.mjs — `propagate machine export|import` (propagate#485): carry the durable records to a
 * second machine as one tar. Rendering only; the set and the checks live in `lib/machine/bundle.mjs`.
 *
 * Dry run by default; `--apply` writes. `secrets` is reserved for a later lane and is not implemented.
 * Exit: 0 done (or planned), 1 refused, 2 usage.
 */
import { exportBundle, importBundle, recordImportRefusal, resolveStateDir, BUNDLE_SET } from "../lib/machine/bundle.mjs";

const USAGE = `usage:
  propagate machine export <file.tar.gz> [--apply] [--json]   write the durable records (dry run unless --apply)
  propagate machine import <file.tar.gz> [--apply] [--json]   restore them into an empty events/ (dry run unless --apply)
  propagate machine secrets                                   not implemented yet`;

function out(json, obj, lines) {
  if (json) console.log(JSON.stringify(obj, null, 2));
  else for (const l of lines) console.log(l);
}

export async function machineCmd(args, env = process.env) {
  const json = args.includes("--json");
  const apply = args.includes("--apply");
  const pos = args.filter((a) => !a.startsWith("--"));
  const [sub, file] = pos;
  const unknown = args.filter((a) => a.startsWith("--") && !["--json", "--apply"].includes(a));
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

  if (sub === "secrets") { console.error("propagate machine secrets: not implemented yet (propagate#485 lane L4)"); return 2; }
  console.error(USAGE);
  return 2;
}
