// Live races timed by each driver's own page (13 Nov 2026, owner's ruling "D"): the page sends its elapsed time from its own
// release at Go with race.cp and race.fin (`el`, ms on performance.now); the room ranks by it when plausible, else by its own stamp.
import test from 'node:test'; import assert from 'node:assert/strict';
import { Room, RACE_JOIN_MS, RACE_GO_LEAD_MS, RACE_EL_EARLY_MS, RACE_EL_LATE_MS, RACE_DEAD_HEAT_MS, raceTime } from '../src/world.js';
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

test('a page from before (no elapsed time) is ranked by the room\'s stamp, as today; in a mixed race everyone is (round two)', () => {
  const { r, go, cps } = race(['old', 'new']);
  for (let i = 1; i <= cps; i++) { send(r, 'old', go + cpAt(i), { t: 'race.cp', i }); send(r, 'new', go + cpAt(i) + 50, { t: 'race.cp', i, el: cpAt(i) }); }
  send(r, 'old', go + FIN + 100, { t: 'race.fin', ms: 29_000 });
  const fin = send(r, 'new', go + FIN + 150, { t: 'race.fin', ms: 29_000, el: FIN + 50 }).find(([, m]) => m.t === 'race.end')[1];
  assert.deepEqual(fin.order.map((x) => [x.id, x.at]), [['old', FIN + 100], ['new', FIN + 150]], 'the new page\'s own time would have led by 50 ms');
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

// ── Evidence (round two, honest): an 8-car race on pages that measure their own time with real errors ──
// Each car: an uplink of 20 to 300 ms and a downlink within 20 % of it; a page at 60 fps or 30 fps (16.7 or 33.3 ms a frame),
// whose clock starts on the first frame after its unlock and stops on the first frame after the gate (each up to one frame late);
// its unlock is off real Go by its clock estimate's error (half the asymmetry of its link, half the room's queue at its ping, and
// up to 30 ms either way). The room handles each message after its queue (0 to 500 ms, drifting between Go and the end) and its
// clock reads in 100 ms steps. Pings every 10 s from 20 s before Go (each one after the first carries the last pong's time), and
// the room's snapshot timer runs late by its queue (noteLag) once a second. A wrong order is any two cars whose true times are
// more than RACE_DEAD_HEAT_MS apart and are ranked the wrong way round; a shared position for them counts as wrong too.
function simulate({ gap, seed, rule }) {
  let s = seed; const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const ids = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'];
  const { r, go } = race(ids);
  const T = 36_000, q0 = rnd() * 500, q1 = rnd() * 500;
  const q = (real) => q0 + (q1 - q0) * Math.min(1, Math.max(0, real / T)); // the room's queue at real ms since Go
  const at = (real) => go + Math.floor((real + q(real)) / 100) * 100; // the room's clock when it handles something that arrived at `real`
  const order = ids.map((id) => ({ id })).sort(() => rnd() - 0.5).map((c, k) => ({ ...c, el: FIN + gap * k })); // true driving times
  const cars = order.map((c) => {
    const up = 20 + rnd() * 280, down = up * (0.8 + rnd() * 0.4), frame = rnd() < 0.5 ? 1000 / 60 : 1000 / 30;
    const rel = (up - down) / 2 + q(-10_000) / 2 + (rnd() * 2 - 1) * 30 + rnd() * frame; // its release, from real Go
    return { ...c, up, down, frame, rel };
  });
  const events = [];
  for (let k = 0; k < 7; k++) for (const c of cars) events.push({ real: -20_000 + k * 10_000 + c.up, c, ping: true });
  for (let k = 0; k < 60; k++) events.push({ real: -20_000 + k * 1000, lag: true });
  for (const c of cars) {
    for (let i = 1; i <= RF.checkpoints.length; i++) {
      const tt = (cpAt(i) * c.el) / FIN, g = rnd() * c.frame, st = rnd() * c.frame; // the gate's frame, the start's frame
      events.push({ real: c.rel + tt + g + c.up, c, m: { t: 'race.cp', i, ...(rule === 'new' ? { el: Math.round(tt + g - st) } : {}) } });
    }
    const g = rnd() * c.frame, st = rnd() * c.frame;
    events.push({ real: c.rel + c.el + g + c.up, c, m: { t: 'race.fin', ms: c.el, ...(rule === 'new' ? { el: Math.round(c.el + g - st) } : {}) } });
  }
  events.sort((a, b) => a.real - b.real);
  let end = null;
  for (const e of events) {
    const now = Math.max(at(e.real), go - 30_000);
    if (e.lag) { r.noteLag(now, q(e.real)); continue; }
    if (e.ping) {
      const c = e.c, m = { t: 'ping', echo: 0 };
      if (c.pongAt != null) { m.back = c.pongAt; m.held = Math.max(0, e.real - c.up - (c.pongReal + c.down)); }
      const pong = send(r, c.id, now, m).find(([, x]) => x.t === 'pong')?.[1];
      if (pong) { c.pongAt = pong.now; c.pongReal = e.real + q(e.real); }
      continue;
    }
    const out = send(r, e.c.id, now, e.m); end = out.find(([, m]) => m.t === 'race.end')?.[1] ?? end;
  }
  const pos = new Map(end.order.map((x) => [x.id, x.pos]));
  let wrong = false;
  for (const a of cars) for (const b of cars) if (b.el - a.el > RACE_DEAD_HEAT_MS && !(pos.get(a.id) < pos.get(b.id))) wrong = true;
  return wrong;
}
export function raceOrderTable(seeds = 200) {
  const rows = [];
  for (const gap of [30, 100, 150, 300]) {
    const row = { gap };
    for (const rule of ['old', 'new']) { let wrong = 0; for (let seed = 1; seed <= seeds; seed++) if (simulate({ gap, seed, rule })) wrong++; row[rule] = wrong / seeds; }
    rows.push(row);
  }
  return rows;
}
test('evidence: how often two cars more than the dead-heat window apart finish the wrong way round, old rule against new', () => {
  const rows = raceOrderTable(200);
  console.log('race order table', JSON.stringify(rows));
  for (const r of rows) assert.ok(r.new <= r.old, JSON.stringify(r));
});
