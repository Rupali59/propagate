/**
 * broadcast.test.mjs — `propagate broadcast new|status` (phase 1 of propagate#267).
 *
 * The fake gh is an in-memory GitHub that RECORDS EVERY CALL. The safety property (rule:safety-flag-needs-a-test) is
 * measured on those calls: a run without --apply must make zero mutating calls, whatever the stdout says.
 *
 * G76: no literal the make-public gate refuses appears here; the forbidden literal is assembled at runtime.
 * The hostile fixtures below are written as literals on purpose and must not be moved onto a shared builder.
 */
// @size small — pure, in-memory fake gh
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { activeGoalsOf, broadcastCmd } from "../../cli/broadcast.mjs";
import { applyBroadcast, planBroadcast } from "../../lib/broadcast/new.mjs";
import { readStatus } from "../../lib/broadcast/status.mjs";
import { defaultModel, groupItemFields, keyComment, keyOfBody } from "../../lib/broadcast/model.mjs";
import { appendShown, readIndex } from "../../lib/broadcast/index.mjs";

const FORBIDDEN_LITERAL = ["rupali", "b"].join(".");
const HUB = "hubowner/hub";
const NOW = Date.parse("2026-11-14T00:00:00Z");

/** gh calls that change anything. `api` is mutating only with -X/--method other than GET, or -f/-F fields. */
export function isMutating(args) {
  const [a, b] = args;
  if (a === "issue" && b === "create") return true;
  if (a === "label" && b === "create") return true;
  if (a === "project" && (b === "item-add" || b === "item-edit")) return true;
  if (a === "api") {
    const i = args.findIndex((x) => x === "-X" || x === "--method");
    if (i !== -1 && args[i + 1] !== "GET") return true;
    if (args.includes("-f") && !args.includes("graphql")) return true;
  }
  return false;
}

/** An in-memory GitHub. `repos` = {name: {visibility, boards}}; issues live in `issues[repo]`. */
function fakeGithub({ repos, seed = {}, failStatus = false, dropLink = null, failPost = false } = {}) {
  const calls = [];
  const issues = {};
  const labels = { [HUB]: new Set() };
  const subs = {};
  let nextId = 5000;
  let nextNum = 100;
  for (const [r, list] of Object.entries(seed)) issues[r] = list.map((i) => ({ state: "open", created_at: "2026-11-10T00:00:00Z", labels: [], ...i }));
  const find = (r, n) => (issues[r] ?? []).find((i) => i.number === n);
  const gh = (args, { input } = {}) => {
    calls.push(args);
    const ok = (o) => ({ status: 0, stdout: typeof o === "string" ? o : JSON.stringify(o), stderr: "" });
    const bad = (m) => ({ status: 1, stdout: "", stderr: m });
    const [a, b] = args;
    if (failStatus) return bad("HTTP 502");
    if (a === "repo" && b === "view") {
      const r = args[2];
      return repos[r] ? ok({ visibility: repos[r].visibility ?? "PRIVATE", hasIssuesEnabled: true, owner: { login: r.split("/")[0] } }) : bad("not found");
    }
    if (a === "issue" && b === "list") {
      const r = args[args.indexOf("-R") + 1];
      let list = issues[r] ?? [];
      if (args.includes("--label")) list = list.filter((i) => i.labels.includes(args[args.indexOf("--label") + 1]));
      if (args[args.indexOf("--state") + 1] === "open") list = list.filter((i) => i.state === "open");
      return ok(list.map(({ number, url, body, title }) => ({ number, url, body, title })));
    }
    if (a === "label" && b === "list") return ok([...(labels[args[args.indexOf("-R") + 1]] ?? [])].map((name) => ({ name })));
    if (a === "label" && b === "create") {
      (labels[args[args.indexOf("-R") + 1]] ??= new Set()).add(args[2]);
      return ok("");
    }
    if (a === "issue" && b === "create") {
      const r = args[args.indexOf("-R") + 1];
      const body = readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
      const number = nextNum++;
      const url = `https://github.com/${r}/issues/${number}`;
      (issues[r] ??= []).push({ number, id: nextId++, url, title: args[args.indexOf("--title") + 1], body, state: "open", created_at: "2026-11-10T00:00:00Z", labels: (args[args.indexOf("--label") + 1] ?? "").split(",").filter(Boolean) });
      return ok(`${url}\n`);
    }
    if (a === "api") {
      const route = args.find((x) => x.startsWith("repos/"));
      if (args.includes("graphql")) {
        const q = args[args.indexOf("-f") + 1];
        const name = /owner:"([^"]+)",name:"([^"]+)"/.exec(q);
        const r = name ? `${name[1]}/${name[2]}` : "";
        return ok({ data: { repository: { projectsV2: { nodes: repos[r]?.boards ?? [] } } } });
      }
      const sm = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/sub_issues/.exec(route ?? "");
      if (sm && args.includes("POST")) {
        if (failPost) return bad("HTTP 422");
        const id = Number(args[args.indexOf("-F") + 1].split("=")[1]);
        (subs[`${sm[1]}#${sm[2]}`] ??= []).push(id);
        return ok({});
      }
      if (sm) {
        const ids = subs[`${sm[1]}#${sm[2]}`] ?? [];
        const all = Object.entries(issues).flatMap(([r, l]) => l.map((i) => ({ ...i, repository_url: `https://api.github.com/repos/${r}` })));
        return ok(all.filter((i) => ids.includes(i.id) && i.id !== dropLink));
      }
      const im = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(route ?? "");
      if (im) {
        const i = find(im[1], Number(im[2]));
        if (!i) return bad("Not Found");
        const ids = subs[`${im[1]}#${im[2]}`] ?? [];
        const kids = Object.values(issues).flat().filter((x) => ids.includes(x.id));
        return ok({ ...i, sub_issues_summary: { total: kids.length, completed: kids.filter((k) => k.state === "closed").length, percent_completed: 0 } });
      }
    }
    if (a === "project" && b === "item-add") return ok({ id: "ITEM1" });
    if (a === "project" && b === "field-list") {
      return ok({ fields: [
        { id: "F-goal", name: "Goal", options: [{ id: "o-g3", name: "G3" }] },
        { id: "F-pri", name: "Priority", options: [{ id: "o-p1", name: "P1" }] },
        { id: "F-mod", name: "Model", options: [{ id: "o-op", name: "Opus" }, { id: "o-so", name: "Sonnet" }, { id: "o-ha", name: "Haiku" }] },
      ] });
    }
    if (a === "project" && b === "item-edit") return ok("");
    void input;
    return bad(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, calls, issues, subs, labels };
}

const BOARD = [{ id: "PVT_1", number: 7, closed: false, owner: { login: "o" } }];
const repoSet = (...names) => Object.fromEntries(names.map((n) => [n, { visibility: "PRIVATE", boards: BOARD }]));
const io = () => {
  const out = [];
  const err = [];
  return { out, err, log: (s) => out.push(String(s)), error: (s) => err.push(String(s)) };
};
const state = () => mkdtempSync(path.join(os.tmpdir(), "bc-state-"));
/** status with no number refreshes the index through a fetcher; a stub, so no gh runs and nothing leaves the temp state. */
const stubFetcher = () => ({ graphql: async () => ({ search: { issueCount: 0, nodes: [] } }), rateLimit: () => ({}) });
const statusInject = (gh, extra = {}) => ({ io: extra.io, gh, stateDirPath: state(), fetcher: stubFetcher(), broadcastOwner: "o", ...extra });

const violation = (subject, reason = "Ready item is missing Goal, Model") => ({ clause: "item-fields", subject, reason });
const goalsCheck = (violations) => async () => ({ code: violations.length ? 1 : 0, stdout: JSON.stringify({ violations }), stderr: "" });

// ── grouping ───────────────────────────────────────────────────────────────

test("grouping: 3 repos with violations give 3 children, a clean repo gets none, each carries its Done when", { tags: ["component"] }, async () => {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a", "o/b", "o/c", "o/clean") });
  const sink = io();
  const code = await broadcastCmd(["new", "--title", "Groom the boards", "--goal", "G3", "--from", "goals-check", "--json"], {
    io: sink, gh: gh.gh, hub: HUB, stateDirPath: state(),
    goalsCheck: goalsCheck([
      violation("o/a#1"), violation("o/a#2"), violation("o/b#9"), violation("o/c#4"),
      { clause: "appetite", subject: "G3", reason: "not an item violation" },
    ]),
  });
  assert.equal(code, 0, sink.err.join("\n"));
  const plan = JSON.parse(sink.out.join("\n"));
  assert.deepEqual(plan.children.map((c) => c.repo).sort(), ["o/a", "o/b", "o/c"]);
  assert.ok(!plan.children.some((c) => c.repo === "o/clean"));
  for (const c of plan.children) {
    assert.match(c.body, new RegExp(`Done when: \`propagate goals check\` reports no item-fields violation for ${c.repo}\\.`));
    assert.equal(c.title, `Groom the boards · ${c.repo.split("/")[1]}`);
    assert.equal(keyOfBody(c.body), `groom-the-boards:${c.repo}`);
  }
  assert.match(plan.children.find((c) => c.repo === "o/a").body, /#1: .*\n- #2: /);
});

test("0 violations is an error and creates no parent", { tags: ["component"] }, async () => {
  const gh = fakeGithub({ repos: repoSet(HUB) });
  const sink = io();
  const code = await broadcastCmd(["new", "--title", "T", "--goal", "G3", "--from", "goals-check", "--apply"], { io: sink, gh: gh.gh, hub: HUB, stateDirPath: state(), goalsCheck: goalsCheck([]) });
  assert.equal(code, 2);
  assert.match(sink.err.join("\n"), /nothing to broadcast/);
  assert.equal(gh.calls.filter((c) => isMutating(c)).length, 0);
  assert.equal(gh.calls.length, 0, "no parent is even looked up");
});

test("groupItemFields names a subject it cannot parse instead of dropping it", { tags: ["component"] }, () => {
  const { groups, unparsed } = groupItemFields([violation("not-a-ref"), violation("o/a#1")]);
  assert.equal(groups.size, 1);
  assert.deepEqual(unparsed, ["not-a-ref"]);
});

test("the Model rule: Opus for Feature or no Done when, Haiku for XS with one, else Sonnet", { tags: ["component"] }, () => {
  assert.equal(defaultModel("Feature", "S", "Done when: x"), "Opus");
  assert.equal(defaultModel(null, "S", "no condition here"), "Opus");
  assert.equal(defaultModel(null, "XS", "Done when: x"), "Haiku");
  assert.equal(defaultModel("Task", "M", "Done when: x"), "Sonnet");
});

// ── idempotency ────────────────────────────────────────────────────────────

test("an existing key is reused: no `issue create` for it, and the parent is reused too", { tags: ["component"] }, () => {
  const key = (k) => keyComment(k);
  const gh = fakeGithub({
    repos: repoSet(HUB, "o/a"),
    seed: {
      "o/a": [{ number: 7, id: 11, url: "https://github.com/o/a/issues/7", title: "t", body: `x\n${key("t:o/a")}` }],
      [HUB]: [{ number: 3, id: 12, url: `https://github.com/${HUB}/issues/3`, title: "t", body: `x\n${key("t:parent")}` }],
    },
  });
  const plan = planBroadcast({ title: "T", goal: "G3", hub: HUB, children: [{ repo: "o/a", title: "T · a", body: "b\n\nDone when: x" }], gh: gh.gh });
  assert.equal(plan.ok, true);
  assert.equal(plan.children[0].existing.number, 7);
  assert.equal(plan.parent.existing.number, 3);
  const res = applyBroadcast(plan, { gh: gh.gh });
  assert.equal(gh.calls.filter((c) => c[0] === "issue" && c[1] === "create").length, 0, "nothing is created for a key that already exists");
  assert.equal(res.children[0].created, false);
  assert.equal(res.parent.created, false);
  assert.equal(res.ok, true, res.problems.join("; "));
});

// ── public gate ────────────────────────────────────────────────────────────

test("a public target with a forbidden literal is held, named, and never created", { tags: ["component"] }, () => {
  const dir = state();
  writeFileSync(path.join(dir, "identity-map.json"), JSON.stringify({ names: { "Some Client": "client" } }));
  const repos = { ...repoSet(HUB, "o/priv"), "o/pub": { visibility: "PUBLIC", boards: [] } };
  const gh = fakeGithub({ repos });
  const body = `see /srv/${FORBIDDEN_LITERAL}/notes\n\nDone when: x`;
  const plan = planBroadcast({
    title: "T", goal: "G3", hub: HUB, stateDirPath: dir, gh: gh.gh,
    children: [{ repo: "o/pub", title: "T · pub", body }, { repo: "o/priv", title: "T · priv", body }],
  });
  assert.equal(plan.ok, true);
  const pub = plan.children.find((c) => c.repo === "o/pub");
  assert.match(pub.held, /^forbidden: .*home-dir username/);
  assert.equal(plan.children.find((c) => c.repo === "o/priv").held, null, "a private repo is not scrubbed or held");
  assert.ok(!plan.parent.body.includes("o/pub"), "a held child is not listed in the parent");
  const res = applyBroadcast(plan, { gh: gh.gh });
  const created = gh.calls.filter((c) => c[0] === "issue" && c[1] === "create").map((c) => c[c.indexOf("-R") + 1]);
  assert.deepEqual(created.sort(), [HUB, "o/priv"].sort(), "the public child is not created");
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.startsWith("o/pub: HELD forbidden")));
});

test("a public target with no identity map is held, not published unscrubbed", { tags: ["component"] }, () => {
  const gh = fakeGithub({ repos: { [HUB]: { visibility: "PRIVATE" }, "o/pub": { visibility: "PUBLIC" } } });
  const plan = planBroadcast({ title: "T", goal: "G3", hub: HUB, stateDirPath: state(), gh: gh.gh, children: [{ repo: "o/pub", title: "x", body: "clean\n\nDone when: x" }] });
  assert.match(plan.children[0].held, /^no-identity-map/);
});

// ── apply: order, board, read-back ─────────────────────────────────────────

test("apply order: parent, children, sub-issue links, board, then the read-back", { tags: ["component"] }, () => {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a", "o/b") });
  const plan = planBroadcast({ title: "T", goal: "G3", hub: HUB, gh: gh.gh, children: ["o/a", "o/b"].map((repo) => ({ repo, title: `T · ${repo}`, body: "b\n\nDone when: x" })) });
  const res = applyBroadcast(plan, { gh: gh.gh });
  assert.equal(res.ok, true, res.problems.join("; "));
  const seq = gh.calls.filter((c) => isMutating(c) || (c[0] === "api" && /sub_issues/.test(c.join(" ")))).map((c) => {
    if (c[0] === "issue") return `create:${c[c.indexOf("-R") + 1]}`;
    if (c[0] === "api" && c.includes("POST")) return "link";
    if (c[0] === "api") return "readback";
    return c.slice(0, 2).join(" ");
  });
  const firstLink = seq.indexOf("link");
  assert.deepEqual(seq.slice(0, 3), ["label create", "label create", `create:${HUB}`]);
  assert.ok(seq.indexOf("create:o/a") < firstLink && seq.indexOf("create:o/b") < firstLink, "children exist before they are linked");
  assert.ok(seq.indexOf("project item-add") > seq.lastIndexOf("link"), "board placement follows linking");
  assert.equal(seq[seq.length - 1], "readback");
  const edits = gh.calls.filter((c) => c[1] === "item-edit").map((c) => c[c.indexOf("--field-id") + 1]);
  assert.deepEqual(edits.slice(0, 3), ["F-goal", "F-pri", "F-mod"]);
  const sub = gh.calls.find((c) => c.includes("POST"));
  assert.ok(sub.includes(`repos/${HUB}/issues/100/sub_issues`) && sub.some((x) => /^sub_issue_id=\d+$/.test(x)), "links by the child's numeric id");
});

test("a child missing from the read-back gives exit 1 and names it", { tags: ["component"] }, async () => {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a", "o/b"), dropLink: 5002 });
  const sink = io();
  const bodyFile = path.join(state(), "body.md");
  writeFileSync(bodyFile, "do the thing\n\nDone when: it is done");
  const code = await broadcastCmd(["new", "--title", "T", "--goal", "G3", "--to", "o/a,o/b", "--body-file", bodyFile, "--apply"], { io: sink, gh: gh.gh, hub: HUB, stateDirPath: state() });
  assert.equal(code, 1);
  assert.match(sink.err.join("\n"), /read-back: o\/b#\d+ is not in hubowner\/hub#\d+'s sub_issues/);
});

test("a failed link POST is re-read, not assumed: already linked is fine, absent is a problem", { tags: ["component"] }, () => {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a"), failPost: true });
  const plan = planBroadcast({ title: "T", goal: "G3", hub: HUB, gh: gh.gh, children: [{ repo: "o/a", title: "x", body: "b\n\nDone when: x" }] });
  const res = applyBroadcast(plan, { gh: gh.gh });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.startsWith("link o/a#")));
});

test("zero or several open boards: named and skipped, never guessed", { tags: ["component"] }, () => {
  const repos = { [HUB]: { visibility: "PRIVATE" }, "o/none": { visibility: "PRIVATE", boards: [] }, "o/two": { visibility: "PRIVATE", boards: [BOARD[0], { ...BOARD[0], number: 8 }] } };
  const gh = fakeGithub({ repos });
  const plan = planBroadcast({ title: "T", goal: "G3", hub: HUB, gh: gh.gh, children: ["o/none", "o/two"].map((repo) => ({ repo, title: "x", body: "b\n\nDone when: x" })) });
  const res = applyBroadcast(plan, { gh: gh.gh });
  assert.ok(res.children.every((c) => c.board.status === "skipped"));
  assert.match(res.children[1].board.note, /2 open board\(s\)/);
  assert.equal(gh.calls.filter((c) => c[0] === "project").length, 0);
});

// ── dry run writes nothing (measured on the calls) ─────────────────────────

for (const [label, argv, extra] of [
  ["--from goals-check", ["--from", "goals-check"], { goalsCheck: goalsCheck([violation("o/a#1"), violation("o/b#2")]) }],
  ["--to", ["--to", "o/a,o/b", "--body-file", "BODYFILE"], {}],
]) {
  test(`dry run (${label}) makes ZERO mutating gh calls`, async () => {
    const gh = fakeGithub({ repos: repoSet(HUB, "o/a", "o/b") });
    const bodyFile = path.join(state(), "body.md");
    writeFileSync(bodyFile, "b\n\nDone when: x");
    const sink = io();
    const code = await broadcastCmd(["new", "--title", "T", "--goal", "G3", ...argv.map((a) => (a === "BODYFILE" ? bodyFile : a))], { io: sink, gh: gh.gh, hub: HUB, stateDirPath: state(), ...extra });
    assert.equal(code, 0, sink.err.join("\n"));
    assert.ok(gh.calls.length > 0, "the dry run did read (a run that read nothing proves nothing)");
    const writes = gh.calls.filter((c) => isMutating(c));
    assert.deepEqual(writes, [], `mutating calls in a dry run: ${JSON.stringify(writes)}`);
    assert.match(sink.out.join("\n"), /DRY RUN/);
  });
}

test("isMutating itself can fail: it flags each write shape the apply path uses", { tags: ["component"] }, () => {
  assert.equal(isMutating(["issue", "create", "-R", "o/a"]), true);
  assert.equal(isMutating(["label", "create", "x"]), true);
  assert.equal(isMutating(["project", "item-add", "7"]), true);
  assert.equal(isMutating(["project", "item-edit", "--id", "x"]), true);
  assert.equal(isMutating(["api", "-X", "POST", "repos/o/a/issues/1/sub_issues"]), true);
  assert.equal(isMutating(["issue", "list", "-R", "o/a"]), false);
  assert.equal(isMutating(["api", "repos/o/a/issues/1"]), false);
});

// ── status ─────────────────────────────────────────────────────────────────

function statusWorld({ closeChildren = [], missingChild = false } = {}) {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a", "o/b", "o/c", "o/d", "o/e") });
  const repos = ["o/a", "o/b", "o/c", "o/d", "o/e"];
  const plan = planBroadcast({ title: "Groom", goal: "G3", hub: HUB, gh: gh.gh, children: repos.map((repo) => ({ repo, title: `Groom · ${repo}`, body: "b\n\nDone when: x" })) });
  applyBroadcast(plan, { gh: gh.gh });
  for (const r of closeChildren) gh.issues[r][0].state = "closed";
  const parentNum = gh.issues[HUB][0].number;
  if (missingChild) {
    // GitHub moved or transferred o/e's child: it is still named in the parent body, and no longer a sub-issue.
    const id = gh.issues["o/e"][0].id;
    gh.subs[`${HUB}#${parentNum}`] = gh.subs[`${HUB}#${parentNum}`].filter((x) => x !== id);
  }
  gh.issues[HUB][0].labels = ["broadcast", "kind:handover"];
  return { gh, parentNum };
}

test("status: 2/5 closed, with one line per child and its age", { tags: ["component"] }, async () => {
  const { gh } = statusWorld({ closeChildren: ["o/a", "o/b"] });
  const sink = io();
  const code = await broadcastCmd(["status", "--hub", HUB], statusInject(gh.gh, { io: sink, now: NOW }));
  assert.equal(code, 0, sink.err.join("\n"));
  const text = sink.out.join("\n");
  assert.match(text, /^Groom: 2\/5 closed$/m);
  assert.match(text, /o\/a#\d+  closed  status not read  4d/);
  assert.match(text, /o\/c#\d+  open  status not read  4d/);
});

test("status: the header is COUNTED from the children's states, never from sub_issues_summary; no false missing-child line", { tags: ["component"] }, async () => {
  const { gh, parentNum } = statusWorld({ closeChildren: ["o/a"], missingChild: true });
  // A summary that disagrees with the children: the header must follow the children.
  const real = gh.gh;
  const lying = (args, o) => {
    const r = real(args, o);
    if (args[0] === "api" && /issues\/\d+$/.test(args[1] ?? "")) { const j = JSON.parse(r.stdout); j.sub_issues_summary = { total: 99, completed: 98, percent_completed: 99 }; return { ...r, stdout: JSON.stringify(j) }; }
    return r;
  };
  const res = readStatus({ hub: HUB, number: parentNum, gh: lying, now: NOW });
  assert.equal(res.ok, true);
  const b = res.broadcasts[0];
  assert.equal(b.completed, 1, "only the closed child counts");
  assert.equal(b.total, 4, "four children are linked");
  assert.equal(b.children.length, 4);
  assert.ok(b.children.every((c) => typeof c.title === "string" && c.title.length), "each child carries its title");
  assert.ok(!("missing" in b), "the body-vs-sub-issues comparison is dropped (the scrubbed public body made it print false lines)");
  const sink = io();
  await broadcastCmd(["status", String(parentNum), "--hub", HUB], statusInject(gh.gh, { io: sink, now: NOW }));
  assert.ok(!sink.out.join("\n").includes("missing child"));
});

test("status: the shown column: not shown (Nd), and shown with contexts and attended; --json carries shown and the title", { tags: ["component"] }, async () => {
  const { gh } = statusWorld({});
  const dir = state();
  const a = gh.issues["o/a"][0];
  const row = (sid, attended) => ({ ts: "2026-11-13T00:00:00.000Z", session_id: sid, source: "startup", repo: "o/a", child: `o/a#${a.number}`, listed: true, attended, entrypoint: "cli" });
  appendShown(dir, [row("s1", true)]);
  appendShown(dir, [row("s2", false)]);
  const sink = io();
  assert.equal(await broadcastCmd(["status", "--hub", HUB], statusInject(gh.gh, { io: sink, now: NOW, stateDirPath: dir, broadcastOwner: null })), 0);
  const text = sink.out.join("\n");
  assert.match(text, new RegExp(`o/a#${a.number}  open  status not read  4d  shown 1d \\(2 contexts, 1 attended\\)`));
  assert.match(text, /o\/b#\d+  open  status not read  4d  not shown \(4d\): there is no local index yet/);
  const js = io();
  await broadcastCmd(["status", "--hub", HUB, "--json"], statusInject(gh.gh, { io: js, now: NOW, stateDirPath: dir, broadcastOwner: null }));
  const kids = JSON.parse(js.out.join("\n")).broadcasts[0].children;
  assert.deepEqual(kids.find((c) => c.repo === "o/a").shown, { showings: 2, contexts: 2, attended: 1, lastTs: "2026-11-13T00:00:00.000Z" });
  assert.equal(kids.find((c) => c.repo === "o/b").shown, null);
  assert.equal(typeof kids[0].title, "string");
});

test("new --apply merges its parent into the index from the read-back; nothing else in it is touched", { tags: ["component"] }, async () => {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a", "o/b") });
  const dir = state();
  const other = { generatedAt: "2026-11-14T00:00:00.000Z", readStartedAt: "2026-11-14T00:00:00.000Z", truncated: false, parents: { "x/other#3": { title: "Other", children: [{ repo: "x/q", number: 1, title: "c", state: "open" }] } } };
  const { writeIndex } = await import("../../lib/broadcast/index.mjs");
  writeIndex(other, dir);
  const bodyFile = path.join(state(), "body.md");
  writeFileSync(bodyFile, "do it\n\nDone when: done");
  const code = await broadcastCmd(["new", "--title", "T", "--goal", "G3", "--to", "o/a,o/b", "--body-file", bodyFile, "--apply"], { io: io(), gh: gh.gh, hub: HUB, stateDirPath: dir, activeGoals: () => null });
  assert.equal(code, 0);
  const idx = readIndex(dir);
  assert.deepEqual(Object.keys(idx.parents).sort(), [`${HUB}#100`, "x/other#3"]);
  assert.deepEqual(idx.parents[`${HUB}#100`].children.map((c) => c.repo).sort(), ["o/a", "o/b"]);
  assert.deepEqual(idx.parents["x/other#3"], other.parents["x/other#3"]);
});

test("status: a gh failure is exit 2, never 0", { tags: ["component"] }, async () => {
  const sink = io();
  const code = await broadcastCmd(["status", "--hub", HUB], statusInject(fakeGithub({ repos: repoSet(HUB), failStatus: true }).gh, { io: sink }));
  assert.equal(code, 2);
  assert.match(sink.err.join("\n"), /could not read GitHub/);
});

test("status with no broadcast reads as a result, not an error", { tags: ["component"] }, async () => {
  const sink = io();
  const code = await broadcastCmd(["status", "--hub", HUB], statusInject(fakeGithub({ repos: repoSet(HUB) }).gh, { io: sink }));
  assert.equal(code, 0);
  assert.match(sink.out.join("\n"), /no open broadcast/);
});

test("usage errors exit 2 before any gh call", { tags: ["component"] }, async () => {
  const gh = fakeGithub({ repos: repoSet(HUB) });
  for (const argv of [["new", "--goal", "G3", "--from", "goals-check"], ["new", "--title", "T", "--goal", "G3"], ["new", "--title", "T", "--goal", "G3", "--to", "o/a"], ["new", "--title", "T", "--goal", "G3", "--from", "goals-check", "--to", "o/a", "--body-file", "f"], ["new", "--title", "T", "--goal", "x", "--from", "goals-check"], ["new", "--bogus"], ["nope"]]) {
    const sink = io();
    assert.equal(await broadcastCmd(argv, { io: sink, gh: gh.gh, hub: HUB, stateDirPath: state(), goalsCheck: goalsCheck([violation("o/a#1")]) }), 2, argv.join(" "));
  }
  assert.equal(gh.calls.length, 0);
});

test("childGoal: each child serves the goal its items carry; --goal only as a fallback (first live dry run, 2026-11-14)", { tags: ["component"] }, async () => {
  const { childGoal } = await import("../../lib/broadcast/model.mjs");
  // Literals: the snapshot shape day open writes.
  const snap = { "o/a#1": { goal: "G2" }, "o/a#2": { goal: "G2" }, "o/a#3": { goal: "G1" }, "o/b#9": { goal: "Parked" }, "o/c#4": { goal: "G3" }, "o/c#5": { goal: "G1" } };
  assert.equal(childGoal("o/a", [{ n: 1 }, { n: 2 }, { n: 3 }], snap, "G1"), "G2", "the majority goal, not the --goal stamped on everything");
  assert.equal(childGoal("o/b", [{ n: 9 }], snap, "G1"), null, "parked or goal-less items: no evidence, so null, never the hub goal (review 3)");
  assert.equal(childGoal("o/z", [{ n: 1 }], {}, "G1"), null, "no snapshot: null");
  assert.equal(childGoal("o/c", [{ n: 4 }, { n: 5 }], snap, "G1"), "G1", "a tie that includes the fallback keeps it");
  assert.equal(childGoal("o/c", [{ n: 4 }, { n: 5 }], snap, "G9"), "G1", "a tie without it is decided by the lowest id, never by map order");
});

// ── the goal fallback (review 3, 20) ───────────────────────────────────────

const toBody = () => {
  const f = path.join(state(), "body.md");
  writeFileSync(f, "do the thing\n\nDone when: it is done");
  return f;
};

test("goal: a --to child with no evidence gets Goal unset, in the dry run, the body and the board write", { tags: ["component"] }, async () => {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a") });
  const sink = io();
  assert.equal(await broadcastCmd(["new", "--title", "T", "--goal", "G3", "--to", "o/a", "--body-file", toBody()], { io: sink, gh: gh.gh, hub: HUB, stateDirPath: state(), activeGoals: () => null }), 0);
  const text = sink.out.join("\n");
  assert.match(text, /^    Goal: not set \(no goals found\)$/m);
  assert.ok(!/Goal=/.test(text), "no Goal= board field in the plan");
  assert.ok(!text.includes("goal null"), "the body never says (goal null)");
  const apply = io();
  assert.equal(await broadcastCmd(["new", "--title", "T", "--goal", "G3", "--to", "o/a", "--body-file", toBody(), "--apply"], { io: apply, gh: gh.gh, hub: HUB, stateDirPath: state(), activeGoals: () => null }), 0, apply.err.join("\n"));
  const edits = gh.calls.filter((c) => c[0] === "project" && c[1] === "item-edit").map((c) => c[c.indexOf("--field-id") + 1]);
  assert.deepEqual(edits, ["F-pri", "F-mod"], "a stub records no Goal write");
});

test("goal: a child workspace with exactly one active goal gets that goal; two active goals leave it unset", { tags: ["component"] }, async () => {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a", "o/b") });
  const sink = io();
  const activeGoals = (repo) => (repo === "o/a" ? ["G2"] : ["G1", "G2"]);
  assert.equal(await broadcastCmd(["new", "--title", "T", "--goal", "G3", "--to", "o/a,o/b", "--body-file", toBody(), "--json"], { io: sink, gh: gh.gh, hub: HUB, stateDirPath: state(), activeGoals }), 0);
  const plan = JSON.parse(sink.out.join("\n"));
  assert.equal(plan.children.find((c) => c.repo === "o/a").goal, "G2");
  assert.equal(plan.children.find((c) => c.repo === "o/b").goal, null);
});

test("goal: --from goals-check with no item evidence no longer takes the hub goal", { tags: ["component"] }, async () => {
  const gh = fakeGithub({ repos: repoSet(HUB, "o/a") });
  const sink = io();
  assert.equal(await broadcastCmd(["new", "--title", "T", "--goal", "G3", "--from", "goals-check", "--json"], { io: sink, gh: gh.gh, hub: HUB, stateDirPath: state(), snapshotItems: {}, activeGoals: () => null, goalsCheck: goalsCheck([violation("o/a#1")]) }), 0);
  const plan = JSON.parse(sink.out.join("\n"));
  assert.equal(plan.children[0].goal, null);
  assert.match(plan.children[0].body, /^Part of the broadcast "T"\./, "the grooming body names no goal when none is set");
  assert.ok(!plan.children[0].body.includes("goal null"));
});

test("status: an unreadable shown record is `shown: not read` and shownRead:false, never a false `not shown`", { tags: ["component"] }, async () => {
  const { gh } = statusWorld({});
  const dir = state();
  writeFileSync(path.join(dir, "broadcast"), "a file where the directory should be"); // readdir -> ENOTDIR, not ENOENT
  const sink = io();
  assert.equal(await broadcastCmd(["status", "--hub", HUB], statusInject(gh.gh, { io: sink, now: NOW, stateDirPath: dir, broadcastOwner: null })), 0);
  const text = sink.out.join("\n");
  assert.match(text, /o\/a#\d+  open  status not read  4d  shown: not read/);
  assert.ok(!/not shown/.test(text), text);
  const js = io();
  await broadcastCmd(["status", "--hub", HUB, "--json"], statusInject(gh.gh, { io: js, now: NOW, stateDirPath: dir, broadcastOwner: null }));
  assert.equal(JSON.parse(js.out.join("\n")).shownRead, false);
});

test("status: `not shown` names only a cause it can establish: child absent from the index, index 8d old, else neutral", { tags: ["component"] }, async () => {
  const { gh } = statusWorld({});
  const a = gh.issues["o/a"][0];
  const b = gh.issues["o/b"][0];
  const dir = state();
  const { writeIndex } = await import("../../lib/broadcast/index.mjs");
  const stamp = (ms) => new Date(NOW - ms).toISOString();
  const idx = (ageMs) => ({ generatedAt: stamp(ageMs), readStartedAt: stamp(ageMs), truncated: false, parents: { "hubowner/hub#100": { title: "Groom", children: [{ repo: "o/a", number: a.number, title: "c", state: "open", goal: null }] } } });
  const run = async (ageMs) => {
    writeIndex(idx(ageMs), dir);
    const sink = io();
    await broadcastCmd(["status", "--hub", HUB], statusInject(gh.gh, { io: sink, now: NOW, stateDirPath: dir, broadcastOwner: null }));
    return sink.out.join("\n");
  };
  let text = await run(3600000);
  assert.match(text, new RegExp(`o/a#${a.number}  open  status not read  4d  goal not set  not shown \\(4d\\): no showing recorded; hub sessions`), "in the index, fresh: neutral");
  assert.match(text, new RegExp(`o/b#${b.number}  open .*not shown \\(4d\\): this child is not in the local index`), "absent from the index: said so");
  text = await run(8 * 86400000);
  assert.match(text, /o\/a#\d+ .*not shown \(4d\): the local index is 8d old/);
});

test("goal: the single-active-goal lookup reads <workspace>/propagation/state/<project>/GOALS.md (nothing injected, a real layout)", { tags: ["component"] }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-ws-"));
  const ws = path.join(root, "Acme");
  const mk = (rel, text) => { mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true }); writeFileSync(path.join(ws, rel), text); };
  mk(".propagates.yml", "workspace: true\n");
  mkdirSync(path.join(ws, "web", ".git"), { recursive: true });
  mkdirSync(path.join(ws, "api", ".git"), { recursive: true });
  const goal = (id) => `## ${id} · Goal\n\n**Active since 2026-11-13 · appetite 4 weeks**\n\n**Done when:** x.\n\n`;
  mk("propagation/state/web/GOALS.md", `# W\n\n${goal("G2")}`);                 // the project's own file: one active goal
  mk("propagation/state/workspace/GOALS.md", `# W\n\n${goal("G1")}${goal("G3")}`);  // the workspace's: two
  const dir = state();
  mkdirSync(path.join(dir, "sessions"), { recursive: true });
  writeFileSync(path.join(dir, "sessions", "checkouts.json"), JSON.stringify({ checkouts: [{ path: path.join(ws, "web"), repo: "o/web" }, { path: path.join(ws, "api"), repo: "o/api" }] }));
  const gh = fakeGithub({ repos: repoSet(HUB, "o/web", "o/api") });
  const sink = io();
  assert.equal(await broadcastCmd(["new", "--title", "T", "--goal", "G9", "--to", "o/web,o/api", "--body-file", toBody(), "--json"], { io: sink, gh: gh.gh, hub: HUB, stateDirPath: dir }), 0, sink.err.join("\n"));
  const plan = JSON.parse(sink.out.join("\n"));
  assert.equal(plan.children.find((c) => c.repo === "o/web").goal, "G2", "the project's file wins, found under propagation/state, not on an ancestor");
  assert.equal(plan.children.find((c) => c.repo === "o/api").goal, null, "no project file, and the workspace file has two active goals: Goal unset");
});

/** A workspace `Acme`, its state dir, and a sessions cache naming the checkouts. */
function layout(checkouts) {
  const root = mkdtempSync(path.join(os.tmpdir(), "bc-lay-"));
  const dir = state();
  mkdirSync(path.join(dir, "sessions"), { recursive: true });
  writeFileSync(path.join(dir, "sessions", "checkouts.json"), JSON.stringify({ checkouts: checkouts.map(([p, repo]) => ({ path: path.join(root, p), repo })) }));
  const put = (rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text); };
  return { root, dir, put };
}
const GOAL = (id) => `## ${id} · Goal\n\n**Active since 2026-11-13 · appetite 4 weeks**\n\n**Done when:** x.\n\n`;
const sidecar = (project, remote, repoRoot) => `schema_version: 1\nproject: ${project}\nrepo_root: ${repoRoot}\nremote: https://github.com/${remote}.git\n`;

test("goal lookup: a checkout folder and a state dir with DIFFERENT names are joined by the state dir's .sidecar.yml", { tags: ["component"] }, () => {
  const L = layout([["Acme/web-app", "o/web-app"]]);
  L.put("Acme/web-app/.git/HEAD", "x");
  L.put("Acme/propagation/state/webapp/.sidecar.yml", sidecar("webapp", "o/web-app", "web-app"));
  L.put("Acme/propagation/state/webapp/GOALS.md", `# W\n\n${GOAL("G2")}`);
  assert.deepEqual(activeGoalsOf("o/web-app", { stateDirPath: L.dir, hubRoot: null }), { ids: ["G2"] });
  // a decoy whose FOLDER name equals the checkout's but whose sidecar names another repo must not win
  L.put("Acme/propagation/state/web-app/.sidecar.yml", sidecar("web-app", "o/other", "other"));
  L.put("Acme/propagation/state/web-app/GOALS.md", `# W\n\n${GOAL("G7")}`);
  assert.deepEqual(activeGoalsOf("o/web-app", { stateDirPath: L.dir, hubRoot: null }), { ids: ["G2"] });
});

test("goal lookup: a repo that is its own workspace (its own state/workspace names it) still finds GOALS.md in the PARENT workspace's state/<project>/", { tags: ["component"] }, () => {
  const L = layout([["Acme/vault", "o/vault"]]);
  L.put("Acme/vault/.propagates.yml", "workspace: true\n");
  L.put("Acme/vault/propagation/state/workspace/.sidecar.yml", sidecar("workspace", "o/vault", "."));
  L.put("Acme/propagation/state/vault/.sidecar.yml", sidecar("vault", "o/vault", "vault"));
  L.put("Acme/propagation/state/vault/GOALS.md", `# W\n\n${GOAL("G4")}`);
  assert.deepEqual(activeGoalsOf("o/vault", { stateDirPath: L.dir, hubRoot: null }), { ids: ["G4"] });
});

test("goal lookup: no checkout, no state dir, no file and an unreadable file are FOUR different answers; the dry run says which", { tags: ["component"] }, async () => {
  const L = layout([["Acme/a", "o/a"], ["Acme/b", "o/b"], ["Acme/c", "o/c"]]);
  L.put("Acme/propagation/state/b/.sidecar.yml", sidecar("b", "o/b", "b"));
  L.put("Acme/propagation/state/c/.sidecar.yml", sidecar("c", "o/c", "c"));
  L.put("Acme/propagation/state/c/GOALS.md", "not a goals file at all\n");
  const why = (repo) => activeGoalsOf(repo, { stateDirPath: L.dir, hubRoot: null });
  assert.match(why("o/zzz").why, /no checkout in the sessions cache/);
  assert.match(why("o/a").why, /no propagation\/state directory holds o\/a/);
  assert.match(why("o/b").why, /no GOALS\.md in /);
  assert.match(why("o/c").why, /GOALS\.md unreadable: .*format not recognised/);
  const gh = fakeGithub({ repos: repoSet(HUB, "o/c") });
  const sink = io();
  assert.equal(await broadcastCmd(["new", "--title", "T", "--goal", "G3", "--to", "o/c", "--body-file", toBody()], { io: sink, gh: gh.gh, hub: HUB, stateDirPath: L.dir }), 0, sink.err.join("\n"));
  assert.match(sink.out.join("\n"), /^    Goal: not set \(GOALS\.md unreadable: .*format not recognised/m);
});
