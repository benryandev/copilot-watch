import test from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathMatch, isCopy, COPY_D, COPY_SHARE, NEAR_D, NEAR_SHARE, MATCH_SEGS } from '../src/path-match.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const r1 = v => Math.round(v * 10) / 10;
// A lap on a closed loop of radius R (about 900 m round), ten samples a second, `lat` m outside the loop plus a wobble
const loop = ({ ms = 40000, lat = 0, wob = 0, lam = 50, phase = 0 } = {}) => {
  const R = 900 / (2 * Math.PI), out = [];
  for (let t = 0; t <= ms; t += 100) {
    const th = (2 * Math.PI * Math.min(t + phase, ms)) / ms, s = th * R, off = lat + wob * Math.sin((2 * Math.PI * s) / lam);
    out.push([t, r1((R + off) * Math.sin(th)), r1(R - (R + off) * Math.cos(th)), 0]);
  }
  return out;
};

test('an exact, re-timed or re-sampled copy matches all the way; a lap a metre and a half wide does not', () => {
  const a = loop();
  assert.deepEqual(pathMatch(a, a), { ab: 1, ba: 1, mean: 0, p95: 0 });
  assert.equal(isCopy(a.map(([t, x, z, h]) => [Math.round(t * 0.99), x, z, h]), a), true, 're-timed');
  assert.equal(isCopy(loop({ phase: 50 }), a), true, 're-sampled 50 ms later along the same path');
  const wide = pathMatch(loop({ lat: 1.5 }), a);
  assert.ok(wide.ab < 0.05 && wide.ba < 0.05 && wide.mean > 1.3, JSON.stringify(wide));
  assert.equal(isCopy(loop({ lat: 1.5 }), a), false);
});

test('the thresholds: a 0.25 m wobble is still a copy, a 0.5 m wobble passes the worker and is near_copy for the review', () => {
  const a = loop();
  assert.equal(isCopy(loop({ wob: 0.25 }), a), true);
  assert.equal(isCopy(loop({ wob: 0.5 }), a), false);
  assert.equal(isCopy(loop({ wob: 0.5 }), a, { d: NEAR_D, share: NEAR_SHARE }), true);
  assert.deepEqual([COPY_D, COPY_SHARE, NEAR_D, NEAR_SHARE], [0.3, 0.95, 0.75, 0.95]);
});

test('missing or one-sample traces never match', () => {
  assert.equal(pathMatch(null, loop()), null); assert.equal(isCopy(loop(), [[0, 0, 0, 0]]), false);
});

test('the search is bounded: a sample is compared with at most 2 * MATCH_SEGS + 1 segments', () => {
  // every sample of b inside the window: still at most 65 segments per sample, so the result stays finite and correct
  const b = Array.from({ length: 600 }, (_, i) => [i * 100, (i % 50) * 0.5, Math.floor(i / 50) * 0.5, 0]);
  assert.equal(MATCH_SEGS, 32);
  assert.equal(isCopy(b, b), true);
});

test("the lap review's copy, copilot-check tools/lapsim/path-match.mjs, is this file byte for byte (skipped when the site checkout is absent)", (t) => {
  const site = [process.env.CHECK_DIR && resolve(process.env.CHECK_DIR), resolve(root, '../copilot-check')].filter(Boolean).find(d => existsSync(resolve(d, 'tools/lapsim/review-lap.mjs')));
  if (!site) return t.skip('no copilot-check checkout beside this one');
  assert.equal(readFileSync(resolve(site, 'tools/lapsim/path-match.mjs'), 'utf8'), readFileSync(resolve(root, 'src/path-match.js'), 'utf8'));
});

test('the tight signals: a lap copying 92% exactly is tight; a lap 1.5 m wide is not; the pre-filter drops a far lap (round 2)', async () => {
  const { tightOf, nearAtAll, copyVerdict, COPY_TIGHT, COPY_RUN, NEAR_TIGHT, NEAR_RUN, TIGHT_D, RUN_D } = await import('../src/path-match.js');
  assert.deepEqual([TIGHT_D, RUN_D, COPY_TIGHT, COPY_RUN, NEAR_TIGHT, NEAR_RUN], [0.05, 0.1, 0.5, 200, 0.45, 150]);
  const a = loop(), part = loop().map((p, i, all) => (i > all.length * 0.4 && i < all.length * 0.48 ? [p[0], r1(p[1] * 1.01), r1(p[2] * 1.01), 0] : p));
  const t = tightOf(part, a);
  assert.ok(t.tight >= 0.9 && t.run > 400, JSON.stringify(t));
  assert.equal(copyVerdict(part, a).why, 'tight');
  assert.equal(tightOf(loop({ lat: 1.5 }), a).tight, 0);
  assert.equal(nearAtAll(loop({ lat: 3 }), a), false); assert.equal(copyVerdict(loop({ lat: 3 }), a), null);
});
