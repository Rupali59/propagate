/**
 * lib/design/floor-read.mjs: gathers what `propagate design floor` decides on (propagate#528 step 2). `gh` is injected
 * (lib/broadcast/gh.mjs makeGh: PROPAGATE_GH_BIN overrides the binary), so a test runs the whole read against a stub.
 *
 *   1. `gh pr view <n> --repo <repo> --json files,changedFiles,body,baseRefOid`: one call. gh returns at most 100 files, so a
 *      `changedFiles` that differs from the list is "cannot check", never a pass over a partial list.
 *   2. `.impeccable/propagate.json` at `baseRefOid`: a 404 is "no override" (floor 0.75); any other failure is "cannot check".
 *   3. only after a 404: the base's `.gitignore`, to tell "no override" from "an override this repo keeps untracked".
 */
import { OVERRIDE_PATH, evaluateFloor, ignoresImpeccable, parseOverride } from "./floor.mjs";

const REF = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const first = (s) => String(s ?? "").trim().split("\n")[0];
const isNotFound = (r) => /HTTP 404|Not Found/i.test(`${r.stderr}\n${r.stdout}`);
const RAW = ["-H", "Accept: application/vnd.github.raw"];

export const parseRef = (s) => {
  const m = REF.exec(String(s ?? ""));
  return m ? { repo: m[1], pr: Number(m[2]) } : null;
};

/**
 * @param {object} o
 * @param {(args: string[]) => {status: number, stdout: string, stderr: string}} o.gh
 * @param {string} o.ref `owner/repo#N`
 * @returns {{code: 0|1|2, lines: string[], result?: object}}
 */
export function readAndEvaluate({ gh, ref }) {
  const p = parseRef(ref);
  if (!p) return { code: 2, lines: [`design floor: \`${ref ?? ""}\` is not owner/repo#N`] };
  const view = gh(["pr", "view", String(p.pr), "--repo", p.repo, "--json", "files,changedFiles,body,baseRefOid"]);
  if (view.status !== 0) return { code: 2, lines: [`design floor: cannot check: gh pr view failed: ${first(view.stderr || view.stdout) || `exit ${view.status}`}`] };
  let pr;
  try {
    pr = JSON.parse(view.stdout);
  } catch {
    return { code: 2, lines: ["design floor: cannot check: gh pr view printed no JSON"] };
  }
  if (!Array.isArray(pr?.files) || typeof pr?.changedFiles !== "number" || typeof pr?.baseRefOid !== "string" || !/^[0-9a-f]{7,40}$/.test(pr.baseRefOid)) {
    return { code: 2, lines: ["design floor: cannot check: gh pr view lacked files, changedFiles or baseRefOid"] };
  }
  if (pr.changedFiles !== pr.files.length) {
    return { code: 2, lines: [`design floor: cannot check: file list truncated (the PR changes ${pr.changedFiles} files, gh listed ${pr.files.length})`] };
  }
  const files = pr.files.map((f) => f?.path).filter((x) => typeof x === "string");
  if (files.length !== pr.files.length) return { code: 2, lines: ["design floor: cannot check: a changed file had no path in gh's answer"] };

  const at = `repos/${p.repo}/contents`;
  const ovr = gh(["api", `${at}/${OVERRIDE_PATH}?ref=${pr.baseRefOid}`, ...RAW]);
  let text = null;
  let untracked = false;
  const notes = [];
  if (ovr.status === 0) text = ovr.stdout;
  else if (isNotFound(ovr)) {
    const ig = gh(["api", `${at}/.gitignore?ref=${pr.baseRefOid}`, ...RAW]);
    if (ig.status === 0) untracked = ignoresImpeccable(ig.stdout);
    else if (!isNotFound(ig)) notes.push(`could not check whether the override is ignored: reading .gitignore at the base failed: ${first(ig.stderr || ig.stdout) || `exit ${ig.status}`}`);
  } else {
    return { code: 2, lines: [`design floor: cannot check: reading ${OVERRIDE_PATH} at the base failed: ${first(ovr.stderr || ovr.stdout) || `exit ${ovr.status}`}`] };
  }
  const result = evaluateFloor({ files, body: pr.body, override: parseOverride(text), overrideUntracked: untracked, notes });
  return { code: result.code, lines: result.lines, result };
}
