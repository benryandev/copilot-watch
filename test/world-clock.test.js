// The room's clock under load (13 Nov 2026, review R-I1): Date.now() in a Durable Object only moves between events, and at 250
// drivers the capture showed it 0.5 s behind real time, moving in steps. What it must not break: race transitions (the alarm) and
// the pose rate limit for an honest 10 Hz sender.
import test from 'node:test'; import assert from 'node:assert/strict';
import { World } from '../src/world-worker.js';
import { Room, RACE_JOIN_MS, RACE_GO_LEAD_MS, WORLD_POSE_MAX_HZ } from '../src/world.js';
import { memKV } from './kv-mem.js';

const fakeCtx = () => { const store = new Map(); const ctx = { alarms: [], storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), setAlarm: async t => ctx.alarms.push(t), getAlarm: async () => ctx.alarms.at(-1) ?? null }, getWebSockets: () => [], acceptWebSocket: () => {}, blockConcurrencyWhile: f => f() }; return ctx; };

test('an alarm runs what was due at its scheduled time even when the room\'s clock lags behind it, so it never loops', async () => {
  const realNow = Date.now;
  const ctx = fakeCtx();
  const w = new World(ctx, { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const t0 = 1_000_000;
  for (const id of ['a', 'b']) { w.room.open(id, { ipKey: 'k' + id }, t0); w.room.onMessage(id, JSON.stringify({ t: 'hi', v: 1, name: id, raceTracks: true }), t0); }
  w.room.onMessage('a', JSON.stringify({ t: 'race.open', track: 'realfi-v1' }), t0);
  w.room.onMessage('b', JSON.stringify({ t: 'race.join' }), t0 + 10);
  const due = w.room.due();
  assert.equal(due, t0 + RACE_JOIN_MS - RACE_GO_LEAD_MS);
  try {
    w.alarmAt = due; // the alarm the room set
    w.woke = false; // set by this instance after other events (an alarm that woke a fresh instance is world-alarm-wake.test.js)
    Date.now = () => due - 450; // the room's clock 450 ms behind when it fires
    await w.alarm();
    assert.equal(w.room.race.state, 'countdown', 'the countdown started on time');
    assert.ok(ctx.alarms.at(-1) >= w.room.due() - 450, 'the next alarm is for the next transition, not the past');
  } finally { Date.now = realNow; }
});

// A sender at a steady 10 Hz in real time; the room reads a clock that holds still for `hold` ms and then jumps (as when a busy
// room handles a queue of messages without its clock moving). Returns how many of its poses the room dropped for rate.
function dropsAt10Hz(hold, seconds = 60) {
  const r = new Room();
  r.open('a', { ipKey: 'ka' }, 0); r.onMessage('a', JSON.stringify({ t: 'hi', v: 1, name: 'A' }), 0);
  let dropped = 0;
  for (let t = 0; t < seconds * 1000; t += 100) {
    const roomNow = Math.floor(t / hold) * hold; // held, then a step
    const before = r.players.get('a').dropped.length;
    r.onMessage('a', JSON.stringify({ t: 'p', x: (t % 5000) / 100, z: 0, h: 0, s: 10 }), roomNow);
    if (r.players.get('a').dropped.length > before) dropped++;
    if (!r.players.has('a')) return { dropped, closed: true };
  }
  return { dropped, closed: false };
}

test('a 10 Hz sender is never dropped for rate, however the room\'s clock holds and steps (up to 2 s)', () => {
  for (const hold of [100, 300, 500, 1000, 1500, 2000]) assert.deepEqual(dropsAt10Hz(hold), { dropped: 0, closed: false }, `clock holding ${hold} ms`);
});

// The same sender over a link that stalls every 3 s for `stall` ms: the poses sent meanwhile arrive together when it clears
function dropsAfterStalls(stall, seconds = 60) {
  const r = new Room();
  r.open('a', { ipKey: 'ka' }, 0); r.onMessage('a', JSON.stringify({ t: 'hi', v: 1, name: 'A' }), 0);
  let dropped = 0, last = 0;
  for (let t = 0; t < seconds * 1000; t += 100) {
    const ph = t % 3000, arr = Math.max(last, ph < stall ? t - ph + stall : t); last = arr;
    const before = r.players.get('a').dropped.length;
    r.onMessage('a', JSON.stringify({ t: 'p', x: (t % 5000) / 100, z: 0, h: 0, s: 10 }), arr);
    if (r.players.get('a').dropped.length > before) dropped++;
  }
  return dropped;
}
test('a 10 Hz sender whose link stalls for up to 2 s and then delivers the backlog at once loses nothing', () => {
  for (const stall of [300, 800, 1500, 2000]) assert.equal(dropsAfterStalls(stall), 0, `link stalling ${stall} ms`);
});

test('a flood is still dropped, and a sustained one still closes the socket', () => {
  assert.equal(WORLD_POSE_MAX_HZ, 20);
  const r = new Room();
  r.open('f', { ipKey: 'kf' }, 0); r.onMessage('f', JSON.stringify({ t: 'hi', v: 1, name: 'F' }), 0);
  let landed = 0, closed = false;
  for (let t = 0; t < 20_000 && !closed; t += 10) { // 100 Hz
    const res = r.onMessage('f', JSON.stringify({ t: 'p', x: 1, z: 1, h: 0, s: 1 }), t);
    if (res.close) closed = true; else if (!r.players.get('f').dropped.length || r.players.get('f').dropped.at(-1) !== t) landed++;
  }
  assert.ok(closed, 'a sustained flood closes'); assert.ok(landed < 20 * 20 + 40, `landed ${landed}`);
});
