// lib/core/hub-root.mjs — where the hub is, for hooks (moved from lib/broadcast/deliver.mjs, propagate#644, which
// re-exports it). Node builtins only: lib/core/config.mjs runs workspace discovery at import time.
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

const unquote = (v) => String(v).trim().replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();

/** The entries of a top-level `searchRoots:` in config.yml text: a block list or an inline `[a, b]`. Builtins only, so a mirror. */
export function searchRootsOf(text) {
  const lines = String(text).split("\n");
  const i = lines.findIndex((l) => /^searchRoots:/.test(l));
  if (i === -1) return [];
  const inline = /^searchRoots:\s*\[(.*)\]\s*(#.*)?$/.exec(lines[i]);
  if (inline) return inline[1].split(",").map(unquote).filter(Boolean);
  const out = [];
  for (const l of lines.slice(i + 1)) {
    const m = /^\s*-\s+(.*)$/.exec(l);
    if (m) out.push(unquote(m[1]));
    else if (l.trim() && !/^\s*#/.test(l)) break;
  }
  return out.filter(Boolean);
}

const expandHome = (raw) => (raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw);

/**
 * The hub root, as lib/core/config.mjs resolves it: PROPAGATE_HUB_ROOT, else `hubRoot:` in `$STATE/config.yml`, else a
 * SINGLE declared `searchRoots:` entry (an install that predates `hubRoot`; two or more stay null, because which of them is
 * the hub would be a guess). null when none.
 */
export function hubRootOf(stateDirPath, env = process.env) {
  const set = env.PROPAGATE_HUB_ROOT;
  let raw = set && set.trim() ? set.trim() : null;
  if (!raw) {
    let text = "";
    try {
      text = readFileSync(path.join(stateDirPath, "config.yml"), "utf8");
    } catch {
      return null;
    }
    raw = text.match(/^hubRoot:\s*["']?([^"'#\n]+?)["']?\s*(#.*)?$/m)?.[1] ?? null;
    if (!raw) {
      const roots = searchRootsOf(text);
      const one = roots.length === 1 ? expandHome(roots[0]) : null;
      raw = one && path.isAbsolute(one) ? one : null;
    }
  }
  if (!raw) return null;
  return real(expandHome(raw));
}
