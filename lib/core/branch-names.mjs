// lib/core/branch-names.mjs — what a branch may be called, and which `git` calls create one (propagate#646). One
// source for the PreToolUse check (lib/guard/branch.mjs) and the claim signal (lib/sessions/derive.mjs). Pure.
//
// The shape is `rule:branch-and-worktree-names`. It differs from the worktree helper in one case: the helper also takes
// `epic/<slug>` with no issue number, the rule does not.
export const TYPES = "feat|fix|perf|refactor|docs|test|chore";

const SLUG = "[a-z0-9]+(?:-[a-z0-9]+){0,4}";
export const BRANCH_PATTERN = new RegExp(`^(?:${TYPES})/(?:\\d+-)?${SLUG}$`);
/** An epic integration branch: the land gate (#671) lets `gh pr merge` into one through. */
export const EPIC_BRANCH = new RegExp(`^epic/\\d+-${SLUG}$`);
const EXCEPTIONS = [/^(?:main|master)$/, /^worktree-agent-/, EPIC_BRANCH, /^gate\/\d{4}-\d{2}-\d{2}[a-z]?$/];

export const conforms = (name) => BRANCH_PATTERN.test(name) || EXCEPTIONS.some((re) => re.test(name));

// git options before the subcommand that take a value
const GIT_VALUE = new Set(["-c", "--namespace", "--config-env", "--git-dir", "--work-tree"]);
// `git branch <name>` creates only when every flag is one of these; any other flag lists, deletes or edits
const BRANCH_CREATE = /^(?:-f|-t|--track(?:=.*)?|--no-track)$/;

/** The value of the first of `short`/`long` flags in `args`: `-b x`, `-bx`, `--create x`, `--create=x`. */
function flagValue(args, short, long = []) {
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === "--") break;
    if (long.includes(a) || short.includes(a)) return { name: args[j + 1] ?? null, flag: a };
    const l = long.find((x) => a.startsWith(`${x}=`));
    if (l) return { name: a.slice(l.length + 1), flag: l };
    const s = short.find((x) => a.length > 2 && a.startsWith(x));
    if (s) return { name: a.slice(2), flag: s };
  }
  return null;
}

/**
 * `{name, sig, dirs}` when the words after `git` create (or rename to) a branch, else null. `dirs` are the `-C` values.
 * Not seen: `push origin HEAD:<new>`, `checkout --track origin/x`, `stash branch`, the GitHub create-branch tool.
 */
export function createdBranch(words) {
  const dirs = [];
  let i = 0;
  for (; i < words.length && words[i].startsWith("-"); i++) {
    if (words[i] === "-C") dirs.push(words[++i]);
    else if (GIT_VALUE.has(words[i])) i++;
  }
  const sub = words[i];
  const args = words.slice(i + 1);
  if (args.includes("-h") || args.includes("--help")) return null;
  const made = (name, sig) => (name && !name.startsWith("-") ? { name, sig, dirs } : null);

  if (sub === "switch" || sub === "checkout") {
    const v = sub === "switch" ? flagValue(args, ["-c", "-C"], ["--create", "--force-create"]) : flagValue(args, ["-b", "-B"]);
    return v ? made(v.name, `git ${sub} ${v.flag}`) : null;
  }
  if (sub === "worktree" && args[0] === "add") {
    const rest = args.slice(1);
    const v = flagValue(rest, ["-b", "-B"]);
    if (v) return made(v.name, "git worktree add -b");
    if (rest.includes("--detach") || rest.includes("-d")) return null;
    const pos = rest.filter((a, j) => !a.startsWith("-") && rest[j - 1] !== "--reason");
    // a path alone makes a branch named after its last part; with a commit-ish it checks that out
    return pos.length === 1 ? made(pos[0].replace(/\/+$/, "").split("/").pop(), "git worktree add") : null;
  }
  if (sub !== "branch") return null;
  const flags = args.filter((a) => a.startsWith("-"));
  const pos = args.filter((a) => !a.startsWith("-"));
  const move = flags.find((f) => /^(?:-[cCmM]|--copy|--move)$/.test(f));
  if (move) return made(pos.at(-1), `git branch ${move}`);
  return flags.every((f) => BRANCH_CREATE.test(f)) ? made(pos[0], "git branch") : null;
}
