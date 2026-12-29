/**
 * lib/design/ui-paths.mjs: which paths count as UI, once (propagate#528). The dispatch hook uses it to read a prompt, and
 * `propagate design floor` uses it on a PR's changed files, so the two cannot disagree about what a rendered surface is.
 *
 * The defaults, as the issue states them:
 *   web:     `app/**` except `app/api/**` and `route.ts`/`route.js`; `components/**`; `*.tsx`, `*.jsx`, `*.css`, `*.html`
 *   Flutter: `*_screen.dart`, `*_page.dart`, `*_widget.dart`, `lib/**` under a widgets, screens or pages folder
 * A project adds its own through `ui_globs` in `.impeccable/propagate.json` (read by lib/design/floor.mjs).
 *
 * The directory globs (`app/`, `components/`, the Flutter folders) are anchored at the start of a repo-relative path, after an
 * optional `src/`. An absolute path never matches them: a checkout that happens to sit under a folder named `app` must not make
 * every brief written there a UI brief. The extension globs match anywhere. Under `app/` and `components/`, a file with a clearly
 * non-UI extension (`.py`, `.txt`, `.go`, `.rb`, `.sql`, `.json`, `.md`) is not UI.
 *
 * KNOWN LIMIT (stated in the command help and docs/REFERENCE.md): the directory globs are root-anchored, so a monorepo path such
 * as `apps/web/components/B.ts` is missed; only its extension (`.tsx` and the like) or a project `ui_globs` entry catches it.
 */
import { globToRegExp } from "../rules/paths-guard.mjs";

const EXT = /\.(?:tsx|jsx|css|html)$/i;
const NON_UI_EXT = /\.(?:py|txt|go|rb|sql|json|md)$/i;
const DART_FILE = /_(?:screen|page|widget)\.dart$/i;
const DART_DIR = /^lib\/(?:.*\/)?(?:widgets|screens|pages)\//i;
const APP_DIR = /^(?:src\/)?app\//i;
const APP_EXCLUDED = /^(?:src\/)?app\/api\/|(?:^|\/)route\.(?:ts|js)$/i;
const COMPONENTS_DIR = /^(?:src\/)?components\//i;
// A test file renders no page, so no critique score can exist for it (propagate#627: a vitest `web/tests/x.test.tsx` failed a
// PR's floor as "under no critique line"). It is never UI, whatever its extension, and project globs do not bring it back.
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|\.(?:test|spec)\.[a-z0-9]+$/i;

/** A repo-relative form of `p`: forward slashes, no leading `./`. */
export const normalizePath = (p) => String(p ?? "").replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");

/**
 * @param {string} p a path
 * @param {RegExp[]} [extra] project globs already turned into regular expressions
 * @returns {boolean}
 */
export function isUiPath(p, extra = []) {
  const f = normalizePath(p);
  if (!f || TEST_PATH.test(f)) return false;
  if (EXT.test(f) || DART_FILE.test(f) || DART_DIR.test(f)) return true;
  if (!NON_UI_EXT.test(f)) {
    if (COMPONENTS_DIR.test(f)) return true;
    if (APP_DIR.test(f) && !APP_EXCLUDED.test(f)) return true;
  }
  return extra.some((re) => re.test(f));
}

/** One project glob as a regular expression, or null when it cannot be compiled. Never throws. */
export function tryGlob(g) {
  if (typeof g !== "string" || !g.trim()) return null;
  try {
    return globToRegExp(normalizePath(g.trim()));
  } catch {
    return null;
  }
}

/** Project globs to regular expressions; anything that is not a compilable, non-empty string is dropped. */
export const compileGlobs = (globs) => (Array.isArray(globs) ? globs : []).map(tryGlob).filter(Boolean);

const TOKEN_SPLIT = /[\s"'`<>,;|]+/;
const URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i;
/** No path is this long; a longer token is skipped, which also bounds every trim below. */
const MAX_TOKEN = 512;
const PAIRS = [["(", ")"], ["[", "]"], ["{", "}"]];

const count = (s, ch) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === ch) n++;
  return n;
};

/** Drop a closing bracket the token never opened, and an opening one it never closed: `(app/x.ts)` loses both, `app/[slug]/x.ts` keeps its own. Counts are kept, so it is linear. */
function trimBrackets(t) {
  let start = 0;
  let end = t.length;
  const n = Object.fromEntries(PAIRS.flat().map((ch) => [ch, count(t, ch)]));
  // A pair that wraps the whole token, `(app/x.ts)`, goes first; the token is at most MAX_TOKEN long, so the scan is bounded.
  const wrapped = (o, c) => {
    if (end - start < 2 || t[start] !== o || t[end - 1] !== c) return false;
    let depth = 0;
    for (let i = start; i < end; i++) {
      if (t[i] === o) depth++;
      else if (t[i] === c && --depth === 0) return i === end - 1;
    }
    return false;
  };
  for (let again = true; again && start < end; ) {
    again = false;
    for (const [o, c] of PAIRS) {
      if (wrapped(o, c)) { n[o]--; n[c]--; start++; end--; again = true; continue; }
      if (end > start && t[end - 1] === c && n[c] > n[o]) { n[c]--; end--; again = true; }
      if (end > start && t[start] === o && n[o] > n[c]) { n[o]--; start++; again = true; }
    }
  }
  return t.slice(start, end);
}

/** A linear trim of trailing sentence punctuation. */
function trimPunctuation(t) {
  let end = t.length;
  while (end > 0 && ".:!?".includes(t[end - 1])) end--;
  return t.slice(0, end);
}

/** `path:10-20`, `path:12:3` and `path#L12` / `path#L12-L20`: the location suffix is not part of the path. Only the last `:` or `#` is looked at. */
function stripLocation(t) {
  const h = t.lastIndexOf("#");
  if (h > 0 && /^#L\d+(?:-L?\d+)?$/.test(t.slice(h))) t = t.slice(0, h);
  const c = t.lastIndexOf(":");
  if (c > 0 && /^:\d+(?:[-\u2013]\d+)?(?::\d+)?$/.test(t.slice(c))) t = t.slice(0, c);
  return t;
}

/** Markdown bold or italic marks around a path (`**Card.tsx**`); a double-star glob has no closing pair and is left alone. */
function stripEmphasis(t) {
  const m = /^(\*{1,3}|_{1,3})(.+?)\1$/.exec(t);
  return m && !m[2].startsWith("/") ? m[2] : t;
}

/** A glob token as the path it stands for: its literal directory prefix, a placeholder file, and its literal extension. */
function globProbe(t) {
  const first = t.search(/[*?]/);
  const dir = t.slice(0, first).replace(/[^/]*$/, "");
  const ext = /\.[A-Za-z0-9]+$/.exec(t)?.[0] ?? "";
  if (!dir && !ext) return null;
  return `${dir}x${ext}`;
}

/**
 * The UI paths a piece of text names, in first-seen order. Tokens are split on blanks, quotes, backticks, `<>`, commas, semicolons
 * and bars; brackets stay part of a path unless unbalanced (`app/[slug]/route.ts`, `app/(api)/hook/route.ts`), URLs are skipped,
 * and markdown bold, `:line`, `:10-20` and `#L12` marks are dropped. A glob token counts through its literal directory prefix and
 * extension: a directory glob, a directory plus extension glob and a bare double-star extension glob do; one ending `.py` does not.
 * @param {string} text
 * @returns {string[]}
 */
export function uiPathsIn(text) {
  const found = [];
  for (const raw of String(text ?? "").split(TOKEN_SPLIT)) {
    if (!raw || raw.length > MAX_TOKEN || URL_RE.test(raw)) continue;
    let t = raw;
    for (let i = 0; i < 2; i++) t = stripLocation(trimPunctuation(trimBrackets(stripEmphasis(trimPunctuation(t)))));
    t = normalizePath(t);
    if (!t) continue;
    const probe = /[*?]/.test(t) ? globProbe(t) : t;
    if (probe && isUiPath(probe) && !found.includes(t)) found.push(t);
  }
  return found;
}
