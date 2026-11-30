/**
 * The identity-map scrub `scripts/make-public.mjs` applies to every published file, as
 * pure functions.
 *
 * Lives here rather than inside the script for the reason `public-forbidden.mjs` does:
 * the script runs on import, so nothing else could reuse or test it. Since 2026-10-12
 * a second publisher needs it — the live entries of propagate's ISSUES.md moved to the
 * PUBLIC GitHub tracker, scrubbed by this same function — and two scrubbers would
 * disagree about what is private the first time either one changed.
 *
 * Loading the map (and refusing when it is missing or empty) stays with each caller:
 * that is a process-level decision, and only the caller knows how to report it.
 */

/**
 * The map has two shapes on disk:
 *   - flat legacy:  { "Some Client": "alias", ... }
 *   - current:      { "names": { "Some Client": "alias", ... }, "allow": [...] }
 *
 * A flat object has no "names" key, so that alone distinguishes it — every real
 * client name is a legitimate object key, "names" is not one anyone has chosen.
 * Treating flat-as-{names: flat, allow: []} keeps every map on disk today valid
 * without a migration step.
 */
export function normalizeMap(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, "names")) {
    const names = raw.names && typeof raw.names === "object" ? raw.names : {};
    const allow = Array.isArray(raw.allow) ? raw.allow : [];
    return { names, allow };
  }
  return { names: raw && typeof raw === "object" ? raw : {}, allow: [] };
}

/** [real, alias] pairs, longest real name first, so "astro-platform" wins over "astro-platform". */
export function scrubEntries(names) {
  return Object.entries(names).sort((a, b) => b[0].length - a[0].length);
}

export function scrub(text, entries) {
  let out = text;
  for (const [real, alias] of entries) {
    out = out.split(real).join(alias);
  }
  out = out.replace(/\/Users\/[A-Za-z0-9._-]+/g, "$HOME");
  return out;
}

/**
 * Case-preserving, word-bounded replacement of each real name by its alias, for scrubbing
 * a tracked file in place (scripts/scrub-identity.mjs). Differs from `scrub` on purpose:
 * `scrub` builds a throwaway publish copy and so replaces exact-case substrings; this
 * edits the working tree, where "Name", "name" and "NAME" must all map to the one alias
 * in the same case, and a name inside a longer identifier must be left for a human.
 *
 * Returns { text, count }.
 */
export function scrubWords(text, entries) {
  let count = 0;
  let out = text;
  for (const [real, alias] of entries) {
    const esc = real.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    const re = new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, "gi");
    out = out.replace(re, (hit) => {
      count++;
      if (hit === real) return alias;
      if (hit === hit.toUpperCase()) return alias.toUpperCase();
      if (hit === hit.toLowerCase()) return alias.toLowerCase();
      if (hit[0] === hit[0].toUpperCase()) return alias[0].toUpperCase() + alias.slice(1);
      return alias;
    });
  }
  return { text: out, count };
}

/**
 * Which of `files` still hold a real name, as a case-insensitive SUBSTRING match (wider
 * than `scrubWords`, so a name embedded in a longer identifier is named, not skipped).
 * Reports the file and how many names hit, never the name: the report is safe to paste.
 * `read(file)` returns the text, or null for an unreadable or binary file.
 */
export function findIdentityHits(files, names, read) {
  const lower = Object.keys(names).map((n) => n.toLowerCase());
  const hits = [];
  for (const f of files) {
    const hay = [f, read(f) ?? ""].join("\n").toLowerCase();
    const n = lower.filter((t) => hay.includes(t)).length;
    if (n) hits.push({ file: f, terms: n });
  }
  return hits;
}
