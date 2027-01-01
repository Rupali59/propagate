// public-text-guard (propagate#481). Fakes only: "Acme Client", "Jane Placeholder", fake-owner/fake-repo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { decide, respond, targets, loadMap } from "../../hooks/public-text-guard.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "hooks", "public-text-guard.mjs");
const bash = (command, extra = {}) => ({ tool_name: "Bash", tool_input: { command }, cwd: "/fake/cwd", ...extra });
const MAP = { terms: ["Acme Client", "Jane Placeholder"] };
const PUBLIC = { isPrivate: () => false, repoOfCwd: () => "fake-owner/fake-repo", map: MAP };
const COMMENT = (body) => `gh issue comment 1 -R fake-owner/fake-repo --body "${body}"`;

test("targets: only the gh create/comment/edit shapes, never quoted text", { tags: ["integration"] }, () => {
  assert.equal(targets("gh issue comment 1 --body x").length, 1);
  assert.equal(targets("gh pr create --title t").length, 1);
  assert.equal(targets("gh issue close 1").length, 0);
  assert.equal(targets("gh issue close 1 --comment done").length, 1);
  assert.equal(targets(`git commit -m "gh issue comment"`).length, 0);
  assert.equal(targets("gh issue list").length, 0);
});

test("a public repo with a mapped name in --body is denied, naming field and term", { tags: ["integration"] }, () => {
  const d = decide(bash(COMMENT("cost for acme client work")), PUBLIC);
  assert.equal(d.deny, true);
  assert.match(d.reason, /body/);
  assert.match(d.reason, /acme client/i);
});

test("the title is scanned and the match is word-bounded", { tags: ["integration"] }, () => {
  assert.equal(decide(bash(`gh pr create -R fake-owner/fake-repo --title "Jane Placeholder fix" --body ok`), PUBLIC).deny, true);
  assert.equal(decide(bash(COMMENT("Acme Clientele is a different word")), PUBLIC).deny, false);
});

test("--body-file is read relative to cwd and denied on a hit", { tags: ["integration"] }, () => {
  const reads = [];
  const readFile = (p) => { reads.push(p); return "notes about Jane Placeholder"; };
  const d = decide(bash("gh issue create -R fake-owner/fake-repo --title t --body-file notes.md"), { ...PUBLIC, readFile });
  assert.equal(d.deny, true);
  assert.match(d.reason, /body-file notes\.md/);
  assert.deepEqual(reads, ["/fake/cwd/notes.md"]);
});

test("a heredoc body is scanned", { tags: ["integration"] }, () => {
  const cmd = `gh issue comment 1 -R fake-owner/fake-repo --body "$(cat <<'EOF'\nspent on Acme Client\nEOF\n)"`;
  assert.equal(decide(bash(cmd), PUBLIC).deny, true);
});

test("a private repo is allowed silently", { tags: ["integration"] }, () => {
  const d = decide(bash(COMMENT("Acme Client")), { ...PUBLIC, isPrivate: () => true });
  assert.deepEqual(d, { deny: false });
});

test("no identity map warns and allows", { tags: ["integration"] }, () => {
  const d = decide(bash(COMMENT("Acme Client")), { ...PUBLIC, map: { error: "no identity map at /x" } });
  assert.equal(d.deny, false);
  assert.match(d.warn, /no identity map/);
});

test("loadMap: missing and empty maps are errors, never an empty term list", { tags: ["integration"] }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ptg-"));
  assert.match(loadMap({ PROPAGATE_STATE_DIR: dir }).error, /no identity map/);
  writeFileSync(path.join(dir, "identity-map.json"), "{}");
  assert.match(loadMap({ PROPAGATE_STATE_DIR: dir }).error, /holds no names/);
  writeFileSync(path.join(dir, "identity-map.json"), JSON.stringify({ names: { "Acme Client": "client-a" }, allow: [] }));
  assert.deepEqual(loadMap({ PROPAGATE_STATE_DIR: dir }).terms, ["Acme Client"]);
});

test("a failed visibility read warns and allows", { tags: ["integration"] }, () => {
  const d = decide(bash(COMMENT("Acme Client")), { ...PUBLIC, isPrivate: () => { throw new Error("offline"); } });
  assert.equal(d.deny, false);
  assert.match(d.warn, /visibility read failed \(offline\)/);
});

test("--body-file - warns that stdin is unseen", { tags: ["integration"] }, () => {
  const d = decide(bash("gh issue create -R fake-owner/fake-repo --title t --body-file -"), PUBLIC);
  assert.equal(d.deny, false);
  assert.match(d.warn, /stdin/);
});

test("the escape is honoured", { tags: ["integration"] }, () => {
  assert.equal(decide(bash(COMMENT("Acme Client") + " # public-ok: the client approved naming"), PUBLIC).deny, false);
  assert.equal(decide(bash(COMMENT("Acme Client") + " # public-ok:"), PUBLIC).deny, true);
});

test("a /Users path in the body is denied", { tags: ["integration"] }, () => {
  const d = decide(bash(COMMENT("see /Users/x/notes.md")), PUBLIC);
  assert.equal(d.deny, true);
  assert.match(d.reason, /\/Users\/x/);
});

test("a non-gh command and non-Bash tools are no-ops", { tags: ["integration"] }, () => {
  assert.deepEqual(decide(bash("echo Acme Client"), PUBLIC), { deny: false });
  assert.deepEqual(decide({ tool_name: "Edit", tool_input: {} }, PUBLIC), { deny: false });
});

test("respond writes a deny JSON and the spawned hook survives garbage stdin", { tags: ["integration"] }, () => {
  let out = "";
  respond(bash(COMMENT("Acme Client")), PUBLIC, (s) => { out += s; });
  assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, "deny");
  const r = spawnSync("node", [HOOK], { env: hermeticEnv(), input: "not json {", encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("spawned hook: stub gh says public, real map file, deny; stub says private, silent", { tags: ["integration"] }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ptg-"));
  writeFileSync(path.join(dir, "identity-map.json"), JSON.stringify({ "Acme Client": "client-a" }));
  const stub = (priv) => {
    const p = path.join(dir, `gh-${priv}`);
    writeFileSync(p, `#!/bin/sh\necho ${priv}\n`, { mode: 0o755 });
    return p;
  };
  const runIn = (bin) => {
    const st = mkdtempSync(path.join(tmpdir(), "ptg-"));
    writeFileSync(path.join(st, "identity-map.json"), readFileSync(path.join(dir, "identity-map.json")));
    return spawnSync("node", [HOOK], { input: JSON.stringify(bash(COMMENT("Acme Client"))), encoding: "utf8", env: { ...hermeticEnv(), PROPAGATE_STATE_DIR: st, PROPAGATE_GH_BIN: bin } });
  };
  const pub = runIn(stub("false"));
  assert.equal(pub.status, 0);
  assert.equal(JSON.parse(pub.stdout).hookSpecificOutput.permissionDecision, "deny");
  const priv = runIn(stub("true"));
  assert.equal(priv.stdout, "");
});

// #500: a body file written by a heredoc earlier in the same command. Fakes only.
const MISSING = () => { throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }); };
const POST = "gh issue comment 1 -R fake-owner/fake-repo --body-file body.md";

test("a same-command heredoc body with a mapped term is denied, naming only field and term", { tags: ["integration"] }, () => {
  for (const cmd of [
    `cat > body.md <<'EOF'\nspent on Acme Client\nEOF\n${POST}`,
    `cat <<EOF > body.md\nspent on Acme Client\nEOF\n${POST}`,
    `tee body.md <<'EOF' >/dev/null\nspent on Acme Client\nEOF\n${POST}`,
  ]) {
    const d = decide(bash(cmd), { ...PUBLIC, readFile: MISSING });
    assert.equal(d.deny, true, cmd);
    assert.match(d.reason, /fake-owner\/fake-repo is public and its body-file body\.md contains "Acme Client"/);
    assert.doesNotMatch(d.reason, /spent on/);
  }
});

test("a same-command heredoc body with no mapped term is allowed", { tags: ["integration"] }, () => {
  const d = decide(bash(`cat > body.md <<'EOF'\nplain text\nEOF\n${POST}`), { ...PUBLIC, readFile: MISSING });
  assert.deepEqual(d, { deny: false });
});

test("a missing body file that no heredoc writes is denied, not warned", { tags: ["integration"] }, () => {
  const d = decide(bash(POST), { ...PUBLIC, readFile: MISSING });
  assert.equal(d.deny, true);
  assert.match(d.reason, /write the body file in an earlier call, then post, so it can be checked/);
  // a heredoc that writes a different file does not cover it
  assert.equal(decide(bash(`cat > other.md <<'EOF'\nx\nEOF\n${POST}`), { ...PUBLIC, readFile: MISSING }).deny, true);
});

test("an existing body file is still read and allowed when clean", { tags: ["integration"] }, () => {
  assert.deepEqual(decide(bash(POST), { ...PUBLIC, readFile: () => "clean" }), { deny: false });
});

test("--body-file words inside a quoted --body, or after a shell comment, are not a flag", { tags: ["integration"] }, () => {
  const none = { ...PUBLIC, readFile: MISSING };
  assert.deepEqual(decide(bash(`gh issue create -R fake-owner/fake-repo --title t --body "use --body-file x here"`), none), { deny: false });
  assert.deepEqual(decide(bash(`gh issue create -R fake-owner/fake-repo --title t --body 'use --body-file x'`), none), { deny: false });
  assert.deepEqual(decide(bash(`gh issue create -R fake-owner/fake-repo --title t --body ok # --body-file nope`), none), { deny: false });
});
