// Interest filtering in a crowded zone (13 Nov 2026, the Enzo launch): above WORLD_NEAR_FROM movers in a zone, each recipient
// hears only its nearest WORLD_NEAR movers (kept while they stay within WORLD_NEAR_KEEP), its race mates and itself; a mover
// that leaves its set is named once in the snapshot's `o`, so the page puts that car away instead of leaving it frozen.
import test from 'node:test'; import assert from 'node:assert/strict';
import { Room, WORLD_NEAR_FROM, WORLD_NEAR_LEAVE, WORLD_NEAR, WORLD_NEAR_KEEP, WIRE, wireOf, RACE_JOIN_MS } from '../src/world.js';

// A page that knows the crowd's cut says near: true in its hi (review M1); every helper here is such a page unless told otherwise
const hi = (r, id, now = 0, extra = {}) => { r.open(id, { ipKey: 'k' + id }, now); return r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: 'N' + id, raceTracks: true, near: true, ...extra }), now); };
const place = (r, id, x, z = 0, at = 900) => { r.players.get(id).pose = { ok: true, x, z, h: 0, s: 3, j: false, at }; r.dirty.add(id); };
const id = i => 'd' + String(i).padStart(3, '0');
// joins, leaves and the count go out in flushes (world-churn.test.js); these tests are about snapshots, so the churn is sent
// and dropped first, and only snapshot frames are counted
const settle = (r) => { r.churn = { join: [], leave: [] }; r.countDirty = false; };
const flushS = (r, now) => { const f = r.flush(now); return { out: f.out.filter(([, m]) => m.t === 's') }; };
/** n players in the hub, d000 at x 0, d001 at x 2, ... all moving this flush. */
function crowd(n, { zone } = {}) {
  const r = new Room({ max: 1000 });
  for (let i = 0; i < n; i++) hi(r, id(i), 0, zone ? { zone } : {});
  settle(r);
  for (let i = 0; i < n; i++) place(r, id(i), i * 2);
  return r;
}
const rowsTo = (out, to) => out.filter(([i, m]) => i === to && m.t === 's').flatMap(([, m]) => m.p.map(row => row[0]));
const oTo = (out, to) => out.filter(([i, m]) => i === to && m.t === 's').flatMap(([, m]) => m.o ?? []);

test('near: the constants are the rulings (above 60 movers in, below 55 out, the nearest 40, kept to 48)', () => {
  assert.equal(WORLD_NEAR_FROM, 60); assert.equal(WORLD_NEAR_LEAVE, 55); assert.equal(WORLD_NEAR, 40); assert.equal(WORLD_NEAR_KEEP, 48);
});

test('near: at 60 movers or fewer every recipient gets the one zone snapshot, byte for byte as before', () => {
  for (const n of [1, 2, 59, 60]) {
    const r = crowd(n);
    const dirty = [...r.dirty];
    const f = flushS(r, 1000);
    // What flush() sent before interest filtering: one object per zone, every mover's row in arrival order, to every joined player there
    const expect = JSON.stringify({ t: 's', now: 1000, p: dirty.map(d => { const q = r.players.get(d).pose; return [d, q.x, q.z, q.h, q.s, 0, 0, 1000 - q.at]; }) });
    assert.equal(f.out.length, n);
    for (const [, m] of f.out) assert.equal(wireOf(m), expect, `n ${n}`);
    assert.ok(f.out.every(([, m]) => m === f.out[0][1]), 'one object for everyone, so the shell serialises it once');
    assert.ok(f.out.every(([, m]) => m[WIRE] === undefined && !('o' in m)));
  }
});

test('near: over 60, a recipient gets itself and its nearest 40; on its first filtered flush the rest are named in o', () => {
  const r = crowd(100);
  const f = flushS(r, 1000);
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
  const g = flushS(r, 1100);
  assert.equal(rowsTo(g.out, id(0)).length, 41); assert.deepEqual(oTo(g.out, id(0)), []);
  assert.ok(g.out.every(([, m]) => !('o' in m)));
});

test('near: hysteresis, a mover enters at rank 40 or nearer and stays until it is beyond rank 48', () => {
  const r = crowd(100);
  flushS(r, 1000); // d000's set: d001..d040
  const step = (moves, now) => { for (let i = 0; i < 100; i++) place(r, id(i), i * 2); for (const [d, x] of moves) place(r, d, x); return flushS(r, now); };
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
  const f = flushS(r, 1000);
  assert.deepEqual(rowsTo(f.out, 'new'), Array.from({ length: 40 }, (_, i) => id(i)));
  assert.equal(oTo(f.out, 'new').length, 40);
});

test('near: only movers this flush are sent, a quiet near car is not replaced by a far one', () => {
  const r = crowd(100);
  flushS(r, 1000);
  for (let i = 0; i < 100; i++) if (i !== 3) place(r, id(i), i * 2); // d003 sent nothing in this window
  const f = flushS(r, 1100);
  const got = rowsTo(f.out, id(0));
  assert.ok(!got.includes(id(3))); assert.ok(!got.includes(id(41))); assert.equal(got.length, 40);
  assert.deepEqual(oTo(f.out, id(0)), [], 'd003 is still in the set: it is not put away');
});

test('near: people in a live race together always get each other\'s rows, however far apart', () => {
  const r = crowd(100);
  assert.equal(r.onMessage(id(0), JSON.stringify({ t: 'race.open', track: 'realfi-v1' }), 0).out.length > 0, true);
  r.onMessage(id(99), JSON.stringify({ t: 'race.join' }), 10);
  const f = flushS(r, 1000);
  assert.ok(rowsTo(f.out, id(0)).includes(id(99)), 'd099 is 198 m off, rank 99, and in the race');
  assert.ok(rowsTo(f.out, id(99)).includes(id(0)));
  assert.ok(!oTo(f.out, id(0)).includes(id(99)));
  assert.ok(!rowsTo(f.out, id(1)).includes(id(99)), 'not in the race: the usual nearest');
  // a far race mate that sent nothing this flush is not named in o (the page would put its car away)
  for (let i = 0; i < 99; i++) place(r, id(i), i * 2);
  const q = flushS(r, 1100);
  assert.ok(!oTo(q.out, id(0)).includes(id(99)) && !rowsTo(q.out, id(0)).includes(id(99)));
  // through the countdown and the run too
  r.timers(RACE_JOIN_MS); r.timers(RACE_JOIN_MS + 5000);
  assert.equal(r.race.state, 'running');
  for (let i = 0; i < 100; i++) place(r, id(i), i * 2);
  assert.ok(rowsTo(flushS(r, RACE_JOIN_MS + 5100).out, id(0)).includes(id(99)));
});

test('near: each zone is counted on its own; a small zone beside a crowded one is unfiltered', () => {
  const r = crowd(70);
  for (let i = 0; i < 5; i++) hi(r, 'L' + i, 0, { zone: 'realfi-v1' });
  for (let i = 0; i < 5; i++) place(r, 'L' + i, 500 + i * 30);
  const f = flushS(r, 1000);
  const lag = f.out.filter(([to]) => to.startsWith('L'));
  assert.equal(lag.length, 5); assert.ok(lag.every(([, m]) => m.p.length === 5 && !m.o && !m[WIRE]));
  assert.equal(rowsTo(f.out, id(0)).length, 41);
});

test('near: crowd mode starts above 60 movers and ends below 55, so a crowd hovering at 60 does not flip every flush (M3)', () => {
  const r = crowd(61);
  const shared = f => f.out.every(([, m]) => m === f.out[0][1]);
  const again = (n, now) => { for (let i = 0; i < n; i++) place(r, id(i), i * 2); return flushS(r, now); };
  assert.equal(shared(flushS(r, 1000)), false, '61: filtered');
  r.close(id(60), 1050);
  let f = again(60, 1100);
  assert.equal(shared(f), false, '60 after a crowd: still filtered'); assert.equal(rowsTo(f.out, id(0)).length, 41); assert.deepEqual(oTo(f.out, id(0)), []);
  for (let i = 55; i < 60; i++) r.close(id(i), 1150);
  assert.equal(shared(again(55, 1200)), false, '55: still filtered');
  r.close(id(54), 1250);
  f = again(54, 1300);
  assert.equal(shared(f), true, '54: everyone gets everything'); assert.equal(rowsTo(f.out, id(0)).length, 54);
  for (let i = 54; i < 60; i++) hi(r, id(i));
  assert.equal(shared(again(60, 1400)), true, 'back up to 60: still the shared snapshot');
  hi(r, 'x'); place(r, 'x', 300);
  const g = again(60, 1500);
  assert.equal(shared(g), false, '61: filtered again');
  assert.deepEqual(oTo(g.out, id(0)).sort(), [...Array.from({ length: 19 }, (_, i) => id(41 + i)), 'x'].sort(), 'the far ones named afresh');
});

test('near: a page that did not say near (every page before this deploy) gets the full shared snapshot in a crowd (M1)', () => {
  const r = crowd(80);
  hi(r, 'old', 0, { near: undefined }); place(r, 'old', 0);
  const f = flushS(r, 1000);
  const old = f.out.filter(([to]) => to === 'old');
  assert.equal(old.length, 1); assert.equal(old[0][1].p.length, 81); assert.ok(!('o' in old[0][1]) && old[0][1][WIRE] === undefined);
  assert.equal(rowsTo(f.out, id(0)).length, 41, 'a new page beside it is cut');
  assert.equal(new Set(f.out.filter(([to]) => !to.startsWith('d')).map(([, m]) => m)).size, 1);
  // kept in the attachment, and rebuilt on a wake-up
  assert.equal(r.attachment(id(0)).nr, 1); assert.equal(r.attachment('old').nr, undefined);
  const r2 = new Room({ max: 1000 }); r2.restore([...r.players.keys()].map(k => r.attachment(k)));
  assert.equal(r2.players.get(id(0)).nearOk, true); assert.equal(r2.players.get('old').nearOk, false);
});

test('near: the kept extras are capped at 48 by rank, even when many movers tie at the keep distance (M4)', () => {
  const r = crowd(100);
  flushS(r, 1000); // d000's set: d001..d040
  for (let i = 0; i < 100; i++) place(r, id(i), i >= 11 && i <= 40 ? 100 : i * 2); // 30 members and d050 tie at 100 m
  const f = flushS(r, 1100);
  const got = rowsTo(f.out, id(0)).filter(x => x !== id(0));
  assert.ok(got.length <= WORLD_NEAR_KEEP, `${got.length} rows`);
  for (let i = 1; i <= 10; i++) assert.ok(got.includes(id(i)), 'the nearest stay');
});

test('near: the first cut after a wake-up names every mover outside the set; a leaver is never named; a far race mate is named once it leaves the race', () => {
  const r = crowd(100);
  flushS(r, 1000);
  const r2 = new Room({ max: 1000 }); r2.restore([...r.players.keys()].map(k => r.attachment(k)));
  for (let i = 0; i < 100; i++) place(r2, id(i), i * 2);
  assert.deepEqual(oTo(r2.flush(2000).out, id(0)).sort(), Array.from({ length: 59 }, (_, i) => id(41 + i)));
  // a leaver from the set is told by leave, not o
  r.close(id(5), 1050);
  for (let i = 0; i < 100; i++) if (i !== 5) place(r, id(i), i * 2);
  assert.ok(!oTo(flushS(r, 1100).out, id(0)).includes(id(5)));
  // a race mate 198 m off: in the set while the race is on, named once it leaves the grid
  r.onMessage(id(0), JSON.stringify({ t: 'race.open', track: 'realfi-v1' }), 1200);
  r.onMessage(id(99), JSON.stringify({ t: 'race.join' }), 1210);
  for (let i = 0; i < 100; i++) if (i !== 5) place(r, id(i), i * 2);
  assert.ok(rowsTo(flushS(r, 1300).out, id(0)).includes(id(99)));
  r.onMessage(id(99), JSON.stringify({ t: 'race.leave' }), 1400);
  for (let i = 0; i < 100; i++) if (i !== 5) place(r, id(i), i * 2);
  assert.deepEqual(oTo(flushS(r, 1500).out, id(0)), [id(99)]);
});

// flush() as it was at f14648e, before interest filtering: what every page got (plus, since 13 Nov, the level slot and the age)
function oldFlush(r, now) {
  const snaps = new Map();
  for (const id of r.dirty) {
    const q = r.players.get(id);
    if (!q?.pose) continue;
    const row = [q.id, q.pose.x, q.pose.z, q.pose.h, q.pose.s, q.pose.j ? 1 : 0];
    if (q.pose.l) row.push(1);
    else row.push(0); // since 13 Nov: the level slot always, then the age (the only change to the rows)
    row.push(Math.max(0, Math.round(now - (q.pose.at ?? now))));
    const s = snaps.get(q.zone);
    if (s) s.p.push(row); else snaps.set(q.zone, { t: 's', now, p: [row] });
  }
  const out = [];
  for (const o of r.players.values()) { const s = o.joined && snaps.get(o.zone); if (s) out.push([o.id, s]); }
  return out;
}

test('near: at 60 movers or fewer, and for every page that did not say near, the output is the old flush\'s, byte for byte (random poses with j and l, two zones)', () => {
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (const [n, nearShare] of [[1, 1], [30, 1], [60, 1], [60, 0.5], [120, 0]]) {
    const r = new Room({ max: 1000 });
    for (let i = 0; i < n; i++) hi(r, id(i), 0, { near: rnd() < nearShare ? true : undefined, zone: rnd() < 0.2 ? 'realfi-v1' : undefined });
    for (let k = 0; k < 20; k++) {
      for (let i = 0; i < n; i++) if (rnd() < 0.9) {
        const p = r.players.get(id(i)); p.pose = { ok: true, x: Math.round((rnd() * 800 - 400)) / 10 * 10, z: Math.round(rnd() * 4000 - 2000) / 10, h: Math.round(rnd() * 600 - 300) / 100, s: Math.round(rnd() * 400) / 10, j: rnd() < 0.05 };
        if (rnd() < 0.1) p.pose.l = 1;
        p.pose.at = 1000 + k * 100 - Math.floor(rnd() * 100);
        r.dirty.add(id(i));
      }
      const want = oldFlush(r, 1000 + k * 100).map(([to, m]) => [to, JSON.stringify(m)]);
      const got = flushS(r, 1000 + k * 100).out.map(([to, m]) => [to, wireOf(m)]);
      assert.deepEqual(got, want, `n ${n}, near share ${nearShare}, flush ${k}`);
    }
  }
});

test('near: the bytes a recipient gets at 250 movers fall from every row to about 41', () => {
  const r = crowd(250);
  flushS(r, 1000);
  for (let i = 0; i < 250; i++) place(r, id(i), (i * 2) % 600);
  const f = flushS(r, 1100);
  const per = f.out.map(([, m]) => wireOf(m).length);
  assert.ok(Math.max(...per) < 2000, `max ${Math.max(...per)} bytes`);
});
