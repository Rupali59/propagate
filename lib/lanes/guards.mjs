/**
 * lib/lanes/guards.mjs — the lane-start guards' pure decisions (propagate#463). Called by hooks/dispatch-model.mjs for a
 * CODE lane only (read-only agent types are exempt, decided by the caller from lib/lanes/agent-types.mjs).
 *
 *   disk: free space on the volume of the payload's `cwd`, read with statfs (never summed `du`: APFS clones double-count).
 *         below refuseGiB -> deny, escape `disk_reason: <why>`; below warnGiB -> allow with a warning;
 *         a failed statfs -> allow with a warning naming the failure, never a silent pass.
 *   cap:  live heavy lanes at or above maxHeavy -> deny, escape `lane_cap_reason: <why>`; a registry error -> allow, warned.
 *
 * Limits: config `lanes.disk.warnGiB` / `lanes.disk.refuseGiB` / `lanes.maxHeavy`, env PROPAGATE_LANE_WARN_GIB /
 * PROPAGATE_LANE_REFUSE_GIB / PROPAGATE_LANE_MAX_HEAVY. Precedence env > file > default; an unusable value falls back.
 */
import { ageText } from "./live.mjs";
import { isHeavyAgentType } from "./agent-types.mjs";

export const DEFAULT_LIMITS = Object.freeze({ warnGiB: 40, refuseGiB: 30, maxHeavy: 3 });
const GIB = 1024 ** 3;

const num = (v) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
};

/** @returns {{warnGiB: number, refuseGiB: number, maxHeavy: number}} */
export function laneLimits({ env = process.env, config = {} } = {}) {
  const pick = (e, f, d) => num(env[e]) ?? num(f) ?? d;
  const refuseGiB = pick("PROPAGATE_LANE_REFUSE_GIB", config?.lanes?.disk?.refuseGiB, DEFAULT_LIMITS.refuseGiB);
  const warnGiB = Math.max(pick("PROPAGATE_LANE_WARN_GIB", config?.lanes?.disk?.warnGiB, DEFAULT_LIMITS.warnGiB), refuseGiB);
  const maxHeavy = Math.floor(pick("PROPAGATE_LANE_MAX_HEAVY", config?.lanes?.maxHeavy, DEFAULT_LIMITS.maxHeavy));
  return { warnGiB, refuseGiB, maxHeavy: Math.max(1, maxHeavy) };
}

/** Free GiB from a statfs result, or throws. */
export function freeGiB(statfs, dir) {
  const s = statfs(dir);
  const v = (Number(s?.bavail) * Number(s?.bsize)) / GIB;
  if (!Number.isFinite(v) || v < 0) throw new Error("statfs returned no usable block counts");
  return v;
}

/** @returns {{deny?: string, note?: string}} */
export function diskGuard({ dir, statfs, limits, prompt }) {
  let free;
  try {
    free = freeGiB(statfs, dir);
  } catch (e) {
    return { note: `disk not checked: statfs failed (${e.message}), dispatch allowed` };
  }
  const g = free.toFixed(1);
  if (free < limits.refuseGiB) {
    const reason = /^[ \t]*disk_reason:[ \t]*(\S.*)$/im.exec(prompt)?.[1].trim();
    if (reason) return { note: `disk guard overridden: ${g} GiB free is below ${limits.refuseGiB}, reason: ${reason}` };
    return {
      deny:
        `only ${g} GiB free, below the ${limits.refuseGiB} GiB floor for starting a lane (#463). Free space first: \`/clean\` or ` +
        `\`propagate worktrees --apply\`. To start anyway, add a line \`disk_reason: <why>\` to the prompt.`,
    };
  }
  if (free < limits.warnGiB) return { note: `WARNING: ${g} GiB free, below ${limits.warnGiB} GiB; lanes are refused below ${limits.refuseGiB} (\`/clean\` or \`propagate worktrees --apply\`)` };
  return {};
}

/** @param {{live: object[], unreadable?: string[]}|{error: string}} lanes the liveLanes() result @returns {{deny?: string, note?: string}} */
export function capGuard({ lanes, limits, prompt, noWrite }) {
  if (!lanes || lanes.error) return { note: `lane cap not checked: ${lanes?.error ?? "no registry result"}, dispatch allowed` };
  const heavy = lanes.live.filter((l) => isHeavyAgentType(l.agent_type, noWrite));
  const unread = lanes.unreadable?.length ? ` (${lanes.unreadable.length} unreadable registry file(s) not counted)` : "";
  if (heavy.length >= limits.maxHeavy) {
    const reason = /^[ \t]*lane_cap_reason:[ \t]*(\S.*)$/im.exec(prompt)?.[1].trim();
    const names = heavy.map((l) => `${l.agent_type || "unknown"} ${l.agent_id.slice(0, 8)} (${ageText(l.ageMs)})`).join(", ");
    if (reason) return { note: `lane cap overridden: ${heavy.length} heavy lanes running (cap ${limits.maxHeavy}), reason: ${reason}` };
    return {
      deny:
        `${heavy.length} heavy lanes are already running (cap ${limits.maxHeavy}, #463): ${names}. Wait for one to finish, or add a line ` +
        `\`lane_cap_reason: <why>\` to the prompt.${unread}`,
    };
  }
  return unread ? { note: `lane cap: ${heavy.length}/${limits.maxHeavy} heavy${unread}` } : {};
}
