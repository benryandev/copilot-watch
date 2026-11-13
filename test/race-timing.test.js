// Live races timed by each driver's own page (13 Nov 2026, owner's ruling "D"): the page sends its elapsed time from its own
// release at Go with race.cp and race.fin (`el`, ms on performance.now); the room ranks by it when plausible, else by its own stamp.
import test from 'node:test'; import assert from 'node:assert/strict';
import { Room, RACE_JOIN_MS, RACE_GO_LEAD_MS, RACE_EL_EARLY_MS, RACE_EL_LATE_MS, raceTime } from '../src/world.js';
import { raceTrack } from '../src/race-tracks.js';

test('the allowances: up to 1.2 s faster than the room heard it (connection and clock lag), 0.7 s slower (a lag that grows during the race)', () => {
  assert.equal(RACE_EL_EARLY_MS, 1200); assert.equal(RACE_EL_LATE_MS, 700);
});

test('raceTime: the page\'s time when it is a finite number, at or above the floor, and within the allowances of the room\'s stamp', () => {
  const floor = 22_138;
  assert.equal(raceTime(30_000, 30_800, floor), 30_000, 'a 300 ms connection in a room lagging 500 ms: accepted');
  assert.equal(raceTime(30_000, 33_000, floor), 33_000, '3 s faster than the room saw: the room\'s stamp');
  assert.equal(raceTime(30_000, 29_400, floor), 30_000, 'up to 0.7 s after the room\'s stamp');
  assert.equal(raceTime(30_000, 29_000, floor), 29_000, 'a page cannot claim to finish well after the room heard it');
  assert.equal(raceTime(20_000, 20_500, floor), 20_500, 'under the track\'s floor: the room\'s stamp');
  for (const bad of [null, undefined, NaN, Infinity, -5, '30000']) assert.equal(raceTime(bad, 30_800, floor), 30_800, String(bad));
});

const hi = (r, id, now) => { r.open(id, { ipKey: 'k' + id }, now); r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: id.toUpperCase(), raceTracks: true }), now); };
function race(ids, track = 'realfi-v1') {
  const r = new Room(); const t0 = 1_000_000;
  for (const id of ids) hi(r, id, t0);
  r.onMessage(ids[0], JSON.stringify({ t: 'race.open', track }), t0);
  ids.slice(1).forEach((id, i) => r.onMessage(id, JSON.stringify({ t: 'race.join' }), t0 + 1 + i));
  r.timers(t0 + RACE_JOIN_MS); r.timers(t0 + RACE_JOIN_MS + 1);
  assert.equal(r.race.state, 'running');
  return { r, go: r.race.startsAt, cps: raceTrack(track).checkpoints.length };
}
const send = (r, id, t, m) => r.onMessage(id, JSON.stringify(m), t).out;
// a believable race on the Raceway: 2 s from the grid to the line, then 20 m/s; checkpoint i's elapsed time and the finish's
const RF = raceTrack('realfi-v1'), cpAt = (i) => 2000 + RF.checkpoints[i - 1] * 50, FIN = 2000 + RF.length * 50;

test('the room ranks by the page\'s elapsed time: a driver on a slow connection who was faster wins', () => {
  const { r, go, cps } = race(['a', 'b']);
  // a: elapsed 30.00 s, its messages arrive 300 ms late; b: elapsed 30.20 s, arriving 20 ms late
  for (let i = 1; i <= cps; i++) { send(r, 'a', go + cpAt(i) + 300, { t: 'race.cp', i, el: cpAt(i) }); send(r, 'b', go + cpAt(i) + 220, { t: 'race.cp', i, el: cpAt(i) + 200 }); }
  send(r, 'b', go + FIN + 220, { t: 'race.fin', ms: 29_000, el: FIN + 200 });
  const end = send(r, 'a', go + FIN + 300, { t: 'race.fin', ms: 28_900, el: FIN });
  const fin = end.find(([, m]) => m.t === 'race.end')[1];
  assert.deepEqual(fin.order.map((x) => [x.id, x.pos]), [['a', 1], ['b', 2]], 'by the room\'s stamps b would have won (220 against 300 ms after)');
  assert.equal(fin.order[0].at, FIN); assert.equal(fin.order[0].ms, 28_900, 'the card\'s lap time is kept');
});

test('a page from before (no elapsed time) is ranked by the room\'s stamp, as today; a race may mix both kinds', () => {
  const { r, go, cps } = race(['old', 'new']);
  for (let i = 1; i <= cps; i++) { send(r, 'old', go + cpAt(i), { t: 'race.cp', i }); send(r, 'new', go + cpAt(i) + 50, { t: 'race.cp', i, el: cpAt(i) }); }
  send(r, 'old', go + FIN + 100, { t: 'race.fin', ms: 29_000 });
  const fin = send(r, 'new', go + FIN + 150, { t: 'race.fin', ms: 29_000, el: FIN + 50 }).find(([, m]) => m.t === 'race.end')[1];
  assert.deepEqual(fin.order.map((x) => [x.id, x.at]), [['new', FIN + 50], ['old', FIN + 100]]);
});

test('checkpoint times must increase and agree with the finish; one that does not falls back to the room\'s stamp', () => {
  const { r, go, cps } = race(['a', 'b']);
  send(r, 'a', go + cpAt(1), { t: 'race.cp', i: 1, el: cpAt(1) - 100 });
  send(r, 'a', go + cpAt(2), { t: 'race.cp', i: 2, el: cpAt(1) - 200 }); // earlier than its last: not plausible
  assert.deepEqual(r.race.entrants.get('a').cps.slice(0, 2), [cpAt(1) - 100, cpAt(2)]);
  for (let i = 3; i <= cps; i++) send(r, 'a', go + cpAt(i), { t: 'race.cp', i, el: cpAt(i) - 100 });
  send(r, 'a', go + FIN, { t: 'race.fin', ms: 28_000, el: cpAt(cps) - 300 }); // before its own last checkpoint: not plausible
  assert.equal(r.race.entrants.get('a').fin.at, FIN);
  // and a page claiming a lap under the track's floor gets the room's stamp
  const { r: r2, go: go2, cps: n2 } = race(['p', 'q']);
  for (let i = 1; i <= n2; i++) send(r2, 'p', go2 + cpAt(i), { t: 'race.cp', i, el: cpAt(i) });
  send(r2, 'p', go2 + RF.minMs + 300, { t: 'race.fin', ms: 20_000, el: RF.minMs - 1 });
  assert.equal(r2.race.entrants.get('p').fin.at, RF.minMs + 300);
});

test('the dead-heat window compares the times used; running order during the race does too', () => {
  const { r, go, cps } = race(['a', 'b', 'c']);
  send(r, 'a', go + cpAt(1) + 300, { t: 'race.cp', i: 1, el: cpAt(1) });
  const pos = send(r, 'b', go + cpAt(1) + 100, { t: 'race.cp', i: 1, el: cpAt(1) + 50 }).find(([, m]) => m.t === 'race.pos')[1];
  assert.deepEqual(pos.order.slice(0, 2).map((x) => x.id), ['a', 'b'], 'a reached checkpoint 1 first by its own clock');
  send(r, 'c', go + cpAt(1) + 400, { t: 'race.cp', i: 1, el: cpAt(1) + 300 });
  for (let i = 2; i <= cps; i++) for (const [id, d] of [['a', 0], ['b', 50], ['c', 300]]) send(r, id, go + cpAt(i) + 200, { t: 'race.cp', i, el: cpAt(i) + d });
  send(r, 'a', go + FIN + 300, { t: 'race.fin', ms: 29_000, el: FIN });
  send(r, 'b', go + FIN + 200, { t: 'race.fin', ms: 29_000, el: FIN + 80 });
  const fin = send(r, 'c', go + FIN + 500, { t: 'race.fin', ms: 29_000, el: FIN + 300 }).find(([, m]) => m.t === 'race.end')[1];
  assert.deepEqual(fin.order.map((x) => [x.id, x.pos]), [['a', 1], ['b', 1], ['c', 3]], 'a and b 80 ms apart by their own clocks: a dead heat');
});

// ── Evidence: an 8-car race, connection delays 20 to 300 ms, a room clock stepping by 100 ms and lagging up to 500 ms ──
function simulate({ gap, seed, rule }) {
  let s = seed; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const ids = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'];
  const { r, go, cps } = race(ids);
  const lag0 = rnd() * 500, lag1 = rnd() * 500; // the room clock's lag at Go and at the finish (it drifts between)
  const roomClock = (real, T) => Math.floor((real - (lag0 + (lag1 - lag0) * Math.min(1, real / T))) / 100) * 100; // real ms since Go → room ms since Go, stepped
  const order = ids.map((id) => ({ id })).sort(() => rnd() - 0.5).map((c, k) => ({ ...c, el: FIN + gap * k })); // true elapsed times
  const cars = order.map((c) => ({ ...c, up: 20 + rnd() * 280, rel: (rnd() * 2 - 1) * 30 })); // uplink; release error vs Go (the page's clock offset)
  const events = [];
  for (const c of cars) {
    for (let i = 1; i <= cps; i++) { const el = (cpAt(i) * c.el) / FIN; events.push({ real: c.rel + el + c.up, c, m: { t: 'race.cp', i, ...(rule === 'new' ? { el: Math.round(el) } : {}) } }); }
    events.push({ real: c.rel + c.el + c.up, c, m: { t: 'race.fin', ms: c.el, ...(rule === 'new' ? { el: Math.round(c.el) } : {}) } });
  }
  events.sort((a, b) => a.real - b.real);
  let end = null;
  for (const e of events) { const out = send(r, e.c.id, go + roomClock(e.real, 31_000), e.m); end = out.find(([, m]) => m.t === 'race.end')?.[1] ?? end; }
  const got = end.order.map((x) => x.id), want = [...cars].sort((a, b) => a.el - b.el).map((c) => c.id);
  return got.join() !== want.join();
}
export function raceOrderTable(seeds = 200) {
  const rows = [];
  for (const gap of [30, 100, 300]) {
    const row = { gap };
    for (const rule of ['old', 'new']) { let wrong = 0; for (let seed = 1; seed <= seeds; seed++) if (simulate({ gap, seed, rule })) wrong++; row[rule] = wrong / seeds; }
    rows.push(row);
  }
  return rows;
}
test('evidence: how often the finishing order differs from the true order, old rule against new', () => {
  const rows = raceOrderTable(200);
  console.log('race order table', JSON.stringify(rows));
  for (const r of rows) assert.ok(r.new < r.old || (r.new === 0 && r.old === 0), JSON.stringify(r));
  assert.equal(rows.find((r) => r.gap === 300).new, 0);
});
