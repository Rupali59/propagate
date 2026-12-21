/**
 * ack.mjs — `propagate broadcast ack <owner/repo#N> "<line>" | --declined "<reason>"` (propagate#267, ack gate).
 *
 * The acknowledgement is a COMMENT on the child issue, so the coordinator reads it where it works. The comment carries a
 * marker first line and NO session id (a session id never goes to GitHub); the id lives only in the local
 * `$STATE/broadcast/acks-YYYY-MM.jsonl` row. Order of effects: every refusal first, then the GitHub write, then the local
 * row, so a failed post leaves the state dir untouched and the gate keeps blocking.
 *
 * Exit codes: 0 acknowledged; 1 refused (no session, ref not an open child, wrong checkout, bad line, forbidden literal);
 * 2 usage error or GitHub / the scrub could not run (nothing posted, nothing written).
 */
import { ACK_MARKER, appendAck, readCheckoutsCache, repoOfDir } from "./deliver.mjs";
import { firstLine, makeGh, readJson } from "./gh.mjs";
import { readIndex } from "./index.mjs";
import { gate, loadIdentity } from "./new.mjs";

const REF_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const MARKER_START_RE = /^<!-- propagate-broadcast-ack kind=(ack|nack) -->/;

/**
 * @param {object} o
 * @param {string} o.ref owner/repo#N
 * @param {string} o.line the sentence (ack) or the reason (declined)
 * @param {boolean} [o.declined]
 * @param {string|null} o.session
 * @param {string} o.cwd
 * @param {string} o.stateDirPath
 * @param {Function|string} [o.gh]
 * @param {number} [o.now]
 * @param {Function} [o.git] tests inject
 * @returns {{code: 0|1|2, message: string}}
 */
export function ackChild({ ref, line, declined = false, session, cwd, stateDirPath, gh, now = Date.now(), git }) {
  const refuse = (message, code = 1) => ({ code, message });
  if (!session) return refuse("no session id: pass --session <id> or run it inside a Claude Code session (CLAUDE_CODE_SESSION_ID)");
  const m = REF_RE.exec(String(ref ?? ""));
  if (!m) return refuse(`"${ref}" is not owner/repo#N`, 2);
  const text = String(line ?? "").trim();
  if (!text || /[\r\n]/.test(text)) return refuse(declined ? "--declined needs one non-blank line (the reason)" : "the acknowledgement must be one non-blank line: what you will do, and what waits for the user");
  const [, repo, num] = m;
  const kind = declined ? "nack" : "ack";

  let index;
  try {
    index = readIndex(stateDirPath);
  } catch (e) {
    return refuse(`the local broadcast index is unreadable (${e.message}); run propagate broadcast status`, 2);
  }
  const child = Object.values(index?.parents ?? {}).flatMap((p) => p.children ?? []).find((c) => c.state !== "closed" && `${c.repo}#${c.number}`.toLowerCase() === `${repo}#${num}`.toLowerCase());
  if (!child) return refuse(`${repo}#${num} is not an open broadcast child in the local index; run propagate broadcast status to refresh it`);
  let cache;
  try {
    cache = readCheckoutsCache(stateDirPath);
  } catch (e) {
    return refuse(`the checkouts cache is unreadable (${e.message})`, 2);
  }
  const here = repoOfDir(cwd, cache, { git });
  if (!here || here.toLowerCase() !== String(child.repo).toLowerCase()) return refuse(`this directory is ${here ? `a checkout of ${here}` : "not a known checkout"}; run the ack from a checkout of ${child.repo}`);

  const run = makeGh(gh);
  const vis = readJson(run, ["repo", "view", child.repo, "--json", "visibility"], `gh repo view ${child.repo}`);
  if (!vis.ok) return refuse(vis.error, 2);
  const isPublic = String(vis.json?.visibility ?? "").toUpperCase() === "PUBLIC";
  const date = new Date(now).toISOString().slice(0, 10);
  const sentence = declined ? `NACK ${child.repo}#${child.number} (${date}) declined: ${text}` : `ACK ${child.repo}#${child.number} (${date}): ${text}`;
  let posted = sentence;
  if (isPublic) {
    // The scrub gate runs on the whole sentence, not only the user's part.
    const g = gate({ title: "", body: sentence }, true, () => loadIdentity(stateDirPath));
    if (g.held?.startsWith("no-identity-map")) return refuse(`cannot scrub, nothing posted (${g.held})`, 2);
    if (g.held) return refuse(`rephrase: ${g.held}`);
    posted = g.body;
  }

  const cur = readJson(run, ["issue", "view", String(child.number), "-R", child.repo, "--json", "comments"], `gh issue view ${child.repo}#${child.number}`);
  if (!cur.ok) return refuse(cur.error, 2);
  const comments = Array.isArray(cur.json?.comments) ? cur.json.comments : [];
  let newest = null;
  for (const c of comments) {
    const mm = MARKER_START_RE.exec(String(c?.body ?? ""));
    if (mm) newest = mm[1];
  }
  let note = "already acknowledged on the issue; recorded locally";
  if (newest !== kind) {
    const r = run(["issue", "comment", String(child.number), "-R", child.repo, "--body", `${ACK_MARKER}${kind} -->\n${posted}`]);
    if (r.status !== 0) return refuse(`gh issue comment ${child.repo}#${child.number}: ${firstLine(r.stderr || r.stdout) || `gh exited ${r.status}`}; nothing recorded, the gate stays on`, 2);
    note = "comment posted";
  }
  try {
    appendAck(stateDirPath, { ts: new Date(now).toISOString(), session_id: session, child: `${child.repo}#${child.number}`, kind, line: text });
  } catch (e) {
    return refuse(`the comment is posted but the local row could not be written (${e.message}); run propagate broadcast status`, 2);
  }
  return { code: 0, message: `${declined ? "declined" : "acknowledged"} ${child.repo}#${child.number} (${note})` };
}
