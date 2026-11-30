/**
 * #497: `kb discover` and `kb fetch` refuse a review whose protocol is unapproved or not committed at HEAD, and
 * refuse BEFORE any network call or write. Every refusal case snapshots the review directory (bytes, not stdout)
 * before and after, and counts the stub's network calls.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { kbCmd } from "../../cli/kb.mjs";
import { makeReview } from "../helpers/kb-protocol-fixture.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "kbgate-"));
const OPENALEX = readFileSync(path.join(import.meta.dirname, "..", "fixtures", "discover", "openalex.json"), "utf8");

/** Every byte of every file under dir, .git excluded (git itself may refresh its index). */
function snapshot(dir) {
  const rows = [];
  (function walk(d) {
    for (const n of readdirSync(d).sort()) {
      if (n === ".git") continue;
      const p = path.join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else rows.push(`${path.relative(dir, p)}\u0000${readFileSync(p, "utf8")}`);
    }
  })(dir);
  return rows.join("\u0001");
}

function harness() {
  const calls = [];
  const out = [];
  const err = [];
  const io = { log: (...a) => out.push(a.join(" ")), error: (...a) => err.push(a.join(" ")) };
  const net = async (url) => {
    calls.push(String(url));
    return { status: 200, text: async () => OPENALEX, headers: { get: () => null } };
  };
  return { calls, out, err, io, net, state: tmp() };
}

const run = (kind, dir, h) => kind === "discover"
  ? kbCmd(["discover", dir, "agents", "--engine", "openalex"], { io: h.io, fetch: h.net, env: {}, stateDirPath: h.state, sleep: async () => {}, contact: "x@example.org", workspaces: [] })
  : kbCmd(["fetch", dir, "https://example.org/a"], { io: h.io, fetchImpl: h.net, stateDirPath: h.state, contact: null, timeoutMs: 400 });

async function refuses(kind, opts) {
  const dir = makeReview(path.join(tmp(), "review"), opts);
  const h = harness();
  const before = snapshot(dir);
  const code = await run(kind, dir, h);
  assert.equal(code, 1, h.err.join("\n"));
  assert.equal(snapshot(dir), before, "a refused run wrote into the review directory");
  assert.deepEqual(h.calls, [], "a refused run reached the network");
  assert.match(h.err.join("\n"), /get the protocol approved .*commit protocol\.md, then search/);
  assert.equal(readdirSync(dir).includes("searches.json") || readdirSync(dir).includes("fetched.json"), false);
}

async function proceeds(kind) {
  const dir = makeReview(path.join(tmp(), "review"));
  const h = harness();
  await run(kind, dir, h);
  assert.ok(h.calls.length > 0, `the gate refused an approved, committed protocol: ${h.err.join("\n")}`);
}

async function unreadable(kind) {
  const missing = path.join(tmp(), "review");
  mkdirSync(missing);
  const h = harness();
  assert.equal(await run(kind, missing, h), 2);
  const broken = makeReview(path.join(tmp(), "review"));
  writeFileSync(path.join(broken, "protocol.md"), "no front matter at all\n");
  const h2 = harness();
  assert.equal(await run(kind, broken, h2), 2);
  assert.deepEqual([...h.calls, ...h2.calls], []);
}

const UNAPPROVED = { approved: false, committed: true };
const UNCOMMITTED = { approved: true, committed: false };

test("kb discover on an unapproved (committed) protocol exits 1, leaves the review dir byte-identical, makes no network call", { tags: ["integration"] }, () => refuses("discover", UNAPPROVED));
test("kb discover on an approved but uncommitted protocol exits 1, leaves the review dir byte-identical, makes no network call", { tags: ["integration"] }, () => refuses("discover", UNCOMMITTED));
test("kb discover on an approved and committed protocol proceeds to the network", { tags: ["integration"] }, () => proceeds("discover"));
test("kb discover exits 2 when the protocol cannot be read (missing, or not parseable)", { tags: ["integration"] }, () => unreadable("discover"));
test("kb fetch on an unapproved (committed) protocol exits 1, leaves the review dir byte-identical, makes no network call", { tags: ["integration"] }, () => refuses("fetch", UNAPPROVED));
test("kb fetch on an approved but uncommitted protocol exits 1, leaves the review dir byte-identical, makes no network call", { tags: ["integration"] }, () => refuses("fetch", UNCOMMITTED));
test("kb fetch on an approved and committed protocol proceeds to the network", { tags: ["integration"] }, () => proceeds("fetch"));
test("kb fetch exits 2 when the protocol cannot be read (missing, or not parseable)", { tags: ["integration"] }, () => unreadable("fetch"));

test("the gate's git status never takes optional locks, so a refusal writes nothing, not even .git/index (#507)", { tags: ["integration"] }, async () => {
  const { uncommittedRefusal } = await import("../../lib/kb/review/check.mjs");
  const calls = [];
  const run = (args) => { calls.push(args); return { status: 0, stdout: "", stderr: "" }; };
  uncommittedRefusal("/nonexistent-review-dir", "protocol.md", run);
  const status = calls.find((a) => a.includes("status"));
  assert.ok(status, "uncommittedRefusal must run git status");
  assert.equal(status[0], "--no-optional-locks", `git status must start with --no-optional-locks, got: ${status.join(" ")}`);
});
