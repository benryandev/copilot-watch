// copilot-world: the multiplayer room for the Strike ecosystem map (strikedrive.xyz).
// Its own worker, apart from copilot-watch, so a bad deploy or a Durable Object migration here can never touch the
// trading alerts. One Durable Object ("main") holds everyone connected; src/world.js is the logic, this file the plumbing.
import { Room, WORLD_OFF_KEY, WORLD_IDLE_MS, WORLD_VERSION, WORLD_MAX, LOAD_IP_HEADER, offChecker, wireOf } from './world.js';
import { RACE_ORIGINS, RACE_ADMIN_HEADER } from './race.js';
import { safeEqual } from './telegram.js';
export { Boards } from './boards-do.js';

// The leaderboards' writer (boards-do.js): one object per board key, reached by copilot-watch over its WORLD binding
const BOARD_KEY = /^(race|arcade):top:[a-z0-9-]+$/;
const boardStub = (env, key) => env.BOARDS.get(env.BOARDS.idFromName(key));
const toBoard = (env, key, body) => boardStub(env, key).fetch(new Request('https://boards/op', { method: 'POST', body: JSON.stringify(body) }));

const ROOM = 'main';

const cors = origin => (RACE_ORIGINS.includes(origin)
  ? { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': `content-type, ${RACE_ADMIN_HEADER}`, 'access-control-max-age': '600' }
  : {});
const json = (v, status, origin, extra = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(origin), ...extra } });
const isAdmin = (req, env) => !!env.RACE_ADMIN_TOKEN && safeEqual(req.headers.get(RACE_ADMIN_HEADER), env.RACE_ADMIN_TOKEN);
const room = env => env.WORLD.get(env.WORLD.idFromName(ROOM));

// ── The local load test (tools/load/world-load.mjs, 13 Nov 2026) ──
// One machine opens hundreds of sockets from one address, which the per-address cap (WORLD_IP_MAX) refuses after four, and a
// crowd of 250 is over the room's WORLD_MAX. Both stay exactly as they are unless the var WORLD_LOADTEST is "1", which only a
// local run sets on the command line (pnpm run dev:world --var WORLD_LOADTEST:1); it is never in wrangler.world.toml (a
// test checks). Even then the address comes from x-load-ip only on a request that also carries the admin token.
// (Only functions and classes may be exported from this module: workerd refuses any other export at startup.)
export const loadTestOn = env => env?.WORLD_LOADTEST === '1';
/** The client address the room keys a socket by: cf-connecting-ip, or under the load-test switch an admin's x-load-ip. */
export function clientAddr(req, env) {
  const fake = req.headers.get(LOAD_IP_HEADER);
  if (fake && loadTestOn(env) && isAdmin(req, env)) return 'load:' + fake.slice(0, 64);
  return req.headers.get('cf-connecting-ip') || '';
}
/** The room size: WORLD_MAX, or WORLD_LOADTEST_MAX (1 to 1000) under the load-test switch. */
export function roomMax(env) {
  const n = Number(env?.WORLD_LOADTEST_MAX);
  return loadTestOn(env) && Number.isInteger(n) && n > 0 && n <= 1000 ? n : WORLD_MAX;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('origin') || '';
    const { pathname } = url;
    if (req.method === 'OPTIONS') return new Response(null, { status: RACE_ORIGINS.includes(origin) ? 204 : 403, headers: cors(origin) });
    if (pathname === '/ws') {
      if (!RACE_ORIGINS.includes(origin)) return json({ error: 'origin' }, 403, origin);
      if ((req.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return json({ error: 'upgrade' }, 426, origin);
      if ((await env.KV.get(WORLD_OFF_KEY)) != null) return json({ error: 'off' }, 503, origin);
      return room(env).fetch(req);
    }
    if (pathname === '/presence' && req.method === 'GET') {
      const r = await room(env).fetch(req);
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(origin) } });
    }
    if ((pathname === '/who' && req.method === 'GET') || ((pathname === '/kick' || pathname === '/restart' || pathname === '/announce') && req.method === 'POST')) {
      if (!isAdmin(req, env)) return json({ error: 'forbidden' }, 403, origin);
      return room(env).fetch(req);
    }
    if (pathname.startsWith('/board/') && req.method === 'POST') {
      if (!isAdmin(req, env)) return json({ error: 'forbidden' }, 403, origin);
      let b;
      try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400, origin); }
      const okKey = k => typeof k === 'string' && BOARD_KEY.test(k);
      if (pathname === '/board/op') {
        if (!okKey(b?.key)) return json({ error: 'bad_key' }, 400, origin);
        return toBoard(env, b.key, b);
      }
      if (pathname === '/board/reseed') { // after the writer was switched off and on again (README, Leaderboards)
        if (!Array.isArray(b?.keys) || !b.keys.length || !b.keys.every(okKey)) return json({ error: 'bad_key' }, 400, origin);
        for (const key of b.keys) await toBoard(env, key, { op: 'reseed', key });
        return json({ ok: true, keys: b.keys }, 200, origin);
      }
    }
    if (pathname === '/health') return new Response('ok');
    if (pathname === '/') return new Response('copilot-world: the multiplayer room for strikedrive.xyz', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    return new Response('Not found', { status: 404 });
  },
};

/** The one alarm serves two clocks: the idle reaper and the race timers. The earlier wins; null when neither is due. */
export function nextAlarm(reaperDue, raceDue) {
  if (reaperDue == null) return raceDue ?? null;
  if (raceDue == null) return reaperDue;
  return Math.min(reaperDue, raceDue);
}

const enc = new TextEncoder();
async function ipKeyOf(ip, salt) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(`${salt}|${ip}`));
  return [...new Uint8Array(d)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** The room. Hibernating websockets; the roster is rebuilt from socket attachments after a wake-up. */
export class World {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sockets = new Map(); // id → WebSocket
    this.flushTimer = null;
    this.paused = offChecker(() => env.KV.get(WORLD_OFF_KEY)); // one KV read per 30 s, not one per pose
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const blocks = (await ctx.storage.get('blocks')) || {};
      let guests = {};
      try { guests = env.WORLD_GUEST_TOKENS ? JSON.parse(env.WORLD_GUEST_TOKENS) : {}; } catch { console.warn('WORLD_GUEST_TOKENS is not JSON'); }
      this.room = new Room({ ownerToken: env.WORLD_OWNER_TOKEN || null, guests, blocks, max: roomMax(env) });
      const joined = [], now = Date.now();
      for (const ws of ctx.getWebSockets()) {
        const a = ws.deserializeAttachment();
        if (!a?.id) continue;
        this.sockets.set(a.id, ws);
        if (a.name) joined.push(a);
        else if (this.room.open(a.id, { ipKey: a.ipKey }, now).ok) this.room.players.get(a.id).lastMsg = a.since ?? now; // never said hi: ages from when it arrived
      }
      this.room.restore(joined, now);
      this.room.restoreRace(await ctx.storage.get('race')); // a live race survives eviction
      await this.armAlarm();
    });
  }

  /** One alarm for two jobs: the idle reaper (a minute out while anyone is connected) and the race timers. An
   * existing earlier alarm is left alone; a later one is pulled in. */
  async armAlarm() {
    const due = nextAlarm(this.sockets.size ? Date.now() + WORLD_IDLE_MS : null, this.room.due());
    if (due == null) return;
    if (this.alarmAt != null && this.alarmAt > Date.now() && this.alarmAt <= due) return; // an earlier one is already set
    this.alarmAt = due;
    await this.ctx.storage.setAlarm(due);
  }

  /** The race changed: keep storage and the alarm in step. */
  async raceChanged() {
    await this.ctx.storage.put('race', this.room.raceState());
    await this.armAlarm();
  }

  async alarm() {
    await this.ready;
    this.alarmAt = null; // it just fired
    const now = Date.now();
    const k = this.room.reap(now);
    this.deliver(k.out);
    for (const id of k.closed) { try { this.sockets.get(id)?.close(1001, 'idle'); } catch { /* gone */ } this.sockets.delete(id); }
    const t = this.room.timers(now);
    this.deliver(t.out);
    if (t.raceChanged || k.closed.length) await this.ctx.storage.put('race', this.room.raceState());
    await this.armAlarm();
  }

  /** Send each [to, message]. A message object going to many sockets (a snapshot, a broadcast) is serialised once. */
  deliver(out) {
    const seen = new Map(); // message object → its JSON, for this call only
    for (const [to, m] of out) {
      const ws = this.sockets.get(to);
      if (!ws) continue;
      let s = seen.get(m);
      if (s === undefined) seen.set(m, (s = wireOf(m)));
      try { ws.send(s); } catch { /* closing */ }
    }
  }

  flushLater(ms) {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.deliver(this.room.flush(Date.now()).out); }, ms);
  }

  async fetch(req) {
    await this.ready;
    const { pathname } = new URL(req.url);
    const now = Date.now();
    if (pathname === '/ws') {
      const ipKey = await ipKeyOf(clientAddr(req, this.env), this.env.RACE_ADMIN_TOKEN || 'dev');
      const id = crypto.randomUUID().slice(0, 8);
      const r = this.room.open(id, { ipKey }, now);
      if (!r.ok) return json({ error: r.error }, 403, req.headers.get('origin') || '');
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ id, ipKey, since: now });
      this.sockets.set(id, server);
      await this.armAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (pathname === '/presence') return json({ online: this.room.online(), zones: this.room.zones(), version: WORLD_VERSION }, 200, '');
    if (pathname === '/who') return json({ online: this.room.online(), who: this.room.who() }, 200, '');
    if (pathname === '/kick') {
      let body = {};
      try { body = await req.json(); } catch { /* empty */ }
      const k = this.room.kick({ id: body.id, name: body.name }, body.minutes, now);
      await this.ctx.storage.put('blocks', k.blocks);
      this.deliver(k.out);
      await this.raceChanged();
      for (const id of k.closed) { try { this.sockets.get(id)?.close(1008, 'kicked'); } catch { /* gone */ } this.sockets.delete(id); }
      return json({ closed: k.closed, until: k.closed.length ? k.blocks['s:' + k.closed[0]] : null }, 200, '');
    }
    if (pathname === '/announce') { // from the race worker: a new #1 lap, told to everyone here
      let body = {};
      try { body = await req.json(); } catch { /* empty */ }
      const a = this.room.announce(body);
      this.deliver(a.out);
      return json({ ok: a.ok, told: a.out.length }, a.ok ? 200 : 400, '');
    }
    if (pathname === '/restart') {
      // A busy object keeps running the code it started with; abort() resets it and the next request instantiates the new
      // deployment. Hibernated sockets reconnect on their own (the client retries within a second).
      const res = json({ ok: true, online: this.room.online() }, 200, '');
      setTimeout(() => this.ctx.abort('restart'), 50);
      return res;
    }
    return new Response('Not found', { status: 404 });
  }

  idOf(ws) { return ws.deserializeAttachment()?.id; }

  async webSocketMessage(ws, message) {
    await this.ready;
    const id = this.idOf(ws);
    if (!id) return ws.close(1008, 'unknown');
    if (await this.paused(Date.now())) return this.pauseAll();
    const res = this.room.onMessage(id, typeof message === 'string' ? message : '', Date.now());
    this.deliver(res.out);
    const a = this.room.attachment(id), cur = ws.deserializeAttachment();
    // Stored on first hi, on every rename, and every 30 s of messages (so the last-heard time survives hibernation)
    if (a && (cur?.name !== a.name || a.heardAt - (cur?.heardAt ?? 0) > 30_000)) ws.serializeAttachment(a);
    if (res.flushIn) this.flushLater(res.flushIn);
    // The same device joined again: the room already dropped the older player and told its socket why; close it with a code the client can read
    for (const o of res.closeOthers ?? []) { try { this.sockets.get(o.id)?.close(4001, o.reason); } catch { /* gone */ } this.sockets.delete(o.id); }
    if (res.close) { const c = this.room.close(id); this.deliver(c.out); this.sockets.delete(id); ws.close(1008, res.close); if (c.raceChanged) await this.raceChanged(); }
    if (res.raceChanged) await this.raceChanged();
  }

  /** The kill switch is on: close every socket; the worker refuses new ones until the key is gone. */
  pauseAll() {
    for (const [id, ws] of this.sockets) { this.room.close(id); try { ws.close(1001, 'paused'); } catch { /* gone */ } }
    this.sockets.clear();
    this.room.restoreRace(null);
    this.ctx.storage.put('race', null).catch(() => {});
  }

  async webSocketClose(ws) { await this.ready; const id = this.idOf(ws); if (id) { const c = this.room.close(id); this.deliver(c.out); this.sockets.delete(id); if (c.raceChanged) await this.raceChanged(); } }
  async webSocketError(ws) { return this.webSocketClose(ws); }
}
