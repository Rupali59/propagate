/**
 * lib/lanes/prune.mjs — delete the live-lane records nobody will ever close (propagate#647, folds #634).
 *
 * A record is pruned when its parent session is gone (`parentAlive`), or, with no parent recorded, when it is older than
 * seven days. Its test-queue units are released BEFORE it is deleted. Every prune is a row in `<state>/lanes/pruned.jsonl`
 * saying which of the two failures it was: a cost row exists for the agent, so the stop hook fired and the delete failed
 * (`delete-failed`), or no stop hook ever fired (`stop-never-fired`), with any matching `lanes/errors.log` line.
 */
import { appendFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { liveDir, parentAlive as parentAliveDefault, safeId } from "./live.mjs";

export const ORPHAN_RECORD_MS = 7 * 24 * 3600000;

const lines = (file) => {
  try { return readFileSync(file, "utf8").split("\n"); } catch { return []; }
};

function hasCostRow(stateDir, id) {
  let files = [];
  try { files = readdirSync(path.join(stateDir, "costs")).filter((f) => f.endsWith(".jsonl")); } catch { return false; }
  return files.some((f) => lines(path.join(stateDir, "costs", f)).some((l) => l.includes(`"agent_id":"${id}"`)));
}

/** @returns {{pruned: string, verdict: string}[]} */
export function pruneDeadLanes(stateDir, { now = Date.now(), parentAlive = parentAliveDefault, release = () => ({ ok: true }) } = {}) {
  const dir = liveDir(stateDir);
  let names;
  try { names = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out = [];
  for (const n of names) {
    let e;
    try { e = JSON.parse(readFileSync(path.join(dir, n), "utf8")); } catch { continue; } // unreadable: left for a person
    const id = safeId(e?.agent_id);
    if (!id || n !== `${id}.json`) continue;
    const dead = typeof e.parent_pid === "number" ? !parentAlive(e) : now - Date.parse(e.started) > ORPHAN_RECORD_MS;
    if (!dead) continue;
    const verdict = hasCostRow(stateDir, id) ? "delete-failed" : "stop-never-fired";
    const errors = lines(path.join(stateDir, "lanes", "errors.log")).filter((l) => l.includes(id)).slice(-3);
    const row = { ts: new Date(now).toISOString(), pruned: id, verdict, ...(errors.length ? { errors } : {}) };
    if (typeof e.holder === "string" && e.holder) {
      const r = release({ holder: e.holder });
      Object.assign(row, { holder: e.holder, released: r?.ok === true });
    }
    rmSync(path.join(dir, n), { force: true });
    appendFileSync(path.join(stateDir, "lanes", "pruned.jsonl"), JSON.stringify(row) + "\n");
    out.push({ pruned: id, verdict });
  }
  return out;
}
