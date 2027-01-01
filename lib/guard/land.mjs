/**
 * The land gate (propagate#644): landing on the `main` of a repo that DEPLOYS needs the maintainer's word. A lane, or a
 * background session, is denied; a main session gets a permission prompt, and answering it is the word. Every other repo
 * is untouched. Runs inside hooks/background-guard.mjs, which imports it only when the command could land something.
 *
 * DERIVED: the deploying repos come from the hub's deploy registry (lib/guard/registry.mjs), never from a list here.
 *
 * GATED: `gh pr merge`, `gh api` on `pulls/<n>/merge` or a `mergePullRequest` mutation, `git push` that writes main or
 * master, `merge batch land --apply` (a lane is already denied that by #510), and the GitHub MCP tools that merge a PR or
 * write to main. A merge into another base branch (an epic branch) of a deploying repo is gated too: the command does
 * not say its base. A NAMED repo that cannot be classified is treated as deploying; the cwd is never used in its place.
 *
 * NOT SEEN: `eval`, `xargs`, script files, a `cd` to a variable, a query read from a file (`-F query=@f`), the merges
 * API (`repos/o/r/merges`), `gh pr merge` through an alias, and a `push.default` that maps a branch onto main.
 *
 * FAILS OPEN: a registry that cannot be read, or a bug here, writes a row and decides nothing. Builtins only.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { hubRootOf } from "../core/hub-root.mjs";
import { baseName } from "../core/shell.mjs";
import { currentBranch, originRepo } from "../sessions/derive.mjs";
import { gitRoot, isBackgroundSession, logCoordinatorError, mainCheckout } from "./coordinator.mjs";
import { deployingRepos, real } from "./registry.mjs";
import { resolveDir, simpleCommands } from "./walk.mjs";

const MAIN = new Set(["main", "master"]);
const GH_VALUE = new Set(["-R", "--repo", "-t", "--subject", "-b", "--body", "-F", "--body-file", "--field", "-f", "--raw-field", "-A", "--author-email", "--match-head-commit", "-H", "--header", "-X", "--method", "--input", "-q", "--jq", "--template", "-p", "--preview", "--hostname", "--cache"]);
const FIELD = /^(?:-f|-F|--field|--raw-field|--input)(?:=|$)|^-[fF]./;

/** `[host/]owner/repo[.git]` or a GitHub URL as `owner/repo`; anything else is kept as written (it will not classify). */
const slugOf = (v) => {
  const url = /github\.com[:/]([^/\s]+\/[^/\s]+)/.exec(v);
  const s = (url ? url[1] : v).replace(/\.git$/, "").replace(/\/+$/, "");
  return s.split("/").slice(-2).join("/");
};

/** Positionals and the repo flag of a `gh` call. */
function ghArgs(args) {
  const pos = [];
  let repo = null, method = null;
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    const [flag, inline] = a.split(/=(.*)/s);
    if (flag === "-R" || flag === "--repo") repo = inline ?? args[++j] ?? "";
    else if (/^-R./.test(a)) repo = a.slice(2);
    else if (flag === "-X" || flag === "--method") method = inline ?? args[++j] ?? "";
    else if (/^-X./.test(a)) method = a.slice(2);
    else if (GH_VALUE.has(a)) j++;
    else if (!a.startsWith("-")) pos.push(a);
  }
  return { pos, repo, method };
}

/** The landing a `gh` command does, or null. `named` is a repo the command itself names. */
function ghAction(args, env, at) {
  const { pos, repo, method } = ghArgs(args);
  if (args.some((a) => a === "--help" || a === "-h")) return null;
  const named = repo ?? env.GH_REPO ?? null;
  const act = (slug) => ({ dir: at, slug: slug === null ? null : slugOf(slug) });
  if (pos[0] === "pr" && pos[1] === "merge") {
    if (args.includes("--disable-auto")) return null;
    const url = pos.slice(2).map((p) => /github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(p)?.[1]).find(Boolean);
    return act(url ?? named);
  }
  if (pos[0] !== "api") return null;
  if (pos[1] === "graphql") return args.some((a) => a.includes("mergePullRequest")) ? { dir: at, slug: null, unknown: true } : null;
  const m = /(?:^|\.com\/|^\/)repos\/([^/]+)\/([^/]+)\/pulls\/[^/]+\/merge(?:$|\?)/.exec(pos[1] ?? "");
  if (!m) return null;
  const verb = (method ?? (args.some((a) => FIELD.test(a)) ? "POST" : "GET")).toUpperCase();
  if (verb === "GET") return null; // "has it been merged?" is a read
  return act(/^\{|^:/.test(m[1]) ? named : `${m[1]}/${m[2]}`);
}

/** The landing a `git push` does, or null. */
function pushAction(args, at) {
  let dir = at, i = 0;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    if (args[i] === "-C") dir = resolveDir(dir, args[++i]);
    else if (["-c", "--namespace", "--config-env", "--git-dir", "--work-tree"].includes(args[i])) i++;
  }
  if (args[i] !== "push") return null;
  const pos = [];
  let all = false, tags = false;
  for (let j = i + 1; j < args.length; j++) {
    const a = args[j];
    if (a === "-n" || a === "--dry-run" || a === "--help" || a === "-h" || /^-[A-Za-z]*n[A-Za-z]*$/.test(a)) return null;
    if (a === "--all" || a === "--mirror" || a === "--branches") all = true;
    else if (a === "--tags") tags = true;
    else if (["-o", "--push-option", "--repo", "--receive-pack", "--exec"].includes(a)) j++;
    else if (!a.startsWith("-")) pos.push(a);
  }
  if (!dir) return null;
  const refs = pos.slice(1);
  const onMain = () => MAIN.has(currentBranch(dir));
  const writesMain = (ref) => {
    const spec = ref.replace(/^\+/, "");
    const colon = spec.lastIndexOf(":");
    const dst = (colon < 0 ? spec : spec.slice(colon + 1)).replace(/^refs\/heads\//, "");
    return colon < 0 && (dst === "HEAD" || dst === "@") ? onMain() : MAIN.has(dst);
  };
  const lands = all || (refs.length ? refs.some(writesMain) : !tags && onMain());
  return lands ? { dir, slug: null } : null;
}

/** `merge batch land <id> --apply`: the batch file records its repo. */
function batchAction(words, at, stateDirPath) {
  const k = words.findIndex((x, n) => x === "merge" && words[n + 1] === "batch" && words[n + 2] === "land");
  if (k < 0 || !words.includes("--apply")) return null;
  const flag = words.indexOf("--repo");
  let slug = flag >= 0 ? words[flag + 1] ?? null : words.find((x) => x.startsWith("--repo="))?.slice(7) ?? null;
  const id = words.slice(k + 3).find((x) => !x.startsWith("-") && x !== slug);
  if (!slug && id && /^[\w.-]+$/.test(id)) {
    try { slug = JSON.parse(readFileSync(path.join(stateDirPath, "merge-batches", `${id}.json`), "utf8")).repo ?? null; } catch { /* unknown batch */ }
  }
  return slug ? { dir: at, slug: slugOf(slug) } : { dir: at, slug: null, unknown: true };
}

function bashActions(input, { env, stateDirPath, isSub }) {
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const inherited = env.GH_REPO ? { GH_REPO: env.GH_REPO } : {};
  const out = [];
  for (const c of simpleCommands(String(input.tool_input?.command ?? ""), cwd, 0, inherited)) {
    const name = baseName(c.w[c.i]), args = c.w.slice(c.i + 1);
    const hit = name === "gh" ? ghAction(args, c.env, c.at)
      : name === "git" ? pushAction(args, c.at)
      : !isSub && (name === "propagate" || (name === "node" && args.some((a) => baseName(a) === "cli.mjs"))) ? batchAction(args, c.at, stateDirPath)
      : null;
    if (hit) out.push(hit);
  }
  return out;
}

function mcpActions(input) {
  const ti = input.tool_input ?? {};
  if (input.tool_name !== "mcp__github__merge_pull_request" && !MAIN.has(String(ti.branch ?? "").replace(/^refs\/heads\//, ""))) return [];
  return ti.owner && ti.repo ? [{ dir: null, slug: `${ti.owner}/${ti.repo}` }] : [{ dir: null, slug: null, unknown: true }];
}

const checkoutsOf = (stateDirPath, slug) => {
  try {
    const rows = JSON.parse(readFileSync(path.join(stateDirPath, "sessions", "checkouts.json"), "utf8")).checkouts;
    return rows.filter((c) => typeof c?.path === "string" && String(c.repo).toLowerCase() === slug).map((c) => c.path);
  } catch {
    return [];
  }
};

/** Where `dir` stands: `{key}` when its repo deploys, `{unregistered}` when it only looks deployed, else `{}`. */
function classifyDir(dir, reg) {
  const root = dir ? gitRoot(real(dir)) : null;
  if (!root) return {};
  const main = real(mainCheckout(root) ?? root);
  const key = reg.roots.get(main) ?? reg.slugs.get(originRepo(root)?.toLowerCase());
  if (key) return { key };
  return [root, main].some((d) => existsSync(path.join(d, ".vercel", "project.json"))) ? { unregistered: true } : {};
}

/** The same for an action: by the named slug when there is one (`{unclassified}` when nothing here knows it). */
function classify(a, reg, cwd, stateDirPath) {
  if (a.unknown) return { unclassified: true };
  if (a.slug === null) return classifyDir(a.dir, reg);
  const slug = a.slug.toLowerCase();
  if (reg.slugs.has(slug)) return { key: reg.slugs.get(slug) };
  const dirs = checkoutsOf(stateDirPath, slug);
  if (originRepo(cwd)?.toLowerCase() === slug) dirs.push(cwd);
  const seen = dirs.filter((d) => gitRoot(d)).map((d) => classifyDir(d, reg));
  return seen.find((s) => s.key) ?? seen[0] ?? { unclassified: true };
}

/**
 * @returns {{decision: "ask"|"deny"|null, reason?: string, rule: "land-gate", extra: object, rows: object[]}}
 * `rows` are the log rows that are not the decision (a blind registry, an unregistered deploy). No absolute path in any.
 */
export function landGate(input, { env = process.env, stateDirPath, isSub = false } = {}) {
  const none = { decision: null, rule: "land-gate", extra: {}, rows: [] };
  const tool = input?.tool_name === "Bash" ? {} : { tool: input?.tool_name };
  const row = (event, extra = {}) => ({ event, rule: "land-gate", extra: { ...tool, ...extra } });
  try {
    const actions = input.tool_name === "Bash" ? bashActions(input, { env, stateDirPath, isSub }) : mcpActions(input);
    if (!actions.length) return none;
    const reg = deployingRepos(hubRootOf(stateDirPath, env));
    if (reg.blind) return { ...none, rows: [row("blind", { why: reg.blind })] };
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const rows = [];
    let hit = null;
    for (const a of actions) {
      const c = classify(a, reg, cwd, stateDirPath);
      if (c.unregistered) rows.push(row("warn", { why: "vercel project not in the deploy registry" }));
      if (c.key || c.unclassified) hit ??= c;
    }
    if (!hit) return { ...none, rows };
    let unattended = isSub;
    try { unattended ||= isBackgroundSession(input.session_id, stateDirPath); } catch { /* unreadable: ask */ }
    const what = hit.key
      ? `this lands on the main of a deploying repo (${hit.key})`
      : "the repo this merges cannot be told from the command, so it is treated as deploying";
    return {
      decision: unattended ? "deny" : "ask",
      reason: unattended
        ? `${what}: landing on a deploying main needs the maintainer; report and stop`
        : `${what}: it needs the maintainer's word, and approving this prompt is the word`,
      rule: "land-gate",
      extra: { ...tool, ...(hit.key ? { repo_rel: hit.key } : {}) },
      rows,
    };
  } catch (e) {
    logCoordinatorError(stateDirPath, e, "land-gate");
    return { ...none, rows: [row("blind", { why: "error" })] };
  }
}
