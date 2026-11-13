// copilot-world: the multiplayer room for the Strike ecosystem map (strikedrive.xyz).
// Its own worker, apart from copilot-watch, so a bad deploy or a Durable Object migration here can never touch the
// trading alerts. One Durable Object ("main") holds everyone connected (a second, "load", is for load tests only, see below);
// src/world.js is the logic, this file the plumbing.
import { Room, WORLD_ALARM_LEAD_MS, WORLD_OFF_KEY, WORLD_IDLE_MS, WORLD_VERSION, WORLD_MAX, LOAD_ROOM_MAX, LOAD_IP_HEADER, LOAD_ON_KEY, LOAD_ON_TTL_MS, offChecker, kvFlag, wireOf } from './world.js';
import { RACE_ORIGINS, RACE_ADMIN_HEADER, hashHex } from './race.js';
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
const room = (env, name = ROOM) => env.WORLD.get(env.WORLD.idFromName(name));

// ── The load room (13 Nov 2026): a second object, 'load', for a load test on Cloudflare that no real visitor sees ──
// /ws?room=load&key=<load key> reaches it; a wrong or missing key is refused (403), never sent to the main room. The key is
// 16 hex of SHA-256 over a fixed prefix and the admin token (the competition's preview key uses another prefix, so the two
// differ); GET /load-key with the admin header is the only place it is returned. Its own /presence needs the key or the
// admin header; /who, /kick and /restart take room=load with the admin header; /announce (a record) goes to main only.
// Inside it a socket's address may be named by x-load-ip (one machine holds hundreds of sockets); the main room ignores it.
// The room is closed by default (review I1, 13 Nov 2026): every load route also needs the KV key world:load:on, which
// POST /load-open sets for 30 minutes and POST /load-close deletes (dropping the load room's sockets). A key holder learns
// "closed"; anyone else only "forbidden". The load object re-reads the gate at most every 10 s and closes its sockets when it is gone.
const LOAD_ROOM = 'load';
const LOAD_OPEN_SEC = 30 * 60;
const gateOpen = async env => (await env.KV.get(LOAD_ON_KEY)) != null;
/** The load room's key: 16 hex derived from the admin token, or null with no token. */
export async function loadKey(env) {
  return env?.RACE_ADMIN_TOKEN ? (await hashHex('world:load:' + env.RACE_ADMIN_TOKEN)).slice(0, 16) : null;
}
const keyOk = async (url, env) => { const k = await loadKey(env); return !!k && safeEqual(url.searchParams.get('key'), k); };
/** Whether this Durable Object is the load room: from its own id, so no header or query can claim it. */
export function isLoadRoom(ctx, env) {
  try { return !!(ctx?.id?.equals && env?.WORLD?.idFromName && ctx.id.equals(env.WORLD.idFromName(LOAD_ROOM))); } catch { return false; }
}
/** The address the room keys a socket by: cf-connecting-ip, or in the load room the x-load-ip a load tool names. */
export function clientAddr(req, load) {
  const fake = load && req.headers.get(LOAD_IP_HEADER);
  if (fake) return 'load:' + fake.slice(0, 64);
  return req.headers.get('cf-connecting-ip') || '';
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('origin') || '';
    const { pathname } = url;
    if (req.method === 'OPTIONS') return new Response(null, { status: RACE_ORIGINS.includes(origin) ? 204 : 403, headers: cors(origin) });
    const load = url.searchParams.get('room') === LOAD_ROOM; // exactly 'load'; anything else is the main room, as before
    const closed = () => json({ error: 'closed' }, 403, origin);
    if (pathname === '/ws') {
      if (!RACE_ORIGINS.includes(origin)) return json({ error: 'origin' }, 403, origin);
      if ((req.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return json({ error: 'upgrade' }, 426, origin);
      if (load && !(await keyOk(url, env))) return json({ error: 'forbidden' }, 403, origin);
      if (load && !(await gateOpen(env))) return closed();
      if ((await env.KV.get(WORLD_OFF_KEY)) != null) return json({ error: 'off' }, 503, origin);
      return room(env, load ? LOAD_ROOM : ROOM).fetch(req);
    }
    if (pathname === '/presence' && req.method === 'GET') {
      if (load && !isAdmin(req, env) && !(await keyOk(url, env))) return json({ error: 'forbidden' }, 403, origin);
      if (load && !(await gateOpen(env))) return closed();
      const r = await room(env, load ? LOAD_ROOM : ROOM).fetch(req);
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors(origin) } });
    }
    if (pathname === '/load-key' && req.method === 'GET') {
      if (!isAdmin(req, env)) return json({ error: 'forbidden' }, 403, origin);
      return json({ key: await loadKey(env) }, 200, origin);
    }
    if ((pathname === '/load-open' || pathname === '/load-close') && req.method === 'POST') {
      if (!isAdmin(req, env)) return json({ error: 'forbidden' }, 403, origin);
      if (pathname === '/load-open') {
        await env.KV.put(LOAD_ON_KEY, '1', { expirationTtl: LOAD_OPEN_SEC });
        return json({ ok: true, minutes: LOAD_OPEN_SEC / 60 }, 200, origin);
      }
      await env.KV.delete(LOAD_ON_KEY);
      const r = await room(env, LOAD_ROOM).fetch(new Request('https://world/restart', { method: 'POST' })); // drops the load room's sockets only
      let online = null; try { online = (await r.json()).online ?? null; } catch { /* none */ }
      return json({ ok: true, dropped: online }, 200, origin);
    }
    if ((pathname === '/who' && req.method === 'GET') || ((pathname === '/kick' || pathname === '/restart' || pathname === '/announce') && req.method === 'POST')) {
      if (!isAdmin(req, env)) return json({ error: 'forbidden' }, 403, origin);
      if (load && pathname !== '/announce' && !(await gateOpen(env))) return closed();
      return room(env, load && pathname !== '/announce' ? LOAD_ROOM : ROOM).fetch(req); // a record is the main room's news only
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

/** Storage writes that are bookkeeping, not promises to a visitor: they must not hold the room's outgoing messages (the output gate). */
const UNCONFIRMED = Object.freeze({ allowUnconfirmed: true });

/** The room. Hibernating websockets; the roster is rebuilt from socket attachments after a wake-up. */
export class World {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sockets = new Map(); // id → WebSocket
    this.flushTimer = null;
    this.paused = offChecker(() => env.KV.get(WORLD_OFF_KEY)); // one KV read per 30 s, not one per pose
    this.load = isLoadRoom(ctx, env); // the load room: x-load-ip counts, and it holds LOAD_ROOM_MAX
    // true while the gate key exists. Open until a completed read says otherwise: this object only ever got sockets the worker
    // let through an open gate, and a stale or failed read must never close the room (the owner was closed out on 13 Nov)
    this.gate = this.load ? kvFlag(() => env.KV.get(LOAD_ON_KEY), { ttl: LOAD_ON_TTL_MS, initial: true }) : null;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const blocks = (await ctx.storage.get('blocks')) || {};
      let guests = {};
      try { guests = env.WORLD_GUEST_TOKENS ? JSON.parse(env.WORLD_GUEST_TOKENS) : {}; } catch { console.warn('WORLD_GUEST_TOKENS is not JSON'); }
      this.room = new Room({ ownerToken: env.WORLD_OWNER_TOKEN || null, guests, blocks, max: this.load ? LOAD_ROOM_MAX : WORLD_MAX });
      const joined = [], now = Date.now();
      for (const ws of ctx.getWebSockets()) {
        const a = ws.deserializeAttachment();
        if (!a?.id) continue;
        this.sockets.set(a.id, ws);
        if (a.name) joined.push(a);
        else if (this.room.open(a.id, { ipKey: a.ipKey }, now).ok) this.room.players.get(a.id).lastMsg = a.since ?? now; // never said hi: ages from when it arrived
      }
      this.room.restore(joined, now);
      const stored = await ctx.storage.get('race');
      this.raceStored = JSON.stringify(stored ?? null); // what storage holds: a write only when the race differs from it
      this.room.restoreRace(stored); // a live race survives eviction
      await this.writeRace();
      // The alarm already in storage was set before this instance existed. If an alarm is what woke it, that is the one firing, and
      // its time is the only true scheduled time for alarm(); an arm made here comes after the fire (review OG-I1). Until any other
      // event arrives, this instance counts as woken by the alarm.
      const set = await ctx.storage.getAlarm();
      this.alarmAt = this.wokeAlarm = typeof set === 'number' ? set : null;
      this.woke = true;
      await this.armAlarm();
    });
  }

  /** One alarm for two jobs: the idle reaper (a minute out while anyone is connected) and the race timers. An alarm already set
   * at or before the one wanted is left alone (even overdue: it is about to fire, and alarm() re-arms); a later one is pulled in.
   * Unconfirmed (13 Nov 2026, the output gate): bookkeeping must never hold visitors' messages while storage confirms. Lost only
   * if the write fails, and a failed write resets the object, whose constructor arms it again. */
  async armAlarm() {
    const due = nextAlarm(this.sockets.size ? Date.now() + WORLD_IDLE_MS : null, this.room.due());
    if (due == null) return;
    if (this.alarmAt != null && this.alarmAt <= due) return;
    this.alarmAt = due;
    await this.ctx.storage.setAlarm(due, UNCONFIRMED);
  }

  /** The race state to storage, only when it differs from what storage holds; unconfirmed, like the alarm (lost at worst with
   * an eviction or a failed write, which costs that one race). */
  async writeRace() {
    const st = this.room.raceState(), s = JSON.stringify(st);
    if (s === this.raceStored) return;
    this.raceStored = s;
    await this.ctx.storage.put('race', st, UNCONFIRMED);
  }

  /** The race changed: keep storage and the alarm in step. */
  async raceChanged() {
    await this.writeRace();
    await this.armAlarm();
  }

  async alarm() {
    await this.ready;
    // Whatever was due at the alarm's own time is due now, even if the room's clock lags real time (13 Nov 2026, review R-I1:
    // Date.now() in a busy Durable Object moves only between events and ran 0.5 s behind at 250 drivers; the alarm fires on real
    // time, so 'not due yet' re-armed it in the past, in a loop, until the clock caught up, and every race step was late by the lag)
    // The scheduled time is the one the firing alarm was set for: on an instance this alarm woke, what storage held before the
    // constructor armed anything (review OG-I1: the constructor's own arm is later, and ran race steps up to 60 s early); and as a
    // belt it may lead the clock by WORLD_ALARM_LEAD_MS at most.
    const scheduled = this.woke ? this.wokeAlarm : this.alarmAt;
    this.woke = false;
    this.alarmAt = null; // it just fired
    const now = Date.now(), due = Math.max(now, Math.min(scheduled ?? 0, now + WORLD_ALARM_LEAD_MS)); // race steps by the alarm's time; the reaper by the clock
    const k = this.room.reap(now);
    this.deliver(k.out); this.churnLater();
    for (const id of k.closed) { try { this.sockets.get(id)?.close(1001, 'idle'); } catch { /* gone */ } this.sockets.delete(id); }
    const t = this.room.timers(due);
    this.deliver(t.out);
    if (t.raceChanged || k.closed.length) await this.writeRace();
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

  /** A flush in `ms` (or sooner, if one is already due sooner). After each flush, joins, leaves or a count still waiting re-arm it. */
  flushLater(ms) {
    const due = Date.now() + Math.max(0, ms);
    if (this.flushTimer && this.flushDue <= due) return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushDue = due;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.deliver(this.room.flush(Date.now()).out); this.churnLater(); }, Math.max(0, ms));
  }
  /** Joins, leaves or the count waiting to go out (Room.pendingIn): flush for them. */
  churnLater() { const w = this.room.pendingIn(Date.now()); if (w !== null) this.flushLater(w); }

  async fetch(req) {
    await this.ready;
    this.woke = false; // another event first: an alarm later is one this instance armed
    const { pathname } = new URL(req.url);
    const now = Date.now();
    if (pathname === '/ws') {
      const ipKey = await ipKeyOf(clientAddr(req, this.load), this.env.RACE_ADMIN_TOKEN || 'dev');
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
      await this.ctx.storage.put('blocks', k.blocks); // confirmed on purpose: an admin's rare kick, and the block must hold before the kicked page hears of it
      this.deliver(k.out); this.churnLater();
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
    this.woke = false;
    const id = this.idOf(ws);
    if (!id) return ws.close(1008, 'unknown');
    if (await this.paused(Date.now())) return this.pauseAll();
    if (this.gate && !(await this.gate(Date.now()))) return this.pauseAll('closed'); // the load room's gate was shut or lapsed
    const res = this.room.onMessage(id, typeof message === 'string' ? message : '', Date.now());
    this.deliver(res.out);
    const a = this.room.attachment(id), cur = ws.deserializeAttachment();
    // Stored on first hi, on every rename, and every 30 s of messages (so the last-heard time survives hibernation)
    if (a && (cur?.name !== a.name || a.heardAt - (cur?.heardAt ?? 0) > 30_000)) { try { ws.serializeAttachment(a); } catch { /* closing */ } }
    if (res.flushIn) this.flushLater(res.flushIn);
    this.churnLater();
    // The same device joined again: the room already dropped the older player and told its socket why; close it with a code the client can read
    for (const o of res.closeOthers ?? []) { try { this.sockets.get(o.id)?.close(4001, o.reason); } catch { /* gone */ } this.sockets.delete(o.id); }
    if (res.close) { const c = this.room.close(id); this.deliver(c.out); this.sockets.delete(id); try { ws.close(1008, res.close); } catch { /* already closing */ } this.churnLater(); if (c.raceChanged) await this.raceChanged(); }
    if (res.raceChanged) await this.raceChanged();
  }

  /** The kill switch is on: close every socket; the worker refuses new ones until the key is gone. */
  pauseAll(reason = 'paused') {
    for (const [id, ws] of this.sockets) { this.room.close(id); try { ws.close(1001, reason); } catch { /* gone */ } }
    this.sockets.clear();
    this.room.restoreRace(null);
    this.writeRace().catch(() => {});
  }

  async webSocketClose(ws) { await this.ready; this.woke = false; const id = this.idOf(ws); if (id) { const c = this.room.close(id); this.deliver(c.out); this.sockets.delete(id); this.churnLater(); if (c.raceChanged) await this.raceChanged(); } }
  async webSocketError(ws) { return this.webSocketClose(ws); }
}
