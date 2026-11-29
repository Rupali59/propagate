/**
 * A stub `gh` for board tests (propagate#460): a script given as PROPAGATE_GH_BIN that appends every call to a log and
 * answers from routes. Nothing here reaches GitHub.
 *
 * routes: [{match: "<regex over 'METHOD path'>", responses: [{status?, stdout?, stderr?}, ...]}]. The first route whose
 * regex matches answers; its responses are consumed in order and the last one repeats. No match is exit 1 with a loud
 * message, so an unplanned call can never read as an empty answer.
 *
 * A route may carry `afterWrite`: responses used once any non-GET call has been made, so a board can change its answer
 * after a PATCH instead of replaying a scripted second read.
 */
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.STUB_DIR;
const argv = process.argv.slice(2);
let method = "GET";
const xi = argv.indexOf("-X");
if (xi >= 0) method = argv[xi + 1];
if (argv[0] === "api" && argv.includes("graphql")) method = "POST";
const target = argv.slice(1).find((a, i) => (a.startsWith("/") || a === "graphql" || a === "user") && argv[i] !== "-X") || "";
const input = argv.includes("--input") ? fs.readFileSync(0, "utf8") : null;
const callsPath = dir + "/calls.jsonl";
// STATEFUL: once any non-GET call has been logged, a route that has \`afterWrite\` answers from it instead (a board that changed).
const wrote = fs.existsSync(callsPath) && fs.readFileSync(callsPath, "utf8").split("\\n").filter(Boolean).some((l) => JSON.parse(l).method !== "GET");
fs.appendFileSync(callsPath, JSON.stringify({ method, path: target, argv, input }) + "\\n");
const routes = JSON.parse(fs.readFileSync(dir + "/routes.json", "utf8"));
const key = method + " " + target;
const statePath = dir + "/counts.json";
const counts = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
for (let i = 0; i < routes.length; i++) {
  if (!new RegExp(routes[i].match).test(key)) continue;
  const useAfter = wrote && routes[i].afterWrite;
  const ck = useAfter ? i + "w" : i;
  const list = useAfter ? routes[i].afterWrite : routes[i].responses;
  const n = counts[ck] || 0;
  counts[ck] = n + 1;
  fs.writeFileSync(statePath, JSON.stringify(counts));
  const r = list[Math.min(n, list.length - 1)];
  process.stdout.write(r.stdout || "");
  process.stderr.write(r.stderr || "");
  process.exit(r.status || 0);
}
process.stderr.write("board-gh-stub: no route for " + key + "\\n");
process.exit(1);
`;

/** @returns {{bin: string, dir: string, calls: () => object[], writes: () => object[], env: object}} */
export function makeBoardStub(routes) {
  const dir = mkdtempSync(path.join(tmpdir(), "board-gh-"));
  writeFileSync(path.join(dir, "routes.json"), JSON.stringify(routes));
  const bin = path.join(dir, "gh");
  writeFileSync(bin, SCRIPT.replace("#!/usr/bin/env node", `#!${process.execPath}`).replace('const dir = process.env.STUB_DIR;', `const dir = ${JSON.stringify(dir)};`));
  chmodSync(bin, 0o755);
  const calls = () => {
    const f = path.join(dir, "calls.jsonl");
    return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { bin, dir, calls, writes: () => calls().filter((c) => c.method !== "GET"), env: { PROPAGATE_GH_BIN: bin } };
}

export const ok = (body) => ({ status: 0, stdout: typeof body === "string" ? body : JSON.stringify(body) });
export const fail = (httpStatus, msg = "server error") => ({ status: 1, stderr: `gh: ${msg} (HTTP ${httpStatus})\n` });

/** A fake board's field list: every id is a fake number; option ids are the lower-cased name. */
export function fieldsFixture({ withGoal = true, goalOptions = ["G1", "Parked"], statusOptions = ["Backlog", "Ready", "Done"] } = {}) {
  const sel = (id, name, opts) => ({ id, name, data_type: "single_select", options: opts.map((o) => ({ id: `o-${name}-${o}`.toLowerCase(), name: { raw: o, html: o } })) });
  return [
    { id: 1, name: "Title", data_type: "title" },
    sel(2, "Status", statusOptions),
    sel(3, "Size", ["XS", "S", "M"]),
    sel(4, "Priority", ["P0", "P1", "P2", "P3"]),
    ...(withGoal ? [sel(5, "Goal", goalOptions)] : []),
    sel(6, "Model", ["Opus", "Sonnet", "Haiku"]),
    sel(7, "Item type", ["bug", "feature"]),
    { id: 8, name: "Minutes", data_type: "number" },
    { id: 9, name: "Tokens", data_type: "number" },
  ];
}

const sv = (name, v) => ({ name, data_type: "single_select", value: v == null ? null : { name: { raw: v, html: v } } });
const nv = (name, v) => ({ name, data_type: "number", value: v ?? null });

/** One REST item. `v` holds the field values by name; omitted means empty. */
export function itemFixture({ id, number, state = "open", body = "", v = {} }) {
  return {
    id,
    content_type: "Issue",
    content: { id: id * 10, number, state, body, title: `item ${number}`, repository_url: "https://api.github.com/repos/o/r" },
    fields: [sv("Status", v.Status), sv("Size", v.Size), sv("Priority", v.Priority), sv("Goal", v.Goal), sv("Model", v.Model), sv("Item type", v["Item type"]), nv("Minutes", v.Minutes), nv("Tokens", v.Tokens)],
  };
}
