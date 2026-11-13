// Live races, round two (13 Nov 2026, review RT-I1, the allowance, mixed races): a time under the floor is refused whichever
// clock it comes from; each driver's early allowance comes from what the room measured of its round trip and its own lag; a
// race in which anyone lacks a plausible page time is ranked wholly by the room's stamps.
import test from 'node:test'; import assert from 'node:assert/strict';
import { Room, RACE_JOIN_MS, RACE_EL_EARLY_MS, RACE_EL_MARGIN_MS } from '../src/world.js';
import { raceTrack } from '../src/race-tracks.js';

const hi = (r, id, now) => { r.open(id, { ipKey: 'k' + id }, now); r.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: id.toUpperCase(), raceTracks: true }), now); };
export function race(ids, track = 'realfi-v1') {
  const r = new Room(); const t0 = 1_000_000;
  for (const id of ids) hi(r, id, t0);
  r.onMessage(ids[0], JSON.stringify({ t: 'race.open', track }), t0);
  ids.slice(1).forEach((id, i) => r.onMessage(id, JSON.stringify({ t: 'race.join' }), t0 + 1 + i));
  r.timers(t0 + RACE_JOIN_MS); r.timers(t0 + RACE_JOIN_MS + 1);
  return { r, go: r.race.startsAt, cps: raceTrack(track).checkpoints.length };
}
const send = (r, id, t, m) => r.onMessage(id, JSON.stringify(m), t).out;
/** Two pings the way the page sends them: the second carries the first pong's `now` and how long the page held it. */
export function measure(r, id, at, up, down = up, held = 10) {
  const pong = send(r, id, at + up, { t: 'ping', echo: 1 }).find(([, m]) => m.t === 'pong')[1];
  send(r, id, at + up + down + held + up, { t: 'ping', echo: 2, back: pong.now, held });
}
const RF = raceTrack('realfi-v1'), cpAt = (i) => 2000 + RF.checkpoints[i - 1] * 50, FIN = 2000 + RF.length * 50;
const endOf = (out) => out.find(([, m]) => m.t === 'race.end')?.[1];

test('RT-I1 probe: every checkpoint and the finish within 200 ms of Go, no page time: nothing counts, the car is not ranked', () => {
  const { r, go, cps } = race(['cheat', 'b']);
  for (let i = 1; i <= cps; i++) send(r, 'cheat', go + 100 + i, { t: 'race.cp', i });
  send(r, 'cheat', go + 200, { t: 'race.fin', ms: 1 });
  const e = r.race.entrants.get('cheat');
  assert.equal(e.cps.length, 0); assert.equal(e.fin, null);
  assert.equal(r.order()[0].id, 'cheat', 'still on the grid list'); assert.equal(r.order()[0].cp, 0);
  assert.equal(r.order()[0].fin, false);
});

test('the floor holds for a page time too: an early checkpoint with a page time under the floor is refused, not stamped', () => {
  const { r, go } = race(['cheat', 'b']);
  send(r, 'cheat', go + 300, { t: 'race.cp', i: 1, el: 250 });
  assert.equal(r.race.entrants.get('cheat').cps.length, 0);
  send(r, 'cheat', go + cpAt(1), { t: 'race.cp', i: 1, el: cpAt(1) });
  assert.equal(r.race.entrants.get('cheat').cps.length, 1, 'the real one, later, counts');
});

test('the allowance: the room\'s measured round trip plus its own lag plus a margin, capped; no measurement: the cap', () => {
  assert.equal(RACE_EL_EARLY_MS, 1200); assert.equal(RACE_EL_MARGIN_MS, 150);
  const { r, go } = race(['a', 'b', 'c']);
  assert.equal(r.raceAllowance('a', go), RACE_EL_EARLY_MS, 'nothing measured yet');
  measure(r, 'a', go - 10_000, 25); // 50 ms round trip
  assert.equal(r.raceAllowance('a', go), 50 + RACE_EL_MARGIN_MS);
  measure(r, 'b', go - 10_000, 300);
  r.noteLag(go - 5000, 400); // a busy room: its timers ran 400 ms late
  assert.equal(r.raceAllowance('b', go), 600 + 400 + RACE_EL_MARGIN_MS);
  measure(r, 'c', go - 10_000, 600);
  assert.equal(r.raceAllowance('c', go), RACE_EL_EARLY_MS, 'capped');
  assert.equal(r.raceAllowance('a', go + 60_000), RACE_EL_EARLY_MS, 'a measurement older than 30 s no longer counts');
  // a forged echo (not the pong the room sent) or a negative hold measures nothing
  const r2 = race(['p', 'q']).r;
  send(r2, 'p', 5, { t: 'ping', echo: 1 }); send(r2, 'p', 900, { t: 'ping', echo: 2, back: 880, held: 0 });
  assert.equal(r2.raceAllowance('p', 1000), RACE_EL_EARLY_MS);
});

test('a dishonest page on a 50 ms connection in a quiet room gains at most a few hundred ms', () => {
  const { r, go, cps } = race(['cheat', 'b']);
  measure(r, 'cheat', go - 10_000, 25);
  const arrive = (el) => go + el + 25; // the room hears each message 25 ms after the page sent it
  // the most it can claim: its stamp minus the allowance; one ms more and the page time is refused
  const gain = r.raceAllowance('cheat', go) - 25;
  assert.ok(gain <= 300, `gain ${gain}`);
  send(r, 'cheat', arrive(cpAt(1)), { t: 'race.cp', i: 1, el: cpAt(1) - gain });
  assert.equal(r.race.entrants.get('cheat').cps[0], cpAt(1) - gain, 'within the allowance: accepted');
  send(r, 'cheat', arrive(cpAt(2)), { t: 'race.cp', i: 2, el: cpAt(2) - gain - 1 });
  assert.equal(r.race.entrants.get('cheat').cps[1], cpAt(2) + 25, 'one ms more: the room\'s stamp');
  void cps;
});

test('the honest cases from before still pass with measured allowances: a 300 ms connection in a room lagging 400 ms', () => {
  const { r, go, cps } = race(['a', 'b']);
  measure(r, 'a', go - 15_000, 300); measure(r, 'b', go - 15_000, 20);
  r.noteLag(go - 2000, 400);
  // a: 30.00 s, each message heard 300 ms + 400 ms of room lag late; b: 30.20 s, heard 20 + 400 ms late
  for (let i = 1; i <= cps; i++) { send(r, 'a', go + cpAt(i) + 700, { t: 'race.cp', i, el: cpAt(i) }); send(r, 'b', go + cpAt(i) + 620, { t: 'race.cp', i, el: cpAt(i) + 200 }); }
  send(r, 'b', go + FIN + 620, { t: 'race.fin', ms: 29_000, el: FIN + 200 });
  const fin = endOf(send(r, 'a', go + FIN + 700, { t: 'race.fin', ms: 28_900, el: FIN }));
  assert.deepEqual(fin.order.map((x) => [x.id, x.at]), [['a', FIN], ['b', FIN + 200]]);
});

test('mixed races: one racer without a page time and the whole race is ranked by the room\'s stamps', () => {
  const { r, go, cps } = race(['old', 'new']);
  for (let i = 1; i <= cps; i++) { send(r, 'old', go + cpAt(i) + 100, { t: 'race.cp', i }); send(r, 'new', go + cpAt(i) + 150, { t: 'race.cp', i, el: cpAt(i) + 50 }); }
  send(r, 'old', go + FIN + 100, { t: 'race.fin', ms: 29_000 });
  const fin = endOf(send(r, 'new', go + FIN + 150, { t: 'race.fin', ms: 29_000, el: FIN + 50 }));
  assert.deepEqual(fin.order.map((x) => [x.id, x.at]), [['old', FIN + 100], ['new', FIN + 150]], 'by page time new would lead by 50 ms');
});

test('mixed races: a page time refused once (implausible) also ranks the whole race by the room\'s stamps', () => {
  const { r, go, cps } = race(['a', 'b']);
  for (let i = 1; i <= cps; i++) { send(r, 'a', go + cpAt(i) + 300, { t: 'race.cp', i, el: cpAt(i) }); send(r, 'b', go + cpAt(i) + 50, { t: 'race.cp', i, el: cpAt(i) + 30 }); }
  send(r, 'b', go + FIN + 50, { t: 'race.fin', ms: 29_000, el: FIN + 30 });
  const fin = endOf(send(r, 'a', go + FIN + 300, { t: 'race.fin', ms: 29_000, el: FIN - 5000 })); // 5 s under its stamp: refused
  assert.deepEqual(fin.order.map((x) => [x.id, x.at]), [['b', FIN + 50], ['a', FIN + 300]]);
});

test('every finisher with a plausible page time: ranked by page times', () => {
  const { r, go, cps } = race(['a', 'b']);
  for (let i = 1; i <= cps; i++) { send(r, 'a', go + cpAt(i) + 300, { t: 'race.cp', i, el: cpAt(i) }); send(r, 'b', go + cpAt(i) + 50, { t: 'race.cp', i, el: cpAt(i) + 150 }); }
  send(r, 'b', go + FIN + 50, { t: 'race.fin', ms: 29_000, el: FIN + 150 });
  const fin = endOf(send(r, 'a', go + FIN + 300, { t: 'race.fin', ms: 29_000, el: FIN }));
  assert.deepEqual(fin.order.map((x) => [x.id, x.at]), [['a', FIN], ['b', FIN + 150]]);
});

test('the room\'s lag comes from its own snapshot timer running late', () => {
  const r = new Room();
  hi(r, 'a', 0); r.onMessage('a', JSON.stringify({ t: 'p', x: 1, z: 2, h: 0, s: 3 }), 0); r.flush(0); // a snapshot just went
  const res = r.onMessage('a', JSON.stringify({ t: 'p', x: 1, z: 2, h: 0, s: 3 }), 10); // held: due at 100
  assert.ok(res.flushIn > 0);
  r.flush(10 + res.flushIn + 350); // the timer ran 350 ms late
  measure(r, 'a', 500, 25);
  assert.equal(r.raceAllowance('a', 1000), 50 + 350 + RACE_EL_MARGIN_MS);
});

// R2-3 (re-check): refuse only when both the plausible page time (if any) and the room's stamp plus the driver's allowance are
// under the floor, so a refusal can never strand an honest driver whose room stamp read short
test('R2-3: the reviewer\'s cheat (everything within 200 ms of Go) is still refused, with or without a page time', () => {
  const { r, go, cps } = race(['cheat', 'b']);
  for (let i = 1; i <= cps; i++) send(r, 'cheat', go + 100 + i, { t: 'race.cp', i });
  send(r, 'cheat', go + 200, { t: 'race.fin', ms: 1 });
  for (let i = 1; i <= cps; i++) send(r, 'cheat', go + 150 + i, { t: 'race.cp', i, el: RF.checkpoints[i - 1] * 100 }); // a page time over the floor, far from its stamp
  assert.equal(r.race.entrants.get('cheat').cps.length, 0); assert.equal(r.race.entrants.get('cheat').fin, null);
});

test('R2-3: an honest driver whose room stamp reads up to 1.2 s short of the floor (the room\'s lag grew) is accepted', () => {
  const { r, go } = race(['a', 'b']);
  const floor1 = (RF.checkpoints[0] / RF.segMaxSpeed) * 1000;
  send(r, 'a', go + Math.ceil(floor1) - 1150, { t: 'race.cp', i: 1 }); // no page time: the stamp plus the cap
  assert.equal(r.race.entrants.get('a').cps.length, 1);
  send(r, 'b', go + Math.ceil(floor1) - 1150, { t: 'race.cp', i: 1, el: Math.ceil(floor1) + 50 }); // page time 1.2 s past its stamp: not plausible
  assert.equal(r.race.entrants.get('b').cps.length, 1, 'still counted, on the room\'s stamp');
  send(r, 'b', go + RF.minMs - 1100, { t: 'race.fin', ms: 30_000 }); // a finish needs every checkpoint first
  for (let i = 2; i <= 5; i++) send(r, 'b', go + 16_000 + i * 100, { t: 'race.cp', i });
  send(r, 'b', go + RF.minMs - 1100, { t: 'race.fin', ms: 30_000 });
  assert.ok(r.race.entrants.get('b').fin, 'the finish 1.1 s short of minMs on the room\'s stamp counts');
  send(r, 'a', go + 400, { t: 'race.cp', i: 2 });
  assert.equal(r.race.entrants.get('a').cps.length, 1, 'more than the allowance under its floor: refused');
});

test('R2-3: a refused gate blocks nothing; sent again later it counts, and the later gates follow', () => {
  const { r, go } = race(['a', 'b']);
  measure(r, 'a', go - 10_000, 25); // allowance 200
  send(r, 'a', go + 3000, { t: 'race.cp', i: 1, el: 3000 }); // refused: page and stamp both well under 5.9 s
  assert.equal(r.race.entrants.get('a').cps.length, 0);
  send(r, 'a', go + 8000, { t: 'race.cp', i: 1, el: 7975 });
  send(r, 'a', go + 11_000, { t: 'race.cp', i: 2, el: 10_975 });
  assert.deepEqual(r.race.entrants.get('a').cps, [7975, 10_975]);
});
