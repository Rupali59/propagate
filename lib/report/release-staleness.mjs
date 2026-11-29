/**
 * lib/report/release-staleness.mjs — how much merged work sits unreleased (#454, second half).
 *
 * VERSION once sat at one number for 53 commits and a week; the first half of #454 made `release --check` refuse a
 * wrong bump, and this is the other half: `propagate waiting` shows a release row when the work since the last
 * version tag passes `maxCommits` commits OR `maxDays` days.
 *
 * Local git only, read-only (`readOnlyGitEnv`), cheap enough to run on every `waiting` call. The answer is never a
 * silent "fresh": no tag, or a git call that fails, is `{error}` and `waiting` turns it into a row
 * (rule:discernment-checks §2).
 */
import { spawnSync } from "node:child_process";
import { readOnlyGitEnv } from "../core/git-env.mjs";
import { classify, nextVersion, requiredBump } from "../core/release-kind.mjs";
import { ALIAS_PREFIX, cmpVersion, listVersionTags } from "../core/release-tags.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const SEP = "\x1e";

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: readOnlyGitEnv(), maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? "").replace(/\n$/, ""), err: (r.stderr ?? "").trim() || (r.error ? r.error.message : "") };
}

/**
 * @param {string} cwd a checkout of the repo
 * @param {{now?: number, maxCommits?: number, maxDays?: number}} [opts]
 * @returns {{stale: boolean, commits: number, oldest: string|null, days: number, tag: string, ref: string, kind: string, next: string|null}|{error: string}}
 */
export function releaseStaleness(cwd, { now = Date.now(), maxCommits = 10, maxDays = 7 } = {}) {
  const all = listVersionTags(cwd);
  if (!all.ok) return { error: `could not list version tags: ${all.reason}` };
  // Release candidates are not releases; the newest plain version is the baseline, the propagate-v alias preferred.
  const plain = all.tags.filter((t) => !t.version.includes("-"));
  if (!plain.length) return { error: "no version tag found (v* or propagate-v*), so there is no release to measure from" };
  plain.sort((a, b) => cmpVersion(b.version, a.version) || (a.prefix === ALIAS_PREFIX ? -1 : 1));
  const tag = plain[0];

  const remote = git(cwd, ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]);
  const ref = remote.ok ? "origin/main" : "main";
  const range = `${tag.name}..${ref}`;
  const count = git(cwd, ["rev-list", "--count", "--no-merges", range]);
  if (!count.ok) return { error: `git rev-list ${range} failed: ${count.err || "no output"}` };
  const commits = Number.parseInt(count.out, 10);
  if (!Number.isFinite(commits)) return { error: `git rev-list ${range} printed ${JSON.stringify(count.out)}, not a count` };

  const log = git(cwd, ["log", "--no-merges", `--format=%cI${SEP}%B${SEP}${SEP}`, range]);
  if (!log.ok) return { error: `git log ${range} failed: ${log.err || "no output"}` };
  const entries = log.out.split(`${SEP}${SEP}`).map((e) => e.replace(/^\n+/, "")).filter(Boolean);
  const dates = [];
  const messages = [];
  for (const e of entries) {
    const i = e.indexOf(SEP);
    if (i === -1) continue;
    const t = Date.parse(e.slice(0, i));
    if (Number.isFinite(t)) dates.push(t);
    messages.push(e.slice(i + 1).trim());
  }
  const oldestMs = dates.length ? Math.min(...dates) : null;
  const days = oldestMs === null ? 0 : Math.max(0, (now - oldestMs) / DAY_MS);

  const kind = requiredBump(tag.version, classify(messages));
  const next = kind === "none" ? null : nextVersion(tag.version, kind);
  const stale = commits > maxCommits || days > maxDays;
  return { stale, commits, oldest: oldestMs === null ? null : new Date(oldestMs).toISOString(), days, tag: tag.name, ref, kind, next };
}

/**
 * The `waiting` row for a staleness result: none when fresh, a row when stale, and a row saying it could not be
 * measured on an error (never dropped).
 * @returns {object[]}
 */
export function releaseRows(res) {
  if (res.error) {
    return [{ kind: "release", what: `release staleness could not be measured: ${res.error}`, url: "docs/RELEASE.md", recommendation: "fix the cause above, then re-run `propagate waiting`; until then nothing says whether a release is overdue", answer: "defer" }];
  }
  if (!res.stale) return [];
  const bump = res.next ?? "no version bump (no feat/fix commit)";
  return [{
    kind: "release",
    what: `${res.commits} commits over ${Math.floor(res.days)} days since ${res.tag}; next release is ${res.kind}`,
    url: "docs/RELEASE.md",
    recommendation: res.next ? `cut v${res.next} (docs/RELEASE.md; release notes --write --version ${res.next})` : `cut a release (docs/RELEASE.md): ${bump}`,
    answer: "approve",
  }];
}
