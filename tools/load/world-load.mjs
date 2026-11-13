#!/usr/bin/env node
// Load test for the copilot-world room (src/world.js, src/world-worker.js): N simulated drivers on Circuito Enzo, each with
// its own socket and device token, speaking the protocol the page speaks (site ecosystem/js/peers.js): a hi like hiMessage(),
// poses at 10 Hz while moving (peers-math.js SEND_MS), pings for the round trip. No dependencies: Node's own WebSocket.
//
//   LOAD_KEY=<16 hex> node tools/load/world-load.mjs [--url ws://127.0.0.1:8787/ws?room=load] [--drivers 250 | --steps 50,100,150,200,250]
//        [--duration 60] [--ramp 20] [--gap 8] [--ping-ms 10000] [--per-ip 1] [--out file.json] [--remote-ok]
//   node tools/load/world-load.mjs --bench [--steps 50,100,150,200,250]   (no network: the room's flush, timed in Node)
//
// It drives the load room (?room=load, the default), which no visitor sees: its key comes from the env var LOAD_KEY, never
// from the command line (GET /load-key with the admin header returns it; locally `pnpm run dev:world` sets the admin token
// "test"). In the load room each driver names its address in x-load-ip, so one machine may hold hundreds of sockets.
// Any host but localhost / 127.0.0.1 / ::1 is refused unless --remote-ok is given. A run stops at the first step where ping
// p95 passes 500 ms, relay p95 passes 1 s, or the server closes a socket with any code but 1000, and says why.
// The load room is closed by default: open it first with POST /load-open (admin). Throughout a run one plain socket on the
// main room pings every second; the run stops when its ping p95 passes 250 ms or it is refused or closed (--no-main-watch:
// local runs only). A remote run will not start while the main room holds more than 3 people unless --busy-ok.
// --truth <file> writes every pose each car sends as [room id, epoch ms, x, z, h, s, l] (exact, before rounding), joinable with
// world-record.mjs's recording on the room's ids and the epoch clock (performance.timeOrigin + performance.now() in both).
// --observer keeps one more socket in the load room across every step and gap, as the owner's tab would be, and reports
// each time it is closed, with the code, the reason and the phase of the run.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { socketUrl, hostAllowed, abortWhy, mainUrl, presenceUrl, startRefusal, mainWatchRefusal, observerReport, lineAt, truthLine, worstSecond } from './world-load-lib.mjs';
import { createWriteStream } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

// ---------- arguments ----------
const argv = process.argv.slice(2);
const flag = n => argv.includes('--' + n);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const A = {
  url: opt('url', 'ws://127.0.0.1:8787/ws?room=load'),
  drivers: Number(opt('drivers', 250)),
  steps: opt('steps', null),
  duration: Number(opt('duration', 60)), // s of steady driving per step, after the ramp
  ramp: Number(opt('ramp', 20)), // s over which the sockets open
  gap: Number(opt('gap', 8)), // s between steps (all sockets closed)
  pingMs: Number(opt('ping-ms', 10_000)), // the page pings every 10 s (peers.js PING_MS)
  sendMs: Number(opt('send-ms', 100)), // the page's pose interval while moving (peers-math.js SEND_MS)
  perIp: Number(opt('per-ip', 1)), // drivers sharing one x-load-ip address
  origin: opt('origin', 'http://localhost:8766'), // one of RACE_ORIGINS (src/race.js)
  zone: opt('zone', 'hub'), // Enzo is in the hub world: the page joins zone "hub" (site entries.js)
  out: opt('out', null),
  bucket: Number(opt('bucket', 5)), // s per time-series bucket
  bench: flag('bench'),
  remoteOk: flag('remote-ok'),
  noCpu: flag('no-cpu'),
  noMainWatch: flag('no-main-watch'), // local runs only: no plain socket on the main room
  busyOk: flag('busy-ok'), // start a remote run although the main room holds more than 3
  truth: opt('truth', null), // a file: every pose each car sends, with its room id and the epoch ms it was sent (world-load-lib truthLine)
  joinStorm: flag('join-storm'), // every step's sockets open within 5 s; the worst second of frames sent room-wide is reported
  leaveStorm: flag('leave-storm'), // every step's sockets close within 2 s while the rest listen; the worst second is reported
  observer: flag('observer'), // one more socket in the load room for the whole run, steps and gaps, that reports any close
};
const STEPS = (A.steps ? A.steps.split(',').map(Number) : [A.drivers]).filter(n => Number.isInteger(n) && n > 0);
if (!STEPS.length || STEPS.some(n => n > 1000)) { console.error('drivers: 1 to 1000'); process.exit(2); }

const LINE = JSON.parse(readFileSync(new URL('./enzo-line.json', import.meta.url), 'utf8'));
const pct = (xs, q) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const r1 = x => (x == null ? null : Math.round(x * 10) / 10), r2 = x => Math.round(x * 100) / 100;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- bench: the room's own flush, no network ----------
// Times flush() (which, over WORLD_NEAR_FROM movers, cuts each recipient its nearest rows) and the serialising deliver() does
// (once per distinct message, src/world.js wireOf), and counts the bytes each recipient gets. Drivers sit on the Enzo line.
async function bench() {
  const { Room, wireOf } = await import('../../src/world.js');
  const rows = [];
  for (const n of STEPS) {
    const room = new Room({ max: n + 1 });
    for (let i = 0; i < n; i++) { room.open('d' + i, { ipKey: 'k' + i }, 0); room.onMessage('d' + i, JSON.stringify({ t: 'hi', v: 1, name: 'Load ' + i, zone: 'hub', raceTracks: true, near: true }), 0); }
    let t = 1000;
    const pose = (i, k) => { const p = LINE.p[(Math.floor((i / n) * LINE.p.length) + k * 2) % LINE.p.length]; return JSON.stringify({ t: 'p', x: p[0], z: p[1], h: p[2], s: p[3] }); }; // spread evenly round the lap, 2 points (4 m) a flush
    const flushes = [], sers = [];
    for (let k = 0; k < 60; k++) {
      t += 100;
      for (let i = 0; i < n; i++) { room.players.get('d' + i).times.length = 0; room.lastSnap = t; room.onMessage('d' + i, pose(i, k), t); }
      const t0 = performance.now(); const f = room.flush(t + 100); const t1 = performance.now();
      const seen = new Map(); let bytes = 0;
      for (const [, m] of f.out) { let s = seen.get(m); if (s === undefined) seen.set(m, (s = wireOf(m))); bytes += s.length; } // what deliver() does
      const t2 = performance.now();
      if (k >= 10) { flushes.push(t1 - t0); sers.push(t2 - t1); }
      if (k === 59) rows.push({ drivers: n, msgsPerFlush: f.out.length, distinctPayloads: seen.size, bytesPerRecipient: Math.round(bytes / f.out.length), bytesPerFlush: bytes,
        rowsPerRecipient: r1(f.out.reduce((a, [, m]) => a + m.p.length, 0) / f.out.length),
        flushMsP50: r2(pct(flushes, 0.5)), flushMsP95: r2(pct(flushes, 0.95)), serialiseMsP50: r2(pct(sers, 0.5)),
        cpuMsPerSecondAt10Hz: r1(10 * (pct(flushes, 0.5) + pct(sers, 0.5))), kbPerVisitorPerSecondAt10Hz: r1((bytes / f.out.length) * 10 / 1024) });
    }
  }
  console.table(rows);
  return { mode: 'bench', node: process.version, rows };
}

// ---------- server CPU: the workerd processes, sampled with ps ----------
function workerdCpuSeconds() {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,time=,comm='], { encoding: 'utf8' });
    let total = 0, pids = [];
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
      if (!m || !/workerd/.test(m[3])) continue;
      const parts = m[2].split(/[:-]/).map(Number); // [[dd-]hh:]mm:ss.ss
      let sec = 0; for (const p of parts) sec = sec * 60 + p; // fine below a day
      total += sec; pids.push(Number(m[1]));
    }
    return pids.length ? { sec: total, pids } : null;
  } catch { return null; }
}

// ---------- one driver ----------
const hex = n => randomBytes(n).toString('hex');
function makeDriver(i, n, run) {
  const d = { i, id: null, name: `Load ${String(i + 1).padStart(3, '0')}`, device: hex(16), ip: `10.77.${Math.floor(Math.floor(i / A.perIp) / 250)}.${Math.floor(i / A.perIp) % 250 + 1}`,
    s: (i / n) * LINE.len, pace: 0.85 + Math.random() * 0.15, lat: (Math.random() * 2 - 1) * 4, // spread round the lap, 85-100 % pace, ±4 m off the line
    ws: null, timers: [], opened: false, joined: false, sent: 0, recv: 0, bytes: 0, sentPoses: new Map(), lastT: 0 };
  const headers = { origin: A.origin, 'user-agent': 'world-load' };
  if (LOAD_ROOM) headers['x-load-ip'] = d.ip; // the load room keys each socket by this; the main room ignores it
  // Along the line by distance, interpolated between its 2 m points (13 Nov 2026: snapping to them made the cars themselves move 2
  // or 4 m a pose); the pose sent is rounded as the page rounds it, and `d.true` keeps the exact one for the --truth log
  const pose = now => {
    const dt = d.lastT ? (now - d.lastT) / 1000 : 0; d.lastT = now;
    d.s = (d.s + lineAt(LINE, d.s, 0).v * d.pace * dt) % LINE.len;
    const q = lineAt(LINE, d.s, d.lat), sp = Math.min(40, q.v * d.pace);
    d.true = { x: q.x, z: q.z, h: q.h, s: sp, l: q.l };
    const m = { t: 'p', x: r1(q.x), z: r1(q.z), h: r2(q.h), s: r1(sp) };
    if (q.l === 1) m.l = 1;
    return m;
  };
  const send = m => { try { d.ws.send(JSON.stringify(m)); d.sent++; run.sentMsgs++; } catch { /* closing */ } };
  d.start = () => {
    let ws;
    try { ws = new WebSocket(WS_URL, { headers }); } catch (e) { run.refused.push({ i, reason: 'throw:' + e.message }); return; }
    d.ws = ws;
    ws.addEventListener('open', () => {
      d.opened = true; run.opened++;
      send({ t: 'hi', v: 1, name: d.name, zone: A.zone, device: d.device, raceTracks: true, near: true, batch: true }); // as the page's hiMessage()
    });
    ws.addEventListener('message', ev => {
      const now = performance.now(), raw = String(ev.data);
      d.recv++; d.bytes += raw.length; run.recvMsgs++; run.recvBytes += raw.length; countFrame();
      run.bucket().msgs++; run.bucket().bytes += raw.length;
      let m; try { m = JSON.parse(raw); } catch { run.badFrames++; return; }
      run.types[m.t] = (run.types[m.t] || 0) + 1;
      if (m.t === 'ok') {
        d.joined = true; d.id = m.id; run.joined++; run.joinMs.push(now - d.t0); run.okPeers.push(Array.isArray(m.peers) ? m.peers.length : 0);
        d.lastT = 0;
        d.timers.push(setInterval(() => { const t = performance.now(), p = pose(t); d.sentPoses.set(`${p.x},${p.z}`, t); if (d.sentPoses.size > 40) d.sentPoses.delete(d.sentPoses.keys().next().value); send(p); run.poses++; if (TRUTH) TRUTH.write(truthLine(d.id, performance.timeOrigin + t, { ...d.true, t: 'p' }) + '\n'); }, A.sendMs));
        const ping = () => send({ t: 'ping', echo: performance.now() });
        d.timers.push(setTimeout(() => { ping(); d.timers.push(setInterval(ping, A.pingMs)); }, Math.random() * Math.min(A.pingMs, 2000)));
      } else if (m.t === 'pong') {
        const rtt = now - Number(m.echo); run.rtt.push(rtt); run.bucket().rtt.push(rtt);
      } else if (m.t === 's') {
        const rows = m.p?.length ?? 0; run.snapRows += rows; run.snaps++; run.bucket().snaps++; run.bucket().rows += rows;
        for (const row of m.p || []) if (row[0] === d.id) { // my own pose, back from the room: how long the relay took
          const at = d.sentPoses.get(`${row[1]},${row[2]}`);
          if (at != null) { run.relay.push(now - at); run.bucket().relay.push(now - at); run.ownBack++; d.sentPoses.delete(`${row[1]},${row[2]}`); }
        }
      } else if (m.t === 'err') run.errs[m.error] = (run.errs[m.error] || 0) + 1;
    });
    ws.addEventListener('close', ev => {
      d.timers.forEach(t => clearInterval(t)); d.timers = [];
      const key = `${ev.code} ${ev.reason || ''}`.trim();
      if (!d.opened) { run.refusedPending++; probe(d, headers, run); return; }
      if (!run.stopping) run.serverClosed[key] = (run.serverClosed[key] || 0) + 1;
    });
    ws.addEventListener('error', () => {});
    d.t0 = performance.now();
  };
  d.stop = () => { d.timers.forEach(t => clearInterval(t)); d.timers = []; try { d.ws?.close(1000, 'done'); } catch { /* gone */ } };
  return d;
}
// A refused upgrade has no status in WebSocket's events: ask once over plain HTTP what the room says (403 {"error":"full"}, ...)
function probe(d, headers, run) {
  const u = new URL(WS_URL.replace(/^ws/, 'http'));
  const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)({ host: u.hostname, port: u.port || undefined, path: u.pathname + u.search, headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') } });
  const done = reason => { run.refusedPending--; run.refused.push({ i: d.i, reason }); };
  req.on('response', res => { let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let e = b; try { e = JSON.parse(b).error ?? b; } catch { /* text */ } done(`${res.statusCode} ${String(e).slice(0, 60)}`); }); });
  req.on('upgrade', (res, sock) => { sock.destroy(); done('refused, then accepted on the probe (transient)'); });
  req.on('error', e => done('net ' + e.code));
  req.end();
}

// ---------- the main room's watch: one plain socket (no key, no x-load-ip, no hi) pinging every second ----------
// Real visitors are in the main room; this is the run's view of them. Its pings are per step; a refusal or a close stops the run.
function mainWatch() {
  const w = { rtt: [], refused: false, closed: null, opened: false, stopping: false };
  const ws = new WebSocket(mainUrl(A.url), { headers: { origin: A.origin, 'user-agent': 'world-load main watch' } });
  let timer = null;
  ws.addEventListener('open', () => { w.opened = true; timer = setInterval(() => { try { ws.send(JSON.stringify({ t: 'ping', echo: performance.now() })); } catch { /* closing */ } }, 1000); });
  ws.addEventListener('message', ev => { try { const m = JSON.parse(String(ev.data)); if (m.t === 'pong') w.rtt.push({ at: performance.now(), ms: performance.now() - Number(m.echo) }); } catch { /* not json */ } });
  ws.addEventListener('close', ev => { clearInterval(timer); if (w.stopping) return; if (!w.opened) w.refused = true; else w.closed = `${ev.code} ${ev.reason || ''}`.trim(); });
  ws.addEventListener('error', () => {});
  w.since = t0 => { const xs = w.rtt.filter(r => r.at >= t0).map(r => r.ms); return { n: xs.length, p50: r1(pct(xs, 0.5)), p95: r1(pct(xs, 0.95)), max: r1(pct(xs, 1)) }; };
  w.bad = t0 => { if (w.refused || w.closed) return true; const p = w.since(t0); return p.n >= 5 && p.p95 > 250; };
  w.stop = () => { w.stopping = true; clearInterval(timer); try { ws.close(1000, 'done'); } catch { /* gone */ } };
  return w;
}
let WATCH = null;

// ---------- the observer: a socket in the load room across steps and gaps, like the owner's tab; any close is reported ----------
let PHASE = 'the start';
// Frames received by every socket of this run, per second: with every socket in the room ours, this is what the room sent
const FRAMES = new Map();
const countFrame = () => { const k = Math.floor(performance.now() / 1000); FRAMES.set(k, (FRAMES.get(k) || 0) + 1); };
function observer() {
  const o = { joined: false, closes: [], stopping: false, ws: null, timer: null };
  const open = () => {
    const ws = new WebSocket(WS_URL, { headers: { origin: A.origin, 'user-agent': 'world-load observer', 'x-load-ip': 'observer' } });
    o.ws = ws;
    ws.addEventListener('open', () => { ws.send(JSON.stringify({ t: 'hi', v: 1, name: 'Observer', zone: A.zone, raceTracks: true, near: true, batch: true })); });
    ws.addEventListener('message', ev => { countFrame(); try { if (JSON.parse(String(ev.data)).t === 'ok') o.joined = true; } catch { /* not json */ } });
    ws.addEventListener('close', ev => {
      if (o.stopping) return;
      o.closes.push({ code: ev.code, reason: ev.reason || '', when: PHASE });
      console.log(`  OBSERVER CLOSED ${ev.code} ${ev.reason || ''} at ${PHASE}; reopening`);
      setTimeout(() => { if (!o.stopping) open(); }, 1000);
    });
    ws.addEventListener('error', () => {});
  };
  open();
  o.timer = setInterval(() => { try { if (o.ws?.readyState === 1) o.ws.send(JSON.stringify({ t: 'ping', echo: performance.now() })); } catch { /* closing */ } }, 1000);
  o.stop = () => { o.stopping = true; clearInterval(o.timer); try { o.ws?.close(1000, 'done'); } catch { /* gone */ } };
  return o;
}
async function presence() {
  try { const r = await fetch(presenceUrl(A.url), { headers: { origin: A.origin } }); return (await r.json()).online ?? null; } catch { return null; }
}

// ---------- one step ----------
async function step(n) {
  const run = { drivers: n, opened: 0, joined: 0, refused: [], refusedPending: 0, serverClosed: {}, errs: {}, types: {}, sentMsgs: 0, poses: 0, recvMsgs: 0, recvBytes: 0,
    snaps: 0, snapRows: 0, ownBack: 0, badFrames: 0, rtt: [], relay: [], joinMs: [], okPeers: [], buckets: [], stopping: false };
  const t0 = performance.now();
  run.bucket = () => { const k = Math.floor((performance.now() - t0) / (A.bucket * 1000)); while (run.buckets.length <= k) run.buckets.push({ t: run.buckets.length * A.bucket, msgs: 0, bytes: 0, snaps: 0, rows: 0, rtt: [], relay: [], live: 0 }); return run.buckets[k]; };
  const lag = monitorEventLoopDelay({ resolution: 10 }); lag.enable();
  const cpu0 = A.noCpu ? null : workerdCpuSeconds();
  const cpuSamples = [];
  const cpuTimer = A.noCpu ? null : setInterval(() => { const c = workerdCpuSeconds(); if (c) cpuSamples.push({ t: (performance.now() - t0) / 1000, sec: c.sec }); }, 1000);
  const drivers = Array.from({ length: n }, (_, i) => makeDriver(i, n, run));
  const live = () => drivers.filter(d => d.ws?.readyState === 1).length;
  const liveTimer = setInterval(() => { run.bucket().live = live(); }, 1000);
  PHASE = `the ramp of the ${n}-driver step`;
  const rampS = A.joinStorm ? 5 : A.ramp, joinFrom = performance.now();
  for (let i = 0; i < n; i++) { drivers[i].start(); await sleep((rampS * 1000) / n); }
  const joinTo = performance.now() + 5000;
  PHASE = `the steady ${n}-driver step`;
  const steadyAt = performance.now(), steady0 = { msgs: run.recvMsgs, bytes: run.recvBytes, sent: run.sentMsgs }, cpuSteady0 = A.noCpu ? null : workerdCpuSeconds();
  for (let s = 0; s < A.duration; s++) { await sleep(1000); if (WATCH?.bad(t0)) break; } // the main room suffering ends the step at once
  const steadyS = (performance.now() - steadyAt) / 1000, liveEnd = live();
  const steady = { msgs: run.recvMsgs - steady0.msgs, bytes: run.recvBytes - steady0.bytes, sent: run.sentMsgs - steady0.sent };
  const cpu1 = A.noCpu ? null : workerdCpuSeconds();
  run.stopping = true;
  PHASE = `the end of the ${n}-driver step (all its sockets leaving)`;
  const leaveFrom = performance.now();
  if (A.leaveStorm) { for (const d of drivers) { d.stop(); await sleep(2000 / n); } await sleep(3000); } // all gone within 2 s, the rest listening
  else drivers.forEach(d => d.stop());
  const leaveTo = performance.now();
  clearInterval(liveTimer); if (cpuTimer) clearInterval(cpuTimer);
  for (let k = 0; k < 50 && run.refusedPending > 0; k++) await sleep(100);
  lag.disable();
  const refusedBy = {}; for (const r of run.refused) refusedBy[r.reason] = (refusedBy[r.reason] || 0) + 1;
  const per = liveEnd || 1;
  const res = {
    drivers: n, opened: run.opened, joined: run.joined, liveAtEnd: liveEnd, refused: run.refused.length, refusedBy, serverClosed: run.serverClosed, errs: run.errs,
    rttMs: { n: run.rtt.length, p50: r1(pct(run.rtt, 0.5)), p95: r1(pct(run.rtt, 0.95)), p99: r1(pct(run.rtt, 0.99)), max: r1(pct(run.rtt, 1)) },
    relayMs: { n: run.relay.length, p50: r1(pct(run.relay, 0.5)), p95: r1(pct(run.relay, 0.95)), p99: r1(pct(run.relay, 0.99)), max: r1(pct(run.relay, 1)) },
    joinMs: { p50: r1(pct(run.joinMs, 0.5)), p95: r1(pct(run.joinMs, 0.95)), max: r1(pct(run.joinMs, 1)) },
    steadyS: r1(steadyS),
    storms: { joinWorstSecond: A.joinStorm ? worstSecond(FRAMES, joinFrom, joinTo) : null, leaveWorstSecond: A.leaveStorm ? worstSecond(FRAMES, leaveFrom, leaveTo) : null },
    perClientPerSec: { msgs: r1(steady.msgs / steadyS / per), kbytes: r1(steady.bytes / steadyS / per / 1024) },
    roomPerSec: { inbound: r1(steady.sent / steadyS), outbound: r1(steady.msgs / steadyS), outboundMB: r2(steady.bytes / steadyS / 1048576) },
    rowsPerSnapshot: r1(run.snaps ? run.snapRows / run.snaps : 0),
    // Own poses that came back in a snapshot: the room coalesces to one row per mover per 100 ms flush, so ~100 % at 10 Hz; a
    // big shortfall means poses were dropped (rate cap, flood) or snapshots were lost
    ownPoseReturn: run.poses ? r2(run.ownBack / run.poses) : null,
    workerdCpu: cpu0 && cpu1 ? { totalSec: r2(cpu1.sec - cpu0.sec), steadyCores: r2((cpu1.sec - cpuSteady0.sec) / steadyS), pids: cpu1.pids } : 'not sampled',
    loadGenLoopLagMs: { p50: r1(lag.percentile(50) / 1e6), p99: r1(lag.percentile(99) / 1e6), max: r1(lag.max / 1e6) },
    types: run.types,
    series: run.buckets.map(b => ({ t: b.t, live: b.live, msgsPerClientS: r1(b.msgs / A.bucket / (b.live || 1)), kbPerClientS: r1(b.bytes / A.bucket / (b.live || 1) / 1024),
      rttP50: r1(pct(b.rtt, 0.5)), rttP95: r1(pct(b.rtt, 0.95)), relayP50: r1(pct(b.relay, 0.5)), relayP95: r1(pct(b.relay, 0.95)) })),
    cpuSeries: cpuSamples.map((c, i) => (i ? { t: r1(c.t), cores: r2(c.sec - cpuSamples[i - 1].sec) } : null)).filter(Boolean),
  };
  res.main = WATCH ? { pingMs: WATCH.since(t0), refused: WATCH.refused, closed: WATCH.closed } : null;
  if (res.loadGenLoopLagMs.p99 > 50) res.warning = 'the load generator itself lagged (event-loop p99 > 50 ms): latencies are inflated by this machine, not only the room';
  return res;
}

// ---------- main ----------
let WS_URL = null, LOAD_ROOM = false, TRUTH = null;
async function main() {
  if (A.bench) { const r = await bench(); if (A.out) writeFileSync(A.out, JSON.stringify(r, null, 2)); return; }
  const host = new URL(A.url).hostname;
  if (!hostAllowed(A.url, A.remoteOk)) { console.error(`refusing ${host}: local only without --remote-ok (a production run needs the owner's go)`); process.exit(2); }
  try { WS_URL = socketUrl(A.url); } catch (e) { console.error(e.message); process.exit(2); }
  LOAD_ROOM = new URL(A.url).searchParams.get('room') === 'load';
  const remote = !hostAllowed(A.url, false);
  const noWatch = mainWatchRefusal({ remote, noMainWatch: A.noMainWatch });
  if (noWatch) { console.error(noWatch); process.exit(2); }
  const mainBefore = await presence();
  const busy = startRefusal({ online: mainBefore, remote, busyOk: A.busyOk });
  if (busy) { console.error(busy); process.exit(2); }
  console.log(`main room /presence before: ${mainBefore}`);
  if (A.truth) TRUTH = createWriteStream(A.truth);
  const OBS = A.observer && LOAD_ROOM ? observer() : null;
  if (OBS) await sleep(1500);
  if (LOAD_ROOM && !A.noMainWatch) { WATCH = mainWatch(); await sleep(1500); if (WATCH.refused) { console.error('the main room refused the watch socket; not starting'); process.exit(2); } }
  console.log(`world-load: ${A.url}${LOAD_ROOM ? ' (key from LOAD_KEY)' : ''}, steps ${STEPS.join(', ')}, ramp ${A.ramp} s, steady ${A.duration} s, poses every ${A.sendMs} ms, pings every ${A.pingMs} ms, ${LOAD_ROOM ? 'x-load-ip on' : 'the main room: one address for all'}; lap ${LINE.len} m modelled ${LINE.lapS} s`);
  const results = [];
  let stopped = null;
  for (let k = 0; k < STEPS.length; k++) {
    if (k) { PHASE = `the gap after the ${STEPS[k - 1]}-driver step`; await sleep(A.gap * 1000); }
    const r = await step(STEPS[k]);
    results.push(r);
    console.log(`\n${r.drivers} drivers: joined ${r.joined}, live at end ${r.liveAtEnd}, refused ${r.refused} ${JSON.stringify(r.refusedBy)}, server closed ${JSON.stringify(r.serverClosed)}`);
    console.log(`  rtt ms p50/p95/p99/max ${r.rttMs.p50}/${r.rttMs.p95}/${r.rttMs.p99}/${r.rttMs.max}; relay ${r.relayMs.p50}/${r.relayMs.p95}/${r.relayMs.p99}/${r.relayMs.max}; own poses back ${r.ownPoseReturn}`);
    if (A.joinStorm || A.leaveStorm) console.log(`  storms: frames received room-wide in the worst second: join ${r.storms.joinWorstSecond ?? '-'}, leave ${r.storms.leaveWorstSecond ?? '-'}`);
    if (r.main) console.log(`  main room watch: ping p50/p95/max ${r.main.pingMs.p50}/${r.main.pingMs.p95}/${r.main.pingMs.max} ms (${r.main.pingMs.n})${r.main.refused ? ', REFUSED' : ''}${r.main.closed ? `, CLOSED ${r.main.closed}` : ''}`);
    console.log(`  per client ${r.perClientPerSec.msgs} msg/s ${r.perClientPerSec.kbytes} KB/s; rows per snapshot ${r.rowsPerSnapshot}; room in ${r.roomPerSec.inbound}/s out ${r.roomPerSec.outbound}/s (${r.roomPerSec.outboundMB} MB/s); workerd ${JSON.stringify(r.workerdCpu)}; generator lag p99 ${r.loadGenLoopLagMs.p99} ms${r.warning ? ' WARNING' : ''}`);
    const why = abortWhy(r);
    if (why) { stopped = { afterStep: r.drivers, why }; console.log(`\nSTOPPED after the ${r.drivers}-driver step: ${why}`); break; }
  }
  PHASE = 'the end of the run';
  await sleep(2000); // the last step's leave settles while the observer still listens
  WATCH?.stop();
  let observerResult = null;
  if (OBS) { OBS.stop(); observerResult = { joined: OBS.joined, closes: OBS.closes }; console.log('\n' + observerReport(observerResult)); }
  const mainAfter = await presence();
  console.log(`\nmain room /presence before ${mainBefore}, after ${mainAfter}`);
  console.log('\n| drivers | joined | refused | server closed | rtt p50/p95/p99/max ms | relay p50/p95 ms | main ping p50/p95 ms | msg/s per client | KB/s per client | rows per snapshot | room in/out msg/s | workerd cores |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of results) console.log(`| ${r.drivers} | ${r.joined} | ${r.refused} | ${Object.entries(r.serverClosed).map(([k, v]) => `${k}×${v}`).join(', ') || '0'} | ${r.rttMs.p50}/${r.rttMs.p95}/${r.rttMs.p99}/${r.rttMs.max} | ${r.relayMs.p50}/${r.relayMs.p95} | ${r.main ? `${r.main.pingMs.p50}/${r.main.pingMs.p95}` : '-'} | ${r.perClientPerSec.msgs} | ${r.perClientPerSec.kbytes} | ${r.rowsPerSnapshot} | ${r.roomPerSec.inbound}/${r.roomPerSec.outbound} | ${r.workerdCpu?.steadyCores ?? '-'} |`);
  const report = { mode: 'drive', at: new Date().toISOString(), args: { ...A, steps: STEPS }, node: process.version, line: { len: LINE.len, lapS: LINE.lapS, source: LINE.source }, mainPresence: { before: mainBefore, after: mainAfter }, observer: observerResult, stopped, results };
  if (A.out) { writeFileSync(A.out, JSON.stringify(report, null, 2)); console.log(`\nwritten ${A.out}`); }
  if (TRUTH) await new Promise(r => TRUTH.end(r));
  if (stopped) process.exitCode = 3;
}
main().then(() => process.exit(process.exitCode ?? 0), e => { console.error(e); process.exit(1); });
