/**
 * session-roles.mjs — doctor's session-roles section (propagate#530).
 *
 * Says whether the coordinator role is held by a LIVE session, and warns when it is vacant while other sessions are live
 * (those sessions are being told "file on the hub board" while someone is working, which is the state #530 exists to end).
 *
 * LIVE here is the same rule the hooks use (lib/sessions/roles-read.mjs): the recorded pid answers AND its socket exists.
 * Other sessions are counted from the sockets under /tmp/cc-socks whose pid answers, so doctor never spawns `claude`.
 * That is a measure of live Claude processes, which is what "another session is live" means; it is named as such in the line.
 *
 * A WARN, never a check: a vacant role is a state to know about, not a defect that fails the run. With no roles file the
 * section says so and stays quiet (nothing was ever claimed).
 */
import { readdirSync } from "node:fs";
import path from "node:path";

import { stateDir } from "../../core/paths.mjs";
import { isHeld, readRoles, SOCK_DIR } from "../../sessions/roles-read.mjs";

export const SEVERITY = "S2";

/** Live sessions: sockets named `<pid>.sock` whose pid answers `kill(pid, 0)`. A background session's socket (no numeric name) is not counted. */
export function liveSockets({ sockDir = SOCK_DIR, list = readdirSync, alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } } } = {}) {
  let names;
  try {
    names = list(sockDir);
  } catch (e) {
    return { ok: false, why: `${sockDir} could not be read (${e.code ?? e.message})` };
  }
  const pids = names.map((n) => /^(\d+)\.sock$/.exec(n)?.[1]).filter(Boolean).map(Number);
  return { ok: true, live: pids.filter((p) => alive(p)).length, sockets: pids.length, dir: path.basename(sockDir) };
}

export function checkSessionRoles({ reporter, stateDirPath = stateDir(), io = {}, sockets = liveSockets } = {}) {
  reporter.header("# Session roles");
  let roles;
  try {
    roles = readRoles(stateDirPath);
  } catch (e) {
    reporter.warn("session roles unreadable", `roles.json: ${e.message}; sessions are told nothing about a coordinator`);
    return { vacant: null };
  }
  if (!roles) {
    reporter.info("session roles", "none recorded (propagate sessions role <id> coordinator --scope <repos> --apply)");
    return { vacant: null };
  }
  const coordinators = roles.claims.filter((c) => c.role === "coordinator");
  if (!coordinators.length) {
    reporter.info("session roles", `${roles.claims.length} role(s) recorded, none a coordinator`);
    return { vacant: null };
  }
  const seen = sockets();
  let vacant = false;
  for (const c of coordinators) {
    const scope = c.scope.join(" + ");
    if (isHeld(c, io)) {
      reporter.info("coordinator role", `held for ${scope} by ${c.name || "an unnamed session"} (pid and socket live)`);
      continue;
    }
    vacant = true;
    if (!seen.ok) reporter.inconclusive("coordinator role vacant", `vacant for ${scope}, but the live sessions could not be counted: ${seen.why}`);
    else if (seen.live > 0) reporter.warn("coordinator role vacant", `vacant for ${scope} while ${seen.live} Claude session(s) are live (counted from live pids with a socket): they are told to file on the hub board. Claim it: propagate sessions role <id> coordinator --scope ${c.scope.join(",")} --apply`);
    else reporter.info("coordinator role", `vacant for ${scope}; no live Claude session, so nothing is misrouted`);
  }
  return { vacant };
}
