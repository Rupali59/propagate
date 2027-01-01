/**
 * lib/lanes/ports.mjs — the ports a project is registered for in the hub's `ports.yml` (propagate#647). A process listening
 * on one is a server somebody assigned a port to, so the lane cleanup reports it and does not stop it.
 */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const real = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };

/** @returns {{ports: Set<number>} | {unknown: string}} — `unknown` is never read as "no registered port" */
export function registeredPorts(worktree, portsFile) {
  if (!portsFile) return { unknown: "no port registry configured" };
  const at = worktree.indexOf(`${path.sep}.claude${path.sep}worktrees${path.sep}`);
  const project = at === -1 ? worktree : worktree.slice(0, at);
  let services;
  try {
    services = parse(readFileSync(portsFile, "utf8"), { uniqueKeys: false })?.services;
  } catch (e) {
    return { unknown: `port registry unreadable (${e.code ?? e.name})` };
  }
  if (!services || typeof services !== "object") return { unknown: "port registry has no services" };
  // <hub>/scripts/execution/ports.yml: service keys are paths from the hub.
  const hub = real(path.dirname(path.dirname(path.dirname(real(portsFile)))));
  const rel = path.relative(hub, real(project)).split(path.sep).join("/");
  const ports = new Set();
  for (const [key, v] of Object.entries(services)) {
    if ((key === rel || key.startsWith(`${rel}/`) || rel.startsWith(`${key}/`)) && Number.isInteger(v?.port)) ports.add(v.port);
  }
  return { ports };
}
