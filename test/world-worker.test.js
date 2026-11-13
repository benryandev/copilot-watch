import test from 'node:test'; import assert from 'node:assert/strict';
import handler from '../src/world-worker.js';
import { RACE_ORIGINS, RACE_ADMIN_HEADER } from '../src/race.js';
import { memKV } from './kv-mem.js';

const O = RACE_ORIGINS[0];
// A stand-in room object: echoes the path it was asked for, so the tests see what the worker forwards.
const stubWorld = () => ({ idFromName: n => 'id:' + n, get: id => ({ fetch: async req => new Response(JSON.stringify({ forwarded: new URL(req.url).pathname, id }), { headers: { 'content-type': 'application/json' } }) }) });
const env = (o = {}) => ({ KV: memKV(), WORLD: stubWorld(), RACE_ADMIN_TOKEN: 'admin-1', ...o });
const req = (path, { origin = O, headers = {}, method = 'GET', body } = {}) => new Request(`https://w${path}`, { method, headers: { ...(origin ? { origin } : {}), ...headers }, body });
const ws = (path, o = {}) => req(path, { ...o, headers: { upgrade: 'websocket', ...(o.headers || {}) } });

test('ws upgrade: wrong origin 403, kill switch 503, otherwise forwarded to the one room', async () => {
  const e = env();
  assert.equal((await handler.fetch(ws('/ws', { origin: 'https://evil.example' }), e)).status, 403);
  assert.equal((await handler.fetch(ws('/ws', { origin: null }), e)).status, 403);
  assert.equal((await handler.fetch(req('/ws'), e)).status, 426); // not an upgrade
  await e.KV.put('world:off', '1');
  const off = await handler.fetch(ws('/ws'), e);
  assert.equal(off.status, 503); assert.equal((await off.json()).error, 'off');
  await e.KV.delete('world:off');
  const r = await handler.fetch(ws('/ws', { origin: RACE_ORIGINS.at(-1) }), e);
  assert.deepEqual(await r.json(), { forwarded: '/ws', id: 'id:main' });
  const sd = await handler.fetch(ws('/ws', { origin: 'https://strikedrive.xyz' }), e);
  assert.deepEqual(await sd.json(), { forwarded: '/ws', id: 'id:main' });
});

test('presence is public with CORS for race origins; who and kick need the admin header', async () => {
  const e = env();
  assert.equal((await handler.fetch(req('/restart', { method: 'POST' }), e)).status, 403);
  assert.equal((await (await handler.fetch(req('/restart', { method: 'POST', headers: { [RACE_ADMIN_HEADER]: 'admin-1' } }), e)).json()).forwarded, '/restart');
  const p = await handler.fetch(req('/presence'), e);
  assert.equal(p.status, 200); assert.equal(p.headers.get('access-control-allow-origin'), O);
  assert.equal((await p.json()).forwarded, '/presence');
  const px = await handler.fetch(req('/presence', { origin: 'https://evil.example' }), e);
  assert.equal(px.status, 200); assert.equal(px.headers.get('access-control-allow-origin'), null);
  assert.equal((await handler.fetch(req('/who'), e)).status, 403);
  assert.equal((await handler.fetch(req('/who', { headers: { [RACE_ADMIN_HEADER]: 'wrong' } }), e)).status, 403);
  assert.equal((await (await handler.fetch(req('/who', { headers: { [RACE_ADMIN_HEADER]: 'admin-1' } }), e)).json()).forwarded, '/who');
  assert.equal((await handler.fetch(req('/kick', { method: 'POST', body: '{}' }), e)).status, 403);
  assert.equal((await (await handler.fetch(req('/kick', { method: 'POST', body: '{"name":"x"}', headers: { [RACE_ADMIN_HEADER]: 'admin-1' } }), e)).json()).forwarded, '/kick');
  assert.equal((await handler.fetch(req('/who', { headers: { [RACE_ADMIN_HEADER]: 'admin-1' } }), env({ RACE_ADMIN_TOKEN: undefined }))).status, 403);
});

test('health ok; unknown 404', async () => {
  const e = env();
  assert.equal(await (await handler.fetch(req('/health'), e)).text(), 'ok');
  assert.equal((await handler.fetch(req('/nope'), e)).status, 404);
  assert.equal((await handler.fetch(req('/presence', { method: 'OPTIONS' }), e)).status, 204);
});

import { World } from '../src/world-worker.js';
// A fake Durable Object context and socket: enough to drive the message path without WebSocketPair
const fakeCtx = (sockets = []) => { const store = new Map(); const ctx = { alarms: [], aborted: null, abort: r => { ctx.aborted = r; }, storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), setAlarm: async t => ctx.alarms.push(t), getAlarm: async () => ctx.alarms.at(-1) ?? null }, getWebSockets: () => sockets, acceptWebSocket: () => {}, blockConcurrencyWhile: f => f() }; return ctx; };
const fakeWs = (att) => { let a = att; const sent = []; const ws = { closed: null, serializeAttachment: v => { a = v; }, deserializeAttachment: () => a, send: m => sent.push(JSON.parse(m)), close: (c, r) => { ws.closed = [c, r]; }, sent }; return ws; };

test('World re-serialises the socket attachment when a player renames, so a wake-up restores the new name', async () => {
  const w = new World(fakeCtx(), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const ws = fakeWs({ id: 'a', ipKey: 'k', since: 0 });
  w.room.open('a', { ipKey: 'k' }, 0); w.sockets.set('a', ws);
  await w.webSocketMessage(ws, JSON.stringify({ t: 'hi', v: 1, name: 'Aveli' }));
  assert.equal(ws.deserializeAttachment().name, 'Aveli');
  await w.webSocketMessage(ws, JSON.stringify({ t: 'name', name: 'Nova' }));
  assert.equal(ws.deserializeAttachment().name, 'Nova');
  const w2 = new World(fakeCtx([ws]), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w2.ready;
  assert.deepEqual(w2.room.who().map(p => p.name), ['Nova']);
});

test('World arms a reaper alarm when sockets exist, and alarm() closes the silent ones', async () => {
  const ws = fakeWs({ id: 'z', name: 'Zombie', colour: '#fff', ipKey: 'k', since: Date.now() - 120_000 }); // joined two minutes ago, never heard
  const live = fakeWs({ id: 'l', name: 'Live', colour: '#fff', ipKey: 'k2', since: Date.now() - 120_000, heardAt: Date.now() - 5_000 });
  const ctx = fakeCtx([ws, live]);
  const w = new World(ctx, { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  assert.equal(ctx.alarms.length, 1, 'an alarm is set on restore when sockets exist');
  assert.equal(w.room.online(), 2);
  await w.alarm();
  assert.equal(live.closed, null);
  w.sockets.delete('l'); w.room.close('l');
  assert.deepEqual(ws.closed, [1001, 'idle']);
  assert.equal(w.room.online(), 0);
  assert.equal(w.sockets.size, 0);
  assert.equal(ctx.alarms.length, 2, 'the alarm was re-armed while Live was still connected');
});

test('World refreshes the attachment\'s heardAt at most every 30 s of messages', async () => {
  const w = new World(fakeCtx(), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const ws = fakeWs({ id: 'a', ipKey: 'k', since: 0 });
  w.room.open('a', { ipKey: 'k' }, 0); w.sockets.set('a', ws);
  await w.webSocketMessage(ws, JSON.stringify({ t: 'hi', v: 1, name: 'Aveli' }));
  const first = ws.deserializeAttachment().heardAt;
  assert.ok(Date.now() - first < 1000);
  await w.webSocketMessage(ws, JSON.stringify({ t: 'p', x: 1, z: 1, h: 0, s: 0 }));
  assert.equal(ws.deserializeAttachment().heardAt, first, 'not rewritten on every frame');
  w.room.players.get('a').lastMsg = first + 31_000; ws.serializeAttachment({ ...ws.deserializeAttachment(), heardAt: first - 31_000 });
  await w.webSocketMessage(ws, JSON.stringify({ t: 'p', x: 1, z: 1, h: 0, s: 0 }));
  assert.ok(ws.deserializeAttachment().heardAt >= first, 'rewritten once the stored time is over 30 s old');
});

test('World /restart aborts the object so the next request runs the newly deployed code', async () => {
  const ctx = fakeCtx();
  const w = new World(ctx, { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const r = await w.fetch(new Request('https://w/restart', { method: 'POST' }));
  assert.equal(r.status, 200);
  assert.equal(ctx.aborted, null, 'the reply goes out first');
  await new Promise(res => setTimeout(res, 120));
  assert.equal(ctx.aborted, 'restart');
});

test('announce needs the admin header, POST only, and is forwarded to the room', async () => {
  const e = env();
  assert.equal((await handler.fetch(req('/announce', { method: 'POST', body: '{}' }), e)).status, 403);
  assert.equal((await handler.fetch(req('/announce', { method: 'GET', headers: { [RACE_ADMIN_HEADER]: 'admin-1' } }), e)).status, 404);
  assert.equal((await (await handler.fetch(req('/announce', { method: 'POST', body: '{"t":"record"}', headers: { [RACE_ADMIN_HEADER]: 'admin-1' } }), e)).json()).forwarded, '/announce');
});

test('nextAlarm: the earlier of the reaper and the race, either alone, none when neither', async () => {
  const { nextAlarm } = await import('../src/world-worker.js');
  assert.equal(nextAlarm(1000, 500), 500); assert.equal(nextAlarm(1000, 5000), 1000);
  assert.equal(nextAlarm(null, 700), 700); assert.equal(nextAlarm(900, null), 900); assert.equal(nextAlarm(null, null), null);
});

test('World /presence reports online, zones and version; a wake-up keeps each socket\'s zone', async () => {
  const { WORLD_VERSION } = await import('../src/world.js');
  const w = new World(fakeCtx(), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const a = fakeWs({ id: 'a', ipKey: 'k', since: 0 }), b = fakeWs({ id: 'b', ipKey: 'k2', since: 0 });
  w.room.open('a', { ipKey: 'k' }, 0); w.sockets.set('a', a);
  w.room.open('b', { ipKey: 'k2' }, 0); w.sockets.set('b', b);
  await w.webSocketMessage(a, JSON.stringify({ t: 'hi', v: 1, name: 'Aveli' }));
  await w.webSocketMessage(b, JSON.stringify({ t: 'hi', v: 1, name: 'Nova', zone: 'realfi-v1' }));
  assert.deepEqual(await (await w.fetch(new Request('https://w/presence'))).json(), { online: 2, zones: { hub: 1, 'realfi-v1': 1 }, version: WORLD_VERSION });
  assert.equal(b.deserializeAttachment().zone, 'realfi-v1');
  const w2 = new World(fakeCtx([a, b]), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w2.ready;
  assert.deepEqual(w2.room.who().map(p => [p.name, p.zone]), [['Aveli', 'hub'], ['Nova', 'realfi-v1']]);
  assert.deepEqual((await (await w2.fetch(new Request('https://w/presence'))).json()).zones, { hub: 1, 'realfi-v1': 1 });
});

test('World closes the older socket with 4001 dup when the same device joins again', async () => {
  const w = new World(fakeCtx(), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const D = '0123456789abcdef0123456789abcdef';
  const a = fakeWs({ id: 'a', ipKey: 'k', since: 0 }), b = fakeWs({ id: 'b', ipKey: 'k', since: 0 });
  w.room.open('a', { ipKey: 'k' }, 0); w.sockets.set('a', a);
  w.room.open('b', { ipKey: 'k' }, 0); w.sockets.set('b', b);
  await w.webSocketMessage(a, JSON.stringify({ t: 'hi', v: 1, name: 'Aveli', device: D }));
  assert.equal(a.deserializeAttachment().device, D, 'the attachment carries the device');
  await w.webSocketMessage(b, JSON.stringify({ t: 'hi', v: 1, name: 'Aveli', device: D }));
  assert.deepEqual(a.closed, [4001, 'dup']); assert.equal(b.closed, null);
  assert.deepEqual(a.sent.at(-1), { t: 'err', error: 'dup', why: 'This device is driving in another tab' });
  assert.equal(w.sockets.has('a'), false);
  assert.equal((await (await w.fetch(new Request('https://w/presence'))).json()).online, 1);
});

test('the load room: /ws?room=load with the load key reaches its own object; a wrong or missing key is 403, never the main room', async () => {
  const { loadKey } = await import('../src/world-worker.js');
  const { previewKey } = await import('../src/comp.js');
  const e = env(); await e.KV.put('world:load:on', '1'); // the gate open (a run)
  const K = await loadKey(e);
  assert.match(K, /^[0-9a-f]{16}$/);
  assert.notEqual(K, await previewKey(e), 'not the competition preview key, though both come from the one admin token');
  const { hashHex } = await import('../src/race.js');
  assert.equal(K, (await hashHex('world:load:admin-1')).slice(0, 16), 'SHA-256 of a fixed prefix and the admin token, 16 hex');
  assert.equal(await loadKey({}), null, 'no admin token, no key');
  assert.deepEqual(await (await handler.fetch(ws('/ws?room=load&key=' + K), e)).json(), { forwarded: '/ws', id: 'id:load' });
  for (const q of ['?room=load', '?room=load&key=', '?room=load&key=0123456789abcdef', '?room=load&key=' + K.toUpperCase(), '?room=load&key=' + K + '0']) {
    const r = await handler.fetch(ws('/ws' + q), e);
    assert.equal(r.status, 403, q); assert.equal((await r.json()).error, 'forbidden', q);
  }
  assert.equal((await handler.fetch(ws('/ws?room=load&key=' + K), env({ RACE_ADMIN_TOKEN: undefined }))).status, 403);
  // anything else is the main room, exactly as before: no room, another room, a key without room=load
  for (const q of ['', '?room=main', '?room=Load', '?key=' + K, '?room=loadx&key=' + K]) assert.deepEqual(await (await handler.fetch(ws('/ws' + q), e)).json(), { forwarded: '/ws', id: 'id:main' }, q);
  // the kill switch closes both
  await e.KV.put('world:off', '1');
  assert.equal((await handler.fetch(ws('/ws?room=load&key=' + K), e)).status, 503);
});

test('the load room: GET /load-key is admin only; its figures need the key or the admin; announce and the plain routes stay on main', async () => {
  const { loadKey } = await import('../src/world-worker.js');
  const e = env(), K = await loadKey(e), A = { [RACE_ADMIN_HEADER]: 'admin-1' }; await e.KV.put('world:load:on', '1');
  assert.equal((await handler.fetch(req('/load-key'), e)).status, 403);
  assert.equal((await handler.fetch(req('/load-key', { headers: { [RACE_ADMIN_HEADER]: 'nope' } }), e)).status, 403);
  const lk = await handler.fetch(req('/load-key', { headers: A }), e);
  assert.equal(lk.status, 200); assert.equal((await lk.json()).key, K); assert.equal(lk.headers.get('cache-control'), 'no-store');
  assert.equal((await handler.fetch(req('/load-key', { method: 'POST', headers: A }), e)).status, 404);
  // presence: the main room's for everyone; the load room's only with its key (or the admin header)
  assert.equal((await (await handler.fetch(req('/presence'), e)).json()).id, 'id:main');
  assert.equal((await handler.fetch(req('/presence?room=load'), e)).status, 403);
  assert.equal((await handler.fetch(req('/presence?room=load&key=0123456789abcdef'), e)).status, 403);
  assert.equal((await (await handler.fetch(req('/presence?room=load&key=' + K), e)).json()).id, 'id:load');
  assert.equal((await (await handler.fetch(req('/presence?room=load', { headers: A }), e)).json()).id, 'id:load');
  // who, kick and restart: the admin header as always; room=load picks the load room, anything else is main
  assert.equal((await handler.fetch(req('/restart?room=load', { method: 'POST' }), e)).status, 403);
  assert.equal((await handler.fetch(req('/restart?room=load&key=' + K, { method: 'POST' }), e)).status, 403, 'the key alone does not restart');
  assert.equal((await (await handler.fetch(req('/restart?room=load', { method: 'POST', headers: A }), e)).json()).id, 'id:load');
  assert.equal((await (await handler.fetch(req('/restart', { method: 'POST', headers: A }), e)).json()).id, 'id:main');
  assert.equal((await (await handler.fetch(req('/who?room=load', { headers: A }), e)).json()).id, 'id:load');
  assert.equal((await (await handler.fetch(req('/kick?room=load', { method: 'POST', body: '{}', headers: A }), e)).json()).id, 'id:load');
  // a record announcement from the board worker goes to the main room only, whatever it names
  assert.equal((await (await handler.fetch(req('/announce?room=load', { method: 'POST', body: '{"t":"record"}', headers: A }), e)).json()).id, 'id:main');
});

test('the load room is closed by default: without world:load:on every load route is 403; /load-open opens it for 30 min, /load-close shuts it and drops its sockets', async () => {
  const { loadKey } = await import('../src/world-worker.js');
  const calls = [];
  const world = { idFromName: n => 'id:' + n, get: id => ({ fetch: async r => { calls.push([id, new URL(r.url).pathname]); return new Response(JSON.stringify({ forwarded: new URL(r.url).pathname, id, online: 3 }), { headers: { 'content-type': 'application/json' } }); } }) };
  const e = env({ WORLD: world }), K = await loadKey(e), A = { [RACE_ADMIN_HEADER]: 'admin-1' };
  const closed = async (r, what) => { assert.equal(r.status, 403, what); assert.equal((await r.json()).error, 'closed', what); };
  await closed(await handler.fetch(ws('/ws?room=load&key=' + K), e), 'ws');
  await closed(await handler.fetch(req('/presence?room=load&key=' + K), e), 'presence');
  await closed(await handler.fetch(req('/presence?room=load', { headers: A }), e), 'presence admin');
  await closed(await handler.fetch(req('/who?room=load', { headers: A }), e), 'who');
  await closed(await handler.fetch(req('/restart?room=load', { method: 'POST', headers: A }), e), 'restart');
  await closed(await handler.fetch(req('/kick?room=load', { method: 'POST', body: '{}', headers: A }), e), 'kick');
  assert.equal((await handler.fetch(ws('/ws?room=load&key=0123456789abcdef'), e)).status, 403, 'a wrong key is still just forbidden');
  assert.equal((await (await handler.fetch(ws('/ws?room=load&key=0123456789abcdef'), e)).json()).error, 'forbidden', 'only a key holder learns the room is closed');
  assert.deepEqual(calls, [], 'no load room object was reached');
  // the main room does not care about the gate
  assert.equal((await (await handler.fetch(ws('/ws'), e)).json()).id, 'id:main');
  // open: admin only, POST only, a 30 minute key
  assert.equal((await handler.fetch(req('/load-open', { method: 'POST' }), e)).status, 403);
  assert.equal((await handler.fetch(req('/load-open', { headers: A }), e)).status, 404);
  e.KV.now = 1_000_000;
  const o = await handler.fetch(req('/load-open', { method: 'POST', headers: A }), e);
  assert.equal(o.status, 200); assert.equal((await o.json()).minutes, 30);
  assert.equal(e.KV.m.get('world:load:on').exp, 1_000_000 + 30 * 60_000);
  assert.deepEqual(await (await handler.fetch(ws('/ws?room=load&key=' + K), e)).json(), { forwarded: '/ws', id: 'id:load', online: 3 });
  // it lapses on its own
  e.KV.now += 30 * 60_000;
  await closed(await handler.fetch(ws('/ws?room=load&key=' + K), e), 'after 30 min');
  await handler.fetch(req('/load-open', { method: 'POST', headers: A }), e);
  // close: admin only; deletes the key and drops the load room's sockets (its /restart), never main's
  assert.equal((await handler.fetch(req('/load-close', { method: 'POST' }), e)).status, 403);
  calls.length = 0;
  const c = await handler.fetch(req('/load-close', { method: 'POST', headers: A }), e);
  assert.equal(c.status, 200); assert.deepEqual(await c.json(), { ok: true, dropped: 3 });
  assert.equal(await e.KV.get('world:load:on'), null);
  assert.deepEqual(calls, [['id:load', '/restart']]);
  await closed(await handler.fetch(ws('/ws?room=load&key=' + K), e), 'after close');
});

test('the load room object closes its own sockets once the gate is shut (read at most every 10 s); the main room never reads it', async () => {
  const { LOAD_ON_KEY, LOAD_ON_TTL_MS } = await import('../src/world.js');
  assert.equal(LOAD_ON_KEY, 'world:load:on'); assert.equal(LOAD_ON_TTL_MS, 10_000);
  const ns = { idFromName: n => ({ name: n, equals: o => o?.name === n }) };
  const idCtx = name => Object.assign(fakeCtx(), { id: ns.idFromName(name) });
  for (const [name, closes] of [['load', true], ['main', false]]) {
    const kv = memKV();
    const w = new World(idCtx(name), { KV: kv, RACE_ADMIN_TOKEN: 'x', WORLD: ns }); await w.ready;
    const a = fakeWs({ id: 'a', ipKey: 'k', since: 0 });
    w.room.open('a', { ipKey: 'k' }, 0); w.sockets.set('a', a);
    await w.webSocketMessage(a, JSON.stringify({ t: 'hi', v: 1, name: 'A' }));
    assert.deepEqual(a.closed, closes ? [1001, 'closed'] : null, name);
    assert.equal(kv.log.some(([, k]) => k === 'world:load:on'), closes, `${name} reads the gate`);
  }
});

test('the load room object: x-load-ip names the socket\'s address there and nowhere else; it holds LOAD_ROOM_MAX', async () => {
  const { clientAddr, isLoadRoom } = await import('../src/world-worker.js');
  const { WORLD_MAX, LOAD_ROOM_MAX, LOAD_IP_HEADER } = await import('../src/world.js');
  assert.equal(LOAD_ROOM_MAX, 300);
  const r = (h = {}) => new Request('https://w/ws', { headers: { 'cf-connecting-ip': '1.2.3.4', ...h } });
  assert.equal(clientAddr(r({ [LOAD_IP_HEADER]: '10.0.0.7' }), true), 'load:10.0.0.7');
  assert.equal(clientAddr(r({ [LOAD_IP_HEADER]: '10.0.0.7', [RACE_ADMIN_HEADER]: 'admin-1' }), false), '1.2.3.4', 'the main room ignores it, admin or not');
  assert.equal(clientAddr(r(), true), '1.2.3.4', 'a browser in the load room: its real address, and the per-address cap');
  assert.equal(clientAddr(new Request('https://w/ws'), false), '');
  // which object this is comes from its id, so it cannot be claimed by a header or a query
  const ns = { idFromName: n => ({ name: n, equals: o => o?.name === n }) };
  const idCtx = name => Object.assign(fakeCtx(), { id: ns.idFromName(name) });
  assert.equal(isLoadRoom(idCtx('load'), { WORLD: ns }), true);
  assert.equal(isLoadRoom(idCtx('main'), { WORLD: ns }), false);
  assert.equal(isLoadRoom(fakeCtx(), { WORLD: ns }), false);
  assert.equal(isLoadRoom(idCtx('load'), {}), false);
  const load = new World(idCtx('load'), { KV: memKV(), RACE_ADMIN_TOKEN: 'x', WORLD: ns }); await load.ready;
  assert.equal(load.load, true); assert.equal(load.room.max, LOAD_ROOM_MAX);
  const main = new World(idCtx('main'), { KV: memKV(), RACE_ADMIN_TOKEN: 'x', WORLD: ns }); await main.ready;
  assert.equal(main.load, false); assert.equal(main.room.max, WORLD_MAX);
  // workerd refuses a main module exporting anything but functions and classes (a string export broke wrangler dev)
  for (const [k, v] of Object.entries(await import('../src/world-worker.js'))) assert.ok(typeof v === 'function' || (k === 'default' && typeof v === 'object'), k);
});

test('the local-only load-test switch is gone: WORLD_LOADTEST and WORLD_LOADTEST_MAX do nothing', async () => {
  const mod = await import('../src/world-worker.js');
  assert.equal(mod.loadTestOn, undefined); assert.equal(mod.roomMax, undefined);
  const { readFileSync } = await import('node:fs');
  for (const f of ['../src/world-worker.js', '../src/world.js', '../package.json']) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /WORLD_LOADTEST/, f);
});

test('deliver serialises each distinct message once, however many sockets it goes to (a flush at 250 was 250 stringifies of one snapshot)', async () => {
  const w = new World(fakeCtx(), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const socks = ['a', 'b', 'c'].map(id => { const s = fakeWs({ id }); w.sockets.set(id, s); return s; });
  let calls = 0;
  const snap = { t: 's', now: 1, p: [['a', 1, 2, 0, 3, 0]], toJSON() { calls++; return { t: this.t, now: this.now, p: this.p }; } };
  const other = { t: 'n', online: 3 };
  w.deliver([['a', snap], ['b', snap], ['c', snap], ['a', other], ['gone', snap]]);
  assert.equal(calls, 1, 'one stringify for the one snapshot');
  for (const s of socks) assert.deepEqual(s.sent[0], { t: 's', now: 1, p: [['a', 1, 2, 0, 3, 0]] });
  assert.deepEqual(socks[0].sent[1], other);
});

test('World /ws: the main room keys five sockets from one address by that address whatever x-load-ip says (the fifth is refused ip); the load room keys them by x-load-ip', async () => {
  const { LOAD_IP_HEADER } = await import('../src/world.js');
  const ns = { idFromName: n => ({ name: n, equals: o => o?.name === n }) };
  const RealResponse = globalThis.Response;
  // Node has no WebSocketPair and refuses status 101: stand-ins for the length of this test
  globalThis.WebSocketPair = class { constructor() { this[0] = {}; this[1] = { serializeAttachment() {}, deserializeAttachment() {} }; } };
  globalThis.Response = class extends RealResponse { constructor(b, init = {}) { super(b, init.status === 101 ? { ...init, status: 200 } : init); if (init.status === 101) Object.defineProperty(this, 'status', { value: 101 }); } };
  try {
    for (const [name, want] of [['main', [101, 101, 101, 101, 403]], ['load', [101, 101, 101, 101, 101]]]) {
      const w = new World(Object.assign(fakeCtx(), { id: ns.idFromName(name) }), { KV: memKV(), RACE_ADMIN_TOKEN: 'admin-1', WORLD: ns });
      await w.ready;
      const got = [];
      for (let i = 0; i < 5; i++) {
        const r = await w.fetch(new RealRequest('https://w/ws', { headers: { 'cf-connecting-ip': '1.2.3.4', [LOAD_IP_HEADER]: '10.0.0.' + i, [RACE_ADMIN_HEADER]: 'admin-1' } }));
        got.push(r.status);
        if (r.status === 403) assert.equal((await r.json()).error, 'ip');
      }
      assert.deepEqual(got, want, name);
    }
  } finally { globalThis.Response = RealResponse; delete globalThis.WebSocketPair; }
});
const RealRequest = globalThis.Request;

test('Room honours its max (the load room passes LOAD_ROOM_MAX)', async () => {
  const { Room, WORLD_MAX } = await import('../src/world.js');
  assert.equal(new Room().max, WORLD_MAX);
  const small = new Room({ max: 3 });
  for (let i = 0; i < 3; i++) assert.equal(small.open('p' + i, { ipKey: 'ip' + i }, 0).ok, true);
  assert.deepEqual(small.open('late', { ipKey: 'ipx' }, 0), { ok: false, error: 'full' });
});

// ── After the Cloudflare run (13 Nov 2026): the owner was closed out of an open load room ──
test('the load room gate: two messages on a freshly built object while the first KV read is still pending close nobody', async () => {
  const ns = { idFromName: n => ({ name: n, equals: o => o?.name === n }) };
  let release; const pending = new Promise(r => { release = r; });
  const kv = memKV(); await kv.put('world:load:on', '1');
  const slowKV = { ...kv, get: async k => (k === 'world:load:on' ? (await pending, kv.get(k)) : kv.get(k)) };
  const w = new World(Object.assign(fakeCtx(), { id: ns.idFromName('load') }), { KV: slowKV, RACE_ADMIN_TOKEN: 'x', WORLD: ns });
  await w.ready;
  const a = fakeWs({ id: 'a', ipKey: 'k', since: 0 });
  w.room.open('a', { ipKey: 'k' }, 0); w.sockets.set('a', a);
  const m1 = w.webSocketMessage(a, JSON.stringify({ t: 'hi', v: 1, name: 'Owner' }));
  const m2 = w.webSocketMessage(a, JSON.stringify({ t: 'ping', echo: 1 }));
  await new Promise(r => setTimeout(r, 5));
  assert.equal(a.closed, null, 'nobody is closed while the first read is in flight');
  release(); await Promise.all([m1, m2]);
  assert.equal(a.closed, null, 'the read said open');
  assert.equal(w.room.online(), 1);
});

test('kvFlag: only the caller that starts a read waits on it (never past the timeout); others get the cached answer at once; a hung read is abandoned and its late answer ignored', async () => {
  const { kvFlag } = await import('../src/world.js');
  const tick = ms => new Promise(r => setTimeout(r, ms));
  let reads = 0, mode = 'ok', value = '1';
  const hung = [];
  const read = async () => { reads++; if (mode === 'throw') throw new Error('kv down'); if (mode === 'hang') return new Promise(r => hung.push(() => r(value))); return value; };
  const gate = kvFlag(read, { ttl: 10_000, timeoutMs: 50, initial: true });
  assert.deepEqual(await Promise.all([gate(0), gate(1)]), [true, true]); assert.equal(reads, 1);
  mode = 'throw';
  assert.equal(await gate(10_000), true, 'a failed read keeps the last answer'); assert.equal(reads, 2);
  // a read that never settles: its starter waits the timeout and no longer; a caller meanwhile returns at once
  mode = 'hang';
  let t0 = Date.now();
  const starter = gate(20_000);
  const t1 = Date.now(); assert.equal(await gate(20_001), true); assert.ok(Date.now() - t1 < 20, 'a second caller does not wait');
  assert.equal(await starter, true); assert.ok(Date.now() - t0 < 200, 'the starter waits the timeout at most');
  assert.equal(reads, 3);
  assert.equal(await gate(25_000), true); assert.equal(reads, 3, 'inside the ttl: the cached answer, no new read');
  // past the ttl a fresh read starts (the hung one was abandoned), and its answer counts
  mode = 'ok'; value = null;
  assert.equal(await gate(30_000), false, 'a later read that answers is seen'); assert.equal(reads, 4);
  // the abandoned read answering late is ignored
  value = '1'; hung.forEach(f => f()); await tick(5);
  assert.equal(await gate(30_001), false, 'the late answer of an abandoned read changes nothing');
});

test('the kill switch on a fresh object: the first caller waits for the first read; a caller meanwhile is not paused; a read that never settles is retried after 30 s and the switch is still seen', async () => {
  const { offChecker } = await import('../src/world.js');
  let value = '1', hang = true, reads = 0, release = null;
  const paused = offChecker(async () => { reads++; if (hang) return new Promise(r => { release = () => r(value); }); return value; }, 30_000, 50);
  const first = paused(0);
  assert.equal(await paused(1), false, 'before any completed read: not paused, as before today');
  release(); assert.equal(await first, true, 'the first caller gets the read it started');
  hang = true;
  assert.equal(await paused(30_000), true, 'a read that never settles: the last answer, after the timeout');
  hang = false; value = null;
  assert.equal(await paused(60_000), false, 'retried after the ttl, and seen'); assert.equal(reads, 3);
});

test('the kill switch is read as before: absent is not paused, present is paused, once per 30 s; a failed read keeps the last answer instead of throwing', async () => {
  const { offChecker } = await import('../src/world.js');
  let value = null, fail = false, reads = 0;
  const paused = offChecker(async () => { reads++; if (fail) throw new Error('kv'); return value; });
  assert.equal(await paused(0), false); value = '1';
  assert.equal(await paused(29_999), false); assert.equal(await paused(30_000), true);
  fail = true;
  assert.equal(await paused(60_000), true, 'kept, and no exception out of the message handler');
  assert.equal(reads, 3);
});

test('a socket whose close() throws (already closing) does not throw out of the message handler', async () => {
  const w = new World(fakeCtx(), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const a = fakeWs({ id: 'a', ipKey: 'k', since: 0 });
  a.close = () => { throw new TypeError('WebSocket already closed'); };
  w.room.open('a', { ipKey: 'k' }, 0); w.sockets.set('a', a);
  await w.webSocketMessage(a, JSON.stringify({ t: 'hi', v: 1, name: 'A' }));
  for (let i = 0; i < 2; i++) await w.webSocketMessage(a, 'x');
  await assert.doesNotReject(w.webSocketMessage(a, 'x'), 'the third bad frame closes it');
  assert.equal(w.room.online(), 0); assert.equal(w.sockets.has('a'), false);
});

test('a socket whose serializeAttachment() throws (closing) does not throw out of the message handler; the hi still joins', async () => {
  const w = new World(fakeCtx(), { KV: memKV(), RACE_ADMIN_TOKEN: 'x' });
  await w.ready;
  const a = fakeWs({ id: 'a', ipKey: 'k', since: 0 });
  a.serializeAttachment = () => { throw new TypeError('WebSocket is closed'); };
  w.room.open('a', { ipKey: 'k' }, 0); w.sockets.set('a', a);
  await assert.doesNotReject(w.webSocketMessage(a, JSON.stringify({ t: 'hi', v: 1, name: 'A' })));
  assert.equal(w.room.online(), 1);
});
