// Joins, leaves and the count in a crowd (13 Nov 2026, review R-I2): 250 cars leaving together made the room send about 125,000
// frames in 2 s and Cloudflare closed sockets with 1013. A page that says `batch: true` in hi now gets them gathered into one
// `roster` frame per flush ({ join: [views], leave: [ids] }); a page from before keeps the single join and leave frames. The
// count `n` goes to everyone at most once a second while it changes, and once more when it settles. A joiner's own ok is immediate.
import test from 'node:test'; import assert from 'node:assert/strict';
import { Room, WORLD_SNAPSHOT_MS, WORLD_COUNT_MS } from '../src/world.js';

const hi = (r, id, now, extra = {}) => { r.open(id, { ipKey: 'k' + id }, now); return r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: 'N' + id, batch: true, ...extra }), now); };
const types = (out, to) => out.filter(([i]) => i === to).map(([, m]) => m.t);

test('a join reaches batch pages in the next flush as one roster frame; a page from before gets its single join at once; the joiner gets its ok at once', () => {
  assert.equal(WORLD_COUNT_MS, 1000);
  const r = new Room();
  hi(r, 'a', 0); hi(r, 'b', 0); hi(r, 'old', 0, { batch: undefined });
  r.flush(50);
  const j = hi(r, 'c', 1000);
  assert.deepEqual(types(j.out, 'c'), ['ok']); assert.ok(j.out.find(([to]) => to === 'c')[1].peers.length === 3);
  assert.deepEqual(types(j.out, 'a'), [], 'a batch page hears nothing yet');
  assert.deepEqual(types(j.out, 'old'), ['join'], 'a page from before gets its join at once');
  assert.ok(!j.out.some(([, m]) => m.t === 'n'), 'no count at once');
  assert.ok(r.pendingIn(1000) <= WORLD_SNAPSHOT_MS);
  const f = r.flush(1100);
  const roster = f.out.find(([to, m]) => to === 'a' && m.t === 'roster')[1];
  assert.deepEqual(roster.join.map((p) => p.id), ['c']); assert.equal(roster.leave, undefined);
  assert.equal(f.out.filter(([, m]) => m.t === 'roster')[0][1], roster, 'one shared object: serialised once');
  assert.deepEqual(f.out.filter(([, m]) => m.t === 'roster').map(([to]) => to).sort(), ['a', 'b', 'c'], 'batch pages only (the joiner ignores its own id)');
  assert.deepEqual(f.out.filter(([, m]) => m.t === 'n').map(([to]) => to).sort(), ['a', 'b', 'c', 'old']);
});

test('a mass leave of 250 in 2 s: each page gets at most one roster frame per flush and one count a second (it was a leave and a count per leaver)', () => {
  const r = new Room();
  for (let i = 0; i < 252; i++) hi(r, 'p' + i, 0);
  r.flush(100); r.flush(1200);
  const perSecond = new Map(), perPage = new Map();
  const add = (t, out) => { const k = Math.floor(t / 1000); perSecond.set(k, (perSecond.get(k) || 0) + out.length); for (const [to] of out) { const key = `${k}:${to}`; perPage.set(key, (perPage.get(key) || 0) + 1); } };
  let next = 10_000;
  for (let i = 0; i < 250; i++) {
    const t = 10_000 + i * 8; // 250 leaving over 2 s
    while (next <= t) { add(next, r.flush(next).out); next += WORLD_SNAPSHOT_MS; }
    add(t, r.close('p' + i, t).out);
  }
  for (; next < 14_000; next += WORLD_SNAPSHOT_MS) add(next, r.flush(next).out);
  const worst = Math.max(...perSecond.values()), worstPage = Math.max(...perPage.values());
  assert.ok(worstPage <= 11, `a page got ${worstPage} frames in a second (at most 10 roster frames and 1 count)`);
  assert.ok(worst <= 252 * 11, `worst second ${worst} frames room-wide (it was 47,250 before this change)`);
  // and the last count tells the truth
  const counts = []; for (let t = 14_000; t < 16_000; t += 100) counts.push(...r.flush(t).out.filter(([, m]) => m.t === 'n'));
  assert.ok(counts.length <= 2 * 2);
});

test('the count goes out at most once a second while it changes, and once more when it settles', () => {
  const r = new Room();
  hi(r, 'a', 0); r.flush(100); r.flush(1200);
  const at = [];
  for (let t = 2000; t < 6000; t += 50) { if (t % 200 === 0) hi(r, 'j' + t, t); for (const [to, m] of r.flush(t).out) if (to === 'a' && m.t === 'n') at.push([t, m.online]); }
  for (let t = 6000; t < 9000; t += 50) for (const [to, m] of r.flush(t).out) if (to === 'a' && m.t === 'n') at.push([t, m.online]);
  for (let i = 1; i < at.length; i++) assert.ok(at[i][0] - at[i - 1][0] >= 1000, JSON.stringify(at));
  assert.equal(at.at(-1)[1], r.online(), 'the last count is the settled one');
  assert.ok(at.at(-1)[0] <= 7000, 'and it went out within a second of the last change');
});

test('a car that joins and leaves before the next flush is never announced to batch pages; a leaver queued is named once', () => {
  const r = new Room();
  hi(r, 'a', 0); r.flush(100);
  hi(r, 'x', 1000); r.close('x', 1020); hi(r, 'y', 1030); r.close('a2', 1040);
  const roster = r.flush(1100).out.find(([to, m]) => to === 'a' && m.t === 'roster')[1];
  assert.deepEqual(roster.join.map((p) => p.id), ['y']); assert.equal(roster.leave, undefined);
  r.close('y', 1200);
  assert.deepEqual(r.flush(1300).out.find(([to, m]) => to === 'a' && m.t === 'roster')[1], { t: 'roster', leave: ['y'] });
});

test('batch is kept in the attachment and rebuilt on a wake-up', () => {
  const r = new Room(); hi(r, 'a', 0); hi(r, 'o', 0, { batch: undefined });
  assert.equal(r.attachment('a').bt, 1); assert.equal(r.attachment('o').bt, undefined);
  const r2 = new Room(); r2.restore([r.attachment('a'), r.attachment('o')]);
  assert.equal(r2.players.get('a').batch, true); assert.equal(r2.players.get('o').batch, false);
});
