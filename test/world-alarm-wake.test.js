// OG-I1 (13 Nov 2026): on a wake by the alarm, the fresh instance's constructor armed a new alarm before alarm() ran, and alarm()
// took that new time as its scheduled time, so a race step could run up to 60 s early. The scheduled time must be the time the
// alarm that fired was set for; and it may lead the clock by at most WORLD_ALARM_LEAD_MS.
import test from 'node:test'; import assert from 'node:assert/strict';
import { World } from '../src/world-worker.js';
import { RACE_JOIN_MS, RACE_GO_LEAD_MS, WORLD_ALARM_LEAD_MS } from '../src/world.js';
import { memKV } from './kv-mem.js';

/** A fake context over a shared store and a stored alarm time (what getAlarm answers). */
function ctxOf(store, sockets, alarm = null) {
  const ctx = { alarms: [], stored: alarm, abort: () => {},
    storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); }, setAlarm: async (t) => { ctx.alarms.push(t); ctx.stored = t; }, getAlarm: async () => ctx.stored },
    getWebSockets: () => sockets, acceptWebSocket: () => {}, blockConcurrencyWhile: (f) => f() };
  return ctx;
}
function wsOf(att) { let a = att; const ws = { closed: null, sent: [], serializeAttachment: (v) => { a = v; }, deserializeAttachment: () => a, send: (m) => ws.sent.push(JSON.parse(m)), close: (c, r) => { ws.closed = [c, r]; } }; return ws; }
const env = () => ({ KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
/** Two joined drivers on a first instance, a race opened; returns the store and the sockets for a second, fresh instance. */
async function setup() {
  const store = new Map(), a = wsOf({ id: 'a', ipKey: 'ka', since: Date.now() }), b = wsOf({ id: 'b', ipKey: 'kb', since: Date.now() });
  const w = new World(ctxOf(store, []), env()); await w.ready;
  for (const [id, ws] of [['a', a], ['b', b]]) { w.room.open(id, { ipKey: 'k' + id }, Date.now()); w.sockets.set(id, ws); await w.webSocketMessage(ws, JSON.stringify({ t: 'hi', v: 1, name: id.toUpperCase(), raceTracks: true })); }
  await w.webSocketMessage(a, JSON.stringify({ t: 'race.open', track: 'realfi-v1' }));
  await w.webSocketMessage(b, JSON.stringify({ t: 'race.join' }));
  clearTimeout(w.flushTimer);
  return { store, sockets: [a, b] };
}

test('the lead allowed over the clock is about a second: twice the 0.5 s lag measured at 250 drivers', () => {
  assert.equal(WORLD_ALARM_LEAD_MS, 1000);
});

test('an alarm (the reaper) waking a fresh instance during an open race does not start the countdown early', async () => {
  const { store, sockets } = await setup();
  const w = new World(ctxOf(store, sockets, Date.now() - 10), env()); await w.ready; // the reaper alarm, due 10 ms ago, woke it
  assert.equal(w.room.race.state, 'open');
  assert.ok(w.room.race.startsAt - RACE_GO_LEAD_MS - Date.now() > 10_000, 'the go step is well in the future');
  await w.alarm();
  assert.equal(w.room.race.state, 'open', 'still open: the go step was not run early');
});

test('an alarm waking a fresh instance during a running race does not end it early', async () => {
  const { store, sockets } = await setup();
  const st = store.get('race'), now = Date.now();
  st.state = 'running'; st.startsAt = now - 80_000; st.firstFinAt = now - 50_000; // closes 60 s after the first finisher: in 10 s
  st.entrants = st.entrants.map(([id, e]) => [id, id === 'a' ? { ...e, cps: [1, 2, 3, 4, 5], fin: { at: 30_000, room: 30_000, ms: 30_000 } } : { ...e, cps: [1, 2] }]);
  store.set('race', st);
  const w = new World(ctxOf(store, sockets, now - 10), env()); await w.ready;
  await w.alarm();
  assert.equal(w.room.race.state, 'running', 'not ended 10 s early');
  assert.equal(w.room.race.entrants.get('b').dnf, false, 'b, still driving, is not marked DNF');
});

test('the lagging-clock case still holds: a step due by the alarm\'s own time runs although the clock reads slightly earlier', async () => {
  const { store, sockets } = await setup();
  const w = new World(ctxOf(store, sockets), env()); await w.ready;
  await w.fetch(new Request('https://w/presence')); // an ordinary event: this instance is not one the alarm woke
  w.room.race.startsAt = Date.now() + RACE_GO_LEAD_MS + 400; // the go step due 400 ms after the clock's now
  w.alarmAt = null; await w.armAlarm(); // armed for it, before it fires
  assert.equal(w.alarmAt, w.room.race.startsAt - RACE_GO_LEAD_MS);
  await w.alarm(); // fires on real time; the room's clock reads 400 ms behind
  assert.equal(w.room.race.state, 'countdown');
});

test('the belt: a scheduled time more than the lead ahead of the clock is cut to the lead', async () => {
  const { store, sockets } = await setup();
  const w = new World(ctxOf(store, sockets), env()); await w.ready;
  await w.fetch(new Request('https://w/presence'));
  w.room.race.startsAt = Date.now() + RACE_GO_LEAD_MS + 5000;
  w.alarmAt = w.room.race.startsAt - RACE_GO_LEAD_MS; // as if armed, but 5 s ahead of the clock
  await w.alarm();
  assert.equal(w.room.race.state, 'open');
});

test('two timers close together: the alarm for the go step runs it and not the start 3 s later; the next alarm runs the start', async () => {
  const { store, sockets } = await setup();
  const w = new World(ctxOf(store, sockets), env()); await w.ready;
  await w.fetch(new Request('https://w/presence'));
  w.room.race.startsAt = Date.now() + RACE_GO_LEAD_MS - 10; // the go step 10 ms overdue, the start in about 3 s
  w.alarmAt = null; await w.armAlarm();
  await w.alarm();
  assert.equal(w.room.race.state, 'countdown');
  assert.equal(w.alarmAt, w.room.race.startsAt, 're-armed for the start');
  w.room.race.startsAt = Date.now() - 5; w.alarmAt = w.room.race.startsAt; // time passes to the start
  await w.alarm();
  assert.equal(w.room.race.state, 'running');
  void RACE_JOIN_MS;
});
