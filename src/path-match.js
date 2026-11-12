// How closely one lap's path follows another's (competition final review C1, 12 Nov 2026): a lap re-posted from the public
// ghost, re-timed, re-sampled or nudged sideways, against honest laps, including a driver chasing the ghost. Pure, no imports.
// The worker refuses a copy with it (race.js addTime) and the organiser's lap review prints the closest pair with it
// (copilot-check tools/lapsim/path-match.mjs, a byte copy of this file; a test in each repo ties the two together).
//
// A trace is [[t, x, z, h], ...] in the track's frame, in lap order. For each sample of A, the distance to B's path (B's samples
// joined as a polyline), searched only on B's segments near the same point of the lap: B's segments whose length along B lies
// within MATCH_WINDOW m of the sample's share of A's length mapped onto B, and no more than MATCH_SEGS of them either side of
// that point, so a pair costs at most (2 * MATCH_SEGS + 1) segment distances per sample, whatever the traces hold.
// Searching too narrow can only make two laps look further apart, never closer.

export const MATCH_WINDOW = 25; // m either side of the matching point of the lap
export const MATCH_SEGS = 32; // segments either side, at most
// The worker refuses a lap when, both ways, at least COPY_SHARE of the samples lie within COPY_D m of the other path.
// Set from measurement (copilot-check final-fix-report.md, the path-comparison table): honest chases of the ghost stay far
// below it, an exact, re-timed, re-sampled or shifted copy sits at 1.
export const COPY_D = 0.3, COPY_SHARE = 0.95;
// The lap review's looser flag, near_copy, so a copy nudged enough to pass the worker is still shown to the organiser
export const NEAR_D = 0.75, NEAR_SHARE = 0.95;

function lengths(tr) {
  const cum = new Float64Array(tr.length);
  for (let i = 1; i < tr.length; i++) cum[i] = cum[i - 1] + Math.hypot(tr[i][1] - tr[i - 1][1], tr[i][2] - tr[i - 1][2]);
  return cum;
}

function segDist(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
  let u = l2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / l2 : 0;
  u = u < 0 ? 0 : u > 1 ? 1 : u;
  return Math.hypot(px - ax - u * dx, pz - az - u * dz);
}

// The distance from each sample of a to b's path. When `give` is set, stops once more than `give` samples lie past `d` and
// returns null (the worker's early stop: the share can no longer reach the threshold).
function oneWay(a, ca, b, cb, d, give) {
  const out = new Float64Array(a.length), ta = ca[a.length - 1] || 1, tb = cb[b.length - 1];
  let j = 0, far = 0;
  for (let i = 0; i < a.length; i++) {
    const at = (ca[i] / ta) * tb;
    while (j < b.length - 2 && cb[j + 1] < at) j++; // the segment [j, j+1] holding the matching point (at only grows)
    let best = Infinity;
    for (let k = Math.max(0, j - MATCH_SEGS); k <= Math.min(b.length - 2, j + MATCH_SEGS); k++) {
      if (cb[k + 1] < at - MATCH_WINDOW || cb[k] > at + MATCH_WINDOW) continue;
      const v = segDist(a[i][1], a[i][2], b[k][1], b[k][2], b[k + 1][1], b[k + 1][2]);
      if (v < best) best = v;
    }
    if (b.length === 1) best = Math.hypot(a[i][1] - b[0][1], a[i][2] - b[0][2]);
    out[i] = best;
    if (best > d && ++far > give) return null;
  }
  return out;
}

/** Compare laps a and b (traces). Returns { ab, ba, mean, p95 }: ab is the share of a's samples within `d` m of b's path,
 * ba the same for b against a, mean and p95 over both directions' distances (m). Null when either trace is missing or has
 * fewer than two samples. */
export function pathMatch(a, b, { d = COPY_D } = {}) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 2 || b.length < 2) return null;
  const ca = lengths(a), cb = lengths(b);
  const x = oneWay(a, ca, b, cb, d, Infinity), y = oneWay(b, cb, a, ca, d, Infinity);
  const all = Float64Array.from([...x, ...y]).sort();
  const share = v => v.reduce((n, q) => n + (q <= d), 0) / v.length;
  const r = v => Math.round(v * 1000) / 1000;
  return { ab: r(share(x)), ba: r(share(y)), mean: r(all.reduce((s, q) => s + q, 0) / all.length), p95: r(all[Math.min(all.length - 1, Math.floor(all.length * 0.95))]) };
}

/** Whether a is a copy of b by the worker's rule: both ways, at least `share` of the samples within `d` m of the other path.
 * Stops early once either way cannot reach the share. */
export function isCopy(a, b, { d = COPY_D, share = COPY_SHARE } = {}) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 2 || b.length < 2) return false;
  const ca = lengths(a), cb = lengths(b);
  return oneWay(a, ca, b, cb, d, Math.floor(a.length * (1 - share))) !== null && oneWay(b, cb, a, ca, d, Math.floor(b.length * (1 - share))) !== null;
}

// ---- the tight signals (final review round 2, N1): a lap that copies most of another's path exactly and drives its own line
// for a little, or splices two laps, sits on the original's path to a few centimetres where it copies, which honest laps,
// even two driven on one line, do not. Measured one way, from the new lap's samples to the other path.
export const TIGHT_D = 0.05, RUN_D = 0.1;
// The worker refuses at either; the review flags near_copy at the lower pair (thresholds and margins: copilot-check
// final-fix-report.md, Round 2)
export const COPY_TIGHT = 0.5, COPY_RUN = 200, NEAR_TIGHT = 0.45, NEAR_RUN = 150;
// The cheap pre-filter before any full comparison: PRE_N samples spaced evenly along the new lap, at least half within PRE_D m
export const PRE_N = 32, PRE_D = 1;

/** One way, a to b: `tight`, the share of a's samples within TIGHT_D m of b's path; `run`, the longest stretch of a (metres
 * along a) whose consecutive samples all lie within RUN_D m, with where it runs (`from`, `to`, metres along a); `share`, the
 * share within `d` m (COPY_D). Null when either trace has fewer than two samples. */
export function tightOf(a, b, { d = COPY_D } = {}) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 2 || b.length < 2) return null;
  const ca = lengths(a), cb = lengths(b), x = oneWay(a, ca, b, cb, Infinity, Infinity);
  let tight = 0, near = 0, run = 0, from = 0, to = 0, start = -1;
  for (let i = 0; i < x.length; i++) {
    if (x[i] <= TIGHT_D) tight++;
    if (x[i] <= d) near++;
    if (x[i] <= RUN_D) { if (start < 0) start = i; const len = ca[i] - ca[start]; if (len > run) { run = len; from = ca[start]; to = ca[i]; } } else start = -1;
  }
  const r = v => Math.round(v * 1000) / 1000;
  return { tight: r(tight / x.length), run: Math.round(run), from: Math.round(from), to: Math.round(to), share: r(near / x.length) };
}

/** The pre-filter: whether at least half of PRE_N samples spaced evenly along a lie within PRE_D m of b's path. */
export function nearAtAll(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 2 || b.length < 2) return false;
  const ca = lengths(a), cb = lengths(b), ta = ca[a.length - 1] || 1, tb = cb[b.length - 1];
  let hits = 0, i = 0, j = 0;
  for (let n = 0; n < PRE_N; n++) {
    const s = ((n + 0.5) / PRE_N) * ta;
    while (i < a.length - 1 && ca[i] < s) i++;
    const at = (ca[i] / ta) * tb;
    while (j < b.length - 2 && cb[j + 1] < at) j++;
    let best = Infinity;
    for (let k = Math.max(0, j - MATCH_SEGS); k <= Math.min(b.length - 2, j + MATCH_SEGS); k++) {
      if (cb[k + 1] < at - MATCH_WINDOW || cb[k] > at + MATCH_WINDOW) continue;
      best = Math.min(best, segDist(a[i][1], a[i][2], b[k][1], b[k][2], b[k + 1][1], b[k + 1][2]));
    }
    if (best <= PRE_D) hits++;
  }
  return hits * 2 >= PRE_N;
}

/** The worker's verdict on a new lap `a` against a board row `b`: null when it is not a copy, else which signal fired:
 * 'share' (isCopy, both ways), 'tight' or 'run' (tightOf against COPY_TIGHT, COPY_RUN), with the numbers. The pre-filter
 * runs first, so most rows cost PRE_N lookups. Worst case per row: PRE_N + 2 x 600 lookups of at most 2 * MATCH_SEGS + 1
 * segments each, about 80,000 segment distances; 100 rows about 8 million. */
export function copyVerdict(a, b, { tightAt = COPY_TIGHT, runAt = COPY_RUN, share = COPY_SHARE } = {}) {
  if (!nearAtAll(a, b)) return null;
  const t = tightOf(a, b);
  if (!t) return null;
  if (t.tight >= tightAt) return { why: 'tight', ...t };
  if (t.run >= runAt) return { why: 'run', ...t };
  // the share both ways: a's is known from tightOf, so only b's is walked (with the early stop)
  if (t.share >= share && oneWay(b, lengths(b), a, lengths(a), COPY_D, Math.floor(b.length * (1 - share))) !== null) return { why: 'share', ...t };
  return null;
}
