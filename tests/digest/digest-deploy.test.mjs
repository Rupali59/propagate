/**
 * DEPLOY digest section (#579): deploySnapshot() runs the hub's deploy-check.sh
 * --vercel --json and deployLines() renders it. Stubs only, invented project
 * names. The property under test: the section always renders, and every way the
 * check can fail to RUN reads as "could not run: <reason>" with a real reason
 * (never the opening brace of the JSON the check printed).
 */
// @size medium — starts processes (bash stubs); run when affected
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { deploySnapshotForTest, deployLinesForTest, computeDiff, formatDigest } from "../../digest.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "digest-deploy-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

function stub(name, body) {
  const p = path.join(dir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  return p;
}

async function run(script, timeoutMs) {
  const prev = process.env.PROPAGATE_DEPLOY_CHECK;
  process.env.PROPAGATE_DEPLOY_CHECK = script;
  try {
    const snap = await deploySnapshotForTest(true, timeoutMs);
    return { snap, lines: deployLinesForTest(snap) };
  } finally {
    if (prev === undefined) delete process.env.PROPAGATE_DEPLOY_CHECK;
    else process.env.PROPAGATE_DEPLOY_CHECK = prev;
  }
}

test("findings: PROD_ERROR and PUBLIC_IDLE are named by project, other kinds only counted", { tags: ["unit"] }, async () => {
  const json = JSON.stringify({
    projects: ["alpha-site", "beta-api", "gamma-docs", "delta-app"],
    findings: [
      { check: "PROD_ERROR", project: "alpha-site", evidence: "last prod build failed" },
      { check: "PUBLIC_IDLE", project: "beta-api", evidence: "no deploy in 90d" },
      { check: "EMPTY_PREVIEW", project: "gamma-docs", evidence: "x" },
      { check: "EMPTY_PREVIEW", project: "delta-app", evidence: "y" },
      { check: "SHARED_DB", project: "delta-app", evidence: "z" },
    ],
  });
  const { lines } = await run(stub("find.sh", `echo '${json}'; exit 1`));
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^PROD_ERROR {2}alpha-site {2}last prod build failed$/);
  assert.match(lines[1], /^PUBLIC_IDLE {2}beta-api/);
  assert.equal(lines[2], "2 EMPTY_PREVIEW, 1 SHARED_DB");
});

test("clean: exit 0 reports how many projects were checked", { tags: ["unit"] }, async () => {
  const { lines } = await run(stub("clean.sh", `echo '{"projects":["a","b","c"],"findings":[]}'`));
  assert.deepEqual(lines, ["clean (3 projects checked)"]);
});

test("exit 2 with a JSON could_not reads that reason", { tags: ["unit"] }, async () => {
  const body = `printf '{\\n  "could_not": "vercel cli not logged in"\\n}\\n'; exit 2`;
  const { lines } = await run(stub("j2.sh", body));
  assert.deepEqual(lines, ["could not run: vercel cli not logged in"]);
});

test("exit 2 with a stderr reason reads the first non-blank stderr line", { tags: ["unit"] }, async () => {
  const { lines } = await run(stub("e2.sh", `printf '\\n  token expired\\nmore\\n' >&2; exit 2`));
  assert.deepEqual(lines, ["could not run: token expired"]);
});

test("exit 2 with pretty JSON lacking could_not and no stderr is never the brace", { tags: ["unit"] }, async () => {
  const { lines } = await run(stub("b2.sh", `printf '{\\n  "projects": []\\n}\\n'; exit 2`));
  assert.deepEqual(lines, ["could not run: exit 2 with no reason"]);
});

test("exit 0 carrying could_not is a could-not-run, not clean", { tags: ["unit"] }, async () => {
  const { lines } = await run(stub("c0.sh", `echo '{"could_not":"no projects listed","findings":[]}'`));
  assert.deepEqual(lines, ["could not run: no projects listed"]);
});

test("timeout reads could not run, not silence", { tags: ["unit"] }, async () => {
  const { lines } = await run(stub("slow.sh", `exec sleep 5`), 50);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^could not run: timed out/);
});

test("missing script reads could not run", { tags: ["unit"] }, async () => {
  const { lines } = await run(path.join(dir, "nope.sh"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^could not run: deploy-check\.sh not found at /);
});

test("unparseable output reads could not run", { tags: ["unit"] }, async () => {
  const { lines } = await run(stub("junk.sh", `echo not-json`));
  assert.deepEqual(lines, ["could not run: unreadable output"]);
});

test("exit and payload disagreeing is a broken check, not a result", { tags: ["unit"] }, async () => {
  const a = await run(stub("d1.sh", `echo '{"projects":["a"],"findings":[]}'; exit 1`));
  assert.deepEqual(a.lines, ["could not run: exit 1 but no findings in output"]);
  const b = await run(stub("d2.sh", `echo '{"findings":[{"check":"PROD_ERROR","project":"a"}]}'`));
  assert.deepEqual(b.lines, ["could not run: exit 0 but findings in output"]);
});

test("missing fields are reported in the output, never a crash or a silent clean", { tags: ["unit"] }, async () => {
  const noProjects = await run(stub("np.sh", `echo '{"findings":[]}'`));
  assert.deepEqual(noProjects.lines, ["clean (project count not reported)", "note: output has no projects list"]);
  const noFindings = await run(stub("nf.sh", `echo '{"projects":["a"]}'`));
  assert.deepEqual(noFindings.lines, ["clean (1 projects checked)", "note: output has no findings array"]);
  const odd = await run(stub("odd.sh", `echo '{"projects":["a"],"findings":[{"project":"a"},{"check":"PROD_ERROR"}]}'; exit 1`));
  assert.deepEqual(odd.lines, ["PROD_ERROR  (no project named)", "1 UNKNOWN_KIND"]);
});

test("long finding lines are truncated to 140 chars", { tags: ["unit"] }, () => {
  const [l] = deployLinesForTest({ findings: [{ check: "PROD_ERROR", project: "p", evidence: "y".repeat(500) }] });
  assert.equal(l.length, 140);
});

function snapshotWith(deploy) {
  return {
    generatedAt: "2026-12-20T09:00:00.000Z",
    degraded: false,
    suspiciousMarkers: [],
    watcher: { heartbeatMs: Date.now(), ageSeconds: 10, state: "alive" },
    workspaces: [],
    cross: { name: "cross", root: "/fake", counts: { total: 0, open: 0, done: 0, wontfix: 0 }, malformed: 0, quietDays: 0, openRows: [] },
    duplicateOpenAcrossLedgers: { count: 0, examples: [] },
    plist: { checked: true, mismatched: false },
    deploy,
  };
}

test("end to end: DEPLOY renders on a clean day too, unlike ACCESS", { tags: ["unit"] }, () => {
  const clean = formatDigest(computeDiff(snapshotWith({ findings: [], checked: 4, notes: [] }), null));
  assert.match(clean, /DEPLOY:\n {2}clean \(4 projects checked\)/);
  const sick = formatDigest(computeDiff(snapshotWith({ error: "boom" }), null));
  assert.match(sick, /DEPLOY:\n {2}could not run: boom/);
});

test("expected findings (suppressed_by) are dropped and counted, and exit 0 with only those reads as clean", { tags: ["unit"] }, async () => {
  const { lines } = await run(stub("quiet.sh", `echo '{"could_not":null,"projects":["a","b"],"findings":[{"check":"IDLE","project":"a","evidence":"x","suppressed_by":"stable-site"}]}'; exit 0`));
  assert.deepEqual(lines, ["clean (2 projects checked)", "1 expected (quieted by the registry)"]);
  const { lines: mixed } = await run(stub("mixed.sh", `echo '{"could_not":null,"projects":["a","b"],"findings":[{"check":"PROD_ERROR","project":"a","evidence":"build failed"},{"check":"IDLE","project":"b","evidence":"y","suppressed_by":"stable-site"}]}'; exit 1`));
  assert.deepEqual(mixed, ["PROD_ERROR  a  build failed", "1 expected (quieted by the registry)"]);
});

test("a null could_not is not a reason to stop", { tags: ["unit"] }, async () => {
  const { lines } = await run(stub("nullcn.sh", `echo '{"could_not":null,"projects":["a"],"findings":[]}'; exit 0`));
  assert.deepEqual(lines, ["clean (1 projects checked)"]);
});
