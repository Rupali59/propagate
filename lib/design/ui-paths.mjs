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
 * every brief written there a UI brief. The extension globs match anywhere.
 */
import { globToRegExp } from "../rules/paths-guard.mjs";

const EXT = /\.(?:tsx|jsx|css|html)$/i;
const DART_FILE = /_(?:screen|page|widget)\.dart$/i;
const DART_DIR = /^lib\/(?:.*\/)?(?:widgets|screens|pages)\//i;
const APP_DIR = /^(?:src\/)?app\//i;
const APP_EXCLUDED = /^(?:src\/)?app\/api\/|(?:^|\/)route\.(?:ts|js)$/i;
const COMPONENTS_DIR = /^(?:src\/)?components\//i;

/** A repo-relative form of `p`: forward slashes, no leading `./`. */
export const normalizePath = (p) => String(p ?? "").replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");

/**
 * @param {string} p a path
 * @param {RegExp[]} [extra] project globs already turned into regular expressions
 * @returns {boolean}
 */
export function isUiPath(p, extra = []) {
  const f = normalizePath(p);
  if (!f) return false;
  if (EXT.test(f) || DART_FILE.test(f) || DART_DIR.test(f) || COMPONENTS_DIR.test(f)) return true;
  if (APP_DIR.test(f) && !APP_EXCLUDED.test(f)) return true;
  return extra.some((re) => re.test(f));
}

/** Project globs to regular expressions; anything that is not a non-empty string is dropped. */
export const compileGlobs = (globs) => (Array.isArray(globs) ? globs : []).filter((g) => typeof g === "string" && g.trim()).map((g) => globToRegExp(normalizePath(g.trim())));

const TOKEN_SPLIT = /[\s"'`<>()[\]{},;|]+/;

/**
 * The UI paths a piece of text names, in first-seen order. A token is a run of non-separator characters, with a trailing
 * `:line` or sentence punctuation dropped. A glob token that ends `/**` or `/*` counts as the directory it names; a bare
 * `*.tsx` counts as the extension it names.
 * @param {string} text
 * @returns {string[]}
 */
export function uiPathsIn(text) {
  const found = [];
  for (const raw of String(text ?? "").split(TOKEN_SPLIT)) {
    let t = raw.replace(/:\d+(?::\d+)?$/, "").replace(/[.:!?]+$/, "");
    if (!t) continue;
    t = normalizePath(t);
    const dir = /^(.+)\/\*{1,2}$/.exec(t);
    const probe = dir ? `${dir[1]}/x` : t.startsWith("*") ? `x${t.replace(/^\*+/, "")}` : t;
    if (/[*?]/.test(probe)) continue;
    if (isUiPath(probe) && !found.includes(t)) found.push(t);
  }
  return found;
}
