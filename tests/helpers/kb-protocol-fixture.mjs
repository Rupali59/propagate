/**
 * A review directory holding a protocol.md, in a git repository of its own, for tests of the #497 gate.
 * `approved` and `committed` are independent so each refusal can be built.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { renderProtocolTemplate } from "../../lib/kb/review/protocol.mjs";

const git = (dir, args) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};

export function makeReview(dir, { approved = true, committed = true } = {}) {
  if (existsSync(path.join(dir, "protocol.md"))) return dir;
  mkdirSync(dir, { recursive: true });
  const text = renderProtocolTemplate({ slug: "fixture", date: "2026-11-30" });
  const body = approved ? text.replace("approved: {by: null, date: null}", "approved: {by: maintainer, date: 2026-11-30}") : text;
  writeFileSync(path.join(dir, "protocol.md"), body);
  git(dir, ["init", "-q"]);
  // `git commit` starts a DETACHED `git maintenance run --auto` that outlives it and briefly creates
  // .git/objects/maintenance.lock. A test that snapshots the review directory then sees a file appear that no command
  // under test wrote (#525). Persisted in the repo's config so a test can assert it, and so the commit below obeys it.
  git(dir, ["config", "maintenance.auto", "false"]);
  git(dir, ["config", "gc.auto", "0"]);
  if (committed) {
    git(dir, ["add", "protocol.md"]);
    git(dir, ["commit", "-q", "-m", "protocol"]);
  }
  return dir;
}
