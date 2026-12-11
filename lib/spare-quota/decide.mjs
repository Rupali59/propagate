/**
 * decide.mjs — the spare-quota decision, as pure functions (propagate#551).
 *
 * THE QUESTION. On the weekly reset morning, is there quota left that would otherwise expire unused? The
 * answer is derived from the usage sampler's latest `ok:true` line, never remembered. Every skip names its
 * reason: "no result" and "no result because" are different facts (rule:discernment-checks §2), and a missing,
 * unreadable or stale sample reads as `usage unknown`, never as room.
 *
 * The clock and the sample are arguments, so a test pins both. Nothing here reads a file or starts anything.
 */

export const DEFAULT_THRESHOLD = 85;
export const DEFAULT_MAX_SAMPLE_AGE_MIN = 120;

/**
 * Pick the latest `ok:true` sample from sampler text (JSON lines). Unparseable lines and lines without a usable
 * `t` are counted, not guessed at.
 * @param {string} text
 * @returns {{sample: object|null, lines: number, malformed: number}}
 */
export function latestOkSample(text) {
  let best = null;
  let bestT = -Infinity;
  let lines = 0;
  let malformed = 0;
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    lines++;
    let row;
    try { row = JSON.parse(line); } catch { malformed++; continue; }
    if (!row || typeof row !== "object" || row.ok !== true) continue;
    const t = Date.parse(row.t);
    if (!Number.isFinite(t)) { malformed++; continue; }
    if (t >= bestT) { best = row; bestT = t; }
  }
  return { sample: best, lines, malformed };
}

/** The local calendar day of a Date as `YYYY-MM-DD`, in the machine's zone. */
function localDay(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * @param {object} o
 * @param {object|null} o.sample the latest ok sample, or null when there is none
 * @param {string} [o.unreadable] why the sampler file could not be read at all (missing, unreadable, empty)
 * @param {Date} o.now
 * @param {number} [o.threshold]
 * @param {number} [o.maxAgeMin]
 * @returns {{decision: "start"|"skipped", why: string, reason: string, reading: object|null}}
 *   `why` is the machine key: start | usage-unknown | not-reset-morning | no-bandwidth.
 */
export function decide({ sample, unreadable, now, threshold = DEFAULT_THRESHOLD, maxAgeMin = DEFAULT_MAX_SAMPLE_AGE_MIN }) {
  const unknown = (reason, reading = null) => ({ decision: "skipped", why: "usage-unknown", reason: `skipped: usage unknown (${reason})`, reading });
  if (unreadable) return unknown(unreadable);
  if (!sample) return unknown("no ok sample in the sampler file");

  const sampledAt = Date.parse(sample.t);
  if (!Number.isFinite(sampledAt)) return unknown("the latest ok sample has no readable time");
  const ageMin = (now.getTime() - sampledAt) / 60000;
  const reading = { t: sample.t, week_pct: sample.week_pct ?? null, week_resets_at: sample.week_resets_at ?? null, age_min: Math.round(ageMin * 10) / 10 };
  if (ageMin > maxAgeMin) return unknown(`latest ok sample is ${Math.round(ageMin)} min old, over ${maxAgeMin} min`, reading);
  if (ageMin < -5) return unknown(`latest ok sample is dated ${Math.round(-ageMin)} min in the future`, reading);
  if (typeof sample.week_pct !== "number" || !Number.isFinite(sample.week_pct)) return unknown("the sample carries no week_pct", reading);
  const resetAt = Date.parse(sample.week_resets_at);
  if (!Number.isFinite(resetAt)) return unknown("the sample carries no readable week_resets_at", reading);

  // The reset morning: today (local) is the day of the reset, and the reset has not happened yet. This makes a
  // stray or missed firing harmless: any other day, or any time after the reset, the job starts nothing.
  const onResetDay = localDay(now) === localDay(new Date(resetAt));
  if (!onResetDay || now.getTime() >= resetAt) {
    return { decision: "skipped", why: "not-reset-morning", reason: "skipped: not the reset morning", reading };
  }

  if (!(sample.week_pct <= threshold)) {
    return { decision: "skipped", why: "no-bandwidth", reason: `skipped: no bandwidth (week ${sample.week_pct}%)`, reading };
  }
  return { decision: "start", why: "start", reason: `start: week ${sample.week_pct}% is at or under ${threshold}%`, reading };
}
