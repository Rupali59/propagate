/**
 * lib/lanes/procs.mjs — reading the process table for the lane cleanup (propagate#647). `ps` and `lsof` only; every read
 * returns null when it could not be made, which a caller must say and must never read as "nothing there".
 */
import { spawnSync } from "node:child_process";

const LSOF = (env = process.env) => env.PROPAGATE_LSOF_BIN || "lsof";

const sh = (bin, args, timeout) => spawnSync(bin, args, { encoding: "utf8", timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } });

/** macOS keeps lsof in /usr/sbin, which a hook's PATH may lack. An explicit override is never second-guessed. */
function lsof(args, timeout) {
  let r = sh(LSOF(), args, timeout);
  if (r.error?.code === "ENOENT" && !process.env.PROPAGATE_LSOF_BIN) r = sh("/usr/sbin/lsof", args, timeout);
  return r;
}

const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/;

/** pid -> {pid, ppid, tty, lstart, start, comm, args}; null when `ps` failed. */
export function processSnapshot({ timeout = 5000 } = {}) {
  const a = sh("ps", ["-axo", "pid=,ppid=,tty=,lstart=,comm="], timeout);
  const b = sh("ps", ["-axo", "pid=,args="], timeout);
  if (a.status !== 0 || b.status !== 0) return null;
  const args = new Map();
  for (const l of b.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(l);
    if (m) args.set(Number(m[1]), m[2]);
  }
  const procs = new Map();
  for (const l of a.stdout.split("\n")) {
    const m = PS_ROW.exec(l);
    if (!m) continue;
    const pid = Number(m[1]);
    procs.set(pid, { pid, ppid: Number(m[2]), tty: m[3], lstart: m[4], start: Date.parse(m[4]), comm: m[5].trim(), args: args.get(pid) ?? "" });
  }
  return procs.size ? procs : null;
}

/** `lsof -Fpn` output as pid -> [names]. */
function parseFields(text) {
  const out = new Map();
  let pid = null;
  for (const l of String(text).split("\n")) {
    if (l[0] === "p") pid = Number(l.slice(1));
    else if (l[0] === "n" && pid !== null) (out.get(pid) ?? out.set(pid, []).get(pid)).push(l.slice(1));
  }
  return out;
}

const uid = () => String(process.getuid?.() ?? "");

/** pid -> cwd for this user's processes; null when lsof could not say. Our own process is always in a good answer. */
export function cwds({ timeout = 10000 } = {}) {
  const r = lsof(["-a", "-d", "cwd", "-u", uid(), "-Fpn"], timeout);
  if (r.error || !r.stdout) return null;
  return new Map([...parseFields(r.stdout)].map(([pid, names]) => [pid, names[0]]));
}

/** pid -> [port] of this user's TCP listeners; null when lsof could not say. No listener is exit 1 with no output. */
export function listeners({ timeout = 10000 } = {}) {
  const r = lsof(["-a", "-u", uid(), "-iTCP", "-sTCP:LISTEN", "-P", "-n", "-Fpn"], timeout);
  if (r.error || (r.status !== 0 && r.status !== 1) || (r.status === 1 && !r.stdout && r.stderr.trim())) return null;
  return new Map([...parseFields(r.stdout)].map(([pid, names]) => [pid, [...new Set(names.map((n) => Number(n.slice(n.lastIndexOf(":") + 1))).filter(Number.isInteger))]]));
}
