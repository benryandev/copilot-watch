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

test('load-test switch: x-load-ip and WORLD_LOADTEST_MAX count only with WORLD_LOADTEST=1, and the address only with the admin token', async () => {
  const { clientAddr, roomMax, loadTestOn } = await import('../src/world-worker.js');
  const { WORLD_MAX, Room, LOAD_IP_HEADER } = await import('../src/world.js');
  const { readFileSync } = await import('node:fs');
  const r = (h = {}) => new Request('https://w/ws', { headers: { 'cf-connecting-ip': '1.2.3.4', ...h } });
  const on = { RACE_ADMIN_TOKEN: 'admin-1', WORLD_LOADTEST: '1', WORLD_LOADTEST_MAX: '300' };
  const admin = { [RACE_ADMIN_HEADER]: 'admin-1', [LOAD_IP_HEADER]: '10.0.0.7' };
  // Production: no switch, so the header is ignored even from the admin, and the room is WORLD_MAX whatever the max var says
  assert.equal(clientAddr(r(admin), { RACE_ADMIN_TOKEN: 'admin-1' }), '1.2.3.4');
  assert.equal(clientAddr(r(admin), { ...on, WORLD_LOADTEST: 'true' }), '1.2.3.4', 'only the exact string "1"');
  assert.equal(roomMax({ WORLD_LOADTEST_MAX: '300' }), WORLD_MAX);
  assert.equal(loadTestOn({}), false);
  // Switch on: the header without the admin token, or with a wrong one, is ignored
  assert.equal(clientAddr(r({ [LOAD_IP_HEADER]: '10.0.0.7' }), on), '1.2.3.4');
  assert.equal(clientAddr(r({ ...admin, [RACE_ADMIN_HEADER]: 'nope' }), on), '1.2.3.4');
  assert.equal(clientAddr(r(admin), on), 'load:10.0.0.7');
  assert.equal(clientAddr(r({ [RACE_ADMIN_HEADER]: 'admin-1' }), on), '1.2.3.4', 'no header: the real address');
  // The size override: integers 1 to 1000 only, anything else is WORLD_MAX
  assert.equal(roomMax(on), 300);
  for (const v of ['0', '-5', '2.5', '5000', 'x', undefined]) assert.equal(roomMax({ ...on, WORLD_LOADTEST_MAX: v }), WORLD_MAX, String(v));
  // The room honours its max, and defaults to WORLD_MAX
  assert.equal(new Room().max, WORLD_MAX);
  const big = new Room({ max: 3 });
  for (let i = 0; i < 3; i++) assert.equal(big.open('p' + i, { ipKey: 'ip' + i }, 0).ok, true);
  assert.deepEqual(big.open('late', { ipKey: 'ipx' }, 0), { ok: false, error: 'full' });
  // The World object builds its room from the env
  const w = new World(fakeCtx(), { KV: memKV(), ...on }); await w.ready; assert.equal(w.room.max, 300);
  const w2 = new World(fakeCtx(), { KV: memKV(), RACE_ADMIN_TOKEN: 'x', WORLD_LOADTEST_MAX: '300' }); await w2.ready; assert.equal(w2.room.max, WORLD_MAX);
  // workerd refuses a main module exporting anything but functions and classes (a string export broke wrangler dev)
  for (const [k, v] of Object.entries(await import('../src/world-worker.js'))) assert.ok(typeof v === 'function' || (k === 'default' && typeof v === 'object'), k);
  // Never deployed: the switch is not in the deploy config
  assert.doesNotMatch(readFileSync(new URL('../wrangler.world.toml', import.meta.url), 'utf8'), /WORLD_LOADTEST/);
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
