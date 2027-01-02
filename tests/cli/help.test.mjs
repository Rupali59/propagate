/**
 * `--help` / `-h` / `help [cmd]`, answered from COMMANDS above the flag check.
 *
 * Before this, `propagate --help` printed `unknown mode: --help` plus a 3 KB
 * one-line usage, and `verify --help` was refused as an unknown flag. The
 * population below is DERIVED from COMMANDS, with a floor -- a hand-listed set
 * would pass while a newly-added command answered nothing
 * (`rule:derive-dont-curate`).
 */
// @size medium — starts processes (CLI or script); run when affected
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { COMMANDS, renderHelp, helpRequest } from "../../lib/core/commands.mjs";
import { hermeticEnv } from "../helpers/hermetic-env.mjs";

// The population is checked in-process against the table cli.mjs renders from. Only the wiring is spawned: one real
// run per journey (the global list, a group's help, a refusal). One process per command cost 40 s (#668).
const CLI = fileURLToPath(new URL("../../cli.mjs", import.meta.url));
const run = (argv) => spawnSync(process.execPath, [CLI, ...argv], { env: hermeticEnv(), encoding: "utf8" });

const NAMES = Object.keys(COMMANDS);
/** Every proper word prefix of a command name: `broadcast`, `kb`, `kb watch`, `sessions`, … */
const PREFIXES = [...new Set(NAMES.flatMap((n) => n.split(" ").slice(0, -1).map((_, i, head) => head.slice(0, i + 1).join(" "))))];
/** What `<argv>` prints: the same two calls cli.mjs makes. */
const help = (argv) => {
  const ask = helpRequest(argv);
  return ask && !ask.unknown ? renderHelp(ask.name) : null;
};

test("EVERY COMMANDS entry answers `<cmd> --help` and `help <cmd>` with its own name — derived, with a floor", { tags: ["integration"] }, () => {
  assert.ok(NAMES.length >= 40, `only ${NAMES.length} commands — the derivation has gone blind, not found nothing`);
  const failures = NAMES.filter((name) => {
    const words = name.split(" ");
    const text = help([...words, "--help"]);
    return !text?.startsWith(`propagate ${name}`) || help(["help", ...words]) !== text || help([...words, "-h"]) !== text;
  });
  assert.deepEqual(failures, []);
});

test("every group name answers --help with all of its subcommands, whether or not it is itself a command (#657)", { tags: ["integration"] }, () => {
  assert.ok(PREFIXES.length >= 10, `only ${PREFIXES.length} groups — the derivation has gone blind`);
  assert.ok(PREFIXES.some((p) => !Object.hasOwn(COMMANDS, p)), "no bare group left: the #657 case is no longer covered");
  for (const prefix of PREFIXES) {
    const text = help([...prefix.split(" "), "--help"]);
    assert.ok(text, `\`${prefix} --help\` is refused`);
    assert.equal(help(["help", ...prefix.split(" ")]), text, prefix);
    for (const sub of NAMES.filter((n) => n.startsWith(`${prefix} `))) {
      assert.ok(text.split("\n").some((l) => `${l} `.startsWith(`  ${sub.padEnd(18)} `)), `\`${prefix} --help\` does not list ${sub}`);
    }
  }
});

test("the args:null commands get a DEFINED answer that says their flags are not enumerated", { tags: ["integration"] }, () => {
  const nulls = NAMES.filter((n) => COMMANDS[n].args === null);
  assert.ok(nulls.length >= 7, `expected the seven handled-but-undocumented commands, found ${nulls.length}`);
  for (const n of nulls) assert.match(renderHelp(n), /not yet enumerated/, `${n} must say why it lists no flags`);
});

test("command help lists every declared flag", { tags: ["integration"] }, () => {
  const text = help(["verify", "--help"]);
  for (const flag of Object.keys(COMMANDS.verify.flags)) assert.match(text, new RegExp(flag.replace(/-/g, "\\-")));
});

test("what is not a help request is left to the normal path; an unknown name is not rendered", { tags: ["integration"] }, () => {
  assert.equal(helpRequest(["not-a-real-mode"]), null);
  assert.equal(helpRequest(["verify", "--reason", "--help"]), null, "the VALUE of a value flag is text");
  assert.equal(helpRequest(["broadcast", "nosuch", "--help"]).unknown, "broadcast nosuch");
  assert.equal(renderHelp("nosuchcmd"), null);
  assert.equal(renderHelp("broad"), null, "a partial word is not a group");
});

test("spawned: global help lists every command once, grouped, one line each", { tags: ["integration"] }, () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, renderHelp(null));
  assert.equal(help(["-h"]), r.stdout);
  assert.equal(help(["help"]), r.stdout);
  for (const name of NAMES) {
    // Rows are `  <name padded to 18> <summary>`; padding keeps `reminders` from matching `reminders sync`.
    const lines = r.stdout.split("\n").filter((l) => l.startsWith(`  ${name.padEnd(18)} `));
    assert.equal(lines.length, 1, `${name} must appear exactly once in the global list`);
  }
  assert.match(r.stdout, /Settle drift/);
});

test("spawned: a bare group's --help exits 0 and prints it (#657)", { tags: ["integration"] }, () => {
  const r = run(["broadcast", "--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, renderHelp("broadcast"));
});

test("spawned: help for a command that does not exist is a named refusal, exit 2", { tags: ["integration"] }, () => {
  const r = run(["help", "nosuchcmd"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command: nosuchcmd/);
});
