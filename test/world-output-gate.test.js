// The output gate (13 Nov 2026): on Cloudflare a Durable Object holds every outgoing message until its pending storage writes are
// confirmed, unless a write passes allowUnconfirmed. The main room froze for 4 to 6 s twice at its alarm. These tests model the gate
// in a fake context: a write without allowUnconfirmed holds every socket send until it confirms; one with it holds nothing. The
// model is only as true as the documentation it follows (output-gate-report.md); the proof is a production run.
import test from 'node:test'; import assert from 'node:assert/strict';
import { World } from '../src/world-worker.js';
import { memKV } from './kv-mem.js';

/** A context whose storage records every write with its options, and an output gate: sends wait while a confirmed write is
 * pending. `confirm: false` makes writes never confirm. */
function gateCtx(sockets = [], { confirm = true } = {}) {
  const store = new Map(), writes = [];
  let pending = 0; const held = [];
  const write = (op, k, v, o) => {
    writes.push({ op, k, v, o: o ?? null });
    if (o?.allowUnconfirmed) return Promise.resolve();
    pending++;
    if (!confirm) return new Promise(() => {}); // never confirms: the gate stays shut
    return Promise.resolve().then(() => { if (--pending === 0) held.splice(0).forEach((f) => f()); });
  };
  const ctx = {
    writes, held, get pending() { return pending; }, alarms: [], aborted: null, abort: (r) => { ctx.aborted = r; },
    storage: {
      get: async (k) => store.get(k),
      put: (k, v, o) => { store.set(k, v); return write('put', k, v, o); },
      delete: (k, o) => { store.delete(k); return write('delete', k, null, o); },
      setAlarm: (t, o) => { ctx.alarms.push(t); return write('setAlarm', 'alarm', t, o); },
      getAlarm: async () => ctx.alarms.at(-1) ?? null,
    },
    getWebSockets: () => sockets, acceptWebSocket: () => {}, blockConcurrencyWhile: (f) => f(),
  };
  return ctx;
}
/** A socket whose sends pass the context's gate. */
function gateWs(ctx, att) {
  let a = att; const sent = [];
  const ws = { closed: null, serializeAttachment: (v) => { a = v; }, deserializeAttachment: () => a, close: (c, r) => { ws.closed = [c, r]; }, sent,
    send: (m) => { const f = () => sent.push(JSON.parse(m)); if (ctx.pending) ctx.held.push(f); else f(); } };
  return ws;
}
const U = { allowUnconfirmed: true };
const world = async (ctx) => { const w = new World(ctx, { KV: memKV(), RACE_ADMIN_TOKEN: 'x' }); await w.ready; return w; };
async function joined(w, ctx, id, name) {
  const ws = gateWs(ctx, { id, ipKey: 'k' + id, since: Date.now() });
  w.room.open(id, { ipKey: 'k' + id }, Date.now()); w.sockets.set(id, ws);
  await w.webSocketMessage(ws, JSON.stringify({ t: 'hi', v: 1, name, raceTracks: true }));
  return ws;
}

test('every bookkeeping write passes allowUnconfirmed: the alarm, and the race state from a race change, the alarm and the kill switch', async () => {
  const ctx = gateCtx(); const w = await world(ctx);
  const a = await joined(w, ctx, 'a', 'A'); await joined(w, ctx, 'b', 'B');
  await w.armAlarm();
  await w.webSocketMessage(a, JSON.stringify({ t: 'race.open', track: 'realfi-v1' }));
  w.pauseAll();
  assert.ok(ctx.writes.length >= 3, JSON.stringify(ctx.writes));
  for (const x of ctx.writes) assert.deepEqual(x.o, U, `${x.op} ${x.k}`);
  assert.ok(ctx.writes.some((x) => x.op === 'setAlarm')); assert.ok(ctx.writes.some((x) => x.op === 'put' && x.k === 'race' && x.v));
  assert.ok(ctx.writes.some((x) => x.op === 'put' && x.k === 'race' && x.v === null), 'the kill switch clears it');
});

test('a kick\'s block list stays confirmed: the kicked socket is not told before the block is stored (rare, admin only)', async () => {
  const ctx = gateCtx(); const w = await world(ctx);
  await joined(w, ctx, 'a', 'A');
  await w.fetch(new Request('https://w/kick', { method: 'POST', body: JSON.stringify({ name: 'A', minutes: 5 }) }));
  const blocks = ctx.writes.find((x) => x.k === 'blocks');
  assert.equal(blocks.o, null);
});

test('no needless writes: no setAlarm when the alarm already set is at or before the one wanted; no race put when it has not changed', async () => {
  const ctx = gateCtx(); const w = await world(ctx);
  assert.equal(ctx.writes.length, 0, 'nobody here, no race: nothing written on start');
  await joined(w, ctx, 'a', 'A');
  await w.armAlarm(); const n = ctx.writes.length;
  assert.equal(ctx.writes.filter((x) => x.op === 'setAlarm').length, 1);
  await w.armAlarm(); await w.armAlarm();
  assert.equal(ctx.writes.length, n, 'already set, no sooner one wanted: no write');
  w.alarmAt = Date.now() - 5; await w.armAlarm(); // set and overdue (about to fire): leave it
  assert.equal(ctx.writes.length, n);
  await w.raceChanged(); await w.raceChanged();
  assert.equal(ctx.writes.filter((x) => x.op === 'put').length, 0, 'no race, none stored: nothing to write');
});

test('the alarm path writes nothing but the next alarm when nothing changed, and nothing at all when nobody is here', async () => {
  const zombie = { id: 'z', name: 'Zombie', colour: '#fff', ipKey: 'k', since: Date.now() - 120_000 };
  const ctx = gateCtx(); const zs = gateWs(ctx, zombie);
  const live = gateWs(ctx, { id: 'l', name: 'Live', colour: '#fff', ipKey: 'k2', since: Date.now() - 120_000, heardAt: Date.now() - 5_000 });
  ctx.getWebSockets = () => [zs, live];
  const w = await world(ctx); ctx.writes.length = 0;
  await w.alarm(); // reaps the zombie; no race either side
  assert.deepEqual(zs.closed, [1001, 'idle']);
  assert.deepEqual(ctx.writes.map((x) => x.op), ['setAlarm'], 'the next reaper alarm only; no race put for an unchanged race');
  const ctx2 = gateCtx(); const w2 = await world(ctx2);
  await w2.alarm();
  assert.equal(ctx2.writes.length, 0, 'nobody and no race: no write');
});

test('a storage write that never confirms holds no pong and no snapshot (the gate model)', async () => {
  const ctx = gateCtx([], { confirm: false }); const w = await world(ctx);
  const a = await joined(w, ctx, 'a', 'A'); const b = await joined(w, ctx, 'b', 'B');
  const tick = () => new Promise((r) => setTimeout(r, 5));
  // not awaited: a confirmed write that never lands would hang its caller as well as the gate
  w.armAlarm(); await tick();
  w.webSocketMessage(a, JSON.stringify({ t: 'race.open', track: 'realfi-v1' })); await tick(); // a race put
  a.sent.length = 0; b.sent.length = 0;
  w.webSocketMessage(a, JSON.stringify({ t: 'ping', echo: 1 })); await tick();
  assert.ok(a.sent.some((m) => m.t === 'pong'), 'the pong went out');
  w.webSocketMessage(b, JSON.stringify({ t: 'p', x: 1, z: 2, h: 0, s: 3 })); await tick();
  w.deliver(w.room.flush(Date.now() + 1000).out);
  assert.ok(a.sent.some((m) => m.t === 's'), 'the snapshot went out');
  clearTimeout(w.flushTimer); w.flushTimer = null;
});
