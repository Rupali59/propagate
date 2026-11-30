/**
 * Resolve a pseudonym in a test back to the operator's real workspace at run time (#486).
 * propagate is public, so no test may embed a real name. A test that reads the operator's own
 * machine asks here: the identity map (operator-local, never in the repo) holds
 * { real name: pseudonym }, and the real workspace is ~/Documents/GitHub/<real name>.
 *
 *   realWorkspace("alias") -> { root, name, names } when (names: every real spelling of the pseudonym) the map and the directory exist, else
 *   { skip: "<reason>" } so the caller can skip with a stated reason, never silently pass.
 */
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function realWorkspace(alias) {
  const mp = [
    process.env.PROPAGATE_IDENTITY_MAP,
    process.env.PROPAGATE_STATE_DIR && path.join(process.env.PROPAGATE_STATE_DIR, "identity-map.json"),
    path.join(os.homedir(), ".propagate", "identity-map.json"),
  ].filter(Boolean).find((p) => existsSync(p));
  if (!mp) return { skip: "no identity map on this machine, so the real workspace for this pseudonym is unknown" };
  let raw;
  try { raw = JSON.parse(readFileSync(mp, "utf8")); } catch { return { skip: "identity map unreadable" }; }
  const names = raw && raw.names && typeof raw.names === "object" ? raw.names : raw;
  const all = Object.keys(names).filter((k) => names[k] === alias);
  const name = all.find((k) => existsSync(path.join(os.homedir(), "Documents", "GitHub", k)));
  if (!name) return { skip: "the identity map has no real name for this pseudonym" };
  const root = path.join(os.homedir(), "Documents", "GitHub", name);
  if (!existsSync(root)) return { skip: "no such workspace on this machine" };
  return { root, name, names: all };
}
