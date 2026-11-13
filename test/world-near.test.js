// Interest filtering in a crowded zone (13 Nov 2026, the Enzo launch): above WORLD_NEAR_FROM movers in a zone, each recipient
// hears only its nearest WORLD_NEAR movers (kept while they stay within WORLD_NEAR_KEEP), its race mates and itself; a mover
// that leaves its set is named once in the snapshot's `o`, so the page puts that car away instead of leaving it frozen.
import test from 'node:test'; import assert from 'node:assert/strict';
import { Room, WORLD_NEAR_FROM, WORLD_NEAR, WORLD_NEAR_KEEP, WIRE, wireOf, RACE_JOIN_MS } from '../src/world.js';

const hi = (r, id, now = 0, extra = {}) => { r.open(id, { ipKey: 'k' + id }, now); return r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: 'N' + id, raceTracks: true, ...extra }), now); };
const place = (r, id, x, z = 0) => { r.players.get(id).pose = { ok: true, x, z, h: 0, s: 3, j: false }; r.dirty.add(id); };
const id = i => 'd' + String(i).padStart(3, '0');
/** n players in the hub, d000 at x 0, d001 at x 2, ... all moving this flush. */
function crowd(n, { zone } = {}) {
  const r = new Room({ max: 1000 });
  for (let i = 0; i < n; i++) hi(r, id(i), 0, zone ? { zone } : {});
  for (let i = 0; i < n; i++) place(r, id(i), i * 2);
  return r;
}
const rowsTo = (out, to) => out.filter(([i, m]) => i === to && m.t === 's').flatMap(([, m]) => m.p.map(row => row[0]));
const oTo = (out, to) => out.filter(([i, m]) => i === to && m.t === 's').flatMap(([, m]) => m.o ?? []);

test('near: the constants are the rulings (60 movers, the nearest 40, kept to 48)', () => {
  assert.equal(WORLD_NEAR_FROM, 60); assert.equal(WORLD_NEAR, 40); assert.equal(WORLD_NEAR_KEEP, 48);
});

test('near: at 60 movers or fewer every recipient gets the one zone snapshot, byte for byte as before', () => {
  for (const n of [1, 2, 59, 60]) {
    const r = crowd(n);
    const dirty = [...r.dirty];
    const f = r.flush(1000);
    // What flush() sent before interest filtering: one object per zone, every mover's row in arrival order, to every joined player there
    const expect = JSON.stringify({ t: 's', now: 1000, p: dirty.map(d => { const q = r.players.get(d).pose; return [d, q.x, q.z, q.h, q.s, 0]; }) });
    assert.equal(f.out.length, n);
    for (const [, m] of f.out) assert.equal(wireOf(m), expect, `n ${n}`);
    assert.ok(f.out.every(([, m]) => m === f.out[0][1]), 'one object for everyone, so the shell serialises it once');
    assert.ok(f.out.every(([, m]) => m[WIRE] === undefined && !('o' in m)));
  }
});

test('near: over 60, a recipient gets itself and its nearest 40; on its first filtered flush the rest are named in o', () => {
  const r = crowd(100);
  const f = r.flush(1000);
  assert.equal(f.out.length, 100);
  const got = rowsTo(f.out, id(0));
  assert.deepEqual(got.sort(), Array.from({ length: 41 }, (_, i) => id(i)), 'd000 itself and d001..d040');
  assert.deepEqual(oTo(f.out, id(0)).sort(), Array.from({ length: 59 }, (_, i) => id(41 + i)), 'everyone else, once');
  // one in the middle: 20 either side
  assert.deepEqual(rowsTo(f.out, id(50)).sort(), Array.from({ length: 41 }, (_, i) => id(30 + i)));
  // the prebuilt JSON is exactly the object's
  for (const [, m] of f.out) assert.equal(m[WIRE], JSON.stringify(m));
  // the next flush: the same set, nothing more in o
  for (let i = 0; i < 100; i++) place(r, id(i), i * 2);
  const g = r.flush(1100);
  assert.equal(rowsTo(g.out, id(0)).length, 41); assert.deepEqual(oTo(g.out, id(0)), []);
  assert.ok(g.out.every(([, m]) => !('o' in m)));
});

test('near: hysteresis, a mover enters at rank 40 or nearer and stays until it is beyond rank 48', () => {
  const r = crowd(100);
  r.flush(1000); // d000's set: d001..d040
  const step = (moves, now) => { for (let i = 0; i < 100; i++) place(r, id(i), i * 2); for (const [d, x] of moves) place(r, d, x); return r.flush(now); };
  // d040 drifts back to rank 46 (between d045 and d046): still sent to d000, and d041, now rank 40, comes in beside it
  let f = step([[id(40), 90.5]], 1100);
  assert.ok(rowsTo(f.out, id(0)).includes(id(40)), 'kept at rank 46');
  assert.ok(rowsTo(f.out, id(0)).includes(id(41)));
  assert.equal(rowsTo(f.out, id(0)).length, 42, 'itself, the nearest 40 and one kept');
  // d040 at rank 50: it leaves, named once in o
  f = step([[id(40), 100.5]], 1200);
  assert.ok(!rowsTo(f.out, id(0)).includes(id(40)));
  assert.deepEqual(oTo(f.out, id(0)), [id(40)]);
  // d040 back to rank 45: not re-added (it must come within 40)
  f = step([[id(40), 90.5]], 1300);
  assert.ok(!rowsTo(f.out, id(0)).includes(id(40)));
  // d040 back to rank 39: in again
  f = step([[id(40), 77]], 1400);
  assert.ok(rowsTo(f.out, id(0)).includes(id(40)));
  assert.ok(rowsTo(f.out, id(0)).length <= 1 + WORLD_NEAR_KEEP);
});

test('near: a recipient with no pose yet gets the first 40 movers in the room\'s order, and the rest in o', () => {
  const r = crowd(80);
  hi(r, 'new');
  const f = r.flush(1000);
  assert.deepEqual(rowsTo(f.out, 'new'), Array.from({ length: 40 }, (_, i) => id(i)));
  assert.equal(oTo(f.out, 'new').length, 40);
});

test('near: only movers this flush are sent, a quiet near car is not replaced by a far one', () => {
  const r = crowd(100);
  r.flush(1000);
  for (let i = 0; i < 100; i++) if (i !== 3) place(r, id(i), i * 2); // d003 sent nothing in this window
  const f = r.flush(1100);
  const got = rowsTo(f.out, id(0));
  assert.ok(!got.includes(id(3))); assert.ok(!got.includes(id(41))); assert.equal(got.length, 40);
  assert.deepEqual(oTo(f.out, id(0)), [], 'd003 is still in the set: it is not put away');
});

test('near: people in a live race together always get each other\'s rows, however far apart', () => {
  const r = crowd(100);
  assert.equal(r.onMessage(id(0), JSON.stringify({ t: 'race.open', track: 'realfi-v1' }), 0).out.length > 0, true);
  r.onMessage(id(99), JSON.stringify({ t: 'race.join' }), 10);
  const f = r.flush(1000);
  assert.ok(rowsTo(f.out, id(0)).includes(id(99)), 'd099 is 198 m off, rank 99, and in the race');
  assert.ok(rowsTo(f.out, id(99)).includes(id(0)));
  assert.ok(!oTo(f.out, id(0)).includes(id(99)));
  assert.ok(!rowsTo(f.out, id(1)).includes(id(99)), 'not in the race: the usual nearest');
  // a far race mate that sent nothing this flush is not named in o (the page would put its car away)
  for (let i = 0; i < 99; i++) place(r, id(i), i * 2);
  const q = r.flush(1100);
  assert.ok(!oTo(q.out, id(0)).includes(id(99)) && !rowsTo(q.out, id(0)).includes(id(99)));
  // through the countdown and the run too
  r.timers(RACE_JOIN_MS); r.timers(RACE_JOIN_MS + 5000);
  assert.equal(r.race.state, 'running');
  for (let i = 0; i < 100; i++) place(r, id(i), i * 2);
  assert.ok(rowsTo(r.flush(RACE_JOIN_MS + 5100).out, id(0)).includes(id(99)));
});

test('near: each zone is counted on its own; a small zone beside a crowded one is unfiltered', () => {
  const r = crowd(70);
  for (let i = 0; i < 5; i++) hi(r, 'L' + i, 0, { zone: 'realfi-v1' });
  for (let i = 0; i < 5; i++) place(r, 'L' + i, 500 + i * 30);
  const f = r.flush(1000);
  const lag = f.out.filter(([to]) => to.startsWith('L'));
  assert.equal(lag.length, 5); assert.ok(lag.every(([, m]) => m.p.length === 5 && !m.o && !m[WIRE]));
  assert.equal(rowsTo(f.out, id(0)).length, 41);
});

test('near: back under the threshold, everyone gets everything again, and over it once more the far ones are named afresh', () => {
  const r = crowd(61);
  r.flush(1000);
  r.close(id(60), 1050); // 60 movers: unfiltered
  for (let i = 0; i < 60; i++) place(r, id(i), i * 2);
  const f = r.flush(1100);
  assert.equal(rowsTo(f.out, id(0)).length, 60); assert.ok(f.out.every(([, m]) => m === f.out[0][1]));
  hi(r, 'x'); place(r, 'x', 300); // 61 again
  for (let i = 0; i < 60; i++) place(r, id(i), i * 2);
  const g = r.flush(1200);
  assert.deepEqual(oTo(g.out, id(0)).sort(), [...Array.from({ length: 19 }, (_, i) => id(41 + i)), 'x'].sort());
});

test('near: the bytes a recipient gets at 250 movers fall from every row to about 41', () => {
  const r = crowd(250);
  r.flush(1000);
  for (let i = 0; i < 250; i++) place(r, id(i), (i * 2) % 600);
  const f = r.flush(1100);
  const per = f.out.map(([, m]) => wireOf(m).length);
  assert.ok(Math.max(...per) < 2000, `max ${Math.max(...per)} bytes`);
});
