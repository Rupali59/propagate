/**
 * What KIND of document is this, and how do we know?
 *
 * Kind matters because it sets the staleness rule. A `plan` going quiet is correct — it
 * describes a change that finished. A `page-spec` going quiet is a defect — it describes
 * a surface that still exists. Nothing in this tree distinguished them, so every doc was
 * judged by the same (absent) standard.
 *
 * Kind is INFERRED where a convention is reliable and DECLARED where it is not. Measured
 * across 7 projects / 262 docs: 97 inferrable by filename, 95 by directory, 70 residue.
 * So the migration is 70 declarations, not 262.
 *
 * Inference alone is not enough, and the failure is instructive: a first classifier put
 * 17 Motherboard docs in "unclassified", and that bucket contained
 * `docs/sdk/{auth-model,env-vars,compatibility,path-forwarding}.md` — the most valuable
 * backend specs in the repo, invisible because they match nobody's naming convention.
 *
 * `undeclared` is therefore a VALUE, never a silence (rule:discernment-checks §2). The
 * residue is exactly where the taxonomy is wrong, so it has to be countable.
 */

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

/**
 * The kinds, with the lifecycle each implies (derive the count: Object.keys(KINDS).length), from what the tree already
 * contains — not invented. Adding another should require finding docs that fit none.
 *
 * (The count read "Seven" while listing eight; corrected 2026-08-22 when `gotchas`
 * was added, since a stated count that nobody derives is the failure `state` itself
 * warns about.)
 *
 * `gotchas` cleared that bar: `GOTCHAS.md` is the third member of the STATE /
 * DECISIONS / GOTCHAS set and fit none of the other eight — it is not append-only,
 * not "what is true now", not a plan, spec, design, ops note or router. Until it was
 * added, `kindOf()` returned `{kind: null, source: "undeclared"}` for every one in
 * the tree.
 */
// `maintain.rule` is one of exactly six values — `age`, `declared-state`,
// `append-only`, `completeness`, `reference-integrity`, `none` — the same enum skills/curate-docs/lib/
// taxonomy.mjs's STALENESS derives from. Structured on purpose: nothing should
// ever have to parse `why` prose looking for an enum (rule:discernment-checks §6).
export const KINDS = {
  "decision-log": {
    what: "append-only; never edit a past entry, supersede it",
    create: "when a choice is made that will need to be justified later and could plausibly be revisited",
    maintain: { rule: "append-only", why: "editing a past entry destroys the record of what was believed at the time; supersede instead" },
    link: "the entry it supersedes, if any, by anchor",
    never: "rewrite or delete a past entry to make the log read as though the earlier choice was never made",
  },
  state: {
    what: "what is true now; rots fastest, so name commands not counts",
    create: 'when a project needs one place that answers "what is true now" without reading code or history',
    maintain: { rule: "age", why: "a stale STATE.md reads as current, so silence itself is the defect it must never have" },
    link: "the DECISIONS.md entry that explains why the current state is what it is",
    never: "restate a count that a command can derive — name the command instead",
  },
  plan: {
    what: "a change over time; STALE BY DESIGN once it lands or is superseded",
    create: "when a change is scoped enough to execute against and needs a written spec before touching code",
    maintain: { rule: "declared-state", why: "going quiet is correct once the change lands; its defect is having no declared disposition, not age" },
    link: "the STATE.md entry recording whether it landed, and the code it changed",
    never: "keep serving as the source of truth for a change that has already shipped",
  },
  "page-spec": {
    what: "governs one rendered surface; must never go stale silently",
    create: "when a rendered surface exists that someone else must build or extend consistently",
    maintain: { rule: "age", why: "the surface still exists, so a surface change with no doc change is drift, not a natural lifecycle" },
    link: "the surface it governs and the design doc that specialises its system",
    never: "describe a surface that no longer renders, or drift silently from one that still does",
  },
  "functionality-spec": {
    what: "governs a service, endpoint or schema; must never go stale",
    create: "when a service, endpoint or schema exists that another team or service must integrate against correctly",
    maintain: { rule: "age", why: "the service still runs, so an undocumented behaviour change is an outage risk, not a lifecycle event" },
    link: "the code it governs and the client or SDK that consumes it",
    never: "describe an endpoint or schema shape the running service no longer implements",
  },
  design: {
    what: "design/IA intent; follows its surface",
    create: "when a rendered surface exists that someone else must extend consistently",
    maintain: { rule: "reference-integrity", why: "it names components, tokens and files that must exist; a name that resolves to nothing is a decided design the build never received (age is only the fallback when a doc asserts no names)" },
    link: "the surface it governs; the canonical playbook it specialises",
    never: "restate the playbook's token or component vocabulary — specialise, or diverge with a reason",
  },
  ops: {
    what: "environment and deploy; stale when the deploy changes",
    create: "when an environment or deploy path exists that someone other than its author must operate",
    maintain: { rule: "age", why: "a deploy changes silently underneath it, so age is the only signal that it may no longer match reality" },
    link: "the registry or config it describes (ports, secrets, deploy targets)",
    never: "hardcode a value a registry already owns — point at the registry instead",
  },
  router: {
    what: "routes to other docs and must not restate them",
    create: "when a directory or topic has enough documents that a newcomer needs one place to start",
    maintain: { rule: "completeness", why: "its job is coverage, not freshness — a router is stale when it misses a doc, not when it ages" },
    link: "every doc in its scope, and nothing else",
    never: "restate the content of a doc it routes to",
  },
  // The only kind that can be CURRENT and still deliver nothing: its entries carry
  // executable triggers, and a trigger that cannot fire is a hazard documented but
  // not delivered. Staleness checks cannot see that — lib/gotchas/parse.mjs can.
  gotchas: {
    what: "hazards and their triggers; can be current and still INERT if a trigger cannot fire",
    create: "when something costs more than ten minutes for a reason that was not obvious",
    maintain: { rule: "none", why: "hazards do not expire with age; its defect is an inert trigger, checked by lib/gotchas/parse.mjs, not by mtime" },
    link: "the code or command whose trigger it declares, and the incident that paid for it",
    never: "describe a hazard with no trigger and no cost — that is advice, not a gotcha",
  },
  // A REGISTER, not a log. Entries carry a status that is edited in place, so it
  // does not rot by going stale — it rots by reporting work already done.
  // propagate's own ISSUES.md header says it plainly: nine of twenty-five "open"
  // issues had been closed by a retirement nobody went back to record. Age tells
  // you nothing here; only re-triage does.
  issues: {
    what: "a register of numbered entries with statuses; rots by reporting closed work as open",
    create: "when a defect needs a numbered, re-triageable status rather than a narrative update",
    maintain: { rule: "none", why: "an old open issue is still open; age says nothing, only re-triage by a person can" },
    link: "the STATE.md or code that the issue's resolution will change",
    never: "let an entry's status go stale after the underlying work is actually done",
  },
  // A page under a `standards/` directory. Its frontmatter `kind:` (tool | global |
  // production | design) is the STANDARD's kind, not a doc kind, so kindOf() decides
  // this one by path and marker before it ever reads `kind:`.
  standard: {
    what: "a rule or practice other docs and code are held to; declares its authority and how it is checked",
    create: "when a practice must be applied the same way in more than one project and someone must be able to say what backs it",
    maintain: { rule: "reference-integrity", why: "a standard rots when the tool, version or source it cites moves; age alone says nothing" },
    link: "the authority it rests on, and the projects or checks that apply it",
    never: "state a practice with no authority and no way to check it",
  },
};

/** The standards kinds a standards page may declare in `kind:`. */
const STANDARD_KINDS = new Set(["tool", "global", "production", "design"]);

/**
 * Is this a standards page? A `standards/` directory segment, plus an `authority:` key, or
 * an `id:` together with a standards `kind`. The path alone is not enough (a plan can sit in
 * a directory called standards), and the frontmatter alone is not either.
 */
function isStandardsPage(p, meta) {
  if (!meta) return false;
  if (!p.split(/[\\/]/).includes("standards")) return false;
  return "authority" in meta || ("id" in meta && STANDARD_KINDS.has(meta.kind));
}

// Exported for lib/report/plans.mjs (`propagate plans --check`), which needs the
// same dated-basename test to explain what it excluded from the "plan" kind
// (a file under plans/ with no date in its name) and to pull a plan's authored
// date straight from its filename rather than spawning git for it.
export const DATED = /\d{4}-\d{2}-\d{2}/;

/** Frontmatter reader — same shape as rules/_check.mjs:45-57, which is proven. */
export function frontmatter(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return meta;
}

/** Tier 1 — unambiguous from the filename alone. */
function byFilename(p) {
  const n = path.basename(p);
  if (n === "DECISIONS.md" || p.includes(`${path.sep}decisions${path.sep}`)) return "decision-log";
  // TODO.md joins TODOS.md rather than getting its own kind: both answer "what
  // is outstanding now", which is what `state` already means. The tree uses both
  // spellings (13 plural, 2 singular) and only the plural was classified, so a
  // TODO.md was invisible to every consumer that branches on kind.
  if (["STATE.md", "TODOS.md", "TODO.md", "CHANGELOG.md"].includes(n)) return "state";
  if (n === "GOTCHAS.md") return "gotchas";
  // DESIGN.md is the product design spec by name in every stack (workspace-hub#40 A).
  if (n === "DESIGN.md") return "design";
  if (n === "ISSUES.md") return "issues";
  if (p.includes(`${path.sep}plans${path.sep}`) && DATED.test(n)) return "plan";
  if (n === "README.md") return "router";
  return null;
}

/** Tier 2 — directory conventions. Weaker than tier 1, still better than guessing. */
function byDirectory(p) {
  const s = p.split(path.sep).join("/");
  const n = path.basename(p).toUpperCase();
  if (s.includes("/content/")) return "page-spec";
  if (s.includes("/design-process/") || s.includes("/design/") || s.includes("/designs/") || s.includes("/ia/")) return "design";
  if (s.includes("/sdk/") || s.includes("/specs/")) return "functionality-spec";
  if (s.toLowerCase().includes("runbook") || n.startsWith("DEPLOY") || n.startsWith("ENV") || n.startsWith("INFRA"))
    return "ops";
  return null;
}

/**
 * Resolve a document's kind.
 *
 * Precedence is deliberate and must not reverse: **frontmatter always wins**. Inference
 * is a default for docs nobody has classified, never an override of someone who did.
 *
 * @returns {{kind: string|null, source: "frontmatter"|"filename"|"directory"|"undeclared", supersedes: string[]}}
 */
export function kindOf(filePath, readFile = (p) => readFileSync(p, "utf8")) {
  let meta = null;
  try {
    meta = frontmatter(readFile(filePath));
  } catch {
    meta = null; // unreadable is not undeclared, but the caller sees kind:null either way
  }

  const supersedes = parseSupersedes(meta?.supersedes);

  if (isStandardsPage(filePath, meta)) {
    return { kind: "standard", source: "frontmatter", supersedes };
  }
  // Only a value that is a doc kind counts; anything else (a typo, a standard's kind on a
  // page that is not a standards page) falls through as if it were not declared.
  if (meta?.kind && Object.hasOwn(KINDS, meta.kind)) {
    return { kind: meta.kind, source: "frontmatter", supersedes };
  }
  const f = byFilename(filePath);
  if (f) return { kind: f, source: "filename", supersedes };
  const d = byDirectory(filePath);
  if (d) return { kind: d, source: "directory", supersedes };
  return { kind: null, source: "undeclared", supersedes };
}

/** `supersedes: [a.md, b.md#section]` or a bare scalar. Always an array out. */
export function parseSupersedes(value) {
  if (!value) return [];
  const inner = /^\[(.*)\]$/.exec(value.trim());
  const raw = inner ? inner[1] : value;
  return raw
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

/**
 * Docs that CLAIM supersession in prose without declaring it.
 *
 * 75 of 105 supersession claims in this tree name no file — "supersedes v1 of the same
 * date", "Supersedes the 2026-06-14 astro-platform lock". Unfollowable by machine, and one-way, so
 * the superseded document never learns. That is how `DECISIONS.md` 2026-06-21 still reads
 * as current after `PRIVACY-CONTENT.md:250` overruled it.
 */
/**
 * Remove filenames and link targets before testing for a supersession CLAIM.
 *
 * `docs/conventions/STATE_MANAGEMENT.md` §88-93 mandates the archival filename
 * `<name>-superseded-<date>.md`. Without this strip, every archived-as-superseded
 * doc AND every doc that correctly links to one counts as claiming supersession in
 * prose — so following the archival convention permanently grew a ratchet declared
 * "must not grow". Measured 2026-08-18: archiving 14 plans and updating their
 * cross-links pushed docs.supersession_prose_only 107 -> 108, entirely from
 * filenames. The convention and the metric were on a collision course.
 *
 * Strips inline code, markdown link targets, and bare path-like tokens. What
 * survives is prose. A claim on the SAME line as a path must still fire — see the
 * "claim beside a path" case in tests/doc-kind.test.mjs; stripping must not become
 * a blanket amnesty.
 */
function stripPaths(line) {
  return line
    .replace(/`[^`]*`/g, " ")
    .replace(/\]\([^)]*\)/g, "]( )")
    .replace(/\S*\/\S*/g, " ")
    .replace(/\S+\.(?:md|mdx)\b/gi, " ");
}

export function proseOnlySupersession(filePath, readFile = (p) => readFileSync(p, "utf8")) {
  let raw;
  try {
    raw = readFile(filePath);
  } catch {
    return null; // unreadable — not a finding, and must not masquerade as clean
  }
  const meta = frontmatter(raw);
  if (parseSupersedes(meta?.supersedes).length > 0) return null; // declared
  const body = meta ? raw.slice(raw.indexOf("---", 3) + 3) : raw;
  const lines = body.split(/\r?\n/).map((l, i) => ({ line: i + 1, text: l.trim() }));

  // Fenced blocks are samples, not claims. A ```toml comment, a ```json key, a shell
  // example — none asserts anything about THIS document, but the line-wise grep counted
  // them identically to "this supersedes X". Measured 2026-08-19: 4 of 105 flagged docs
  // were fenced content, one being `"superseded": 0` inside daemon-GENERATED output that
  // regenerates every tick, so no edit could ever clear it. Documenting this very metric
  // tripped its own ratchet while the row for it was being written — which is the sense
  // in which the check could not reach zero.
  //
  // Fail-safe: an UNTERMINATED fence falls back to scanning everything, rather than
  // silently disabling the check for the rest of the file. A missing closing fence is a
  // typo, and a typo must not switch a check off — the same reasoning size-caps.sh's
  // HYGIENE_RENDER strip needed.
  const balanced = lines.filter((l) => l.text.startsWith("```")).length % 2 === 0;
  let inFence = false;
  const scannable = lines.filter((l) => {
    if (!balanced) return true;
    if (l.text.startsWith("```")) {
      inFence = !inFence;
      return false; // the fence marker itself is never prose
    }
    return !inFence;
  });

  // TWO conditions, and the order matters.
  //
  // 1. The word survives stripPaths(). That already excludes the archival
  //    filename convention `<name>-superseded-<date>.md` — the reason this
  //    detector was narrowed on 2026-08-18 — because the word lives INSIDE the
  //    path there and goes with it.
  // 2. The RAW line names a `.md` target. Checked before stripping, since
  //    stripPaths deletes exactly what we are looking for.
  //
  // Condition 2 is new, 2026-09-10, and it is a measurement fix in the same
  // family as the two before it. This entry's own note recorded that "75 of
  // 105" claims name no file at all, and that "claims naming no file" plus
  // detector false positives were the whole remainder — then counted them
  // anyway. A claim naming no target CANNOT gain a `supersedes:` key: there is
  // nothing to put in it. Counting it in a ratchet whose stated remedy is
  // "declare a target" makes the number unactionable and, worse, makes it grow
  // with authorship: measured 2026-09-10, the count went 101 -> 111 while 5 of
  // the original 101 were actually FIXED and 15 newly written docs joined. A
  // debt counter that rises when you write is measuring output, not debt.
  //
  // Also excluded by condition 2, correctly: "never prune; supersede by
  // appending" (a convention line), "stuck-claim supersession, superseded-owner
  // silence" (a watcher protocol, not a document), and "**Supersedes nothing.**"
  // — none of which any edit could ever clear.
  //
  // KNOWN LIMIT, stated rather than implied: same-line only. A claim whose
  // target sits on the NEXT line is missed. This makes the count a floor, not a
  // total, which is the honest reading of any line-wise scan.
  //
  // A DOCUMENT NAMING ITSELF IS NOT NAMING A TARGET (propagate#212, measured 2026-11-06). A sanskrit-texts plan
  // reported that *other* decisions were superseded and ended the line with its own path; the only `.md` on the
  // line was the document itself, so "names a target" was satisfied by self-reference. Self = the token resolves to
  // this file relative to its folder, or is a workspace-relative path this file's absolute path ends with. A bare
  // `README.md` named from a DIFFERENT folder's README is still a target.
  const selfAbs = path.resolve(filePath);
  const isSelf = (tok) => {
    const t = tok.replace(/^[`'"(<\[]+|[`'")>\],:;.]+$/g, "");
    if (!t) return false;
    if (path.resolve(path.dirname(selfAbs), t) === selfAbs) return true;
    const rel = t.replace(/^\.?\//, "");
    return rel.includes("/") && selfAbs.endsWith("/" + rel);
  };
  const namesTarget = (text) => (text.match(/\S+\.(?:md|mdx)\b/gi) ?? []).some((tok) => !isSelf(tok));

  // A PASSIVE "superseded … by X" IS THIS DOCUMENT REPORTING THAT IT WAS OVERRULED (#212). JYOTISH-CONVENTIONS.md:
  // "Superseded for Engine A, 2026-10-24 by ENGINE-2013.md §5g.9". The target named is the superseder, and no
  // `supersedes:` key on THIS file could express that, so counting it makes the ratchet unclearable from here.
  // Excused only when (a) EVERY supersede-word on the line is that passive form, so a line that also says
  // "supersedes" actively still counts, and (b) a document is named AFTER the "by", i.e. the named file is the
  // superseder. "*Predecessor: `archive/BUILD_2026-03-19.md` — … superseded by the Python …*" names the PREDECESSOR,
  // which this doc did overrule and can declare, so it stays counted (BLUEPRINT.md and BUILD.md, measured 2026-11-07,
  // were wrongly excused by the first version of this check). Why excusing (a)+(b) is right: the ratchet exists so a
  // superseded doc "learns it was overruled", and a passive notice in that doc is it having learned.
  const passiveWithSuperseder = (raw) => {
    const stripped = stripPaths(raw);
    const all = stripped.match(/supersed\w*/gi) ?? [];
    const passive = stripped.match(/\bsuperseded\b[^.;]{0,80}?\bby\b/gi) ?? [];
    if (!all.length || passive.length !== all.length) return false;
    const tail = /\bsuperseded\b[^.;]{0,80}?\bby\b([\s\S]{0,160})/i.exec(raw);
    return Boolean(tail) && (tail[1].match(/\S+\.(?:md|mdx)\b/gi) ?? []).some((tok) => !isSelf(tok));
  };

  // A MARKDOWN TABLE ROW IS DATA, NOT A CLAIM — the same reasoning as the fence
  // filter above, and missing for the same reason: a line-wise scan cannot tell
  // whose voice a line is in.
  //
  // A registry records supersession ABOUT OTHER THINGS. `docs/SYSTEMS.md` carries a
  // `superseded_by:` column — `| propagate | launchd agent | retired |
  // superseded_by: reconcile (on demand) | …` — which is a fact about the launchd
  // agent, not a claim that SYSTEMS.md overrules anything. `docs/README.md`'s table
  // of docs asks, in a cell, "what did it supersede?", describing what
  // DECISIONS.md is FOR.
  //
  // Measured 2026-09-28, which is why this is a filter rather than six doc edits:
  // the ratchet read 40 against a baseline of 34 and was being reported as debt
  // that GREW. Of the 40 flagged docs, **6 had every hit on a table row and 34 had
  // none at all** — excluding table rows returns exactly 34. So the baseline was
  // always counting prose claims, and the six are registries that gained a column.
  //
  // "Fixing" those six by declaring `supersedes:` would have been actively wrong:
  // it would make SYSTEMS.md assert that it overrules `reconcile`. A ratchet is
  // only worth having while the thing it counts is the thing it names.
  const isTableRow = (text) => text.startsWith("|");

  const hits = scannable.filter(
    (l) =>
      !isTableRow(l.text) &&
      /supersede/i.test(stripPaths(l.text)) &&
      !passiveWithSuperseder(l.text) &&
      namesTarget(l.text),
  );
  return hits.length ? { file: filePath, hits } : null;
}

/**
 * Invert declared supersessions: "what overrules THIS document?"
 *
 * This is the bidirectionality, derived rather than migrated — the superseded file never
 * has to be edited, which matters when the superseded thing is an append-only decision
 * log that must not be rewritten.
 */
export function buildSupersessionIndex(docPaths, readFile = (p) => readFileSync(p, "utf8")) {
  const overruledBy = new Map();
  for (const doc of docPaths) {
    const { supersedes } = kindOf(doc, readFile);
    for (const target of supersedes) {
      const [rel] = target.split("#");
      const abs = path.resolve(path.dirname(doc), rel);
      if (!overruledBy.has(abs)) overruledBy.set(abs, []);
      overruledBy.get(abs).push({ by: doc, anchor: target.includes("#") ? target.split("#")[1] : null });
    }
  }
  return overruledBy;
}

/**
 * Path citations in a doc that resolve nowhere.
 *
 * The naive version of this check is worse than useless. A first pass — "any backticked
 * string containing a slash" — reported **603 broken citations across 6 projects, 438 in
 * one**. Sampling the top offenders: `feat/hero-v4-rebuild` (a git branch),
 * `archive/main-2026-05-22` (a tag), `0.0.0.0/0` (a CIDR), `next/image` (a module
 * specifier), and `docs/constitution/ASTRO-PLATFORM.md` (correct, but relative to the WORKSPACE
 * root, not the project root). Almost none were paths, and none of those were broken.
 *
 * So the rule is deliberately narrow:
 *   - must carry a known file extension, or end in `/` — this alone removes branches,
 *     tags, CIDRs and bare module specifiers
 *   - resolved against the doc's own directory, the project root, AND the workspace root
 *     before being called broken
 *
 * A check that fires 438 times gets ignored, and then it guards nothing (GOTCHAS G23).
 * Verified against sanskrit-texts, where all 11 `Hora/` citations are genuinely dead
 * after the 2026-08-12 recategorisation moved every text under
 * `Hora/{Jaimini,Nadi,Parashari,Prashna}/`.
 */
const CITED_PATH = /`([A-Za-z0-9_][A-Za-z0-9_./()-]*\/[A-Za-z0-9_./()-]+)`/g;
const FILE_EXT = /\.(md|ts|tsx|js|mjs|cjs|json|ya?ml|py|sh|css|txt|sql|toml)$/i;

export function brokenPathCitations(docPath, roots, readFile = (p) => readFileSync(p, "utf8"), opts = {}) {
  let raw;
  try {
    raw = readFile(docPath);
  } catch {
    return null; // unreadable — not a finding, and must not read as clean
  }
  const bases = [path.dirname(docPath), ...roots];
  const broken = [];

  // Citations appear in two forms. Backticked prose is the common one. The other is a
  // markdown TABLE CELL holding nothing but a path — `sanskrit-texts/CLAUDE.md` documents
  // its whole corpus that way, and all 11 of its `Hora/` rows went dead in one rename
  // without this check seeing a thing.
  //
  // Table cells are admitted only when the ENTIRE cell is the path: no spaces, no prose.
  // That, plus the same extension-or-trailing-slash rule, is what keeps the noise out —
  // the 603-finding version failed on branches and CIDRs, not on where it looked.
  const cited = [...raw.matchAll(CITED_PATH)].map((m) => m[1]);
  // OFF BY DEFAULT — measured, not assumed. See the note above `TABLE_CELLS_ARE_OPT_IN`.
  if (opts.tables) for (const line of raw.split(/\r?\n/)) {
    if (!line.trimStart().startsWith("|")) continue;
    for (const cell of line.split("|").map((c) => c.trim())) {
      if (!cell || /\s/.test(cell)) continue;
      // A leading "/" is a URL route, not a repo path ("/astrology/", "/api/x").
      if (cell.startsWith("/")) continue;
      if (cell.includes("/")) cited.push(cell.replace(/^`|`$/g, ""));
    }
  }

  for (const c of cited) {
    const cited_ = c;
    if (cited_.startsWith("http") || cited_.startsWith("~")) continue;
    // A directory reference ends in "/"; anything else must look like a file.
    if (!cited_.endsWith("/") && !FILE_EXT.test(cited_)) continue;
    const target = cited_.replace(/\/$/, "");
    if (bases.some((b) => existsSync(path.resolve(b, target)))) continue;
    if (!broken.includes(cited_)) broken.push(cited_);
  }
  return broken;
}
