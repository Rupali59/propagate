/**
 * `propagate broadcast new|status` (phase 1 of propagate#267, "Record").
 *
 * WITHOUT --apply `broadcast new` WRITES NOTHING: the only gh calls are reads (`repo view`, `issue list`). Every write
 * is in lib/broadcast/new.mjs `applyBroadcast`, which this file reaches only behind --apply.
 *
 * EXIT CODES. new: 0 planned or applied clean; 1 apply finished with a problem (a held child, a failed link, a child
 * missing from the read-back); 2 usage error, nothing to broadcast, or GitHub could not be read. status: 0 read;
 * 2 could not read GitHub (never 0).
 *
 * WHAT IT WRITES LOCALLY (phase 2): `$STATE/broadcast/index.json`, the open children the SessionStart hook reads. `status`
 * with no number and `day open` replace it from ONE GraphQL search; `status <n>` and `new --apply` only merge their own
 * parent. A failed refresh leaves the old file and is reported on stderr, never as the command's exit code.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { HUB_ROOT } from "../lib/core/config.mjs";
import { stateDir } from "../lib/core/paths.mjs";
import { parseGithubRemote } from "../lib/tasks/plan.mjs";
import { applyBroadcast, planBroadcast } from "../lib/broadcast/new.mjs";
import { childGoal, childTitle, groomingBody, groupItemFields } from "../lib/broadcast/model.mjs";
import { ackOf, readStatus, renderStatus } from "../lib/broadcast/status.mjs";
import { foldShown, mergeParent, readIndex, refreshIndex, writeIndex } from "../lib/broadcast/index.mjs";
import { ackChild } from "../lib/broadcast/ack.mjs";
import { readAcks } from "../lib/broadcast/deliver.mjs";
import { readRoles } from "../lib/sessions/roles-read.mjs";
import { parseGoalsFile, goalId } from "../lib/report/goals.mjs";
import { readCheckouts } from "../lib/sessions/resolve.mjs";
import { ghFetcher } from "./sprint.mjs";

const USAGE_NEW = "usage: propagate broadcast new --title <t> --goal G<n> (--from goals-check | --to <owner/repo>[,...] --body-file <f>) [--hub <owner/repo>] [--apply] [--json]";
const USAGE_STATUS = "usage: propagate broadcast status [<hub-issue#>] [--hub <owner/repo>] [--json]";
const USAGE_ACK = "usage: propagate broadcast ack <owner/repo#N> (\"<one line: what you will do, and what waits for the user>\" | --declined \"<reason>\") [--session <id>]";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function flagValue(argv, name) {
  const i = argv.indexOf(name);
  if (i === -1) return { present: false };
  const v = argv[i + 1];
  return !v || v.startsWith("--") ? { present: true, missing: true } : { present: true, value: v };
}

/** The workspace repo of the hub root, from its origin remote. null when it cannot be derived. */
export function hubRepoOf(root = HUB_ROOT) {
  if (!root) return null;
  const r = spawnSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8", timeout: 15000 });
  return r.status === 0 ? parseGithubRemote(r.stdout) : null;
}

/** The owner of the hub repo (the GitHub login the one search covers), or null. */
export function hubOwnerOf(root = HUB_ROOT) {
  return hubRepoOf(root)?.split("/")[0] ?? null;
}

const sidecarField = (text, key) => new RegExp(`^${key}:\\s*["']?([^\\s"'#]+)`, "m").exec(text)?.[1] ?? null;
const remoteRepo = (remote) => /github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(String(remote ?? ""))?.[1]?.toLowerCase() ?? null;

/**
 * The state directory of `repo`'s project. A state dir is named for its PROJECT, which is not always the checkout's
 * folder (`astro-practice-astro-darpan` is state `astro-darpan`), so the join is the `.sidecar.yml` each state dir carries:
 * its `remote` against the repo, then its `repo_root` against the checkout's folder. State roots are the
 * `propagation/state` of the checkout itself (a workspace repo) and of every ancestor (a vault that is its own workspace has none of its own), then the hub.
 * Every root that holds a match is returned, nearest first: a vault that is its own workspace has a `state/workspace` naming
 * its own repo, while its GOALS.md lives in the parent workspace's `state/<project>/`.
 * @returns {{stateRoot:string, stateDir:string, via:string}[]}
 */
function stateDirOfRepo(repo, checkoutPath, hubRoot) {
  const roots = [];
  for (let d = checkoutPath; ; d = path.dirname(d)) {
    roots.push(path.join(d, "propagation", "state"));
    if (d === path.dirname(d)) break;
  }
  if (hubRoot) roots.push(path.join(hubRoot, "propagation", "state"));
  const folder = path.basename(checkoutPath);
  const out = [];
  for (const stateRoot of roots) {
    let names;
    try {
      names = readdirSync(stateRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      continue;
    }
    const side = names.map((n) => {
      try {
        const t = readFileSync(path.join(stateRoot, n, ".sidecar.yml"), "utf8");
        return { n, remote: remoteRepo(sidecarField(t, "remote")), root: sidecarField(t, "repo_root") };
      } catch {
        return { n, remote: null, root: null };
      }
    });
    const hit = side.find((x) => x.remote === repo.toLowerCase()) ?? side.find((x) => !x.remote && x.root === folder);
    if (hit) out.push({ stateRoot, stateDir: path.join(stateRoot, hit.n), via: "sidecar" });
    else {
      const byName = names.find((n) => n === folder);
      if (byName) out.push({ stateRoot, stateDir: path.join(stateRoot, byName), via: "folder name" });
    }
  }
  return out;
}

/**
 * The active goals of the project holding `repo`'s checkout, WITH the reason when there are none to give.
 * `{ids: string[]}` (possibly empty: the file was read and no goal is active) or `{ids: null, why}`: no checkout, no
 * state dir, no GOALS.md, or a GOALS.md that is there and unreadable are four different facts (rule:discernment-checks §2).
 * File order: the project's GOALS.md, then `state/workspace/GOALS.md` beside it.
 */
export function activeGoalsOf(repo, { stateDirPath = stateDir(), hubRoot = HUB_ROOT } = {}) {
  const hit = readCheckouts(stateDirPath)?.checkouts.find((c) => c.repo && c.repo.toLowerCase() === repo.toLowerCase());
  if (!hit) return { ids: null, why: `${repo} has no checkout in the sessions cache` };
  const st = stateDirOfRepo(repo, hit.path, hubRoot);
  if (!st.length) return { ids: null, why: `no propagation/state directory holds ${repo}'s project` };
  const files = [...new Set([...st.map((x) => path.join(x.stateDir, "GOALS.md")), ...st.map((x) => path.join(x.stateRoot, "workspace", "GOALS.md"))])];
  const f = files.find((x) => existsSync(x));
  if (!f) return { ids: null, why: `no GOALS.md in ${files.join(" or ")}` };
  const parsed = parseGoalsFile(f);
  if (parsed.unread) return { ids: null, why: `GOALS.md unreadable: ${parsed.reason} (${f})` };
  return { ids: parsed.entries.filter((e) => e.active).map(goalId) };
}

/** ids or null; `activeGoalsOf` says why. */
export function defaultActiveGoals(repo, opts) {
  return activeGoalsOf(repo, opts).ids;
}

/** The child's goal when its items carry no evidence: `{goal, why}`. The workspace's single active goal, else null with the reason. */
function singleActiveGoal(repo, inject) {
  let r;
  try {
    r = inject.activeGoals ? { ids: inject.activeGoals(repo) } : activeGoalsOf(repo, { stateDirPath: inject.stateDirPath ?? stateDir() });
  } catch (e) {
    r = { ids: null, why: `lookup failed: ${e.message}` };
  }
  const ids = r.ids;
  if (Array.isArray(ids) && ids.length === 1 && /^G\d+$/.test(ids[0])) return { goal: ids[0], why: null };
  const why = r.why ?? (Array.isArray(ids) ? (ids.length ? `${ids.length} active goals in its GOALS.md, none chosen` : "no active goal in its GOALS.md") : "no goals found");
  return { goal: null, why };
}

/** Run `goals check --json` and return its parsed output. Injectable. */
async function defaultGoalsCheck() {
  const { checkCmd } = await import("./goals.mjs");
  const lines = [];
  const errs = [];
  const code = await checkCmd(["--json"], { out: (s) => lines.push(s), err: (s) => errs.push(s) });
  return { code, stdout: lines.join("\n"), stderr: errs.join("\n") };
}

/**
 * @param {string[]} argv everything after `broadcast`
 * @param {object} [inject] tests: gh, hub, stateDirPath, goalsCheck, readBody, now, io
 */
export async function broadcastCmd(argv = [], inject = {}) {
  const io = inject.io ?? console;
  const sub = argv[0];
  if (sub === "new") return newCmd(argv.slice(1), inject, io);
  if (sub === "status") return await statusCmd(argv.slice(1), inject, io);
  if (sub === "ack") return ackCmd(argv.slice(1), inject, io);
  io.error(`broadcast: ${sub ? `unknown subcommand "${sub}"` : "missing subcommand"}`);
  io.error(USAGE_NEW);
  io.error(USAGE_STATUS);
  io.error(USAGE_ACK);
  return 2;
}

/** `broadcast ack`: see lib/broadcast/ack.mjs. */
function ackCmd(rest, inject, io) {
  const bad = (m) => {
    io.error(`broadcast ack: ${m}`);
    io.error(USAGE_ACK);
    return 2;
  };
  const pos = [];
  let declined = null;
  let session = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--declined" || a === "--session") {
      const v = rest[i + 1];
      if (v === undefined || (v.startsWith("--") && v !== "--")) return bad(`${a} needs a value`);
      if (a === "--declined") declined = v;
      else session = v;
      i++;
    } else if (a.startsWith("--")) return bad(`unknown argument ${a}`);
    else pos.push(a);
  }
  if (declined !== null ? pos.length !== 1 : pos.length !== 2) return bad(declined !== null ? "give the ref and --declined \"<reason>\"" : "give the ref and one quoted line");
  const r = ackChild({ ref: pos[0], line: declined ?? pos[1], declined: declined !== null, session: session ?? inject.session ?? process.env.CLAUDE_CODE_SESSION_ID ?? null, cwd: inject.cwd ?? process.cwd(), stateDirPath: inject.stateDirPath ?? stateDir(), gh: inject.gh, now: inject.now, git: inject.git });
  (r.code === 0 ? io.log : io.error)(`broadcast ack: ${r.message}`);
  return r.code;
}

async function newCmd(rest, inject, io) {
  const fail = (m) => {
    io.error(`broadcast new: ${m}`);
    io.error(USAGE_NEW);
    return 2;
  };
  const known = new Set(["--title", "--goal", "--from", "--to", "--body-file", "--hub", "--apply", "--json"]);
  const valued = new Set(["--title", "--goal", "--from", "--to", "--body-file", "--hub"]);
  for (let i = 0; i < rest.length; i++) {
    if (!known.has(rest[i])) return fail(`unknown argument ${rest[i]}`);
    if (valued.has(rest[i])) i++;
  }
  const get = (n) => flagValue(rest, n);
  for (const n of valued) if (get(n).missing) return fail(`${n} needs a value`);
  const title = get("--title").value;
  const goal = get("--goal").value;
  if (!title) return fail("--title is required");
  if (!goal || !/^G\d+$/.test(goal)) return fail("--goal G<n> is required, for example G3");
  const from = get("--from").value;
  const to = get("--to").value;
  const bodyFile = get("--body-file").value;
  if (from && to) return fail("--from and --to are alternatives, not a pair");
  if (!from && !to) return fail("name the population: --from goals-check or --to <owner/repo>[,...]");
  if (from && from !== "goals-check") return fail(`--from ${from} is not a source (only goals-check)`);
  if (to && !bodyFile) return fail("--to needs --body-file <f>: the body each child carries");
  if (from && bodyFile) return fail("--body-file belongs to --to; --from goals-check writes its own body");
  const apply = rest.includes("--apply");
  const asJson = rest.includes("--json");

  const hub = get("--hub").value ?? inject.hub ?? hubRepoOf();
  if (!hub || !REPO_RE.test(hub)) return fail("could not resolve the hub repo from the hub root's origin; pass --hub <owner/repo>");

  let children;
  if (from) {
    const gc = await (inject.goalsCheck ?? defaultGoalsCheck)();
    if (gc.code === 2) {
      io.error(`broadcast new: goals check could not run: ${String(gc.stderr || "").trim().split("\n")[0] || "exit 2"}`);
      return 2;
    }
    let parsed;
    try {
      parsed = JSON.parse(gc.stdout);
    } catch {
      io.error("broadcast new: goals check --json output was not JSON, so nothing is broadcast");
      return 2;
    }
    const { groups, unparsed } = groupItemFields(parsed.violations);
    for (const u of unparsed) io.error(`broadcast new: item-fields subject not owner/repo#n, skipped: ${u}`);
    if (groups.size === 0) {
      io.error("broadcast new: nothing to broadcast: goals check reports no item-fields violation");
      return 2;
    }
    // Each child serves the goal its items carry (the dispatch snapshot), falling back to --goal.
    let snap = inject.snapshotItems;
    if (snap === undefined) {
      try {
        snap = JSON.parse(readFileSync(`${stateDir()}/day/items.json`, "utf8")).items ?? {};
      } catch {
        snap = {};
        io.error("broadcast new: no dispatch snapshot (run propagate day open); a child with no item evidence takes its workspace's single active goal, else Goal is unset");
      }
    }
    children = [...groups].map(([repo, items]) => {
      const ev = childGoal(repo, items, snap, goal);
      const sg = ev ? { goal: ev, why: null } : singleActiveGoal(repo, inject);
      const g = sg.goal;
      return { repo, goalWhy: sg.why, goal: g, title: childTitle(title, repo), body: groomingBody({ parentTitle: title, goal: g, repo, items }) };
    });
  } else {
    const repos = to.split(",").map((r) => r.trim()).filter(Boolean);
    const bad = repos.find((r) => !REPO_RE.test(r));
    if (!repos.length || bad) return fail(`--to needs owner/repo values${bad ? `; "${bad}" is not one` : ""}`);
    let body;
    try {
      body = (inject.readBody ?? ((f) => readFileSync(f, "utf8")))(bodyFile);
    } catch (e) {
      return fail(`--body-file unreadable: ${e.message}`);
    }
    children = [...new Set(repos)].map((repo) => { const sg = singleActiveGoal(repo, inject); return { repo, goal: sg.goal, goalWhy: sg.why, title: childTitle(title, repo), body }; });
  }

  let roles = null;
  try {
    roles = inject.roles !== undefined ? inject.roles : readRoles(inject.stateDirPath ?? stateDir());
  } catch (e) {
    io.error(`broadcast new: roles.json could not be read (${e.message}); the coordinator-scope check was skipped`);
  }
  const plan = planBroadcast({ title, goal, hub, children, stateDirPath: inject.stateDirPath ?? stateDir(), gh: inject.gh, roles });
  if (!plan.ok) {
    io.error(`broadcast new: ${plan.error}`);
    return 2;
  }

  if (!apply) {
    if (asJson) io.log(JSON.stringify({ mode: "dry-run", ...plan }, null, 2));
    else renderPlan(plan, io);
    return 0;
  }
  const res = applyBroadcast(plan, { gh: inject.gh });
  mergeAfterApply(plan, res, inject, io);
  if (asJson) io.log(JSON.stringify({ mode: "apply", ...res }, null, 2));
  else renderApply(res, io);
  return res.ok ? 0 : 1;
}

/** Merge the new parent's read-back into the index: only its own entry, the rest untouched. Never fails the command. */
function mergeAfterApply(plan, res, inject, io) {
  if (!res.parent || !res.subs) return;
  try {
    const dir = inject.stateDirPath ?? stateDir();
    const children = res.subs.map((c) => ({ repo: /\/repos\/([^/]+\/[^/]+)$/.exec(String(c.repository_url ?? ""))?.[1], number: c.number, title: String(c.title ?? ""), state: c.state === "closed" ? "closed" : "open", goal: plan.children.find((p) => p.repo.toLowerCase() === /\/repos\/([^/]+\/[^/]+)$/.exec(String(c.repository_url ?? ""))?.[1]?.toLowerCase())?.goal ?? null })).filter((c) => c.repo);
    writeIndex(mergeParent(readIndex(dir), `${plan.hub}#${res.parent.number}`, { title: plan.parent.title, children }, inject.now ?? Date.now()), dir);
  } catch (e) {
    io.error(`broadcast new: the local index was not updated: ${e.message}`);
  }
}

function renderPlan(plan, io) {
  io.log("broadcast new: DRY RUN (nothing is created; gh is used for reads only). Add --apply to write.");
  const p = plan.parent;
  io.log(`\nparent in ${p.repo}: ${p.title}  labels=${p.labels.join(",")}  ${p.existing ? `REUSE #${p.existing.number}` : "create"}${p.held ? `  HELD ${p.held}` : ""}`);
  for (const l of p.body.split("\n")) io.log(`    ${l}`);
  for (const c of plan.children) {
    io.log(`\nchild in ${c.repo}: ${c.title}  ${c.existing ? `REUSE #${c.existing.number}` : "create"}${c.held ? `  HELD ${c.held}` : ""}`);
    io.log(`    Goal: ${c.goal ?? `not set${c.goalWhy ? ` (${c.goalWhy})` : ""}`}`);
    io.log(`    board fields: Priority=P1 Model=${c.model}${c.goal ? ` Goal=${c.goal}` : ""}  (only if the repo has exactly one open board)`);
    for (const l of c.body.split("\n")) io.log(`    ${l}`);
  }
}

function renderApply(res, io) {
  if (res.parent) io.log(`parent ${res.parent.created ? "created" : "reused"}: ${res.parent.url}`);
  for (const c of res.children) {
    io.log(`child ${c.repo}: ${c.held ? `HELD ${c.held}` : `${c.created ? "created" : "reused"} ${c.url ?? "(no url)"}${c.linked ? ", linked" : ", NOT linked"}${c.board ? `, board ${c.board.status}: ${c.board.note}` : ""}`}`);
  }
  for (const p of res.problems) io.error(`problem: ${p}`);
  io.log(res.ok ? "applied and read back: every child is in the parent's sub-issues" : `${res.problems.length} problem(s); see above`);
}

async function statusCmd(rest, inject, io) {
  const valued = new Set(["--hub"]);
  let number = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--json") continue;
    if (valued.has(a)) {
      if (!rest[i + 1] || rest[i + 1].startsWith("--")) {
        io.error(`broadcast status: ${a} needs a value`);
        return 2;
      }
      i++;
      continue;
    }
    if (/^\d+$/.test(a) && number === null) number = Number(a);
    else {
      io.error(`broadcast status: unexpected argument ${a}`);
      io.error(USAGE_STATUS);
      return 2;
    }
  }
  const hub = flagValue(rest, "--hub").value ?? inject.hub ?? hubRepoOf();
  if (!hub || !REPO_RE.test(hub)) {
    io.error("broadcast status: could not resolve the hub repo from the hub root's origin; pass --hub <owner/repo>");
    return 2;
  }
  const now = inject.now ?? Date.now();
  const res = readStatus({ hub, number, gh: inject.gh, now });
  if (!res.ok) {
    io.error(`broadcast status: could not read GitHub: ${res.error}`);
    return 2;
  }
  const dir = inject.stateDirPath ?? stateDir();
  await updateIndex({ number, hub, res, dir, inject, io, now });
  let shown = null;
  let shownRead = true;
  try {
    shown = foldShown(dir).byChild;
  } catch (e) {
    shownRead = false;
    io.error(`broadcast status: the shown record could not be read (${e.message}); the shown column says "not read"`);
  }
  let index = null;
  try {
    index = readIndex(dir);
  } catch {
    // an unreadable index only removes the cause wording
  }
  let acks = [];
  try {
    acks = readAcks(dir);
  } catch (e) {
    io.error(`broadcast status: the local ack record could not be read (${e.message})`);
  }
  if (rest.includes("--json")) {
    const withShown = { ...res, shownRead, broadcasts: res.broadcasts.map((b) => ({ ...b, children: b.children.map((c) => ({ ...c, shown: shown ? shownFact(shown, c) : null, acked: c.state === "open" ? ackOf(c, index, acks) : null })) })) };
    io.log(JSON.stringify(withShown, null, 2));
  } else for (const l of renderStatus(res, hub, { shown, shownRead, index, now, acks })) io.log(l);
  return 0;
}

const shownFact = (shown, c) => shown.get(`${c.repo}#${c.number}`.toLowerCase()) ?? null;

/** No number: replace the index from ONE search. A number: merge only that parent. A failure is a line, never an exit. */
async function updateIndex({ number, hub, res, dir, inject, io, now }) {
  try {
    if (number !== null) {
      const b = res.broadcasts[0];
      if (!b.open) return void io.error(`broadcast status: #${number} was not merged into the index: the issue is not open`);
      if (!b.labelled) return void io.error(`broadcast status: #${number} was not merged into the index: it has no "broadcast" label, so it is not a broadcast`);
      writeIndex(mergeParent(readIndex(dir), `${hub}#${number}`, { title: b.title, children: b.children.filter((c) => c.state === "open") }, now), dir);
      return;
    }
    const owner = inject.broadcastOwner === undefined ? hubOwnerOf() : inject.broadcastOwner;
    if (!owner) return void io.error("broadcast status: the local index was not refreshed (no owner could be derived from the hub's origin)");
    let previous = null;
    try {
      previous = readIndex(dir);
    } catch {
      // an unreadable old index has no acks to carry
    }
    const r = await refreshIndex({ fetcher: inject.fetcher ?? ghFetcher(), owner, now, previous });
    if (!r.ok) return void io.error(`broadcast status: the local index was not refreshed: ${r.error}`);
    writeIndex(r.index, dir, { prune: true });
    if (r.index.truncated) io.error("broadcast status: the index is truncated (more than 50 broadcasts or 100 sub-issues in one): some items are not listed");
  } catch (e) {
    io.error(`broadcast status: the local index was not updated: ${e.message}`);
  }
}
